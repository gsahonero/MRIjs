/**
 * Bloch Equation Simulation Engine for MRI Isochromats
 * All physics calculations use SI units (seconds, radians, Hz, meters, rad/s).
 *
 * High-performance Structure-of-Arrays (SoA) implementation:
 *  - Full 3D spatial coordinates (x, y, z) and 3-axis gradients (Gx, Gy, Gz).
 *  - Midpoint waveform evaluation + 2nd-order Strang splitting during RF pulses,
 *    exact 2D z-rotation + analytical relaxation during free precession.
 *  - Event-driven breakpoint adaptive stepping (params.adaptive) for Pulseq & built-in sequences.
 *  - First-class complex transverse signal { Mx, My, Mxy, phase, Mz } with ADC demodulation.
 *  - Realistic MR physics hooks: per-spin B1+ scaling, multi-coil B1- sensitivities,
 *    RF spoiling, crusher gradients, linear flow (vx, vy, vz), and seeded diffusion (D).
 */

class BlochSimulator {
    constructor(isochromats, simulationTimeMs, dtMs, frameType, scenario, params) {
        this.isochromats = isochromats; // Array<Spin> OR SoA { count, x, y?, z?, T1, T2, PD, w, ... }
        this.simulationTime = simulationTimeMs / 1000.0; // seconds
        this.dt = dtMs / 1000.0; // seconds
        this.frameType = frameType; // 'lab' or 'rotating'
        this.scenario = scenario; // 'FID', 'GRE', 'SE', 'PULSEQ'
        this.params = params || {};
        this.pulseqSequence = this.params.pulseqSequence || null;

        // Visual base frequency for Lab Frame (e.g., 2.0 Hz so precession is clearly visible)
        this.f0 = this.params.f0 !== undefined ? Number(this.params.f0) : 2.0;
        this.omega0 = this.frameType === 'lab' ? 2.0 * Math.PI * this.f0 : 0.0;

        // Gradient strength (rad/s per unit distance) — configurable via params.gradAmpHzPerM or params.G0
        if (this.params.G0 !== undefined) {
            this.G0 = Number(this.params.G0);
        } else if (this.params.gradAmpHzPerM !== undefined) {
            this.G0 = 2.0 * Math.PI * Number(this.params.gradAmpHzPerM);
        } else {
            this.G0 = 2.0 * Math.PI * 30.0; // 30 Hz/unit default
        }
        this.gradScale = this.params.gradScale !== undefined ? Number(this.params.gradScale) : 1.0;

        // Sequence timing parameters (no hardcoded overrides when specified by caller)
        this.rfDuration = (this.params.rfDurationMs !== undefined ? Number(this.params.rfDurationMs) : 2.0) / 1000.0;
        this.refocusDuration = (this.params.refocusDurationMs !== undefined
            ? Number(this.params.refocusDurationMs)
            : (this.rfDuration * 1000.0)) / 1000.0;
        this.rfDeadTime = (this.params.rfDeadTimeMs || 0.0) / 1000.0;
        this.preDelay = (this.params.preDelayMs || 0.0) / 1000.0;
        this.rampTime = (this.params.rampTimeMs || 0.0) / 1000.0;

        // Adaptive stepping & realistic physics options
        this.adaptive = Boolean(this.params.adaptive);
        this.rfSubStepSec = (this.params.rfSubStepMs !== undefined ? Number(this.params.rfSubStepMs) : 0.05) / 1000.0;
        this.rfSpoiling = Boolean(this.params.rfSpoiling);
        this.rfSpoilIncrementRad = ((this.params.rfSpoilIncrementDeg !== undefined
            ? Number(this.params.rfSpoilIncrementDeg)
            : 117.0) * Math.PI) / 180.0;
        this.crusherAmp = this.params.crusherAmpRad !== undefined
            ? Number(this.params.crusherAmpRad)
            : (this.params.crusherHzPerM !== undefined ? 2.0 * Math.PI * Number(this.params.crusherHzPerM) : 0.0);
        this.crusherDuration = (this.params.crusherDurationMs !== undefined ? Number(this.params.crusherDurationMs) : 4.0) / 1000.0;
        this.diffusionSeed = this.params.diffusionSeed !== undefined ? (Number(this.params.diffusionSeed) >>> 0) : 1337;
        this.coilSensitivities = Array.isArray(this.params.coilSensitivities) ? this.params.coilSensitivities : null;
    }

    /**
     * Helper to generate a compact Structure-of-Arrays (SoA) isochromat ensemble
     * capable of holding millions of spins in contiguous TypedArrays.
     */
    static createSoAEnsemble(count, opts = {}) {
        const ArrayType = opts.precision === 'f32' ? Float32Array : Float64Array;
        const x = new ArrayType(count);
        const y = new ArrayType(count);
        const z = new ArrayType(count);
        const T1 = new ArrayType(count);
        const T2 = new ArrayType(count);
        const PD = new ArrayType(count);
        const w = new ArrayType(count);
        const b1Plus = new ArrayType(count);

        const invN = count > 1 ? 2.0 / (count - 1) : 0.0;
        const maxOffResHz = opts.maxOffResHz !== undefined ? opts.maxOffResHz : 15.0;

        for (let i = 0; i < count; i++) {
            const frac = count > 1 ? i * invN - 1.0 : 0.0;
            x[i] = frac * 0.9;
            y[i] = 0.0;
            z[i] = 0.0;
            T1[i] = 800 + (i % 5) * 100;
            T2[i] = 60 + (i % 4) * 20;
            PD[i] = 1.0;
            w[i] = frac * maxOffResHz + 0.5;
            b1Plus[i] = 1.0;
        }
        return { count, x, y, z, T1, T2, PD, w, b1Plus, isSoA: true };
    }

