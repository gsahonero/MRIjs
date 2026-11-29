/**
 * MRI Magnetization & Steady-State Preparation Sequences Module
 *
 * Provides physics-accurate preparation sequences executed via BlochSimulator
 * to establish dynamic steady states (e.g., for GRE / bSSFP) or impart
 * magnetization-prepared contrast (IR, SR, T2-prep) prior to readout.
 *
 * Output `initialMagnetization: { Mx, My, Mz }` plugs directly into
 * `BlochSimulator` and `BlochSimulatorGPU` via `params.initialMagnetization`.
 */
(function (root) {
    'use strict';

    const BlochMod = (typeof module !== 'undefined' && module.exports)
        ? require('./bloch.js')
        : root.BlochSimulator;

    const PREP_TYPES = Object.freeze({
        NONE: 'none',
        STEADY_STATE: 'steady_state',
        ALPHA_HALF: 'alpha_half',
        LINEAR_RAMP: 'linear_ramp',
        INVERSION_RECOVERY: 'inversion_recovery',
        SATURATION_RECOVERY: 'saturation_recovery',
        T2_PREP: 't2_prep'
    });

    const PREP_METADATA = Object.freeze({
        none: {
            id: 'none',
            label: 'None (Thermal Equilibrium M₀)',
            category: 'none',
            description: 'Starts directly from thermal equilibrium (Mx=0, My=0, Mz=PD).'
        },
        steady_state: {
            id: 'steady_state',
            label: 'Steady-State Dummy TRs (GRE / SPGR)',
            category: 'steady_state',
            description: 'Executes dummy TRs before acquisition so GRE reaches dynamic steady state.'
        },
        alpha_half: {
            id: 'alpha_half',
            label: 'α/2 – TR/2 Catalyzation (bSSFP)',
            category: 'steady_state',
            description: 'Applies an α/2 preparation pulse followed by TR/2 delay (and optional dummy TRs).'
        },
        linear_ramp: {
            id: 'linear_ramp',
            label: 'Linear Flip-Angle Ramp',
            category: 'steady_state',
            description: 'Ramps dummy flip angles linearly from α/N to α to suppress transient oscillations.'
        },
        inversion_recovery: {
            id: 'inversion_recovery',
            label: 'Inversion Recovery (180° – TI)',
            category: 'contrast',
            description: '180° inversion pulse followed by inversion time TI and optional crusher.'
        },
        saturation_recovery: {
            id: 'saturation_recovery',
            label: 'Saturation Recovery (90° – TS)',
            category: 'contrast',
            description: '90° saturation pulse + crusher gradient followed by recovery time TS.'
        },
        t2_prep: {
            id: 't2_prep',
            label: 'T₂-Preparation (90°–180°–180°–-90°)',
            category: 'contrast',
            description: 'Carr-Purcell T₂-prep train imparting exp(-τ/T₂) weighting onto Mz.'
        }
    });

    /**
     * Extracts spin count and creates initial thermal-equilibrium magnetization buffers.
     */
    function createEquilibriumMagnetization(isochromats, precision = 'f64') {
        const ArrayType = precision === 'f32' ? Float32Array : Float64Array;
        const isSoA = Boolean(isochromats && !Array.isArray(isochromats) && typeof isochromats.count === 'number');
        const N = isSoA ? isochromats.count : (isochromats ? isochromats.length : 0);
        const Mx = new ArrayType(N);
        const My = new ArrayType(N);
        const Mz = new ArrayType(N);

        for (let i = 0; i < N; i++) {
            Mz[i] = isSoA ? isochromats.PD[i] : Number(isochromats[i].PD !== undefined ? isochromats[i].PD : 1.0);
        }
        return { Mx, My, Mz, count: N };
    }

    /**
     * Computes max absolute delta in Mz and |Mxy| between two magnetization states
     * (phase-invariant so RF-spoiled steady states converge cleanly).
     */
    function maxMagnetizationDelta(prev, next) {
        const N = next.Mz.length;
        let maxDiff = 0.0;
        for (let i = 0; i < N; i++) {
            const dz = Math.abs(next.Mz[i] - prev.Mz[i]);
            const dxy = Math.abs(Math.hypot(next.Mx[i], next.My[i]) - Math.hypot(prev.Mx[i], prev.My[i]));
            const d = Math.max(dz, dxy);
            if (d > maxDiff) maxDiff = d;
        }
        return maxDiff;
    }

    /**
     * Extracts a compact waveform + signal timeline from a BlochSimulator run
     * (zeroing ADC flags since preparation is non-acquired).
     */
    function extractTimeline(simRes, offsetMs = 0) {
        const len = simRes.timeSteps.length;
        const timeSteps = new Array(len);
        const signals = new Array(len);
        const sequenceRF = new Array(len);
        const sequenceGradX = new Array(len);
        const sequenceGradY = new Array(len);
        const sequenceGradZ = new Array(len);
        const sequenceADC = new Array(len).fill(0);

        for (let i = 0; i < len; i++) {
            const t = simRes.timeSteps[i] + offsetMs;
            const s = simRes.signals[i];
            timeSteps[i] = t;
            signals[i] = { ...s, t };
            sequenceRF[i] = simRes.sequenceRF[i];
            sequenceGradX[i] = simRes.sequenceGradX[i];
            sequenceGradY[i] = simRes.sequenceGradY[i];
            sequenceGradZ[i] = simRes.sequenceGradZ[i];
        }
        return { timeSteps, signals, sequenceRF, sequenceGradX, sequenceGradY, sequenceGradZ, sequenceADC };
    }

    function appendTimeline(acc, part, offsetMs) {
        const len = part.timeSteps.length;
        // Skip duplicate boundary sample at offsetMs if acc already has samples
        const startIdx = (acc.timeSteps.length > 0 && len > 0) ? 1 : 0;
        for (let i = startIdx; i < len; i++) {
            const t = part.timeSteps[i] + offsetMs;
            acc.timeSteps.push(t);
            acc.signals.push({ ...part.signals[i], t });
            acc.sequenceRF.push(part.sequenceRF[i]);
            acc.sequenceGradX.push(part.sequenceGradX[i]);
            acc.sequenceGradY.push(part.sequenceGradY[i]);
            acc.sequenceGradZ.push(part.sequenceGradZ[i]);
            acc.sequenceADC.push(0);
        }
    }

    function createEmptyTimeline() {
        return {
            timeSteps: [],
            signals: [],
            sequenceRF: [],
            sequenceGradX: [],
            sequenceGradY: [],
            sequenceGradZ: [],
            sequenceADC: []
        };
    }

    class MRIPreparation {
        /**
         * @param {Object} config
         * @param {string} [config.type='steady_state'] - One of PREP_TYPES
         * @param {number} [config.numDummyTRs=30] - Number of dummy TRs for steady_state / linear_ramp
         * @param {boolean} [config.autoConverge=false] - Stop dummy TRs early when max delta < convergeTol
         * @param {number} [config.convergeTol=1e-4] - Convergence tolerance for autoConverge
         * @param {number} [config.maxDummyTRs=200] - Safety cap when autoConverge is true
         * @param {boolean} [config.rfSpoiling=true] - Quadratic RF spoiling during steady-state dummy TRs
         * @param {number} [config.rfSpoilIncrementDeg=117.0] - RF spoiling phase increment in degrees
         * @param {number} [config.crusherHzPerM=0] - Optional crusher gradient at end of each dummy TR / prep
         * @param {number} [config.crusherDurationMs=4.0] - Crusher duration in ms
         * @param {number} [config.tiMs=500] - Inversion time TI (ms) for inversion_recovery
         * @param {number} [config.inversionFlipAngle=180] - Inversion pulse flip angle (deg)
         * @param {number} [config.tsMs=300] - Saturation recovery time TS (ms) for saturation_recovery
         * @param {number} [config.saturationFlipAngle=90] - Saturation pulse flip angle (deg)
         * @param {number} [config.t2PrepDurationMs=60] - Total T2-prep echo train duration (ms)
         * @param {number} [config.rfDurationMs=2.0] - RF pulse duration (ms)
         * @param {number} [config.dtMs=0.5] - Integration step size (ms)
         * @param {string} [config.precision='f64'] - 'f64' or 'f32'
         * @param {boolean} [config.recordHistory=false] - Record prep timeSteps/signals
         */
        constructor(config = {}) {
            this.config = {
                type: PREP_TYPES.STEADY_STATE,
                numDummyTRs: 30,
                autoConverge: false,
                convergeTol: 1e-4,
                maxDummyTRs: 200,
                rfSpoiling: true,
                rfSpoilIncrementDeg: 117.0,
                crusherHzPerM: 0.0,
                crusherDurationMs: 4.0,
                tiMs: 500.0,
                inversionFlipAngle: 180.0,
                tsMs: 300.0,
                saturationFlipAngle: 90.0,
                t2PrepDurationMs: 60.0,
                rfDurationMs: 2.0,
                dtMs: 0.5,
                precision: 'f64',
                recordHistory: false,
                recordTimeline: false,
                ...config
            };
        }

        static get TYPES() {
            return PREP_TYPES;
        }

        static get METADATA() {
            return PREP_METADATA;
        }

        /**
         * Convenience static entry point.
         */
        static prepare(isochromats, prepConfig = {}, seqConfig = {}) {
            return new MRIPreparation(prepConfig).prepare(isochromats, seqConfig);
        }

        /**
         * Runs the configured preparation sequence on `isochromats` and returns
         * `{ initialMagnetization: { Mx, My, Mz }, prepDurationMs, numDummyTRs, converged, finalDelta, prepType, rfSpoilTrOffset }`.
         *
         * @param {Array|Object} isochromats - Array of spin objects or SoA ensemble
         * @param {Object} [seqConfig] - Main sequence parameters ({ scenario, flipAngle, TE, TR, frameType, gradAmpHzPerM, rfDurationMs, rampTimeMs, ... })
         */
        prepare(isochromats, seqConfig = {}) {
            if (!BlochMod) {
                throw new Error('MRIPreparation requires BlochSimulator to be loaded.');
            }

            const cfg = this.config;
            const prepType = cfg.type || PREP_TYPES.NONE;
            const precision = cfg.precision || seqConfig.precision || 'f64';
            const frameType = seqConfig.frameType || 'rotating';
            const scenario = seqConfig.scenario || 'GRE';
            const TR = Number(seqConfig.TR !== undefined ? seqConfig.TR : 50);
            const TE = Number(seqConfig.TE !== undefined ? seqConfig.TE : 15);
            const flipAngle = Number(seqConfig.flipAngle !== undefined ? seqConfig.flipAngle : 15);
            const rfDurationMs = Number(cfg.rfDurationMs !== undefined ? cfg.rfDurationMs : (seqConfig.rfDurationMs || 2.0));
            const dtMs = Number(cfg.dtMs || 0.5);

            const eqMag = createEquilibriumMagnetization(isochromats, precision);
            if (eqMag.count === 0 || prepType === PREP_TYPES.NONE) {
                return {
                    initialMagnetization: eqMag,
                    prepDurationMs: 0,
                    numDummyTRs: 0,
                    converged: true,
                    finalDelta: 0,
                    prepType: PREP_TYPES.NONE,
                    rfSpoilTrOffset: 0
                };
            }

            if (prepType === PREP_TYPES.STEADY_STATE) {
                return this._runSteadyStateDummyTRs(isochromats, eqMag, {
                    scenario,
                    frameType,
                    TR,
                    TE,
                    flipAngle,
                    rfDurationMs,
                    dtMs,
                    precision,
                    gradAmpHzPerM: seqConfig.gradAmpHzPerM,
                    rampTimeMs: seqConfig.rampTimeMs,
                    pulseqSequence: seqConfig.pulseqSequence,
                    gradScale: seqConfig.gradScale
                });
            }

            if (prepType === PREP_TYPES.ALPHA_HALF) {
                return this._runAlphaHalfPrep(isochromats, eqMag, {
                    scenario,
                    frameType,
                    TR,
                    TE,
                    flipAngle,
                    rfDurationMs,
                    dtMs,
                    precision,
                    gradAmpHzPerM: seqConfig.gradAmpHzPerM,
                    rampTimeMs: seqConfig.rampTimeMs
                });
            }

            if (prepType === PREP_TYPES.LINEAR_RAMP) {
                return this._runLinearRampPrep(isochromats, eqMag, {
                    scenario,
                    frameType,
                    TR,
                    TE,
                    flipAngle,
                    rfDurationMs,
                    dtMs,
                    precision,
                    gradAmpHzPerM: seqConfig.gradAmpHzPerM,
                    rampTimeMs: seqConfig.rampTimeMs
                });
            }

            if (prepType === PREP_TYPES.INVERSION_RECOVERY) {
                return this._runInversionOrSaturation(isochromats, eqMag, {
                    prepType: PREP_TYPES.INVERSION_RECOVERY,
                    flipAngle: Number(cfg.inversionFlipAngle !== undefined ? cfg.inversionFlipAngle : 180.0),
                    delayMs: Math.max(0, Number(cfg.tiMs !== undefined ? cfg.tiMs : 500.0)),
                    crusherHzPerM: Number(cfg.crusherHzPerM || 0),
                    rfDurationMs,
                    dtMs,
                    frameType,
                    precision
                });
            }

            if (prepType === PREP_TYPES.SATURATION_RECOVERY) {
                return this._runInversionOrSaturation(isochromats, eqMag, {
                    prepType: PREP_TYPES.SATURATION_RECOVERY,
                    flipAngle: Number(cfg.saturationFlipAngle !== undefined ? cfg.saturationFlipAngle : 90.0),
                    delayMs: Math.max(0, Number(cfg.tsMs !== undefined ? cfg.tsMs : 300.0)),
                    crusherHzPerM: Number(cfg.crusherHzPerM !== undefined && cfg.crusherHzPerM !== 0 ? cfg.crusherHzPerM : 80.0),
                    rfDurationMs,
                    dtMs,
                    frameType,
                    precision
                });
            }

            if (prepType === PREP_TYPES.T2_PREP) {
                return this._runT2Prep(isochromats, eqMag, {
                    totalDurationMs: Math.max(4.0 * rfDurationMs + 2.0, Number(cfg.t2PrepDurationMs || 60.0)),
                    crusherHzPerM: Number(cfg.crusherHzPerM !== undefined && cfg.crusherHzPerM !== 0 ? cfg.crusherHzPerM : 80.0),
                    rfDurationMs,
                    dtMs,
                    frameType,
                    precision
                });
            }

            throw new Error(`Unknown preparation type: "${prepType}"`);
        }

        _runSteadyStateDummyTRs(isochromats, initMag, seq) {
            const cfg = this.config;
            const numFixed = Math.max(1, Math.round(Number(cfg.numDummyTRs || 30)));
            const maxTRs = cfg.autoConverge ? Math.max(numFixed, Math.round(Number(cfg.maxDummyTRs || 200))) : numFixed;
            const tol = Number(cfg.convergeTol || 1e-4);
            const runScenario = seq.scenario === 'PULSEQ' ? 'PULSEQ' : (seq.scenario || 'GRE');
            const effectiveTR = (runScenario === 'PULSEQ' && seq.pulseqSequence && seq.pulseqSequence.totalDuration > 0)
                ? seq.pulseqSequence.totalDuration * 1000.0
                : Math.max(seq.TR, 1.0);

            let currentMag = initMag;
            let trCount = 0;
            let delta = Infinity;
            let converged = false;

            const baseParams = {
                flipAngle: seq.flipAngle,
                TE: seq.TE,
                TR: effectiveTR,
                rfDurationMs: seq.rfDurationMs,
                rampTimeMs: seq.rampTimeMs || 0.0,
                gradAmpHzPerM: seq.gradAmpHzPerM,
                gradScale: seq.gradScale !== undefined ? seq.gradScale : 1.0,
                pulseqSequence: seq.pulseqSequence || null,
                rfSpoiling: Boolean(cfg.rfSpoiling),
                rfSpoilIncrementDeg: Number(cfg.rfSpoilIncrementDeg || 117.0),
                crusherHzPerM: Number(cfg.crusherHzPerM || 0.0),
                crusherDurationMs: Number(cfg.crusherDurationMs || 4.0),
                precision: seq.precision,
                recordHistory: false,
                returnFinalMagnetization: true,
                adaptive: runScenario === 'PULSEQ'
            };

            const wantTimeline = Boolean(cfg.recordTimeline);
            let timeline = wantTimeline ? createEmptyTimeline() : null;

            if (!cfg.autoConverge) {
                const totalDurMs = numFixed * effectiveTR;
                const sim = new BlochMod(
                    isochromats,
                    totalDurMs,
                    seq.dtMs,
                    seq.frameType,
                    runScenario,
                    { ...baseParams, initialMagnetization: currentMag }
                );
                const res = sim.run();
                if (wantTimeline) timeline = extractTimeline(res, 0);
                currentMag = res.finalMagnetization;
                trCount = numFixed;

                // Measure single-TR delta at the end to report convergence status
                const checkSim = new BlochMod(
                    isochromats,
                    effectiveTR,
                    seq.dtMs,
                    seq.frameType,
                    runScenario,
                    { ...baseParams, initialMagnetization: currentMag, rfSpoilTrOffset: trCount }
                );
                const checkRes = checkSim.run();
                delta = maxMagnetizationDelta(currentMag, checkRes.finalMagnetization);
                converged = delta <= tol;
            } else {
                for (let k = 0; k < maxTRs; k++) {
                    const sim = new BlochMod(
                        isochromats,
                        effectiveTR,
                        seq.dtMs,
                        seq.frameType,
                        runScenario,
                        { ...baseParams, initialMagnetization: currentMag, rfSpoilTrOffset: k }
                    );
                    const res = sim.run();
                    if (wantTimeline) appendTimeline(timeline, res, k * effectiveTR);
                    delta = maxMagnetizationDelta(currentMag, res.finalMagnetization);
                    currentMag = res.finalMagnetization;
                    trCount = k + 1;
                    if (delta <= tol && k >= 2) {
                        converged = true;
                        break;
                    }
                }
            }

            const out = {
                initialMagnetization: currentMag,
                prepDurationMs: trCount * effectiveTR,
                numDummyTRs: trCount,
                converged,
                finalDelta: delta,
                prepType: PREP_TYPES.STEADY_STATE,
                rfSpoilTrOffset: cfg.rfSpoiling ? trCount : 0
            };
            if (wantTimeline) out.timeline = timeline;
            return out;
        }

        _runAlphaHalfPrep(isochromats, initMag, seq) {
            const cfg = this.config;
            const rfDurS = seq.rfDurationMs * 0.001;
            const halfTrS = 0.5 * (seq.TR * 0.001);
            const totalS = Math.max(rfDurS, halfTrS);
            const halfAlphaRad = 0.5 * (seq.flipAngle * Math.PI) / 180.0;
            const omegaAlphaHalf = halfAlphaRad / rfDurS;

            const sim = new BlochMod(
                isochromats,
                totalS * 1000.0,
                seq.dtMs,
                seq.frameType,
                'FID',
                {
                    precision: seq.precision,
                    recordHistory: false,
                    returnFinalMagnetization: true,
                    initialMagnetization: initMag,
                    adaptive: true,
                    rfSubStepMs: Math.max(0.05, seq.rfDurationMs * 0.1),
                    breakpoints: [0, rfDurS, totalS],
                    customStateFn: (tEff) => ({
                        omegaX: (tEff >= 0 && tEff < rfDurS) ? omegaAlphaHalf : 0.0,
                        omegaY: 0.0,
                        Gx: 0.0,
                        Gy: 0.0,
                        Gz: 0.0,
                        isAdc: false
                    })
                }
            );
            const res = sim.run();
            const wantTimeline = Boolean(cfg.recordTimeline);
            const timeline = wantTimeline ? extractTimeline(res, 0) : null;
            let currentMag = res.finalMagnetization;
            let totalDurMs = totalS * 1000.0;
            const extraDummy = Math.max(0, Math.round(Number(cfg.numDummyTRs || 0)));

            if (extraDummy > 0) {
                const dummyRes = new MRIPreparation({
                    ...cfg,
                    type: PREP_TYPES.STEADY_STATE,
                    numDummyTRs: extraDummy,
                    autoConverge: false
                })._runSteadyStateDummyTRs(isochromats, currentMag, seq);
                if (wantTimeline && dummyRes.timeline) {
                    appendTimeline(timeline, dummyRes.timeline, totalDurMs);
                }
                currentMag = dummyRes.initialMagnetization;
                totalDurMs += dummyRes.prepDurationMs;
            }

            const out = {
                initialMagnetization: currentMag,
                prepDurationMs: totalDurMs,
                numDummyTRs: extraDummy,
                converged: true,
                finalDelta: 0,
                prepType: PREP_TYPES.ALPHA_HALF,
                rfSpoilTrOffset: cfg.rfSpoiling ? extraDummy : 0
            };
            if (wantTimeline) out.timeline = timeline;
            return out;
        }

        _runLinearRampPrep(isochromats, initMag, seq) {
            const cfg = this.config;
            const numRamp = Math.max(2, Math.round(Number(cfg.numDummyTRs || 10)));
            let currentMag = initMag;

            const wantTimeline = Boolean(cfg.recordTimeline);
            const timeline = wantTimeline ? createEmptyTimeline() : null;

            for (let k = 1; k <= numRamp; k++) {
                const rampFlip = seq.flipAngle * (k / numRamp);
                const sim = new BlochMod(
                    isochromats,
                    seq.TR,
                    seq.dtMs,
                    seq.frameType,
                    seq.scenario === 'SE' ? 'SE' : 'GRE',
                    {
                        flipAngle: rampFlip,
                        TE: seq.TE,
                        TR: seq.TR,
                        rfDurationMs: seq.rfDurationMs,
                        rampTimeMs: seq.rampTimeMs || 0.0,
                        gradAmpHzPerM: seq.gradAmpHzPerM,
                        rfSpoiling: Boolean(cfg.rfSpoiling),
                        rfSpoilIncrementDeg: Number(cfg.rfSpoilIncrementDeg || 117.0),
                        rfSpoilTrOffset: k - 1,
                        crusherHzPerM: Number(cfg.crusherHzPerM || 0.0),
                        crusherDurationMs: Number(cfg.crusherDurationMs || 4.0),
                        precision: seq.precision,
                        recordHistory: false,
                        returnFinalMagnetization: true,
                        initialMagnetization: currentMag
                    }
                );
                const res = sim.run();
                if (wantTimeline) appendTimeline(timeline, res, (k - 1) * seq.TR);
                currentMag = res.finalMagnetization;
            }

            const out = {
                initialMagnetization: currentMag,
                prepDurationMs: numRamp * seq.TR,
                numDummyTRs: numRamp,
                converged: true,
                finalDelta: 0,
                prepType: PREP_TYPES.LINEAR_RAMP,
                rfSpoilTrOffset: cfg.rfSpoiling ? numRamp : 0
            };
            if (wantTimeline) out.timeline = timeline;
            return out;
        }

        _runInversionOrSaturation(isochromats, initMag, opts) {
            const rfDurS = opts.rfDurationMs * 0.001;
            const delayS = opts.delayMs * 0.001;
            const crusherDurS = opts.crusherHzPerM !== 0 ? Math.min(delayS * 0.5, (this.config.crusherDurationMs || 4.0) * 0.001) : 0.0;
            const crusherAmpRad = 2.0 * Math.PI * opts.crusherHzPerM;
            const totalS = rfDurS + delayS;
            const flipRad = (opts.flipAngle * Math.PI) / 180.0;
            const omega1 = flipRad / rfDurS;

            const bps = [0, rfDurS];
            if (crusherDurS > 0) bps.push(rfDurS + crusherDurS);
            bps.push(totalS);

            const sim = new BlochMod(
                isochromats,
                totalS * 1000.0,
                opts.dtMs,
                opts.frameType,
                'FID',
                {
                    precision: opts.precision,
                    recordHistory: false,
                    returnFinalMagnetization: true,
                    initialMagnetization: initMag,
                    adaptive: true,
                    rfSubStepMs: Math.max(0.05, opts.rfDurationMs * 0.1),
                    breakpoints: bps,
                    customStateFn: (tEff) => {
                        let omegaX = 0.0;
                        let Gx = 0.0;
                        if (tEff >= 0 && tEff < rfDurS) {
                            omegaX = omega1;
                        } else if (crusherDurS > 0 && tEff >= rfDurS && tEff < rfDurS + crusherDurS) {
                            Gx = crusherAmpRad;
                        }
                        return { omegaX, omegaY: 0.0, Gx, Gy: 0.0, Gz: 0.0, isAdc: false };
                    }
                }
            );

            const res = sim.run();
            const out = {
                initialMagnetization: res.finalMagnetization,
                prepDurationMs: totalS * 1000.0,
                numDummyTRs: 0,
                converged: true,
                finalDelta: 0,
                prepType: opts.prepType,
                rfSpoilTrOffset: 0
            };
            if (this.config.recordTimeline) out.timeline = extractTimeline(res, 0);
            return out;
        }

        _runT2Prep(isochromats, initMag, opts) {
            // 90_x - tau/4 - 180_y - tau/2 - 180_y - tau/4 - (-90_x) + crusher
            const rfDurS = opts.rfDurationMs * 0.001;
            const totalPrepS = opts.totalDurationMs * 0.001;
            const crusherDurS = opts.crusherHzPerM !== 0 ? (this.config.crusherDurationMs || 4.0) * 0.001 : 0.0;
            const crusherAmpRad = 2.0 * Math.PI * opts.crusherHzPerM;

            const t90aStart = 0.0;
            const t90aEnd = rfDurS;
            const t180aCenter = 0.25 * totalPrepS;
            const t180aStart = t180aCenter - 0.5 * rfDurS;
            const t180aEnd = t180aCenter + 0.5 * rfDurS;
            const t180bCenter = 0.75 * totalPrepS;
            const t180bStart = t180bCenter - 0.5 * rfDurS;
            const t180bEnd = t180bCenter + 0.5 * rfDurS;
            const t90bStart = totalPrepS - rfDurS;
            const t90bEnd = totalPrepS;
            const totalS = totalPrepS + crusherDurS;

            const omega90 = (0.5 * Math.PI) / rfDurS;
            const omega180 = Math.PI / rfDurS;

            const bps = [
                t90aStart, t90aEnd,
                t180aStart, t180aEnd,
                t180bStart, t180bEnd,
                t90bStart, t90bEnd,
                totalS
            ];

            const sim = new BlochMod(
                isochromats,
                totalS * 1000.0,
                opts.dtMs,
                opts.frameType,
                'FID',
                {
                    precision: opts.precision,
                    recordHistory: false,
                    returnFinalMagnetization: true,
                    initialMagnetization: initMag,
                    adaptive: true,
                    rfSubStepMs: Math.max(0.05, opts.rfDurationMs * 0.1),
                    breakpoints: bps,
                    customStateFn: (tEff) => {
                        let omegaX = 0.0;
                        let omegaY = 0.0;
                        let Gx = 0.0;
                        if (tEff >= t90aStart && tEff < t90aEnd) {
                            omegaX = omega90;
                        } else if ((tEff >= t180aStart && tEff < t180aEnd) || (tEff >= t180bStart && tEff < t180bEnd)) {
                            omegaY = omega180;
                        } else if (tEff >= t90bStart && tEff < t90bEnd) {
                            omegaX = -omega90;
                        } else if (crusherDurS > 0 && tEff >= t90bEnd && tEff < totalS) {
                            Gx = crusherAmpRad;
                        }
                        return { omegaX, omegaY, Gx, Gy: 0.0, Gz: 0.0, isAdc: false };
                    }
                }
            );

            const res = sim.run();
            const out = {
                initialMagnetization: res.finalMagnetization,
                prepDurationMs: totalS * 1000.0,
                numDummyTRs: 0,
                converged: true,
                finalDelta: 0,
                prepType: PREP_TYPES.T2_PREP,
                rfSpoilTrOffset: 0
            };
            if (this.config.recordTimeline) out.timeline = extractTimeline(res, 0);
            return out;
        }
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = MRIPreparation;
    } else {
        root.MRIPreparation = MRIPreparation;
    }
})(typeof globalThis !== 'undefined' ? globalThis : this);
