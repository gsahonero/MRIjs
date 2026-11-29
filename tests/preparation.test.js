const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const BlochSimulator = require('../bloch.js');
const MRIPreparation = require('../preparation.js');
const { MRIAcquisition } = require('../acquisition.js');

describe('MRIPreparation (Preparation Sequences Module)', () => {
    it('returns thermal equilibrium (0, 0, PD) for type "none"', () => {
        const spins = [
            { id: 's1', x: 0, T1: 800, T2: 80, PD: 1.0, w: 0 },
            { id: 's2', x: 0.5, T1: 1200, T2: 100, PD: 0.6, w: 5 }
        ];
        const res = MRIPreparation.prepare(spins, { type: 'none' });
        assert.equal(res.prepType, 'none');
        assert.equal(res.prepDurationMs, 0);
        assert.equal(res.initialMagnetization.Mx[0], 0);
        assert.equal(res.initialMagnetization.Mz[0], 1.0);
        assert.equal(res.initialMagnetization.Mz[1], 0.6);
    });

    it('drives spoiled GRE to Ernst steady state so subsequent TR echoes are constant', () => {
        const T1 = 800;
        const T2 = 25;
        const TR = 50;
        const TE = 15;
        const flipAngle = 45;
        const flipRad = (flipAngle * Math.PI) / 180;
        const E1 = Math.exp(-TR / T1);
        const ernstMz = (1 - E1) / (1 - E1 * Math.cos(flipRad));

        const spins = [{ id: 'g1', x: 0, T1, T2, PD: 1.0, w: 0 }];

        // Unprepared GRE: first TR has Mz=1.0 -> echo1 >> echo3
        const unprepRes = new BlochSimulator(spins, 150, 0.5, 'rotating', 'GRE', {
            TE, TR, flipAngle, rfSpoiling: true
        }).run();
        const echo1Unprep = unprepRes.signals[Math.round(16 / 0.5)].Mxy;
        const echo3Unprep = unprepRes.signals[Math.round(116 / 0.5)].Mxy;
        assert.ok(echo1Unprep > echo3Unprep * 1.15, `Unprepared GRE should show transient decay: ${echo1Unprep} vs ${echo3Unprep}`);

        // Prepared GRE: steady_state dummy TRs -> Mz matches Ernst steady state and echoes are constant
        const prepRes = MRIPreparation.prepare(spins, {
            type: 'steady_state',
            numDummyTRs: 80,
            rfSpoiling: true,
            dtMs: 0.5
        }, {
            scenario: 'GRE',
            TE,
            TR,
            flipAngle
        });

        assert.ok(
            Math.abs(prepRes.initialMagnetization.Mz[0] - ernstMz) < 0.05,
            `Expected prepared Mz (${prepRes.initialMagnetization.Mz[0].toFixed(4)}) near Ernst steady state (${ernstMz.toFixed(4)})`
        );

        const simSteady = new BlochSimulator(spins, 150, 0.5, 'rotating', 'GRE', {
            TE,
            TR,
            flipAngle,
            rfSpoiling: true,
            rfSpoilTrOffset: prepRes.rfSpoilTrOffset,
            initialMagnetization: prepRes.initialMagnetization
        }).run();

        const echo1Steady = simSteady.signals[Math.round(16 / 0.5)].Mxy;
        const echo2Steady = simSteady.signals[Math.round(66 / 0.5)].Mxy;
        const echo3Steady = simSteady.signals[Math.round(116 / 0.5)].Mxy;
        assert.ok(Math.abs(echo1Steady - echo2Steady) < 0.02, `Steady echoes should match: ${echo1Steady} vs ${echo2Steady}`);
        assert.ok(Math.abs(echo2Steady - echo3Steady) < 0.02, `Steady echoes should match: ${echo2Steady} vs ${echo3Steady}`);
    });

    it('supports autoConverge in steady_state preparation', () => {
        const spins = BlochSimulator.createSoAEnsemble(8);
        for (let i = 0; i < spins.count; i++) spins.T2[i] = 20;
        const res = MRIPreparation.prepare(spins, {
            type: 'steady_state',
            autoConverge: true,
            convergeTol: 5e-3,
            maxDummyTRs: 150,
            rfSpoiling: true,
            dtMs: 1.0
        }, { scenario: 'GRE', TE: 15, TR: 50, flipAngle: 20 });

        assert.equal(res.converged, true);
        assert.ok(res.numDummyTRs >= 3 && res.numDummyTRs <= 150);
        assert.ok(res.finalDelta <= 5e-3);
    });

    it('executes alpha_half and linear_ramp catalyzation cleanly', () => {
        const spins = [{ id: 'b1', x: 0, T1: 1000, T2: 200, PD: 1.0, w: 0 }];
        const alphaHalf = MRIPreparation.prepare(spins, {
            type: 'alpha_half',
            numDummyTRs: 5,
            rfSpoiling: false,
            dtMs: 0.5
        }, { scenario: 'GRE', TE: 10, TR: 20, flipAngle: 60 });

        assert.equal(alphaHalf.prepType, 'alpha_half');
        assert.ok(alphaHalf.prepDurationMs > 100);
        assert.ok(Number.isFinite(alphaHalf.initialMagnetization.Mz[0]));

        const ramp = MRIPreparation.prepare(spins, {
            type: 'linear_ramp',
            numDummyTRs: 10,
            rfSpoiling: true,
            dtMs: 0.5
        }, { scenario: 'GRE', TE: 10, TR: 30, flipAngle: 30 });

        assert.equal(ramp.prepType, 'linear_ramp');
        assert.equal(ramp.numDummyTRs, 10);
        assert.ok(ramp.initialMagnetization.Mz[0] > 0 && ramp.initialMagnetization.Mz[0] < 1.0);
    });

    it('models Inversion Recovery (180° - TI) including T1 nulling at TI = T1 * ln(2)', () => {
        const T1 = 800;
        const tiNull = T1 * Math.log(2); // ~554.5 ms
        const spins = [{ id: 'ir1', x: 0, T1, T2: 100, PD: 1.0, w: 0 }];

        const nullRes = MRIPreparation.prepare(spins, {
            type: 'inversion_recovery',
            tiMs: tiNull,
            rfDurationMs: 2.0,
            dtMs: 0.5
        });
        assert.ok(Math.abs(nullRes.initialMagnetization.Mz[0]) < 0.02, `Expected Mz ~ 0 at TI=T1*ln(2), got ${nullRes.initialMagnetization.Mz[0]}`);

        const tiShort = 200;
        const shortRes = MRIPreparation.prepare(spins, {
            type: 'inversion_recovery',
            tiMs: tiShort,
            rfDurationMs: 2.0,
            dtMs: 0.5
        });
        const expectedMz = 1 - 2 * Math.exp(-tiShort / T1);
        assert.ok(Math.abs(shortRes.initialMagnetization.Mz[0] - expectedMz) < 0.02);
    });

    it('models Saturation Recovery (90° - TS) with crushed transverse magnetization', () => {
        const T1 = 600;
        const tsMs = 300;
        const spins = [{ id: 'sr1', x: 0.5, T1, T2: 100, PD: 1.0, w: 0 }];

        const res = MRIPreparation.prepare(spins, {
            type: 'saturation_recovery',
            tsMs,
            rfDurationMs: 2.0,
            dtMs: 0.5
        });
        const expectedMz = 1 - Math.exp(-tsMs / T1);
        assert.ok(Math.abs(res.initialMagnetization.Mz[0] - expectedMz) < 0.02);
    });

    it('models T2-Preparation (90-180-180--90) imparting T2 weighting even with off-resonance', () => {
        const T2 = 80;
        const tau = 60;
        const spins = [
            { id: 't2a', x: 0, T1: 5000, T2, PD: 1.0, w: 0 },
            { id: 't2b', x: 0, T1: 5000, T2, PD: 1.0, w: 25 } // off-resonant spin refocused by 180y pulses
        ];
        const res = MRIPreparation.prepare(spins, {
            type: 't2_prep',
            t2PrepDurationMs: tau,
            rfDurationMs: 1.0,
            dtMs: 0.25
        });
        const expected = Math.exp(-tau / T2);
        assert.ok(Math.abs(res.initialMagnetization.Mz[0] - expected) < 0.03, `Expected ~${expected.toFixed(3)}, got ${res.initialMagnetization.Mz[0].toFixed(3)}`);
        assert.ok(Math.abs(res.initialMagnetization.Mz[1] - expected) < 0.05, `Expected off-res ~${expected.toFixed(3)}, got ${res.initialMagnetization.Mz[1].toFixed(3)}`);
    });

    it('integrates directly with BlochSimulator params.preparation and MRIAcquisition.acquire2DBloch', () => {
        const spins = [{ id: 'p1', x: 0, T1: 800, T2: 80, PD: 1.0, w: 0 }];
        const sim = new BlochSimulator(spins, 100, 0.5, 'rotating', 'GRE', {
            TE: 15,
            TR: 50,
            flipAngle: 25,
            rfSpoiling: true,
            preparation: { type: 'steady_state', numDummyTRs: 40, rfSpoiling: true, dtMs: 0.5 }
        });
        const res = sim.run();
        assert.ok(res.preparation);
        assert.equal(res.preparation.prepType, 'steady_state');
        assert.equal(res.preparation.numDummyTRs, 40);

        const acq = new MRIAcquisition();
        const phantom = [
            { id: 'a', x: -0.3, y: 0, T1: 800, T2: 80, PD: 1.0, w: 0 },
            { id: 'b', x: 0.3, y: 0.2, T1: 1200, T2: 100, PD: 0.8, w: 0 }
        ];
        const kspace = acq.acquire2DBloch(phantom, {
            matrixSize: 16,
            scenario: 'GRE',
            TE: 15,
            TR: 50,
            flipAngle: 20,
            preparation: { type: 'steady_state', numDummyTRs: 15, rfSpoiling: true }
        });
        assert.equal(kspace.matrixSize, 16);
        assert.equal(kspace.meta.engine, 'bloch-2d');
    });

    it('records preparation waveform & signal timeline when recordTimeline is true', () => {
        const spins = [{ id: 'tl1', x: 0, T1: 800, T2: 80, PD: 1.0, w: 0 }];
        const types = [
            { type: 'steady_state', numDummyTRs: 4 },
            { type: 'alpha_half', numDummyTRs: 2 },
            { type: 'linear_ramp', numDummyTRs: 4 },
            { type: 'inversion_recovery', tiMs: 100 },
            { type: 'saturation_recovery', tsMs: 80 },
            { type: 't2_prep', t2PrepDurationMs: 40 }
        ];
        for (const cfg of types) {
            const res = MRIPreparation.prepare(spins, { ...cfg, recordTimeline: true, dtMs: 0.5 }, {
                scenario: 'GRE', TE: 15, TR: 50, flipAngle: 20
            });
            assert.ok(res.timeline, `Missing timeline for ${cfg.type}`);
            assert.ok(res.timeline.timeSteps.length > 5, `Empty timeline for ${cfg.type}`);
            assert.equal(res.timeline.sequenceRF.length, res.timeline.timeSteps.length);
            assert.equal(res.timeline.sequenceGradX.length, res.timeline.timeSteps.length);
            assert.ok(res.timeline.sequenceRF.some(v => v > 0), `Expected RF pulse in timeline for ${cfg.type}`);
            assert.ok(res.timeline.sequenceADC.every(v => v === 0), `Expected non-acquired ADC=0 in prep for ${cfg.type}`);
        }
    });
});