    /**
     * Normalized trapezoidal envelope in [tStart, tEnd] with linear rise/fall ramp.
     */
    _trapezoid(t, tStart, tEnd, ramp) {
        if (t < tStart || t >= tEnd) return 0.0;
        const dur = tEnd - tStart;
        const r = Math.min(ramp, dur * 0.25);
        if (r <= 1e-9) return 1.0;
        if (t < tStart + r) return (t - tStart) / r;
        if (t > tEnd - r) return (tEnd - t) / r;
        return 1.0;
    }

    /**
     * Helper to compute Rodrigues' rotation of vector M around unit axis W by angle theta
     */
    rotateVector(M, W, theta) {
        const cosT = Math.cos(theta);
        const sinT = Math.sin(theta);

        const crossX = W[1] * M[2] - W[2] * M[1];
        const crossY = W[2] * M[0] - W[0] * M[2];
        const crossZ = W[0] * M[1] - W[1] * M[0];
        const dot = W[0] * M[0] + W[1] * M[1] + W[2] * M[2];

        return [
            M[0] * cosT + crossX * sinT + W[0] * dot * (1.0 - cosT),
            M[1] * cosT + crossY * sinT + W[1] * dot * (1.0 - cosT),
            M[2] * cosT + crossZ * sinT + W[2] * dot * (1.0 - cosT)
        ];
    }

    /**
     * Explicit timing validator (never mutates or silently clamps TE).
     * TE is measured from excitation RF center (rfDeadTime + rfDuration/2) to echo/ADC center.
     */
    validateSequenceTiming() {
        const warnings = [];
        const errors = [];

        if (this.scenario === 'PULSEQ') {
            if (!this.pulseqSequence) {
                errors.push('PULSEQ scenario requires a parsed pulseqSequence.');
                return { valid: false, warnings, errors, computedTEMs: null };
            }
            const teSec = typeof this.pulseqSequence.getTE === 'function' ? this.pulseqSequence.getTE() : null;
            return {
                valid: errors.length === 0,
                warnings,
                errors,
                computedTEMs: teSec !== null ? teSec * 1000.0 : null
            };
        }

        const TR = (this.params.TR !== undefined ? Number(this.params.TR) : 1000) / 1000.0;
        const TE = (this.params.TE !== undefined ? Number(this.params.TE) : 100) / 1000.0;
        const rfCenter = this.rfDeadTime + 0.5 * this.rfDuration;
        const rfEnd = this.rfDeadTime + this.rfDuration;

        if (this.rfDuration <= 0) {
            errors.push('RF duration must be positive.');
        }

        if (this.scenario === 'GRE') {
            const dephaseDur = 0.5 * (TE - 0.5 * this.rfDuration);
            const readoutEnd = rfCenter + TE + dephaseDur;
            if (TE <= 0.5 * this.rfDuration) {
                errors.push(`GRE TE (${(TE * 1000).toFixed(2)} ms) must exceed half RF duration (${(0.5 * this.rfDuration * 1000).toFixed(2)} ms).`);
            }
            if (readoutEnd > TR) {
                errors.push(`GRE readout end (${(readoutEnd * 1000).toFixed(2)} ms) exceeds TR (${(TR * 1000).toFixed(2)} ms); gradients will overlap or truncate.`);
            }
            if (rfEnd > rfCenter + TE) {
                warnings.push('Excitation RF overlaps echo center.');
            }
        } else if (this.scenario === 'SE') {
            const refocusStart = rfCenter + 0.5 * TE - 0.5 * this.refocusDuration;
            const refocusEnd = refocusStart + this.refocusDuration;
            const echoCenter = rfCenter + TE;
            if (refocusStart < rfEnd) {
                errors.push(`SE TE (${(TE * 1000).toFixed(2)} ms) is too short: 180° refocusing pulse overlaps 90° excitation.`);
            }
            if (echoCenter > TR || refocusEnd > TR) {
                errors.push(`SE echo time (${(echoCenter * 1000).toFixed(2)} ms) exceeds TR (${(TR * 1000).toFixed(2)} ms).`);
            }
        }

        return {
            valid: errors.length === 0,
            warnings,
            errors,
            computedTEMs: TE * 1000.0
        };
    }

