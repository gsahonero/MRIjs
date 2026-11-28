#!/usr/bin/env node
/**
 * MRIjs Reproducible & Interactive Bloch Performance Benchmark (up to 8,000,000 isochromats)
 *
 * Usage:
 *   node scripts/benchmark_bloch.js                       # Standard sweep up to 8,000,000 spins
 *   node scripts/benchmark_bloch.js --interactive         # Interactive prompt mode
 *   node scripts/benchmark_bloch.js --max=1000000 --scenario=SE --precision=f64 --workers=1
 *   node scripts/benchmark_bloch.js --json=bench_out.json # Save JSON results
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { performance } = require('perf_hooks');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const BlochSimulator = require(path.resolve(__dirname, '..', 'bloch.js'));

// =========================================================================
// Worker Thread Execution (chunked SoA Bloch simulation, zero serialization)
// =========================================================================
if (!isMainThread) {
    const {
        totalCount, startIdx, endIdx, simTimeMs, dtMs,
        frame, scenario, params, precision
    } = workerData;

    const chunkN = endIdx - startIdx;
    const ArrayType = precision === 'f32' ? Float32Array : Float64Array;
    const x = new ArrayType(chunkN);
    const T1 = new ArrayType(chunkN);
    const T2 = new ArrayType(chunkN);
    const PD = new ArrayType(chunkN);
    const w = new ArrayType(chunkN);

    const invN = totalCount > 1 ? 2.0 / (totalCount - 1) : 0.0;
    for (let i = 0; i < chunkN; i++) {
        const gIdx = startIdx + i;
        const frac = totalCount > 1 ? gIdx * invN - 1.0 : 0.0;
        x[i] = frac * 0.9;
        T1[i] = 800 + (gIdx % 5) * 100;
        T2[i] = 60 + (gIdx % 4) * 20;
        PD[i] = 1.0;
        w[i] = frac * 15.0 + 0.5;
    }

    const soa = { count: chunkN, x, T1, T2, PD, w, isSoA: true };
    const t0 = performance.now();
    const sim = new BlochSimulator(soa, simTimeMs, dtMs, frame, scenario, {
        ...params,
        precision,
        recordHistory: false,
        returnRawSums: true
    });
    const out = sim.run();
    const t1 = performance.now();

    parentPort.postMessage({
        simulatedSpins: chunkN,
        computeMs: t1 - t0,
        totalPD: out.totalPD,
        sumMx: out.rawSums.sumMx,
        sumMy: out.rawSums.sumMy,
        sumMz: out.rawSums.sumMz
    });
    return;
}

// =========================================================================
// Main Thread Orchestrator
// =========================================================================
function parseArgs(argv) {
    const cfg = {
        interactive: false,
        scenario: 'GRE',
        frame: 'rotating',
        simTimeMs: 200,
        dtMs: 0.2,
        precision: 'f32',
        workers: os.cpus().length,
        maxN: 8_000_000,
        jsonOut: null,
        compareSingleThread: true
    };
    for (const arg of argv.slice(2)) {
        if (arg === '--interactive' || arg === '-i') cfg.interactive = true;
        else if (arg.startsWith('--scenario=')) cfg.scenario = arg.split('=')[1].toUpperCase();
        else if (arg.startsWith('--frame=')) cfg.frame = arg.split('=')[1];
        else if (arg.startsWith('--sim-time=')) cfg.simTimeMs = Number(arg.split('=')[1]);
        else if (arg.startsWith('--dt=')) cfg.dtMs = Number(arg.split('=')[1]);
        else if (arg.startsWith('--precision=')) cfg.precision = arg.split('=')[1];
        else if (arg.startsWith('--workers=')) {
            const v = arg.split('=')[1];
            cfg.workers = v === 'auto' ? os.cpus().length : Math.max(1, parseInt(v, 10));
        } else if (arg.startsWith('--max=')) cfg.maxN = parseInt(arg.split('=')[1], 10);
        else if (arg.startsWith('--json=')) cfg.jsonOut = arg.split('=')[1];
        else if (arg === '--no-single-thread') cfg.compareSingleThread = false;
    }
    return cfg;
}

async function promptInteractive(cfg) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ask = (q, def) => new Promise(res => rl.question(`${q} [${def}]: `, ans => res(ans.trim() || String(def))));

    console.log('\n=== MRIjs Interactive Performance Benchmark ===');
    cfg.scenario = (await ask('Scenario (FID / GRE / SE)', cfg.scenario)).toUpperCase();
    cfg.simTimeMs = Number(await ask('Simulation time [ms]', cfg.simTimeMs));
    cfg.dtMs = Number(await ask('Time step dt [ms]', cfg.dtMs));
    cfg.precision = await ask('Precision (f32 / f64)', cfg.precision);
    cfg.maxN = parseInt(await ask('Max isochromats (up to 8000000)', cfg.maxN), 10);
    cfg.workers = Math.max(1, parseInt(await ask(`Worker threads (1..${os.cpus().length})`, cfg.workers), 10));
    rl.close();
    return cfg;
}

function runSingleThread(N, cfg, params) {
    const soa = BlochSimulator.createSoAEnsemble(N, { precision: cfg.precision });
    const t0 = performance.now();
    const sim = new BlochSimulator(soa, cfg.simTimeMs, cfg.dtMs, cfg.frame, cfg.scenario, {
        ...params,
        precision: cfg.precision,
        recordHistory: false
    });
    const out = sim.run();
    const t1 = performance.now();
    const simulatedSpins = out.finalMagnetization ? out.finalMagnetization.Mx.length : N;
    if (simulatedSpins !== N) {
        throw new Error(`Isochromat count mismatch: requested ${N}, simulated ${simulatedSpins}`);
    }
    const peakMxy = Math.max(...out.signals.map(s => s.Mxy));
    return { elapsedMs: t1 - t0, simulatedSpins, totalPD: out.totalPD, peakMxy, finalMz: out.signals[out.signals.length - 1].Mz };
}

function runMultiThread(N, numWorkers, cfg, params) {
    return new Promise((resolve, reject) => {
        const wCount = Math.min(numWorkers, N);
        const chunkBase = Math.floor(N / wCount);
        const remainder = N % wCount;
        const numSamples = Math.ceil(cfg.simTimeMs / cfg.dtMs) + 1;

        const sumMx = new Float64Array(numSamples);
        const sumMy = new Float64Array(numSamples);
        const sumMz = new Float64Array(numSamples);
        let totalPD = 0;
        let simulatedSpins = 0;
        let completed = 0;
        let maxWorkerComputeMs = 0;

        const t0 = performance.now();
        let offset = 0;

        for (let w = 0; w < wCount; w++) {
            const size = chunkBase + (w < remainder ? 1 : 0);
            const startIdx = offset;
            const endIdx = offset + size;
            offset = endIdx;

            const worker = new Worker(__filename, {
                workerData: {
                    totalCount: N,
                    startIdx,
                    endIdx,
                    simTimeMs: cfg.simTimeMs,
                    dtMs: cfg.dtMs,
                    frame: cfg.frame,
                    scenario: cfg.scenario,
                    params,
                    precision: cfg.precision
                }
            });

            worker.on('message', (msg) => {
                totalPD += msg.totalPD;
                simulatedSpins += msg.simulatedSpins;
                if (msg.computeMs > maxWorkerComputeMs) maxWorkerComputeMs = msg.computeMs;
                for (let s = 0; s < numSamples; s++) {
                    sumMx[s] += msg.sumMx[s];
                    sumMy[s] += msg.sumMy[s];
                    sumMz[s] += msg.sumMz[s];
                }
                completed++;
                if (completed === wCount) {
                    if (simulatedSpins !== N) {
                        reject(new Error(`Isochromat count mismatch: requested ${N}, simulated ${simulatedSpins}`));
                        return;
                    }
                    const t1 = performance.now();
                    let peakMxy = 0;
                    for (let s = 0; s < numSamples; s++) {
                        const mxy = totalPD > 0 ? Math.hypot(sumMx[s], sumMy[s]) / totalPD : 0;
                        if (mxy > peakMxy) peakMxy = mxy;
                    }
                    const finalMz = totalPD > 0 ? sumMz[numSamples - 1] / totalPD : 0;
                    resolve({
                        elapsedMs: t1 - t0,
                        computeMs: maxWorkerComputeMs,
                        simulatedSpins,
                        totalPD,
                        peakMxy,
                        finalMz,
                        workersUsed: wCount
                    });
                }
            });

            worker.on('error', reject);
        }
    });
}

(async () => {
    let cfg = parseArgs(process.argv);
    if (cfg.interactive) {
        cfg = await promptInteractive(cfg);
    }

    const params = cfg.scenario === 'GRE'
        ? { flipAngle: 90, TE: 40, TR: 100 }
        : cfg.scenario === 'SE'
            ? { TE: 60, TR: 150 }
            : { flipAngle: 90, TR: 200 };

    const numSteps = Math.ceil(cfg.simTimeMs / cfg.dtMs);
    const defaultGrid = [10, 100, 1_000, 10_000, 100_000, 500_000, 1_000_000, 2_000_000, 4_000_000, 8_000_000];
    const counts = defaultGrid.filter(n => n <= cfg.maxN);
    if (counts[counts.length - 1] !== cfg.maxN) counts.push(cfg.maxN);

    console.log('==============================================================================');
    console.log(' MRIjs Optimized Bloch Benchmark (SoA TypedArrays + Precomputed Relaxation)');
    console.log('==============================================================================');
    console.log(` CPU: ${os.cpus()[0].model} (${os.cpus().length} logical cores)`);
    console.log(` Node: ${process.version} | Scenario: ${cfg.scenario} (${cfg.frame}) | Precision: ${cfg.precision}`);
    console.log(` Horizon: ${cfg.simTimeMs} ms | dt: ${cfg.dtMs} ms (${numSteps} steps) | Workers: ${cfg.workers}`);
    console.log('--------------------------------------------------------------------------------------------');
    console.log(' Isochromats (Verified) |  1-Thread [ms] | Multi-Thread [ms] | Iso-Steps | Throughput [M/s]');
    console.log('--------------------------------------------------------------------------------------------');

    // Warmup JIT
    runSingleThread(200, cfg, params);

    const rows = [];
    for (const N of counts) {
        let singleMs = null;
        let singleRes = null;
        let verifiedSpins = 0;
        if (cfg.compareSingleThread && N <= 1_000_000) {
            singleRes = runSingleThread(N, cfg, params);
            singleMs = singleRes.elapsedMs;
            verifiedSpins = singleRes.simulatedSpins;
        }

        let multiMs = null;
        let multiComputeMs = null;
        let peakMxy = singleRes ? singleRes.peakMxy : 0;
        let finalMz = singleRes ? singleRes.finalMz : 0;

        if (cfg.workers > 1 && N >= 10_000) {
            const mRes = await runMultiThread(N, cfg.workers, cfg, params);
            multiMs = mRes.elapsedMs;
            multiComputeMs = mRes.computeMs;
            verifiedSpins = mRes.simulatedSpins;
            peakMxy = mRes.peakMxy;
            finalMz = mRes.finalMz;
        } else if (singleRes === null) {
            singleRes = runSingleThread(N, cfg, params);
            singleMs = singleRes.elapsedMs;
            verifiedSpins = singleRes.simulatedSpins;
            peakMxy = singleRes.peakMxy;
            finalMz = singleRes.finalMz;
        }

        const totalIsoSteps = verifiedSpins * numSteps;
        const bestMs = multiMs !== null && (singleMs === null || multiMs < singleMs) ? multiMs : singleMs;
        const throughputM = totalIsoSteps / (bestMs / 1000.0) / 1e6;

        rows.push({
            isochromatsRequested: N,
            isochromatsVerified: verifiedSpins,
            numSteps,
            totalIsochromatSteps: totalIsoSteps,
            singleThreadMs: singleMs !== null ? Number(singleMs.toFixed(2)) : null,
            multiThreadWallMs: multiMs !== null ? Number(multiMs.toFixed(2)) : null,
            multiThreadComputeMs: multiComputeMs !== null ? Number(multiComputeMs.toFixed(2)) : null,
            bestThroughputMStepsPerSec: Number(throughputM.toFixed(2)),
            peakMxy: Number(peakMxy.toFixed(4)),
            finalMz: Number(finalMz.toFixed(4))
        });

        const nStr = `${verifiedSpins.toLocaleString('en-US')} ✓`.padStart(22);
        const sStr = singleMs !== null ? singleMs.toFixed(2).padStart(13) : '    (skipped)';
        const mStr = multiMs !== null ? `${multiMs.toFixed(1)} (${multiComputeMs.toFixed(0)}c)`.padStart(16) : '             —';
        const stepsStr = (totalIsoSteps >= 1e9 ? `${(totalIsoSteps / 1e9).toFixed(2)}B` : `${(totalIsoSteps / 1e6).toFixed(2)}M`).padStart(9);
        const tStr = throughputM.toFixed(1).padStart(15);
        console.log(` ${nStr} | ${sStr} | ${mStr} | ${stepsStr} | ${tStr}`);
    }

    console.log('------------------------------------------------------------------------------');
    console.log(' Note: Multi-Thread column shows Wall ms (and max worker Compute ms in parens).');

    if (cfg.jsonOut) {
        const payload = {
            meta: {
                timestamp: new Date().toISOString(),
                cpu: os.cpus()[0].model,
                cores: os.cpus().length,
                nodeVersion: process.version,
                ...cfg,
                numSteps
            },
            results: rows
        };
        fs.writeFileSync(cfg.jsonOut, JSON.stringify(payload, null, 2));
        console.log(` Saved JSON report to ${cfg.jsonOut}`);
    }
})();
