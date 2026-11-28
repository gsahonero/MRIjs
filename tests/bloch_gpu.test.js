const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const BlochSimulator = require('../bloch.js');
const { BlochSimulatorGPU } = require('../bloch-gpu.js');

describe('BlochSimulatorGPU (WebGPU Compute & CPU Fallback)', () => {
    it('exports valid WGSL compute shader sources for evolution and reduction', () => {
        assert.ok(BlochSimulatorGPU.WGSL_BLOCH_EVOLVE.includes('@compute @workgroup_size(256)'));
        assert.ok(BlochSimulatorGPU.WGSL_BLOCH_EVOLVE.includes('workgroupBarrier()'));
        assert.ok(BlochSimulatorGPU.WGSL_REDUCE_STEPS.includes('@compute @workgroup_size(256)'));
    });

    it('falls back cleanly to CPU BlochSimulator when WebGPU is unavailable or forced, and routes f64 to cpu-f64', async () => {
        const soa = BlochSimulator.createSoAEnsemble(64, { precision: 'f32' });
        const ref = new BlochSimulator(soa, 80, 0.2, 'rotating', 'GRE', { TE: 40, TR: 100, flipAngle: 90, precision: 'f32', recordHistory: false }).run();
        const res = await BlochSimulatorGPU.run(soa, 80, 0.2, 'rotating', 'GRE', { TE: 40, TR: 100, flipAngle: 90, forceCpu: true });

        assert.equal(res.backend, 'cpu-fallback');
        assert.equal(res.simulatedSpins, 64);
        assert.equal(res.signals.length, ref.signals.length);
        for (let i = 0; i < ref.signals.length; i++) {
            assert.ok(Math.abs(res.signals[i].Mxy - ref.signals[i].Mxy) < 1e-4);
            assert.ok(Math.abs(res.signals[i].Mz - ref.signals[i].Mz) < 1e-4);
            assert.ok(Number.isFinite(res.signals[i].Mx) && Number.isFinite(res.signals[i].My));
        }

        // Explicit f64 precision routes to cpu-f64 backend cleanly
        const soa64 = BlochSimulator.createSoAEnsemble(16, { precision: 'f64' });
        const res64 = await BlochSimulatorGPU.run(soa64, 40, 0.2, 'rotating', 'FID', { precision: 'f64' });
        assert.equal(res64.backend, 'cpu-f64');
        assert.equal(res64.fallbackReason, 'f64-requested');
    });

    it('builds 3D sequence waveform tables and computes safe VRAM chunk sizes up to 8,000,000 spins', () => {
        const cpuSim = new BlochSimulator([], 200, 0.2, 'rotating', 'SE', { TE: 60, TR: 150 });
        const table = BlochSimulatorGPU.buildSequenceTable(cpuSim);
        assert.equal(table.numSteps, 1000);
        assert.equal(table.totalSamples, 1001);
        assert.equal(table.seqVec4.length, 1001 * 8); // 2 vec4<f32> per step for 3D Gx/Gy/Gz
        assert.ok(table.seqVec4[0] > 0, '90-deg excitation RF should be active at t=0');
        assert.equal(table.sequenceGradX.length, 1001);
        assert.equal(table.sequenceGradY.length, 1001);
        assert.equal(table.sequenceGradZ.length, 1001);

        const chunk = BlochSimulatorGPU.computeChunkSize(8_000_000, 1001, {
            maxStorageBufferBindingSize: 134217728,
            maxComputeWorkgroupsPerDimension: 65535
        });
        assert.ok(chunk >= 256 && chunk <= 1048576);
        assert.ok(Math.ceil(chunk / 256) * 1001 * 16 <= 134217728);
    });

    it('packs both Array and SoA 3D isochromats identically into vec4<f32> GPU buffers', () => {
        const arr = [
            { id: 'a', x: -0.5, y: 0.25, z: -0.1, T1: 800, T2: 80, PD: 1.0, w: -10, b1Plus: 0.9 },
            { id: 'b', x: 0.5, y: -0.25, z: 0.1, T1: 1200, T2: 100, PD: 0.8, w: 10, b1Plus: 1.1 }
        ];
        const soa = {
            count: 2,
            x: new Float32Array([-0.5, 0.5]),
            y: new Float32Array([0.25, -0.25]),
            z: new Float32Array([-0.1, 0.1]),
            T1: new Float32Array([800, 1200]),
            T2: new Float32Array([80, 100]),
            PD: new Float32Array([1.0, 0.8]),
            w: new Float32Array([-10, 10]),
            b1Plus: new Float32Array([0.9, 1.1])
        };

        const pArr = BlochSimulatorGPU.packSpinChunk(arr, 0, 2, 0.0002);
        const pSoa = BlochSimulatorGPU.packSpinChunk(soa, 0, 2, 0.0002);

        assert.equal(pArr.chunkN, 2);
        assert.ok(Math.abs(pArr.chunkPD - 1.8) < 1e-6);
        for (let i = 0; i < pArr.paramsA.length; i++) {
            assert.ok(Math.abs(pArr.paramsA[i] - pSoa.paramsA[i]) < 1e-6);
            assert.ok(Math.abs(pArr.paramsB[i] - pSoa.paramsB[i]) < 1e-6);
            assert.ok(Math.abs(pArr.paramsC[i] - pSoa.paramsC[i]) < 1e-6);
        }
        assert.ok(Math.abs(pArr.paramsC[0] - 0.9) < 1e-6);
        assert.ok(Math.abs(pArr.paramsC[4] - 1.1) < 1e-6);

        // initMag defaults to (0, 0, PD) and respects custom initialMagnetization
        assert.ok(Math.abs(pArr.initMag[2] - 1.0) < 1e-6);
        assert.ok(Math.abs(pArr.initMag[6] - 0.8) < 1e-6);
        const pInit = BlochSimulatorGPU.packSpinChunk(soa, 0, 2, 0.0002, {
            Mx: new Float32Array([0.5, -0.2]),
            My: new Float32Array([0.1, 0.4]),
            Mz: new Float32Array([0.3, 0.2])
        });
        assert.ok(Math.abs(pInit.initMag[0] - 0.5) < 1e-6);
        assert.ok(Math.abs(pInit.initMag[5] - 0.4) < 1e-6);
        assert.ok(Math.abs(pInit.initMag[6] - 0.2) < 1e-6);
    });
});