    /**
     * Computes the RF excitation vector and 3-axis Gradient field at time t (in seconds).
     * Never silently alters TE; obeys sequence parameters verbatim.
     */
    getSequenceState(t) {
        let omegaX = 0.0;
        let omegaY = 0.0;
        let Gx = 0.0;
        let Gy = 0.0;
        let Gz = 0.0;
        let isAdc = false;
        let adcFreq = 0.0;
        let adcPhase = 0.0;
        let adcTau = 0.0;
        let rfMag = 0.0;

        if (t < this.preDelay) {
            return { omegaX, omegaY, Gx, Gy, Gz, G: 0.0, isAdc, adcFreq, adcPhase, adcTau, rfMag };
        }
        const tEff = t - this.preDelay;

        if (this.scenario === 'PULSEQ') {
            if (this.pulseqSequence) {
                const state = this.pulseqSequence.getStateAt(tEff);
                omegaX = state.omegaX;
                omegaY = state.omegaY;
                Gx = (state.GxRad !== undefined ? state.GxRad : state.G) * this.gradScale;
                Gy = (state.GyRad !== undefined ? state.GyRad : 0.0) * this.gradScale;
                Gz = (state.GzRad !== undefined ? state.GzRad : 0.0) * this.gradScale;
                isAdc = Boolean(state.isAdc);
                adcFreq = state.adcFreq || 0.0;
                adcPhase = state.adcPhase || 0.0;
                adcTau = state.adcTau || 0.0;
                rfMag = state.rfMag !== undefined ? state.rfMag : Math.hypot(omegaX, omegaY);
            }
        } else {
            const TR = (this.params.TR !== undefined ? Number(this.params.TR) : 1000) / 1000.0;
            const TE = (this.params.TE !== undefined ? Number(this.params.TE) : 100) / 1000.0;
            const flipAngleDeg = this.params.flipAngle !== undefined ? Number(this.params.flipAngle) : 90.0;
            const flipAngleRad = (flipAngleDeg * Math.PI) / 180.0;
            const refocusFlipDeg = this.params.refocusFlipAngle !== undefined ? Number(this.params.refocusFlipAngle) : 180.0;
            const refocusFlipRad = (refocusFlipDeg * Math.PI) / 180.0;

            const trIdx = TR > 0 ? Math.floor(tEff / TR) : 0;
            const tInTR = TR > 0 ? (tEff % TR) : tEff;

            const rfStart = this.rfDeadTime;
            const rfEnd = rfStart + this.rfDuration;
            const rfCenter = rfStart + 0.5 * this.rfDuration;
            const rfRamp = Math.min(this.rampTime, this.rfDuration * 0.2);
            const rfAreaScale = (this.rfDuration > rfRamp && rfRamp > 0)
                ? this.rfDuration / (this.rfDuration - rfRamp)
                : 1.0;

            // Optional quadratic RF spoiling phase (e.g. 117 deg)
            const effTrIdx = trIdx + (this.params.rfSpoilTrOffset ? Number(this.params.rfSpoilTrOffset) : 0);
            const spoilPhase = this.rfSpoiling
                ? 0.5 * effTrIdx * (effTrIdx + 1) * this.rfSpoilIncrementRad
                : 0.0;

            if (this.scenario === 'FID') {
                const env = this._trapezoid(tInTR, rfStart, rfEnd, rfRamp);
                if (env > 0 && this.rfDuration > 0) {
                    const omega1 = (flipAngleRad / this.rfDuration) * rfAreaScale * env;
                    omegaX = omega1 * Math.cos(spoilPhase);
                    omegaY = omega1 * Math.sin(spoilPhase);
                }
                if (tInTR >= rfEnd) {
                    isAdc = true;
                    adcTau = tInTR - rfEnd;
                }
            } else if (this.scenario === 'GRE') {
                const env = this._trapezoid(tInTR, rfStart, rfEnd, rfRamp);
                if (env > 0 && this.rfDuration > 0) {
                    const omega1 = (flipAngleRad / this.rfDuration) * rfAreaScale * env;
                    omegaX = omega1 * Math.cos(spoilPhase);
                    omegaY = omega1 * Math.sin(spoilPhase);
                }

                // TE defined from excitation RF center to ADC / echo center
                const halfEchoAfterRfEnd = TE - 0.5 * this.rfDuration;
                const dephaseDur = 0.5 * halfEchoAfterRfEnd;
                const tMid = rfEnd + dephaseDur;
                const tEchoCenter = rfCenter + TE;
                const tReadEnd = tEchoCenter + dephaseDur;
                const gRamp = this.rampTime;
                const gAmp = this.G0 * this.gradScale;
                const r1 = Math.min(gRamp, dephaseDur * 0.25);
                const r2 = Math.min(gRamp, (2.0 * dephaseDur) * 0.25);
                const dephaseScale = (dephaseDur > r1 && (r1 > 1e-9 || r2 > 1e-9))
                    ? (dephaseDur - 0.5 * r2) / (dephaseDur - r1)
                    : 1.0;

                if (dephaseDur > 0 && tInTR >= rfEnd && tInTR < tMid) {
                    Gx = -gAmp * dephaseScale * this._trapezoid(tInTR, rfEnd, tMid, gRamp);
                } else if (dephaseDur > 0 && tInTR >= tMid && tInTR < tReadEnd) {
                    Gx = gAmp * this._trapezoid(tInTR, tMid, tReadEnd, gRamp);
                    isAdc = true;
                    adcTau = tInTR - tMid;
                } else if (this.crusherAmp !== 0 && tInTR >= tReadEnd && tInTR < tReadEnd + this.crusherDuration) {
                    Gx = this.crusherAmp * this.gradScale * this._trapezoid(tInTR, tReadEnd, tReadEnd + this.crusherDuration, gRamp);
                }

                // Optional explicit Gy / Gz constants or envelopes for multi-axis GRE
                if (this.params.GyPhaseAmpRad !== undefined && dephaseDur > 0 && tInTR >= rfEnd && tInTR < tMid) {
                    Gy = Number(this.params.GyPhaseAmpRad) * this.gradScale * this._trapezoid(tInTR, rfEnd, tMid, gRamp);
                }
                if (this.params.GzSliceAmpRad !== undefined && env > 0) {
                    Gz = Number(this.params.GzSliceAmpRad) * this.gradScale;
                }
            } else if (this.scenario === 'SE') {
                const envEx = this._trapezoid(tInTR, rfStart, rfEnd, rfRamp);
                if (envEx > 0 && this.rfDuration > 0) {
                    omegaX = (flipAngleRad / this.rfDuration) * rfAreaScale * envEx;
                }

                // Refocusing pulse centered at rfCenter + TE/2 so echo peaks at rfCenter + TE
                const refCenter = rfCenter + 0.5 * TE;
                const refStart = refCenter - 0.5 * this.refocusDuration;
                const refEnd = refCenter + 0.5 * this.refocusDuration;
                const refRamp = Math.min(this.rampTime, this.refocusDuration * 0.2);
                const refAreaScale = (this.refocusDuration > refRamp && refRamp > 0)
                    ? this.refocusDuration / (this.refocusDuration - refRamp)
                    : 1.0;

                const envRef = this._trapezoid(tInTR, refStart, refEnd, refRamp);
                if (envRef > 0 && this.refocusDuration > 0) {
                    omegaY = (refocusFlipRad / this.refocusDuration) * refAreaScale * envRef;
                }

                const adcStart = refEnd;
                const adcEnd = rfCenter + TE + (rfCenter + TE - refEnd);
                if (tInTR >= adcStart && tInTR < adcEnd) {
                    isAdc = true;
                    adcTau = tInTR - adcStart;
                }

                if (this.params.GxReadAmpRad !== undefined && tInTR >= adcStart && tInTR < adcEnd) {
                    Gx = Number(this.params.GxReadAmpRad) * this.gradScale;
                }
                if (this.params.GyPhaseAmpRad !== undefined && tInTR >= rfEnd && tInTR < refStart) {
                    Gy = Number(this.params.GyPhaseAmpRad) * this.gradScale * this._trapezoid(tInTR, rfEnd, refStart, this.rampTime);
                }
                if (this.params.GzSliceAmpRad !== undefined && (envEx > 0 || envRef > 0)) {
                    Gz = Number(this.params.GzSliceAmpRad) * this.gradScale;
                }
            }

            // Optional user-supplied constant or callback 3-axis gradients
            if (typeof this.params.customStateFn === 'function') {
                const custom = this.params.customStateFn(tEff, tInTR, trIdx);
                if (custom) {
                    if (custom.omegaX !== undefined) omegaX = custom.omegaX;
                    if (custom.omegaY !== undefined) omegaY = custom.omegaY;
                    if (custom.Gx !== undefined) Gx = custom.Gx * this.gradScale;
                    if (custom.Gy !== undefined) Gy = custom.Gy * this.gradScale;
                    if (custom.Gz !== undefined) Gz = custom.Gz * this.gradScale;
                    if (custom.isAdc !== undefined) isAdc = Boolean(custom.isAdc);
                }
            }

            rfMag = Math.hypot(omegaX, omegaY);
        }

        // In Lab Frame, modulate transverse B1(t) at Larmor frequency omega0
        if (this.frameType === 'lab' && (omegaX !== 0.0 || omegaY !== 0.0) && this.omega0 !== 0.0) {
            const phase0 = this.omega0 * t;
            const c0 = Math.cos(phase0);
            const s0 = Math.sin(phase0);
            const rx = omegaX * c0 - omegaY * s0;
            const ry = omegaX * s0 + omegaY * c0;
            omegaX = rx;
            omegaY = ry;
        }

        return {
            omegaX,
            omegaY,
            Gx,
            Gy,
            Gz,
            G: Gx,
            isAdc,
            adcFreq,
            adcPhase,
            adcTau,
            rfMag
        };
    }

