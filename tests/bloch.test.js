const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const BlochSimulator = require('../bloch.js');
const { PulseqParser, PulseqSequence } = require('../pulseq.js');

describe('BlochSimulator', () => {
    it('preserves vector norm during Rodrigues rotation', () => {
        const sim = new BlochSimulator([], 10, 0.2, 'rotating', 'FID');
        const M = [0, 0, 1];
        const rotated = sim.rotateVector(M, [1, 0, 0], Math.PI / 2);
        assert.ok(Math.abs(rotated[0]) < 1e-12);
        assert.ok(Math.abs(rotated[1] + 1) < 1e-12);
        assert.ok(Math.abs(rotated[2]) < 1e-12);
        const norm = Math.hypot(...rotated);
        assert.ok(Math.abs(norm - 1.0) < 1e-12);
    });

    it('computes trapezoidal envelopes with and without ramps', () => {
        const sim = new BlochSimulator([], 10, 0.2, 'rotating', 'FID');
        assert.equal(sim._trapezoid(-0.001, 0, 0.01, 0.002), 0);
        assert.equal(sim._trapezoid(0.01, 0, 0.01, 0.002), 0);
        assert.equal(sim._trapezoid(0.005, 0, 0.01, 0), 1);
        assert.ok(Math.abs(sim._trapezoid(0.001, 0, 0.01, 0.002) - 0.5) < 1e-9);
        assert.ok(Math.abs(sim._trapezoid(0.009, 0, 0.01, 0.002) - 0.5) < 1e-9);
        assert.equal(sim._trapezoid(0.005, 0, 0.01, 0.002), 1);
    });

    it('respects preDelay baseline before first RF pulse', () => {
        const spins = [{ id: 's1', x: 0, T1: 1000, T2: 100, PD: 1.0, w: 0 }];
        const sim = new BlochSimulator(spins, 20, 0.5, 'rotating', 'FID', {
            flipAngle: 90,
            preDelayMs: 5.0,
            rampTimeMs: 0.4
        });
        const res = sim.run();
        const preStep = Math.floor(4.0 / 0.5);
        assert.equal(res.sequenceRF[preStep], 0);
        assert.equal(res.signals[preStep].Mxy, 0);
        assert.equal(res.signals[preStep].Mz, 1.0);
        const postStep = Math.round(7.5 / 0.5);
        assert.ok(res.signals[postStep].Mxy > 0.90, `Expected >0.90 post-RF, got ${res.signals[postStep].Mxy}`);
    });

    it('accurately simulates FID excitation and analytical T1/T2 relaxation', () => {
        const spins = [{ id: 'fid', x: 0, T1: 1000, T2: 100, PD: 1.0, w: 0 }];
        const dtMs = 0.2;
        const sim = new BlochSimulator(spins, 200, dtMs, 'rotating', 'FID', { flipAngle: 90 });
        const res = sim.run();

        assert.equal(res.signals[0].Mxy, 0);
        assert.equal(res.signals[0].Mz, 1.0);

        const stepRfEnd = Math.round(2.0 / dtMs);
        const mxyPost = res.signals[stepRfEnd].Mxy;
        const mzPost = res.signals[stepRfEnd].Mz;
        assert.ok(mxyPost > 0.97, `Expected >97% Mxy, got ${mxyPost}`);
        assert.ok(mzPost < 0.02, `Expected <0.02 Mz, got ${mzPost}`);

        const step102 = Math.round(102.0 / dtMs);
        const expectedMxy = mxyPost * Math.exp(-1.0);
        const expectedMz = mzPost * Math.exp(-0.1) + (1.0 - Math.exp(-0.1));
        assert.ok(Math.abs(res.signals[step102].Mxy - expectedMxy) < 0.01);
        assert.ok(Math.abs(res.signals[step102].Mz - expectedMz) < 0.01);
    });

    it('forms a Gradient Echo (GRE) peak at TE and reports oversized TE without silent clamping', () => {
        const spins = [
            { id: 'g1', x: -1.0, T1: 1000, T2: 200, PD: 1.0, w: 0 },
            { id: 'g2', x: 1.0, T1: 1000, T2: 200, PD: 1.0, w: 0 }
        ];
        const dtMs = 0.2;
        const sim = new BlochSimulator(spins, 80, dtMs, 'rotating', 'GRE', { TE: 40, TR: 100, flipAngle: 90 });
        assert.equal(sim.validateSequenceTiming().valid, true);
        const res = sim.run();

        const mxyDephased = res.signals[Math.round(11.0 / dtMs)].Mxy;
        const mxyEcho = res.signals[Math.round(41.0 / dtMs)].Mxy; // rfCenter(1ms) + TE(40ms) = 41ms
        const mxyBefore = res.signals[Math.round(37.0 / dtMs)].Mxy;
        const mxyAfter = res.signals[Math.round(45.0 / dtMs)].Mxy;

        assert.ok(mxyDephased < 0.20);
        assert.ok(mxyEcho > mxyDephased);
        assert.ok(mxyEcho > mxyBefore && mxyEcho > mxyAfter);
        // Complex signal fields Mx, My, phase are returned by default
        assert.ok(Number.isFinite(res.signals[Math.round(41.0 / dtMs)].Mx));
        assert.ok(Number.isFinite(res.signals[Math.round(41.0 / dtMs)].My));
        assert.ok(Number.isFinite(res.signals[Math.round(41.0 / dtMs)].phase));

        // Oversized TE must be flagged by validateSequenceTiming() and NOT silently clamped
        const invalid = new BlochSimulator(spins, 60, 0.5, 'rotating', 'GRE', { TE: 500, TR: 60, flipAngle: 45 });
        const check = invalid.validateSequenceTiming();
        assert.equal(check.valid, false);
        assert.ok(check.errors.length > 0);
        const invalidRes = invalid.run();
        assert.ok(invalidRes.signals.every(s => Number.isFinite(s.Mxy) && Number.isFinite(s.Mz)));
    });

    it('refocuses off-resonance spins in Spin Echo (SE) at TE matching pure T2 decay', () => {
        const spins = [
            { id: 's1', x: 0, T1: 1000, T2: 200, PD: 1.0, w: -25.0 },
            { id: 's2', x: 0, T1: 1000, T2: 200, PD: 1.0, w: 25.0 }
        ];
        const dtMs = 0.2;
        const sim = new BlochSimulator(spins, 100, dtMs, 'rotating', 'SE', { TE: 60, TR: 150 });
        const res = sim.run();

        const mxyDephased = res.signals[Math.round(12.0 / dtMs)].Mxy;
        const mxyEcho = res.signals[Math.round(60.0 / dtMs)].Mxy;
        const expectedT2 = Math.exp(-58.0 / 200.0);

        assert.ok(mxyDephased < 0.25);
        assert.ok(Math.abs(mxyEcho - expectedT2) < 0.02);
    });

    it('rotates transverse magnetization continuously in lab frame', () => {
        const spins = [{ id: 'lab', x: 0, T1: 1000, T2: 500, PD: 1.0, w: 0 }];
        const sim = new BlochSimulator(spins, 500, 1.0, 'lab', 'FID', { flipAngle: 90 });
        const res = sim.run();
        // In lab frame (f0 = 2 Hz -> 500 ms period), Mx completes a full +/- oscillation
        const mxValues = res.spinHistory.slice(10).map(step => step[0][0]);
        const maxMx = Math.max(...mxValues);
        const minMx = Math.min(...mxValues);
        assert.ok(maxMx > 0.3 && minMx < -0.3, `Expected lab-frame precession in Mx, got [${minMx}, ${maxMx}]`);
    });

    it('handles zero-PD and empty spin arrays without NaN', () => {
        const zeroPd = new BlochSimulator([{ id: 'z', x: 0, T1: 500, T2: 50, PD: 0, w: 0 }], 10, 1.0, 'rotating', 'FID');
        const resZero = zeroPd.run();
        assert.ok(resZero.signals.every(s => s.Mxy === 0 && s.Mz === 0));

        const empty = new BlochSimulator([], 10, 1.0, 'rotating', 'FID');
        const resEmpty = empty.run();
        assert.ok(resEmpty.signals.every(s => s.Mxy === 0 && s.Mz === 0));
    });

    it('integrates with Pulseq sequences in PULSEQ scenario mode', () => {
        const seq = PulseqParser.parse(PulseqSequence.createSampleSE(60, 150));
        const spins = [
            { id: 'p1', x: 0, T1: 1000, T2: 200, PD: 1.0, w: -25.0 },
            { id: 'p2', x: 0, T1: 1000, T2: 200, PD: 1.0, w: 25.0 }
        ];
        const sim = new BlochSimulator(spins, 100, 0.2, 'rotating', 'PULSEQ', { pulseqSequence: seq });
        const res = sim.run();
        const mxyEcho = res.signals[Math.round(60.0 / 0.2)].Mxy;
        assert.ok(mxyEcho > 0.70, `Expected Pulseq SE echo > 0.70, got ${mxyEcho}`);
    });

    it('matches SoA TypedArray (f64/f32), no-history mode, and chunked parallel sums to machine precision', () => {
        const N = 64;
        const soaF64 = BlochSimulator.createSoAEnsemble(N, { precision: 'f64' });
        const soaF32 = BlochSimulator.createSoAEnsemble(N, { precision: 'f32' });
        const arrSpins = Array.from({ length: N }, (_, i) => ({
            id: `s_${i}`,
            x: soaF64.x[i],
            T1: soaF64.T1[i],
            T2: soaF64.T2[i],
            PD: soaF64.PD[i],
            w: soaF64.w[i]
        }));

        const opts = { TE: 40, TR: 100, flipAngle: 90 };
        const ref = new BlochSimulator(arrSpins, 80, 0.2, 'rotating', 'GRE', opts).run();
        const resSoa64 = new BlochSimulator(soaF64, 80, 0.2, 'rotating', 'GRE', { ...opts, recordHistory: false }).run();
        const resSoa32 = new BlochSimulator(soaF32, 80, 0.2, 'rotating', 'GRE', { ...opts, precision: 'f32', recordHistory: false }).run();

        assert.equal(resSoa64.spinHistory.length, 0);
        assert.equal(resSoa64.finalMagnetization.Mx.length, N);

        // Exact f64 parity & high-accuracy f32 parity across every time step
        for (let s = 0; s < ref.signals.length; s++) {
            assert.ok(Math.abs(ref.signals[s].Mxy - resSoa64.signals[s].Mxy) < 1e-12);
            assert.ok(Math.abs(ref.signals[s].Mz - resSoa64.signals[s].Mz) < 1e-12);
            assert.ok(Math.abs(ref.signals[s].Mxy - resSoa32.signals[s].Mxy) < 1e-4);
            assert.ok(Math.abs(ref.signals[s].Mz - resSoa32.signals[s].Mz) < 1e-4);
        }

        // Chunked execution (simulating worker_threads split) must sum identically to ref
        const c1 = new BlochSimulator(soaF64, 80, 0.2, 'rotating', 'GRE', { ...opts, startIdx: 0, endIdx: 32, recordHistory: false, returnRawSums: true }).run();
        const c2 = new BlochSimulator(soaF64, 80, 0.2, 'rotating', 'GRE', { ...opts, startIdx: 32, endIdx: N, recordHistory: false, returnRawSums: true }).run();
        const totalPD = c1.totalPD + c2.totalPD;
        for (let s = 0; s < ref.signals.length; s++) {
            const mx = c1.rawSums.sumMx[s] + c2.rawSums.sumMx[s];
            const my = c1.rawSums.sumMy[s] + c2.rawSums.sumMy[s];
            const mz = c1.rawSums.sumMz[s] + c2.rawSums.sumMz[s];
            const mxy = Math.hypot(mx, my) / totalPD;
            assert.ok(Math.abs(mxy - ref.signals[s].Mxy) < 1e-12);
            assert.ok(Math.abs((mz / totalPD) - ref.signals[s].Mz) < 1e-12);
        }
    });

    it('supports 3D spatial coordinates (x, y, z) and 3-axis gradients (Gx, Gy, Gz)', () => {
        const spins = [
            { id: 'p1', x: 0, y: -0.5, z: -0.5, T1: 1000, T2: 500, PD: 1.0, w: 0 },
            { id: 'p2', x: 0, y: 0.5, z: 0.5, T1: 1000, T2: 500, PD: 1.0, w: 0 }
        ];
        // Apply 90° excitation then Gy + Gz dephasing followed by refocusing
        const sim = new BlochSimulator(spins, 30, 0.5, 'rotating', 'FID', {
            rfDurationMs: 2.0,
            flipAngle: 90,
            customStateFn: (tEff) => {
                if (tEff < 0.002) return null; // keep 90° RF
                if (tEff < 0.012) return { Gx: 0, Gy: 2 * Math.PI * 25, Gz: 2 * Math.PI * 25 };
                if (tEff < 0.022) return { Gx: 0, Gy: -2 * Math.PI * 25, Gz: -2 * Math.PI * 25 };
                return { Gx: 0, Gy: 0, Gz: 0 };
            }
        });
        const res = sim.run();
        const midDephase = res.signals[Math.round(12.0 / 0.5)].Mxy;
        const rephased = res.signals[Math.round(22.0 / 0.5)].Mxy;
        assert.ok(midDephase < 0.25, `Expected 3D Gy/Gz dephasing < 0.25, got ${midDephase}`);
        assert.ok(rephased > 0.90, `Expected 3D Gy/Gz rephasing > 0.90, got ${rephased}`);
        assert.equal(res.sequenceGradY.length, res.signals.length);
        assert.equal(res.sequenceGradZ.length, res.signals.length);
    });

    it('supports arbitrary rfDurationMs, rfDeadTimeMs, SE flipAngle, and RF-center-to-ADC-center TE', () => {
        const spins = [
            { id: 'se1', x: 0, T1: 1000, T2: 200, PD: 1.0, w: -8 },
            { id: 'se2', x: 0, T1: 1000, T2: 200, PD: 1.0, w: 8 }
        ];
        // 4 ms excitation RF + 3 ms dead time => rfCenter = 3 + 2 = 5 ms => TE = 40 ms peaks at t = 45 ms
        const sim = new BlochSimulator(spins, 60, 0.2, 'rotating', 'SE', {
            rfDurationMs: 4.0,
            refocusDurationMs: 2.0,
            rfDeadTimeMs: 3.0,
            flipAngle: 60,
            refocusFlipAngle: 180,
            TE: 40,
            TR: 120
        });
        assert.equal(sim.validateSequenceTiming().valid, true);
        const res = sim.run();
        const peakAt45 = res.signals[Math.round(45.0 / 0.2)].Mxy;
        const before40 = res.signals[Math.round(40.0 / 0.2)].Mxy;
        const after50 = res.signals[Math.round(50.0 / 0.2)].Mxy;
        const expected = Math.sin((60 * Math.PI) / 180) * Math.exp(-40.0 / 200.0);
        assert.ok(peakAt45 > before40 && peakAt45 > after50, 'Echo peak must occur at rfCenter + TE = 45 ms');
        assert.ok(Math.abs(peakAt45 - expected) < 0.03, `Expected SE echo at 45 ms ~${expected.toFixed(3)}, got ${peakAt45.toFixed(3)}`);
    });

    it('modulates RF at omega0 in lab frame and achieves resonant nutation', () => {
        const spins = [{ id: 'labrf', x: 0, T1: 2000, T2: 1000, PD: 1.0, w: 0 }];
        const sim = new BlochSimulator(spins, 20, 0.1, 'lab', 'FID', {
            f0: 50.0, // 50 Hz lab carrier -> significant modulation over 4 ms RF
            rfDurationMs: 4.0,
            flipAngle: 90
        });
        const res = sim.run();
        const postRf = res.signals[Math.round(4.0 / 0.1)];
        assert.ok(postRf.Mxy > 0.95, `Expected resonant lab-frame excitation >0.95, got ${postRf.Mxy}`);
        assert.ok(Math.abs(postRf.Mz) < 0.08, `Expected near-zero Mz after 90° pulse, got ${postRf.Mz}`);
    });

    it('uses event-driven adaptive breakpoint stepping + midpoint Strang splitting accurately', () => {
        const seq = PulseqParser.parse(PulseqSequence.createSampleSinc(90, 100, { rfDurationMs: 3.0, rfDeadTimeUs: 1000 }));
        const spins = [{ id: 'ad1', x: 0, T1: 1000, T2: 200, PD: 1.0, w: 0 }];
        // Coarse output dt = 2.0 ms: without adaptive substepping this would alias a 3 ms sinc pulse
        const coarseAdaptive = new BlochSimulator(spins, 40, 2.0, 'rotating', 'PULSEQ', {
            pulseqSequence: seq,
            adaptive: true,
            rfSubStepMs: 0.05
        }).run();
        const fineRef = new BlochSimulator(spins, 40, 0.05, 'rotating', 'PULSEQ', {
            pulseqSequence: seq
        }).run();

        const t10Adaptive = coarseAdaptive.signals[Math.round(10.0 / 2.0)].Mxy;
        const t10Ref = fineRef.signals[Math.round(10.0 / 0.05)].Mxy;
        assert.ok(t10Adaptive > 0.90, `Adaptive Sinc flip should achieve >0.90, got ${t10Adaptive}`);
        assert.ok(Math.abs(t10Adaptive - t10Ref) < 0.015, `Adaptive coarse dt should match fine ref: ${t10Adaptive} vs ${t10Ref}`);
    });

    it('supports Phase 4 physics: b1Plus, multi-coil B1-, rfSpoiling, flow, and seeded diffusion', () => {
        // 1. b1Plus scaling: 0.5 * 90° = 45°
        const b1Spins = [{ id: 'b1', x: 0, T1: 5000, T2: 5000, PD: 1.0, w: 0, b1Plus: 0.5 }];
        const b1Res = new BlochSimulator(b1Spins, 5, 0.1, 'rotating', 'FID', { flipAngle: 90, rfDurationMs: 2.0 }).run();
        const mxyB1 = b1Res.signals[Math.round(2.0 / 0.1)].Mxy;
        assert.ok(Math.abs(mxyB1 - Math.SQRT1_2) < 0.02, `Expected sin(45°)=0.707, got ${mxyB1}`);

        // 2. Multi-coil receive sensitivities
        const coilSpins = [
            { id: 'c1', x: -0.5, T1: 1000, T2: 200, PD: 1.0, w: 0 },
            { id: 'c2', x: 0.5, T1: 1000, T2: 200, PD: 1.0, w: 0 }
        ];
        const coilSensitivities = [
            [{ re: 1.0, im: 0.0 }, { re: 0.0, im: 0.0 }],
            [{ re: 0.0, im: 0.0 }, { re: 0.0, im: 1.0 }] // 90° phase shift on coil 2
        ];
        const coilRes = new BlochSimulator(coilSpins, 5, 0.2, 'rotating', 'FID', {
            flipAngle: 90,
            coilSensitivities
        }).run();
        assert.equal(coilRes.coilSignals.length, 2);
        const step3 = Math.round(3.0 / 0.2);
        assert.ok(coilRes.coilSignals[0][step3].Mxy > 0.45);
        assert.ok(Math.abs(coilRes.coilSignals[0][step3].phase - coilRes.coilSignals[1][step3].phase) > 1.0);

        // 3. RF spoiling changes phase across TRs
        const spoilSim = new BlochSimulator([{ id: 'sp', x: 0, T1: 500, T2: 50, PD: 1.0, w: 0 }], 65, 0.5, 'rotating', 'GRE', {
            TE: 10, TR: 50, flipAngle: 30, rfSpoiling: true, rfSpoilIncrementDeg: 117
        });
        const sTr0 = spoilSim.getSequenceState(0.001);
        const sTr1 = spoilSim.getSequenceState(0.051);
        assert.notEqual(sTr0.omegaY, sTr1.omegaY);

        // 4. Flow (vx) & seeded diffusion (D) attenuate echo under bipolar gradient
        const staticSpin = [{ id: 'st', x: 0, T1: 5000, T2: 5000, PD: 1.0, w: 0, vx: 0, D: 0 }];
        const movingSpin = [{ id: 'mv', x: 0, T1: 5000, T2: 5000, PD: 1.0, w: 0, vx: 10.0, D: 0 }];
        const diffEnsemble = Array.from({ length: 64 }, (_, i) => ({
            id: `d${i}`, x: 0, T1: 5000, T2: 5000, PD: 1.0, w: 0, D: 0.05
        }));
        const greOpts = { TE: 40, TR: 100, flipAngle: 90, gradAmpHzPerM: 30 };
        const resStatic = new BlochSimulator(staticSpin, 45, 0.5, 'rotating', 'GRE', greOpts).run();
        const resMoving = new BlochSimulator(movingSpin, 45, 0.5, 'rotating', 'GRE', greOpts).run();
        const resDiff1 = new BlochSimulator(diffEnsemble, 45, 0.5, 'rotating', 'GRE', { ...greOpts, diffusionSeed: 42 }).run();
        const resDiff2 = new BlochSimulator(diffEnsemble, 45, 0.5, 'rotating', 'GRE', { ...greOpts, diffusionSeed: 42 }).run();

        const idx41 = Math.round(41.0 / 0.5);
        assert.notEqual(resMoving.signals[idx41].phase, resStatic.signals[idx41].phase);
        assert.ok(resDiff1.signals[idx41].Mxy < resStatic.signals[idx41].Mxy);
        assert.equal(resDiff1.signals[idx41].Mxy, resDiff2.signals[idx41].Mxy);
    });

    it('balances GRE trapezoidal ramp area so echo peaks at rfCenter + TE even with non-zero ramps', () => {
        const spins = [
            { id: 'r1', x: -1.0, T1: 5000, T2: 5000, PD: 1.0, w: 0 },
            { id: 'r2', x: 1.0, T1: 5000, T2: 5000, PD: 1.0, w: 0 }
        ];
        const sim = new BlochSimulator(spins, 60, 0.2, 'rotating', 'GRE', {
            TE: 40, TR: 100, flipAngle: 90, rfDurationMs: 2.0, rampTimeMs: 2.0, gradAmpHzPerM: 60
        });
        const res = sim.run();
        const peakAt41 = res.signals[Math.round(41.0 / 0.2)].Mxy;
        assert.ok(peakAt41 > 0.98, `Expected balanced-ramp GRE echo > 0.98 at rfCenter+TE (41 ms), got ${peakAt41}`);
    });

    it('sub-steps arbitrary curved Pulseq [GRADIENTS] accurately under coarse adaptive dt', () => {
        // Sinusoidal bipolar gradient shape over 20 ms (100 samples @ 200 us) with zero net area
        const N = 100;
        const sineSamples = Array.from({ length: N }, (_, i) => Math.sin((2 * Math.PI * (i + 0.5)) / N));
        const seqText = `[VERSION]
major 1
minor 4
revision 0
[DEFINITIONS]
BlockDurationRaster 1e-05
RadiofrequencyRasterTime 1e-05
GradientRasterTime 0.0002
[BLOCKS]
1 200 1 0 0 0 0 0
2 2000 0 1 0 0 0 0
[RF]
1 125 1 2 0 0 0 0
[GRADIENTS]
1 80 3 0
[SHAPES]
shape_id 1
num_samples 2
1
1
shape_id 2
num_samples 2
0
0
shape_id 3
num_samples ${N}
${sineSamples.map(v => v.toFixed(6)).join('\n')}
`;
        const seq = PulseqParser.parse(seqText);
        const spins = [
            { id: 'g1', x: -0.9, T1: 5000, T2: 5000, PD: 1.0, w: 0 },
            { id: 'g2', x: 0.9, T1: 5000, T2: 5000, PD: 1.0, w: 0 }
        ];
        // Coarse output dt = 4.0 ms: without gradient sub-stepping, sinusoidal gradient would alias badly
        const coarseAdaptive = new BlochSimulator(spins, 28, 4.0, 'rotating', 'PULSEQ', {
            pulseqSequence: seq, adaptive: true, rfSubStepMs: 0.05
        }).run();
        const t24 = coarseAdaptive.signals[Math.round(24.0 / 4.0)].Mxy;
        assert.ok(t24 > 0.97, `Expected bipolar sine gradient to rephase cleanly > 0.97 at t=24ms, got ${t24}`);
    });
});
