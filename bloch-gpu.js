/**
 * BlochSimulatorGPU — WebGPU Compute Shader Bloch Equation Engine for MRIjs
 *
 * Executes massively parallel Bloch simulations directly on the GPU using WGSL compute shaders:
 *  - Pass 1: 1 GPU thread per isochromat, register-resident 3D Rodrigues (with 2nd-order Strang
 *    splitting during RF) / exact 2D z-rotation during free precession, 3D coordinates (x, y, z),
 *    3-axis gradients (Gx, Gy, Gz), per-spin B1+ scaling, and workgroup pairwise f32 tree reduction.
 *  - Pass 2: Per-step GPU reduction so only O(numSteps) floats (~16 KB) are read back to CPU.
 *  - Automatic chunking respects device.limits.maxStorageBufferBindingSize, scaling smoothly
 *    to 8,000,000+ isochromats within ~100 MB VRAM.
 *  - Explicit precision: 'f64' routes cleanly to CPU BlochSimulator ('cpu-f64').
 */
(function (global) {
    'use strict';

    const BlochCPU = (typeof module !== 'undefined' && module.exports)
        ? require('./bloch.js')
        : global.BlochSimulator;

    const WORKGROUP_SIZE = 256;

    const WGSL_BLOCH_EVOLVE = /* wgsl */ `
struct SimUniforms {
    count: u32,
    numSteps: u32,
    numWorkgroups: u32,
    pad0: u32,
    dt: f32,
    omega0: f32,
    pad1: f32,
    pad2: f32,
};

@group(0) @binding(0) var<uniform> u: SimUniforms;
@group(0) @binding(1) var<storage, read> seq: array<vec4<f32>>;      // 2 vec4s per step: (omegaX, omegaY, Gx, Gy), (Gz, 0, 0, 0)
@group(0) @binding(2) var<storage, read> paramsA: array<vec4<f32>>;  // (x, y, z, w_rad_s)
@group(0) @binding(3) var<storage, read> paramsB: array<vec4<f32>>;  // (expT1, expT2, recMz, PD)
@group(0) @binding(4) var<storage, read> paramsC: array<vec4<f32>>;  // (b1Plus, expT1Half, expT2Half, recMzHalf)
@group(0) @binding(5) var<storage, read_write> partialOut: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read_write> finalOut: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read> initMag: array<vec4<f32>>;  // (Mx0, My0, Mz0, 0)

var<workgroup> shMx: array<f32, 256>;
var<workgroup> shMy: array<f32, 256>;
var<workgroup> shMz: array<f32, 256>;

@compute @workgroup_size(256)
fn main(
    @builtin(global_invocation_id) global_id: vec3<u32>,
    @builtin(local_invocation_id) local_id: vec3<u32>,
    @builtin(workgroup_id) workgroup_id: vec3<u32>
) {
    let gid = global_id.x;
    let lid = local_id.x;
    let wgid = workgroup_id.x;
    let isValid = gid < u.count;

    var x: f32 = 0.0;
    var y: f32 = 0.0;
    var z: f32 = 0.0;
    var w: f32 = 0.0;
    var e1: f32 = 1.0;
    var e2: f32 = 1.0;
    var recMz: f32 = 0.0;
    var b1: f32 = 1.0;
    var e1h: f32 = 1.0;
    var e2h: f32 = 1.0;
    var rech: f32 = 0.0;
    var mx: f32 = 0.0;
    var my: f32 = 0.0;
    var mz: f32 = 0.0;

    if (isValid) {
        let pA = paramsA[gid];
        let pB = paramsB[gid];
        let pC = paramsC[gid];
        let m0 = initMag[gid];
        x = pA.x;
        y = pA.y;
        z = pA.z;
        w = pA.w;
        e1 = pB.x;
        e2 = pB.y;
        recMz = pB.z;
        b1 = pC.x;
        e1h = pC.y;
        e2h = pC.z;
        rech = pC.w;
        mx = m0.x;
        my = m0.y;
        mz = m0.z;
    }

    for (var step: u32 = 0u; step <= u.numSteps; step = step + 1u) {
        shMx[lid] = mx;
        shMy[lid] = my;
        shMz[lid] = mz;
        workgroupBarrier();

        for (var shift: u32 = 0u; shift < 8u; shift = shift + 1u) {
            let stride = 128u >> shift;
            if (lid < stride) {
                shMx[lid] = shMx[lid] + shMx[lid + stride];
                shMy[lid] = shMy[lid] + shMy[lid + stride];
                shMz[lid] = shMz[lid] + shMz[lid + stride];
            }
            workgroupBarrier();
        }

        if (lid == 0u) {
            partialOut[step * u.numWorkgroups + wgid] = vec4<f32>(shMx[0], shMy[0], shMz[0], 0.0);
        }

        if (step < u.numSteps && isValid) {
            let s0 = seq[step * 2u];
            let s1 = seq[step * 2u + 1u];
            let omegaX = s0.x;
            let omegaY = s0.y;
            let Gx = s0.z;
            let Gy = s0.w;
            let Gz = s1.x;
            let omegaZ = u.omega0 + w + Gx * x + Gy * y + Gz * z;

            if (omegaX == 0.0 && omegaY == 0.0) {
                if (abs(omegaZ) > 1e-9) {
                    let theta = omegaZ * u.dt;
                    let c = cos(theta);
                    let sn = sin(theta);
                    let nmx = (mx * c - my * sn) * e2;
                    let nmy = (mx * sn + my * c) * e2;
                    mx = nmx;
                    my = nmy;
                } else {
                    mx = mx * e2;
                    my = my * e2;
                }
                mz = mz * e1 + recMz;
            } else {
                // 2nd-order Strang splitting: half-relax -> Rodrigues rotation -> half-relax
                var rx = mx * e2h;
                var ry = my * e2h;
                var rz = mz * e1h + rech;

                let ox = omegaX * b1;
                let oy = omegaY * b1;
                let wMag = sqrt(ox * ox + oy * oy + omegaZ * omegaZ);
                if (wMag > 1e-9) {
                    let invW = 1.0 / wMag;
                    let ux = ox * invW;
                    let uy = oy * invW;
                    let uz = omegaZ * invW;
                    let theta = wMag * u.dt;
                    let c = cos(theta);
                    let sn = sin(theta);
                    let omc = 1.0 - c;
                    let cx = uy * rz - uz * ry;
                    let cy = uz * rx - ux * rz;
                    let cz = ux * ry - uy * rx;
                    let dot = ux * rx + uy * ry + uz * rz;
                    let nx = rx * c + cx * sn + ux * dot * omc;
                    let ny = ry * c + cy * sn + uy * dot * omc;
                    let nz = rz * c + cz * sn + uz * dot * omc;
                    rx = nx;
                    ry = ny;
                    rz = nz;
                }
                mx = rx * e2h;
                my = ry * e2h;
                mz = rz * e1h + rech;
            }
        }
        workgroupBarrier();
    }

    if (isValid) {
        finalOut[gid] = vec4<f32>(mx, my, mz, 0.0);
    }
}
`;

    const WGSL_REDUCE_STEPS = /* wgsl */ `
struct ReduceUniforms {
    numSteps: u32,
    numWorkgroups: u32,
    pad0: u32,
    pad1: u32,
};

@group(0) @binding(0) var<uniform> r: ReduceUniforms;
@group(0) @binding(1) var<storage, read> partialIn: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> stepSums: array<vec4<f32>>;

var<workgroup> shX: array<f32, 256>;
var<workgroup> shY: array<f32, 256>;
var<workgroup> shZ: array<f32, 256>;

@compute @workgroup_size(256)
fn main(
    @builtin(local_invocation_id) local_id: vec3<u32>,
    @builtin(workgroup_id) workgroup_id: vec3<u32>
) {
    let step = workgroup_id.x;
    let lid = local_id.x;
    let base = step * r.numWorkgroups;

    var sx: f32 = 0.0;
    var sy: f32 = 0.0;
    var sz: f32 = 0.0;
    var i: u32 = lid;
    loop {
        if (i >= r.numWorkgroups) { break; }
        let v = partialIn[base + i];
        sx = sx + v.x;
        sy = sy + v.y;
        sz = sz + v.z;
        i = i + 256u;
    }

    shX[lid] = sx;
    shY[lid] = sy;
    shZ[lid] = sz;
    workgroupBarrier();

    for (var shift: u32 = 0u; shift < 8u; shift = shift + 1u) {
        let stride = 128u >> shift;
        if (lid < stride) {
            shX[lid] = shX[lid] + shX[lid + stride];
            shY[lid] = shY[lid] + shY[lid + stride];
            shZ[lid] = shZ[lid] + shZ[lid + stride];
        }
        workgroupBarrier();
    }

    if (lid == 0u) {
        stepSums[step] = vec4<f32>(shX[0], shY[0], shZ[0], 0.0);
    }
}
`;

    class BlochSimulatorGPU {
        static _cachedDevice = null;
        static _cachedAdapterInfo = null;
        static _cachedPipelines = null;

        /**
         * Returns true if WebGPU API is present in the current runtime.
         */
        static isSupported() {
            return typeof navigator !== 'undefined' && Boolean(navigator.gpu);
        }

        /**
         * Initializes (and caches) a high-performance WebGPU device and compiled WGSL pipelines.
         */
        static async init(options = {}) {
            if (BlochSimulatorGPU._cachedDevice && !options.forceReinit) {
                return {
                    available: true,
                    device: BlochSimulatorGPU._cachedDevice,
                    adapterInfo: BlochSimulatorGPU._cachedAdapterInfo,
                    pipelines: BlochSimulatorGPU._cachedPipelines
                };
            }

            if (!BlochSimulatorGPU.isSupported()) {
                return { available: false, reason: 'WebGPU (navigator.gpu) is not available in this environment.' };
            }

            const adapter = await navigator.gpu.requestAdapter({
                powerPreference: options.powerPreference || 'high-performance'
            });
            if (!adapter) {
                return { available: false, reason: 'No compatible WebGPU adapter found.' };
            }

            const maxBind = Math.min(adapter.limits.maxStorageBufferBindingSize || 134217728, 268435456);
            const device = await adapter.requestDevice({
                requiredLimits: {
                    maxStorageBufferBindingSize: maxBind
                }
            });

            const info = adapter.info || (adapter.requestAdapterInfo ? await adapter.requestAdapterInfo() : {});
            const adapterInfo = {
                vendor: info.vendor || 'Unknown',
                architecture: info.architecture || '',
                device: info.device || '',
                description: info.description || `${info.vendor || 'WebGPU'} ${info.architecture || ''}`.trim(),
                maxStorageBufferBindingSize: device.limits.maxStorageBufferBindingSize,
                maxComputeWorkgroupsPerDimension: device.limits.maxComputeWorkgroupsPerDimension
            };

            const evolveModule = device.createShaderModule({ code: WGSL_BLOCH_EVOLVE });
            const reduceModule = device.createShaderModule({ code: WGSL_REDUCE_STEPS });

            const evolvePipeline = device.createComputePipeline({
                layout: 'auto',
                compute: { module: evolveModule, entryPoint: 'main' }
            });
            const reducePipeline = device.createComputePipeline({
                layout: 'auto',
                compute: { module: reduceModule, entryPoint: 'main' }
            });

            BlochSimulatorGPU._cachedDevice = device;
            BlochSimulatorGPU._cachedAdapterInfo = adapterInfo;
            BlochSimulatorGPU._cachedPipelines = { evolvePipeline, reducePipeline };

            return {
                available: true,
                device,
                adapterInfo,
                pipelines: BlochSimulatorGPU._cachedPipelines
            };
        }

        /**
         * Pre-evaluates the sequence waveform arrays once on CPU (O(numSteps)) for GPU upload.
         * Uses midpoint evaluation (t + dt/2) for evolution steps to match CPU Strang/midpoint accuracy.
         */
        static buildSequenceTable(cpuSim) {
            const numSteps = Math.ceil(cpuSim.simulationTime / cpuSim.dt);
            const totalSamples = numSteps + 1;
            const seqVec4 = new Float32Array(totalSamples * 8); // 2 vec4s per step
            const timeSteps = new Array(totalSamples);
            const sequenceRF = new Array(totalSamples);
            const sequenceGrad = new Array(totalSamples);
            const sequenceGradX = new Array(totalSamples);
            const sequenceGradY = new Array(totalSamples);
            const sequenceGradZ = new Array(totalSamples);
            const sequenceADC = new Array(totalSamples);
            const adcMeta = new Array(totalSamples);

            for (let step = 0; step <= numSteps; step++) {
                const t = step * cpuSim.dt;
                timeSteps[step] = t * 1000.0;

                const sampleState = cpuSim.getSequenceState(t);
                sequenceRF[step] = sampleState.rfMag;
                sequenceGrad[step] = sampleState.Gx;
                sequenceGradX[step] = sampleState.Gx;
                sequenceGradY[step] = sampleState.Gy;
                sequenceGradZ[step] = sampleState.Gz;
                sequenceADC[step] = sampleState.isAdc ? 1.0 : 0.0;
                adcMeta[step] = sampleState.isAdc
                    ? { freq: sampleState.adcFreq || 0.0, phase: sampleState.adcPhase || 0.0, tau: sampleState.adcTau || 0.0 }
                    : null;

                // Midpoint evaluation over [t, t + dt) for GPU propagation
                const tMid = step < numSteps ? Math.min(cpuSim.simulationTime, t + 0.5 * cpuSim.dt) : t;
                const midState = cpuSim.getSequenceState(tMid);
                const off = step * 8;
                seqVec4[off] = midState.omegaX;
                seqVec4[off + 1] = midState.omegaY;
                seqVec4[off + 2] = midState.Gx;
                seqVec4[off + 3] = midState.Gy;
                seqVec4[off + 4] = midState.Gz;
                seqVec4[off + 5] = 0.0;
                seqVec4[off + 6] = 0.0;
                seqVec4[off + 7] = 0.0;
            }

            return {
                numSteps,
                totalSamples,
                seqVec4,
                timeSteps,
                sequenceRF,
                sequenceGrad,
                sequenceGradX,
                sequenceGradY,
                sequenceGradZ,
                sequenceADC,
                adcMeta
            };
        }

        /**
         * Computes a safe per-chunk spin count respecting WebGPU storage buffer & dispatch limits.
         */
        static computeChunkSize(totalCount, totalSamples, limits = {}) {
            const maxBind = limits.maxStorageBufferBindingSize || 134217728; // 128 MB default
            const maxWgPerDim = limits.maxComputeWorkgroupsPerDimension || 65535;
            const maxWgByPartial = Math.max(1, Math.floor((maxBind * 0.75) / (totalSamples * 16)));
            const maxSpinsByParam = Math.max(256, Math.floor((maxBind * 0.75) / 16));
            const maxSpinsByWg = Math.min(maxWgPerDim, maxWgByPartial) * WORKGROUP_SIZE;
            const chunkCap = Math.min(1048576, maxSpinsByParam, maxSpinsByWg);
            return Math.max(256, Math.min(totalCount, chunkCap));
        }

        /**
         * Packs a slice [startIdx, endIdx) of spins into GPU-aligned vec4<f32> buffers.
         */
        static packSpinChunk(isochromats, startIdx, endIdx, dtSec, initialMagnetization = null) {
            const isSoA = Boolean(isochromats && !Array.isArray(isochromats) && typeof isochromats.count === 'number');
            const chunkN = endIdx - startIdx;
            const paramsA = new Float32Array(chunkN * 4);
            const paramsB = new Float32Array(chunkN * 4);
            const paramsC = new Float32Array(chunkN * 4);
            const initMag = new Float32Array(chunkN * 4);
            const twoPi = 2.0 * Math.PI;
            const halfDt = 0.5 * dtSec;
            let chunkPD = 0.0;

            for (let i = 0; i < chunkN; i++) {
                const idx = startIdx + i;
                let xVal, yVal, zVal, wHz, t1Ms, t2Ms, pd, b1Val;
                if (isSoA) {
                    xVal = isochromats.x[idx];
                    yVal = isochromats.y ? isochromats.y[idx] : 0.0;
                    zVal = isochromats.z ? isochromats.z[idx] : 0.0;
                    wHz = isochromats.w[idx];
                    t1Ms = isochromats.T1[idx];
                    t2Ms = isochromats.T2[idx];
                    pd = isochromats.PD[idx];
                    b1Val = isochromats.b1Plus ? isochromats.b1Plus[idx] : 1.0;
                } else {
                    const iso = isochromats[idx];
                    xVal = iso.x || 0.0;
                    yVal = iso.y || 0.0;
                    zVal = iso.z || 0.0;
                    wHz = iso.w || 0.0;
                    t1Ms = iso.T1;
                    t2Ms = iso.T2;
                    pd = iso.PD;
                    b1Val = iso.b1Plus !== undefined ? iso.b1Plus : 1.0;
                }

                const t1Sec = t1Ms * 0.001;
                const t2Sec = t2Ms * 0.001;
                const e1 = Math.exp(-dtSec / t1Sec);
                const e2 = Math.exp(-dtSec / t2Sec);
                const e1h = Math.exp(-halfDt / t1Sec);
                const e2h = Math.exp(-halfDt / t2Sec);

                const off = i * 4;
                paramsA[off] = xVal;
                paramsA[off + 1] = yVal;
                paramsA[off + 2] = zVal;
                paramsA[off + 3] = twoPi * wHz;

                paramsB[off] = e1;
                paramsB[off + 1] = e2;
                paramsB[off + 2] = pd * (1.0 - e1);
                paramsB[off + 3] = pd;

                paramsC[off] = b1Val;
                paramsC[off + 1] = e1h;
                paramsC[off + 2] = e2h;
                paramsC[off + 3] = pd * (1.0 - e1h);

                if (initialMagnetization) {
                    initMag[off] = initialMagnetization.Mx[idx];
                    initMag[off + 1] = initialMagnetization.My[idx];
                    initMag[off + 2] = initialMagnetization.Mz[idx];
                } else {
                    initMag[off] = 0.0;
                    initMag[off + 1] = 0.0;
                    initMag[off + 2] = pd;
                }

                chunkPD += pd;
            }

            return { chunkN, paramsA, paramsB, paramsC, initMag, chunkPD };
        }

        /**
         * Run Bloch simulation on WebGPU (or fall back automatically to CPU BlochSimulator).
         * Explicit precision: 'f64' routes to CPU double-precision backend ('cpu-f64').
         */
        static async run(isochromats, simulationTimeMs, dtMs, frameType, scenario, params = {}) {
            const isSoA = Boolean(isochromats && !Array.isArray(isochromats) && typeof isochromats.count === 'number');
            const totalCount = isSoA ? isochromats.count : (isochromats ? isochromats.length : 0);

            const forceCpu = Boolean(params.forceCpu);
            const wantHistory = Boolean(params.recordHistory);
            const wantF64 = params.precision === 'f64';
            const wantAdaptive = Boolean(params.adaptive);
            const hasMotionOrCoils = Boolean(
                params.coilSensitivities ||
                (isSoA && (isochromats.vx || isochromats.vy || isochromats.vz || isochromats.D)) ||
                (!isSoA && Array.isArray(isochromats) && isochromats.some(s => s.vx || s.vy || s.vz || s.D))
            );

            let gpuCtx = null;
            if (!forceCpu && !wantHistory && !wantF64 && !wantAdaptive && !hasMotionOrCoils && totalCount > 0) {
                gpuCtx = await BlochSimulatorGPU.init();
            }

            if (!gpuCtx || !gpuCtx.available) {
                const cpuSim = new BlochCPU(isochromats, simulationTimeMs, dtMs, frameType, scenario, params);
                const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
                const res = cpuSim.run();
                const t1 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
                res.backend = wantF64 ? 'cpu-f64' : 'cpu-fallback';
                res.fallbackReason = wantF64
                    ? 'f64-requested'
                    : (forceCpu
                        ? 'forced-cpu'
                        : (wantHistory
                            ? 'recordHistory-requested'
                            : (wantAdaptive
                                ? 'adaptive-stepping-requested'
                                : (hasMotionOrCoils
                                    ? 'motion-or-coils-requested'
                                    : (gpuCtx ? gpuCtx.reason : 'empty-input')))));
                res.simulatedSpins = totalCount;
                res.timingMs = { total: t1 - t0, pack: 0, gpu: 0 };
                return res;
            }

            const { device, adapterInfo, pipelines } = gpuCtx;
            const cpuRef = new BlochCPU([], simulationTimeMs, dtMs, frameType, scenario, params);
            const seqTable = BlochSimulatorGPU.buildSequenceTable(cpuRef);
            const {
                numSteps, totalSamples, seqVec4, timeSteps,
                sequenceRF, sequenceGrad, sequenceGradX, sequenceGradY, sequenceGradZ,
                sequenceADC, adcMeta
            } = seqTable;

            const tTotal0 = performance.now();
            let packMs = 0;
            let gpuMs = 0;

            const GPUBufferUsageRef = global.GPUBufferUsage;
            const GPUMapModeRef = global.GPUMapMode;

            // Upload sequence waveform once
            const seqBuf = device.createBuffer({
                size: seqVec4.byteLength,
                usage: GPUBufferUsageRef.STORAGE | GPUBufferUsageRef.COPY_DST
            });
            device.queue.writeBuffer(seqBuf, 0, seqVec4);

            const stepSumsSize = totalSamples * 16;
            const stepSumsBuf = device.createBuffer({
                size: stepSumsSize,
                usage: GPUBufferUsageRef.STORAGE | GPUBufferUsageRef.COPY_SRC
            });
            const readbackBuf = device.createBuffer({
                size: stepSumsSize,
                usage: GPUBufferUsageRef.MAP_READ | GPUBufferUsageRef.COPY_DST
            });

            const globalMx = new Float64Array(totalSamples);
            const globalMy = new Float64Array(totalSamples);
            const globalMz = new Float64Array(totalSamples);
            let totalPD = 0.0;
            let simulatedSpins = 0;

            const wantFinalMag = Boolean(params.returnFinalMagnetization);
            const finalMx = wantFinalMag ? new Float32Array(totalCount) : null;
            const finalMy = wantFinalMag ? new Float32Array(totalCount) : null;
            const finalMz = wantFinalMag ? new Float32Array(totalCount) : null;

            const chunkSize = BlochSimulatorGPU.computeChunkSize(totalCount, totalSamples, device.limits);
            let chunksExecuted = 0;

            for (let start = 0; start < totalCount; start += chunkSize) {
                const end = Math.min(totalCount, start + chunkSize);

                const tp0 = performance.now();
                const { chunkN, paramsA, paramsB, paramsC, initMag, chunkPD } = BlochSimulatorGPU.packSpinChunk(
                    isochromats, start, end, cpuRef.dt, params.initialMagnetization || null
                );
                packMs += performance.now() - tp0;

                const numWorkgroups = Math.ceil(chunkN / WORKGROUP_SIZE);
                const tg0 = performance.now();

                const simUniformData = new ArrayBuffer(32);
                const u32 = new Uint32Array(simUniformData);
                const f32 = new Float32Array(simUniformData);
                u32[0] = chunkN;
                u32[1] = numSteps;
                u32[2] = numWorkgroups;
                u32[3] = 0;
                f32[4] = cpuRef.dt;
                f32[5] = cpuRef.omega0;
                f32[6] = 0;
                f32[7] = 0;

                const redUniformData = new Uint32Array([numSteps, numWorkgroups, 0, 0]);

                const simUniBuf = device.createBuffer({ size: 32, usage: GPUBufferUsageRef.UNIFORM | GPUBufferUsageRef.COPY_DST });
                const redUniBuf = device.createBuffer({ size: 16, usage: GPUBufferUsageRef.UNIFORM | GPUBufferUsageRef.COPY_DST });
                const pABuf = device.createBuffer({ size: paramsA.byteLength, usage: GPUBufferUsageRef.STORAGE | GPUBufferUsageRef.COPY_DST });
                const pBBuf = device.createBuffer({ size: paramsB.byteLength, usage: GPUBufferUsageRef.STORAGE | GPUBufferUsageRef.COPY_DST });
                const pCBuf = device.createBuffer({ size: paramsC.byteLength, usage: GPUBufferUsageRef.STORAGE | GPUBufferUsageRef.COPY_DST });
                const initBuf = device.createBuffer({ size: initMag.byteLength, usage: GPUBufferUsageRef.STORAGE | GPUBufferUsageRef.COPY_DST });
                const partialBuf = device.createBuffer({
                    size: totalSamples * numWorkgroups * 16,
                    usage: GPUBufferUsageRef.STORAGE
                });
                const finalBuf = device.createBuffer({
                    size: chunkN * 16,
                    usage: GPUBufferUsageRef.STORAGE | (wantFinalMag ? GPUBufferUsageRef.COPY_SRC : 0)
                });
                const finalReadbackBuf = wantFinalMag ? device.createBuffer({
                    size: chunkN * 16,
                    usage: GPUBufferUsageRef.MAP_READ | GPUBufferUsageRef.COPY_DST
                }) : null;

                device.queue.writeBuffer(simUniBuf, 0, simUniformData);
                device.queue.writeBuffer(redUniBuf, 0, redUniformData);
                device.queue.writeBuffer(pABuf, 0, paramsA);
                device.queue.writeBuffer(pBBuf, 0, paramsB);
                device.queue.writeBuffer(pCBuf, 0, paramsC);
                device.queue.writeBuffer(initBuf, 0, initMag);

                const evolveBG = device.createBindGroup({
                    layout: pipelines.evolvePipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: { buffer: simUniBuf } },
                        { binding: 1, resource: { buffer: seqBuf } },
                        { binding: 2, resource: { buffer: pABuf } },
                        { binding: 3, resource: { buffer: pBBuf } },
                        { binding: 4, resource: { buffer: pCBuf } },
                        { binding: 5, resource: { buffer: partialBuf } },
                        { binding: 6, resource: { buffer: finalBuf } },
                        { binding: 7, resource: { buffer: initBuf } }
                    ]
                });

                const reduceBG = device.createBindGroup({
                    layout: pipelines.reducePipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: { buffer: redUniBuf } },
                        { binding: 1, resource: { buffer: partialBuf } },
                        { binding: 2, resource: { buffer: stepSumsBuf } }
                    ]
                });

                const encoder = device.createCommandEncoder();

                const pass1 = encoder.beginComputePass();
                pass1.setPipeline(pipelines.evolvePipeline);
                pass1.setBindGroup(0, evolveBG);
                pass1.dispatchWorkgroups(numWorkgroups);
                pass1.end();

                const pass2 = encoder.beginComputePass();
                pass2.setPipeline(pipelines.reducePipeline);
                pass2.setBindGroup(0, reduceBG);
                pass2.dispatchWorkgroups(totalSamples);
                pass2.end();

                encoder.copyBufferToBuffer(stepSumsBuf, 0, readbackBuf, 0, stepSumsSize);
                if (wantFinalMag) {
                    encoder.copyBufferToBuffer(finalBuf, 0, finalReadbackBuf, 0, chunkN * 16);
                }
                device.queue.submit([encoder.finish()]);

                await readbackBuf.mapAsync(GPUMapModeRef.READ);
                const mapped = new Float32Array(readbackBuf.getMappedRange());
                for (let s = 0; s < totalSamples; s++) {
                    const off = s * 4;
                    globalMx[s] += mapped[off];
                    globalMy[s] += mapped[off + 1];
                    globalMz[s] += mapped[off + 2];
                }
                readbackBuf.unmap();

                if (wantFinalMag) {
                    await finalReadbackBuf.mapAsync(GPUMapModeRef.READ);
                    const fMapped = new Float32Array(finalReadbackBuf.getMappedRange());
                    for (let i = 0; i < chunkN; i++) {
                        const off = i * 4;
                        finalMx[start + i] = fMapped[off];
                        finalMy[start + i] = fMapped[off + 1];
                        finalMz[start + i] = fMapped[off + 2];
                    }
                    finalReadbackBuf.unmap();
                    finalReadbackBuf.destroy();
                }

                gpuMs += performance.now() - tg0;

                simUniBuf.destroy();
                redUniBuf.destroy();
                pABuf.destroy();
                pBBuf.destroy();
                pCBuf.destroy();
                initBuf.destroy();
                partialBuf.destroy();
                finalBuf.destroy();

                totalPD += chunkPD;
                simulatedSpins += chunkN;
                chunksExecuted++;
            }

            seqBuf.destroy();
            stepSumsBuf.destroy();
            readbackBuf.destroy();

            const invPD = totalPD > 0 ? 1.0 / totalPD : 0.0;
            const signals = new Array(totalSamples);
            for (let s = 0; s < totalSamples; s++) {
                let normMx = invPD > 0 ? globalMx[s] * invPD : 0.0;
                let normMy = invPD > 0 ? globalMy[s] * invPD : 0.0;
                const normMz = invPD > 0 ? globalMz[s] * invPD : 0.0;

                const adc = adcMeta[s];
                if (adc && (adc.freq !== 0.0 || adc.phase !== 0.0)) {
                    const demod = -(adc.phase + 2.0 * Math.PI * adc.freq * adc.tau);
                    const cd = Math.cos(demod);
                    const sd = Math.sin(demod);
                    const dmx = normMx * cd - normMy * sd;
                    const dmy = normMx * sd + normMy * cd;
                    normMx = dmx;
                    normMy = dmy;
                }

                signals[s] = {
                    t: timeSteps[s],
                    Mx: normMx,
                    My: normMy,
                    Mxy: Math.hypot(normMx, normMy),
                    phase: Math.atan2(normMy, normMx),
                    Mz: normMz
                };
            }

            const totalMs = performance.now() - tTotal0;
            const result = {
                timeSteps,
                signals,
                spinHistory: [],
                sequenceRF,
                sequenceGrad,
                sequenceGradX,
                sequenceGradY,
                sequenceGradZ,
                sequenceADC,
                totalPD,
                simulatedSpins,
                backend: 'webgpu',
                adapterInfo,
                chunksExecuted,
                timingMs: {
                    total: totalMs,
                    pack: packMs,
                    gpu: gpuMs
                }
            };
            if (wantFinalMag) {
                result.finalMagnetization = { Mx: finalMx, My: finalMy, Mz: finalMz };
            }
            return result;
        }
    }

    BlochSimulatorGPU.WGSL_BLOCH_EVOLVE = WGSL_BLOCH_EVOLVE;
    BlochSimulatorGPU.WGSL_REDUCE_STEPS = WGSL_REDUCE_STEPS;

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { BlochSimulatorGPU };
    }
    global.BlochSimulatorGPU = BlochSimulatorGPU;
})(typeof window !== 'undefined' ? window : globalThis);