    /**
     * Collect sequence transition breakpoints in [0, simulationTime] for adaptive stepping.
     */
    _getBreakpoints() {
        const pts = [0.0, this.simulationTime];
        if (this.preDelay > 0 && this.preDelay < this.simulationTime) {
            pts.push(this.preDelay);
        }
        if (Array.isArray(this.params.breakpoints)) {
            for (const bp of this.params.breakpoints) {
                const absT = this.preDelay + bp;
                if (absT > 0 && absT < this.simulationTime) pts.push(absT);
            }
        }
        if (this.scenario === 'PULSEQ' && this.pulseqSequence && typeof this.pulseqSequence.getBreakpoints === 'function') {
            for (const bp of this.pulseqSequence.getBreakpoints()) {
                const absT = this.preDelay + bp;
                if (absT > 0 && absT < this.simulationTime) pts.push(absT);
            }
        } else {
            const TR = (this.params.TR !== undefined ? Number(this.params.TR) : 1000) / 1000.0;
            const TE = (this.params.TE !== undefined ? Number(this.params.TE) : 100) / 1000.0;
            const numTR = TR > 0 ? Math.ceil((this.simulationTime - this.preDelay) / TR) : 1;
            for (let k = 0; k < numTR; k++) {
                const base = this.preDelay + k * TR;
                const rfStart = base + this.rfDeadTime;
                const rfEnd = rfStart + this.rfDuration;
                const rfCenter = rfStart + 0.5 * this.rfDuration;
                pts.push(base, rfStart, rfEnd);
                if (this.scenario === 'GRE') {
                    const halfEcho = TE - 0.5 * this.rfDuration;
                    const dephaseDur = 0.5 * halfEcho;
                    pts.push(rfEnd + dephaseDur, rfCenter + TE + dephaseDur);
                } else if (this.scenario === 'SE') {
                    const refCenter = rfCenter + 0.5 * TE;
                    pts.push(refCenter - 0.5 * this.refocusDuration, refCenter + 0.5 * this.refocusDuration);
                }
            }
        }
        pts.sort((a, b) => a - b);
        const out = [];
        for (let i = 0; i < pts.length; i++) {
            const v = pts[i];
            if (v < 0 || v > this.simulationTime) continue;
            if (out.length === 0 || Math.abs(v - out[out.length - 1]) > 1e-11) {
                out.push(v);
            }
        }
        return out;
    }

    /**
     * Collect active RF intervals [start, end] in [0, simulationTime] so adaptive stepping
     * never mistakes a zero-crossing inside a shaped RF pulse (e.g. Sinc) for free precession.
     */
    _getRfIntervals() {
        const intervals = [];
        if (this.scenario === 'PULSEQ' && this.pulseqSequence && Array.isArray(this.pulseqSequence.rfEvents)) {
            for (const rf of this.pulseqSequence.rfEvents) {
                const s = this.preDelay + rf.absStartTime;
                const e = this.preDelay + rf.absEndTime;
                if (e > 0 && s < this.simulationTime) intervals.push([s, e]);
            }
            return intervals;
        }
        const TR = (this.params.TR !== undefined ? Number(this.params.TR) : 1000) / 1000.0;
        const TE = (this.params.TE !== undefined ? Number(this.params.TE) : 100) / 1000.0;
        const numTR = TR > 0 ? Math.ceil((this.simulationTime - this.preDelay) / TR) : 1;
        for (let k = 0; k < numTR; k++) {
            const base = this.preDelay + k * TR;
            const rfStart = base + this.rfDeadTime;
            const rfEnd = rfStart + this.rfDuration;
            intervals.push([rfStart, rfEnd]);
            if (this.scenario === 'SE') {
                const refCenter = rfStart + 0.5 * this.rfDuration + 0.5 * TE;
                intervals.push([refCenter - 0.5 * this.refocusDuration, refCenter + 0.5 * this.refocusDuration]);
            }
        }
        return intervals;
    }

    /**
     * Collect arbitrary (non-trapezoidal) gradient intervals in Pulseq mode so curved
     * gradient waveforms are sub-stepped at gradRasterTime under adaptive stepping.
     */
    _getArbitraryGradIntervals() {
        const intervals = [];
        if (this.scenario === 'PULSEQ' && this.pulseqSequence && Array.isArray(this.pulseqSequence.gradEvents)) {
            for (const g of this.pulseqSequence.gradEvents) {
                if (g.type === 'grad') {
                    const s = this.preDelay + g.absStartTime;
                    const e = this.preDelay + g.absEndTime;
                    if (e > 0 && s < this.simulationTime) intervals.push([s, e]);
                }
            }
        }
        return intervals;
    }

    /**
     * Prepare contiguous SoA buffers and precomputed exponential relaxation factors.
     */
    _prepareBuffers() {
        const src = this.isochromats;
        const isSoA = Boolean(src && !Array.isArray(src) && typeof src.count === 'number');
        const fullN = isSoA ? src.count : (src ? src.length : 0);

        const startIdx = Math.max(0, this.params.startIdx || 0);
        const endIdx = this.params.endIdx !== undefined ? Math.min(fullN, this.params.endIdx) : fullN;
        const N = Math.max(0, endIdx - startIdx);

        const ArrayType = this.params.precision === 'f32' ? Float32Array : Float64Array;
        const xs = new ArrayType(N);
        const ys = new ArrayType(N);
        const zs = new ArrayType(N);
        const ws = new ArrayType(N);
        const t1Secs = new ArrayType(N);
        const t2Secs = new ArrayType(N);
        const pds = new ArrayType(N);
        const b1Plus = new ArrayType(N);
        const vxs = new ArrayType(N);
        const vys = new ArrayType(N);
        const vzs = new ArrayType(N);
        const diffDs = new ArrayType(N);

        const expT1s = new ArrayType(N);
        const expT2s = new ArrayType(N);
        const expT1Halfs = new ArrayType(N);
        const expT2Halfs = new ArrayType(N);
        const recMzs = new ArrayType(N);
        const recMzHalfs = new ArrayType(N);
        const Mx = new ArrayType(N);
        const My = new ArrayType(N);
        const Mz = new ArrayType(N);

        const dt = this.dt;
        const halfDt = 0.5 * dt;
        const twoPi = 2.0 * Math.PI;
        let totalPD = 0.0;
        let hasVelocity = false;
        let hasDiffusion = false;

        const initM = this.params.initialMagnetization;

        for (let i = 0; i < N; i++) {
            const idx = startIdx + i;
            let xVal, yVal, zVal, pd, t1Ms, t2Ms, wHz, b1Val, vx, vy, vz, dVal;
            if (isSoA) {
                xVal = src.x[idx];
                yVal = src.y ? src.y[idx] : 0.0;
                zVal = src.z ? src.z[idx] : 0.0;
                pd = src.PD[idx];
                t1Ms = src.T1[idx];
                t2Ms = src.T2[idx];
                wHz = src.w[idx];
                b1Val = src.b1Plus ? src.b1Plus[idx] : 1.0;
                vx = src.vx ? src.vx[idx] : 0.0;
                vy = src.vy ? src.vy[idx] : 0.0;
                vz = src.vz ? src.vz[idx] : 0.0;
                dVal = src.D ? src.D[idx] : 0.0;
            } else {
                const iso = src[idx];
                xVal = iso.x || 0.0;
                yVal = iso.y || 0.0;
                zVal = iso.z || 0.0;
                pd = iso.PD;
                t1Ms = iso.T1;
                t2Ms = iso.T2;
                wHz = iso.w || 0.0;
                b1Val = iso.b1Plus !== undefined ? iso.b1Plus : 1.0;
                vx = iso.vx || 0.0;
                vy = iso.vy || 0.0;
                vz = iso.vz || 0.0;
                dVal = iso.D || 0.0;
            }

            const t1Sec = t1Ms * 0.001;
            const t2Sec = t2Ms * 0.001;
            const e1 = Math.exp(-dt / t1Sec);
            const e2 = Math.exp(-dt / t2Sec);
            const e1h = Math.exp(-halfDt / t1Sec);
            const e2h = Math.exp(-halfDt / t2Sec);

            xs[i] = xVal;
            ys[i] = yVal;
            zs[i] = zVal;
            ws[i] = twoPi * wHz;
            t1Secs[i] = t1Sec;
            t2Secs[i] = t2Sec;
            pds[i] = pd;
            b1Plus[i] = b1Val;
            vxs[i] = vx;
            vys[i] = vy;
            vzs[i] = vz;
            diffDs[i] = dVal;

            if (vx !== 0.0 || vy !== 0.0 || vz !== 0.0) hasVelocity = true;
            if (dVal > 0.0) hasDiffusion = true;

            expT1s[i] = e1;
            expT2s[i] = e2;
            expT1Halfs[i] = e1h;
            expT2Halfs[i] = e2h;
            recMzs[i] = pd * (1.0 - e1);
            recMzHalfs[i] = pd * (1.0 - e1h);

            if (initM) {
                Mx[i] = initM.Mx[idx];
                My[i] = initM.My[idx];
                Mz[i] = initM.Mz[idx];
            } else {
                Mz[i] = pd;
            }
            totalPD += pd;
        }

        return {
            N, xs, ys, zs, ws, t1Secs, t2Secs, pds, b1Plus,
            vxs, vys, vzs, diffDs, hasVelocity, hasDiffusion,
            expT1s, expT2s, expT1Halfs, expT2Halfs, recMzs, recMzHalfs,
            Mx, My, Mz, totalPD
        };
    }

    /**
     * Deterministic Mulberry32 PRNG + Box-Muller normal generator for reproducible diffusion.
     */
    _createRng(seed) {
        let state = seed >>> 0;
        const uniform = () => {
            state = (state + 0x6D2B79F5) | 0;
            let t = Math.imul(state ^ (state >>> 15), 1 | state);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
        const randn = () => {
            const u1 = Math.max(1e-12, uniform());
            const u2 = uniform();
            return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
        };
        return { uniform, randn };
    }

    /**
     * Advance all spins across a single interval dtStep using midpoint field state:
     *  - Free precession: exact 2D z-rotation + exact T1/T2 relaxation
     *  - Active RF: 2nd-order Strang splitting (half-relax -> 3D Rodrigues -> half-relax)
     */
    _stepEnsemble(dtStep, state, buf, rng) {
        const {
            N, xs, ys, zs, ws, t1Secs, t2Secs, pds, b1Plus,
            vxs, vys, vzs, diffDs, hasVelocity, hasDiffusion,
            expT1s, expT2s, expT1Halfs, expT2Halfs, recMzs, recMzHalfs,
            Mx, My, Mz
        } = buf;
        if (N === 0 || dtStep <= 0) return;

        // Motion: linear flow & stochastic diffusion
        if (hasVelocity) {
            for (let i = 0; i < N; i++) {
                xs[i] += vxs[i] * dtStep;
                ys[i] += vys[i] * dtStep;
                zs[i] += vzs[i] * dtStep;
            }
        }
        if (hasDiffusion) {
            const sqrt2Dt = Math.sqrt(2.0 * dtStep);
            for (let i = 0; i < N; i++) {
                const D = diffDs[i];
                if (D > 0) {
                    const sigma = Math.sqrt(D) * sqrt2Dt;
                    xs[i] += sigma * rng.randn();
                    ys[i] += sigma * rng.randn();
                    zs[i] += sigma * rng.randn();
                }
            }
        }

        const omega0 = this.omega0;
        const { omegaX, omegaY, Gx, Gy, Gz } = state;
        const hasRF = (omegaX !== 0.0 || omegaY !== 0.0);
        const usePrecomputed = Math.abs(dtStep - this.dt) <= 1e-12;
        const halfDt = 0.5 * dtStep;

        if (!hasRF) {
            const hasGrad = (Gx !== 0.0 || Gy !== 0.0 || Gz !== 0.0);
            for (let i = 0; i < N; i++) {
                const omegaZ = hasGrad
                    ? (omega0 + ws[i] + Gx * xs[i] + Gy * ys[i] + Gz * zs[i])
                    : (omega0 + ws[i]);
                const mx = Mx[i];
                const my = My[i];
                const e1 = usePrecomputed ? expT1s[i] : Math.exp(-dtStep / t1Secs[i]);
                const e2 = usePrecomputed ? expT2s[i] : Math.exp(-dtStep / t2Secs[i]);
                const rec = usePrecomputed ? recMzs[i] : pds[i] * (1.0 - e1);

                if (omegaZ > 1e-9 || omegaZ < -1e-9) {
                    const theta = omegaZ * dtStep;
                    const cosT = Math.cos(theta);
                    const sinT = Math.sin(theta);
                    Mx[i] = (mx * cosT - my * sinT) * e2;
                    My[i] = (mx * sinT + my * cosT) * e2;
                } else {
                    Mx[i] = mx * e2;
                    My[i] = my * e2;
                }
                Mz[i] = Mz[i] * e1 + rec;
            }
        } else {
            // 2nd-order Strang splitting: half-relax -> 3D Rodrigues rotation -> half-relax
            for (let i = 0; i < N; i++) {
                const e1h = usePrecomputed ? expT1Halfs[i] : Math.exp(-halfDt / t1Secs[i]);
                const e2h = usePrecomputed ? expT2Halfs[i] : Math.exp(-halfDt / t2Secs[i]);
                const rech = usePrecomputed ? recMzHalfs[i] : pds[i] * (1.0 - e1h);

                // 1. Half relaxation
                let rx = Mx[i] * e2h;
                let ry = My[i] * e2h;
                let rz = Mz[i] * e1h + rech;

                // 2. Exact 3D Rodrigues rotation with per-spin B1+ scaling
                const b1 = b1Plus[i];
                const ox = omegaX * b1;
                const oy = omegaY * b1;
                const omegaZ = omega0 + ws[i] + Gx * xs[i] + Gy * ys[i] + Gz * zs[i];
                const wMag = Math.sqrt(ox * ox + oy * oy + omegaZ * omegaZ);

                if (wMag > 1e-9) {
                    const invW = 1.0 / wMag;
                    const ux = ox * invW;
                    const uy = oy * invW;
                    const uz = omegaZ * invW;
                    const theta = wMag * dtStep;
                    const cosT = Math.cos(theta);
                    const sinT = Math.sin(theta);
                    const oneMinusCos = 1.0 - cosT;

                    const crossX = uy * rz - uz * ry;
                    const crossY = uz * rx - ux * rz;
                    const crossZ = ux * ry - uy * rx;
                    const dot = ux * rx + uy * ry + uz * rz;

                    const nx = rx * cosT + crossX * sinT + ux * dot * oneMinusCos;
                    const ny = ry * cosT + crossY * sinT + uy * dot * oneMinusCos;
                    const nz = rz * cosT + crossZ * sinT + uz * dot * oneMinusCos;
                    rx = nx;
                    ry = ny;
                    rz = nz;
                }

                // 3. Half relaxation
                Mx[i] = rx * e2h;
                My[i] = ry * e2h;
                Mz[i] = rz * e1h + rech;
            }
        }
    }

    /**
     * Run the simulation for all isochromats (or slice [startIdx, endIdx)).
     */
    run() {
        let prepResult = null;
        const prevInitMag = this.params.initialMagnetization;
        const prevTrOffset = this.params.rfSpoilTrOffset;

        if (this.params.preparation && this.params.preparation.type && this.params.preparation.type !== 'none' && !prevInitMag) {
            const PrepMod = (typeof MRIPreparation !== 'undefined')
                ? MRIPreparation
                : (typeof require === 'function' ? require('./preparation.js') : null);
            if (PrepMod) {
                prepResult = PrepMod.prepare(this.isochromats, this.params.preparation, {
                    scenario: this.scenario,
                    frameType: this.frameType,
                    flipAngle: this.params.flipAngle,
                    TE: this.params.TE,
                    TR: this.params.TR,
                    rfDurationMs: this.rfDuration * 1000.0,
                    rampTimeMs: this.rampTime * 1000.0,
                    gradAmpHzPerM: this.G0 / (2.0 * Math.PI),
                    gradScale: this.gradScale,
                    pulseqSequence: this.pulseqSequence,
                    precision: this.params.precision
                });
                this.params.initialMagnetization = prepResult.initialMagnetization;
                if (this.rfSpoiling && prevTrOffset === undefined && prepResult.rfSpoilTrOffset) {
                    this.params.rfSpoilTrOffset = prepResult.rfSpoilTrOffset;
                }
            }
        }

        const numSteps = Math.ceil(this.simulationTime / this.dt);
        const totalSamples = numSteps + 1;
        let buf;
        try {
            buf = this._prepareBuffers();
        } finally {
            this.params.initialMagnetization = prevInitMag;
        }
        const { N, Mx, My, Mz, totalPD } = buf;

        const recordHistory = this.params.recordHistory !== undefined
            ? Boolean(this.params.recordHistory)
            : (N <= 5000);
        const rawSums = Boolean(this.params.returnRawSums);

        const timeSteps = new Array(totalSamples);
        const signals = new Array(totalSamples);
        const spinHistory = recordHistory ? new Array(totalSamples) : [];
        const sequenceRF = new Array(totalSamples);
        const sequenceGrad = new Array(totalSamples);
        const sequenceGradX = new Array(totalSamples);
        const sequenceGradY = new Array(totalSamples);
        const sequenceGradZ = new Array(totalSamples);
        const sequenceADC = new Array(totalSamples);

        const sumMxArr = rawSums ? new Float64Array(totalSamples) : null;
        const sumMyArr = rawSums ? new Float64Array(totalSamples) : null;
        const sumMzArr = rawSums ? new Float64Array(totalSamples) : null;

        const numCoils = this.coilSensitivities ? this.coilSensitivities.length : 0;
        const coilSignals = numCoils > 0 ? Array.from({ length: numCoils }, () => new Array(totalSamples)) : null;

        const dt = this.dt;
        const invPD = totalPD > 0 ? 1.0 / totalPD : 0.0;
        const rng = this._createRng(this.diffusionSeed);

        const breakpoints = this.adaptive ? this._getBreakpoints() : null;
        const rfIntervals = this.adaptive ? this._getRfIntervals() : null;
        const arbGradIntervals = this.adaptive ? this._getArbitraryGradIntervals() : null;
        const gradRaster = (this.pulseqSequence && this.pulseqSequence.gradRasterTime)
            ? this.pulseqSequence.gradRasterTime
            : this.rfSubStepSec;
        let bpCursor = 0;

        for (let step = 0; step <= numSteps; step++) {
            const t = step * dt;
            const tMs = t * 1000.0;
            timeSteps[step] = tMs;

            // Sequence state at sample timestamp t (for diagrams & ADC demodulation)
            const sampleState = this.getSequenceState(t);
            sequenceRF[step] = sampleState.rfMag;
            sequenceGrad[step] = sampleState.Gx;
            sequenceGradX[step] = sampleState.Gx;
            sequenceGradY[step] = sampleState.Gy;
            sequenceGradZ[step] = sampleState.Gz;
            sequenceADC[step] = sampleState.isAdc ? 1.0 : 0.0;

            let totalMx = 0.0;
            let totalMy = 0.0;
            let totalMz = 0.0;

            if (recordHistory) {
                const currentStepStates = new Array(N);
                for (let i = 0; i < N; i++) {
                    const mx = Mx[i];
                    const my = My[i];
                    const mz = Mz[i];
                    currentStepStates[i] = [mx, my, mz];
                    totalMx += mx;
                    totalMy += my;
                    totalMz += mz;
                }
                spinHistory[step] = currentStepStates;
            } else {
                for (let i = 0; i < N; i++) {
                    totalMx += Mx[i];
                    totalMy += My[i];
                    totalMz += Mz[i];
                }
            }

            if (rawSums) {
                sumMxArr[step] = totalMx;
                sumMyArr[step] = totalMy;
                sumMzArr[step] = totalMz;
            }

            let normMx = invPD > 0 ? totalMx * invPD : 0.0;
            let normMy = invPD > 0 ? totalMy * invPD : 0.0;
            const normMz = invPD > 0 ? totalMz * invPD : 0.0;

            // Apply ADC receiver frequency/phase demodulation when active
            if (sampleState.isAdc && (sampleState.adcFreq !== 0.0 || sampleState.adcPhase !== 0.0)) {
                const demod = -(sampleState.adcPhase + 2.0 * Math.PI * sampleState.adcFreq * sampleState.adcTau);
                const cd = Math.cos(demod);
                const sd = Math.sin(demod);
                const dmx = normMx * cd - normMy * sd;
                const dmy = normMx * sd + normMy * cd;
                normMx = dmx;
                normMy = dmy;
            }

            signals[step] = {
                t: tMs,
                Mx: normMx,
                My: normMy,
                Mxy: Math.hypot(normMx, normMy),
                phase: Math.atan2(normMy, normMx),
                Mz: normMz
            };

            // Optional multi-coil B1- receive weighting
            if (numCoils > 0) {
                for (let c = 0; c < numCoils; c++) {
                    const sens = this.coilSensitivities[c];
                    let cMx = 0.0;
                    let cMy = 0.0;
                    for (let i = 0; i < N; i++) {
                        const s = sens[i];
                        const sre = s ? (s.re !== undefined ? s.re : 1.0) : 1.0;
                        const sim = s ? (s.im !== undefined ? s.im : 0.0) : 0.0;
                        const mx = Mx[i];
                        const my = My[i];
                        cMx += mx * sre - my * sim;
                        cMy += mx * sim + my * sre;
                    }
                    let nCMx = invPD > 0 ? cMx * invPD : 0.0;
                    let nCMy = invPD > 0 ? cMy * invPD : 0.0;
                    if (sampleState.isAdc && (sampleState.adcFreq !== 0.0 || sampleState.adcPhase !== 0.0)) {
                        const demod = -(sampleState.adcPhase + 2.0 * Math.PI * sampleState.adcFreq * sampleState.adcTau);
                        const cd = Math.cos(demod);
                        const sd = Math.sin(demod);
                        const dmx = nCMx * cd - nCMy * sd;
                        const dmy = nCMx * sd + nCMy * cd;
                        nCMx = dmx;
                        nCMy = dmy;
                    }
                    coilSignals[c][step] = {
                        t: tMs,
                        Mx: nCMx,
                        My: nCMy,
                        Mxy: Math.hypot(nCMx, nCMy),
                        phase: Math.atan2(nCMy, nCMx)
                    };
                }
            }

            // Advance spins across [t, t + dt)
            if (step < numSteps && N > 0) {
                const tNext = Math.min(this.simulationTime, t + dt);
                const stepDur = tNext - t;
                if (stepDur <= 0) continue;

                if (!this.adaptive || !breakpoints) {
                    const midState = this.getSequenceState(t + 0.5 * stepDur);
                    this._stepEnsemble(stepDur, midState, buf, rng);
                } else {
                    while (bpCursor < breakpoints.length && breakpoints[bpCursor] <= t + 1e-12) {
                        bpCursor++;
                    }
                    let cur = t;
                    let localCursor = bpCursor;
                    while (cur < tNext - 1e-12) {
                        const segEnd = (localCursor < breakpoints.length && breakpoints[localCursor] < tNext - 1e-12)
                            ? breakpoints[localCursor++]
                            : tNext;
                        const segDur = segEnd - cur;
                        if (segDur > 1e-12) {
                            const segMidState = this.getSequenceState(cur + 0.5 * segDur);
                            const overlapsRf = rfIntervals && rfIntervals.some(([rs, re]) => segEnd > rs + 1e-12 && cur < re - 1e-12);
                            const overlapsArbGrad = arbGradIntervals && arbGradIntervals.some(([gs, ge]) => segEnd > gs + 1e-12 && cur < ge - 1e-12);
                            if (overlapsRf || segMidState.omegaX !== 0.0 || segMidState.omegaY !== 0.0) {
                                const subCount = Math.max(1, Math.ceil(segDur / Math.max(1e-6, this.rfSubStepSec)));
                                const subDt = segDur / subCount;
                                for (let k = 0; k < subCount; k++) {
                                    const subMid = cur + (k + 0.5) * subDt;
                                    this._stepEnsemble(subDt, this.getSequenceState(subMid), buf, rng);
                                }
                            } else if (overlapsArbGrad && segDur > gradRaster + 1e-12) {
                                const subCount = Math.max(1, Math.ceil(segDur / Math.max(1e-6, gradRaster)));
                                const subDt = segDur / subCount;
                                for (let k = 0; k < subCount; k++) {
                                    const subMid = cur + (k + 0.5) * subDt;
                                    this._stepEnsemble(subDt, this.getSequenceState(subMid), buf, rng);
                                }
                            } else {
                                this._stepEnsemble(segDur, segMidState, buf, rng);
                            }
                        }
                        cur = segEnd;
                    }
                    bpCursor = localCursor;
                }
            }
        }

        this.params.rfSpoilTrOffset = prevTrOffset;

        const result = {
            timeSteps,
            signals,
            spinHistory,
            sequenceRF,
            sequenceGrad,
            sequenceGradX,
            sequenceGradY,
            sequenceGradZ,
            sequenceADC,
            totalPD
        };

        if (prepResult) {
            result.preparation = prepResult;
        }
        if (coilSignals) {
            result.coilSignals = coilSignals;
        }
        if (rawSums) {
            result.rawSums = { sumMx: sumMxArr, sumMy: sumMyArr, sumMz: sumMzArr };
        }
        if (!recordHistory || this.params.returnFinalMagnetization) {
            result.finalMagnetization = { Mx, My, Mz };
        }

        return result;
    }
}

// Export for browser & Node.js
if (typeof module !== 'undefined' && module.exports) {
    module.exports = BlochSimulator;
} else {
    window.BlochSimulator = BlochSimulator;
}
