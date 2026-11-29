/**
 * MRIAcquisition: Modular 2D k-space acquisition engine for MRIjs.
 * Supports:
 *  - Analytical steady-state / echo contrast weighting + fast radix-2 2D FFT (acquire2D).
 *  - Full Bloch-simulation 2D Cartesian k-space acquisition (acquire2DBloch) using
 *    BlochSimulator with 2D phase/frequency encoding gradients and complex ADC sampling.
 */
(function (global) {
    'use strict';

    const NoiseMod = (typeof module !== 'undefined' && module.exports)
        ? require('./noise.js').MRINoise
        : global.MRINoise;

    const BlochMod = (typeof module !== 'undefined' && module.exports)
        ? require('./bloch.js')
        : global.BlochSimulator;

    const PrepMod = (typeof module !== 'undefined' && module.exports)
        ? require('./preparation.js')
        : global.MRIPreparation;

    function isPowerOf2(n) {
        return n > 0 && (n & (n - 1)) === 0;
    }

    /**
     * Iterative Cooley-Tukey radix-2 1D FFT (forward, sign = -1).
     * Falls back to O(N^2) DFT for non-power-of-2 sizes (e.g., 24).
     */
    function fft1D(re, im) {
        const N = re.length;
        if (!isPowerOf2(N)) {
            return dft1D(re, im);
        }

        const outRe = new Float64Array(re);
        const outIm = new Float64Array(im);

        // Bit-reversal permutation
        let j = 0;
        for (let i = 1; i < N; i++) {
            let bit = N >> 1;
            while (j & bit) {
                j ^= bit;
                bit >>= 1;
            }
            j ^= bit;
            if (i < j) {
                const tr = outRe[i]; outRe[i] = outRe[j]; outRe[j] = tr;
                const ti = outIm[i]; outIm[i] = outIm[j]; outIm[j] = ti;
            }
        }

        // Butterfly stages
        for (let len = 2; len <= N; len <<= 1) {
            const half = len >> 1;
            const ang = (-2.0 * Math.PI) / len;
            const wStepRe = Math.cos(ang);
            const wStepIm = Math.sin(ang);
            for (let i = 0; i < N; i += len) {
                let wRe = 1.0;
                let wIm = 0.0;
                for (let k = 0; k < half; k++) {
                    const evenIdx = i + k;
                    const oddIdx = evenIdx + half;
                    const tRe = wRe * outRe[oddIdx] - wIm * outIm[oddIdx];
                    const tIm = wRe * outIm[oddIdx] + wIm * outRe[oddIdx];
                    outRe[oddIdx] = outRe[evenIdx] - tRe;
                    outIm[oddIdx] = outIm[evenIdx] - tIm;
                    outRe[evenIdx] += tRe;
                    outIm[evenIdx] += tIm;
                    const nextWRe = wRe * wStepRe - wIm * wStepIm;
                    wIm = wRe * wStepIm + wIm * wStepRe;
                    wRe = nextWRe;
                }
            }
        }

        return { re: outRe, im: outIm };
    }

    function dft1D(re, im) {
        const N = re.length;
        const outRe = new Float64Array(N);
        const outIm = new Float64Array(N);
        for (let k = 0; k < N; k++) {
            let sr = 0, si = 0;
            const base = (-2 * Math.PI * k) / N;
            for (let n = 0; n < N; n++) {
                const ang = base * n;
                const c = Math.cos(ang), s = Math.sin(ang);
                sr += re[n] * c - im[n] * s;
                si += re[n] * s + im[n] * c;
            }
            outRe[k] = sr;
            outIm[k] = si;
        }
        return { re: outRe, im: outIm };
    }

    function dft2D(matRe, matIm) {
        const H = matRe.length;
        const W = matRe[0].length;
        const tmpRe = Array.from({ length: H }, () => new Float64Array(W));
        const tmpIm = Array.from({ length: H }, () => new Float64Array(W));
        for (let y = 0; y < H; y++) {
            const row = fft1D(matRe[y], matIm[y]);
            tmpRe[y] = row.re;
            tmpIm[y] = row.im;
        }
        const outRe = Array.from({ length: H }, () => new Float64Array(W));
        const outIm = Array.from({ length: H }, () => new Float64Array(W));
        const colRe = new Float64Array(H);
        const colIm = new Float64Array(H);
        for (let x = 0; x < W; x++) {
            for (let y = 0; y < H; y++) {
                colRe[y] = tmpRe[y][x];
                colIm[y] = tmpIm[y][x];
            }
            const col = fft1D(colRe, colIm);
            for (let y = 0; y < H; y++) {
                outRe[y][x] = col.re[y];
                outIm[y][x] = col.im[y];
            }
        }
        return { re: outRe, im: outIm };
    }

    function fftShift2D(mat) {
        const H = mat.length, W = mat[0].length;
        const halfH = Math.floor(H / 2), halfW = Math.floor(W / 2);
        const out = Array.from({ length: H }, () => new Float64Array(W));
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                out[(y + halfH) % H][(x + halfW) % W] = mat[y][x];
            }
        }
        return out;
    }

    class MRIAcquisition {
        constructor(noiseModel = null) {
            this.noiseModel = noiseModel || (NoiseMod ? new NoiseMod() : null);
        }

        /**
         * Analytical steady-state / echo contrast weighting for an isochromat.
         */
        computeSpinWeight(spin, seqParams = {}) {
            const scenario = seqParams.scenario || 'SE';
            const TE = Number(seqParams.TE || 60);
            const TR = Number(seqParams.TR || 500);
            const flipRad = ((Number(seqParams.flipAngle || 90)) * Math.PI) / 180;
            const T1 = Math.max(1, Number(spin.T1 || 800));
            const T2 = Math.max(1, Number(spin.T2 || 80));
            const PD = Number(spin.PD !== undefined ? spin.PD : 1.0);

            const E1 = Math.exp(-TR / T1);
            if (scenario === 'GRE') {
                const T2star = T2 * 0.6;
                const denom = 1 - E1 * Math.cos(flipRad);
                const ss = denom > 1e-6 ? ((1 - E1) * Math.sin(flipRad)) / denom : Math.sin(flipRad);
                return PD * Math.max(0, ss) * Math.exp(-TE / T2star);
            }
            if (scenario === 'FID') {
                return PD * Math.sin(flipRad) * Math.exp(-10 / T2);
            }
            // SE (default)
            return PD * (1 - E1) * Math.exp(-TE / T2);
        }

        /**
         * Acquires a 2D N×N Cartesian k-space from a list of spins (analytical contrast + 2D FFT).
         * @param {Array<Object>} spins
         * @param {Object} opts - { matrixSize, scenario, TE, TR, flipAngle, noiseLevel, seed }
         */
        acquire2D(spins, opts = {}) {
            const N = Math.max(8, Math.min(256, Number(opts.matrixSize || 32)));
            const objRe = Array.from({ length: N }, () => new Float64Array(N));
            const objIm = Array.from({ length: N }, () => new Float64Array(N));
            const counts = Array.from({ length: N }, () => new Uint32Array(N));

            const isSoA = Boolean(spins && !Array.isArray(spins) && typeof spins.count === 'number');
            const total = isSoA ? spins.count : (spins ? spins.length : 0);

            // Rasterize isochromats onto N×N FOV [-1, 1] x [-1, 1]
            if (isSoA) {
                const spinObj = { T1: 800, T2: 80, PD: 1.0, w: 0 };
                for (let idx = 0; idx < total; idx++) {
                    const sx = spins.x[idx];
                    const sy = spins.y ? spins.y[idx] : 0;
                    const ix = Math.round(((sx + 1.0) * 0.5) * (N - 1));
                    const iy = Math.round(((sy + 1.0) * 0.5) * (N - 1));
                    if (ix < 0 || ix >= N || iy < 0 || iy >= N) continue;
                    spinObj.T1 = spins.T1[idx];
                    spinObj.T2 = spins.T2[idx];
                    spinObj.PD = spins.PD[idx];
                    spinObj.w = spins.w[idx];
                    const w = this.computeSpinWeight(spinObj, opts);
                    const phase = opts.scenario === 'GRE' ? 2 * Math.PI * spinObj.w * ((opts.TE || 60) / 1000) : 0;
                    objRe[iy][ix] += w * Math.cos(phase);
                    objIm[iy][ix] += w * Math.sin(phase);
                    counts[iy][ix] += 1;
                }
            } else {
                for (const s of (spins || [])) {
                    const ix = Math.round(((s.x + 1.0) * 0.5) * (N - 1));
                    const iy = Math.round((((s.y || 0) + 1.0) * 0.5) * (N - 1));
                    if (ix < 0 || ix >= N || iy < 0 || iy >= N) continue;
                    const w = this.computeSpinWeight(s, opts);
                    const phase = opts.scenario === 'GRE' ? 2 * Math.PI * (s.w || 0) * ((opts.TE || 60) / 1000) : 0;
                    objRe[iy][ix] += w * Math.cos(phase);
                    objIm[iy][ix] += w * Math.sin(phase);
                    counts[iy][ix] += 1;
                }
            }

            // Average co-located spins in the same voxel
            for (let y = 0; y < N; y++) {
                for (let x = 0; x < N; x++) {
                    if (counts[y][x] > 1) {
                        objRe[y][x] /= counts[y][x];
                        objIm[y][x] /= counts[y][x];
                    }
                }
            }

            // Forward 2D FFT/DFT -> Cartesian k-space
            let k = dft2D(objRe, objIm);
            return this._finalizeKspace(k, N, opts, 'analytical');
        }

        /**
         * Acquires a 2D N×N Cartesian k-space using full Bloch simulation (BlochSimulator)
         * across N phase-encoding TR lines with frequency-encoding readout gradients.
         *
         * @param {Array<Object>} spins
         * @param {Object} opts - { matrixSize, scenario, TE, TR, flipAngle, noiseLevel, seed, rfDurationMs, readoutMs }
         */
        acquire2DBloch(spins, opts = {}) {
            if (!BlochMod) {
                throw new Error('BlochSimulator is required for acquire2DBloch.');
            }
            const N = Math.max(8, Math.min(256, Number(opts.matrixSize || 32)));
            const isSoA = Boolean(spins && !Array.isArray(spins) && typeof spins.count === 'number');
            const spinList = spins || [];
            const scenario = opts.scenario === 'GRE' ? 'GRE' : 'SE';
            const TE = Math.max(10, Number(opts.TE || 40));
            const TR = Math.max(TE + 15, Number(opts.TR || 500));
            const flipAngleDeg = Number(opts.flipAngle !== undefined ? opts.flipAngle : 90);
            const flipRad = (flipAngleDeg * Math.PI) / 180.0;

            const rfDurMs = Number(opts.rfDurationMs || 1.0);
            const rfDurS = rfDurMs * 0.001;
            const readoutMs = Math.min(TE - rfDurMs - 1.0, Number(opts.readoutMs || Math.max(4.0, Math.min(12.0, TE * 0.4))));
            const readoutS = readoutMs * 0.001;
            const dtMs = readoutMs / N;
            const dtS = dtMs * 0.001;

            const M = isSoA ? spins.count : spinList.length;
            const kRe = Array.from({ length: N }, () => new Float64Array(N));
            const kIm = Array.from({ length: N }, () => new Float64Array(N));

            if (M === 0) {
                return this._finalizeKspace({ re: kRe, im: kIm }, N, opts, 'bloch-2d');
            }

            // Precompute effective FOV spacing matching pixel grid [-1, 1] with N-1 steps
            const dx = 2.0 / (N - 1);
            const effFov = N * dx;
            const twoPi = 2.0 * Math.PI;
            const kStepRad = twoPi / effFov; // rad/unit per k-space index step

            // Steady-state longitudinal magnetization factor per spin from TR & flipAngle
            const ssScale = new Float64Array(M);
            const xArr = new Float64Array(M);
            const yArr = new Float64Array(M);
            const zArr = new Float64Array(M);
            const t1Arr = new Float64Array(M);
            const t2Arr = new Float64Array(M);
            const pdArr = new Float64Array(M);
            const wArr = new Float64Array(M);
            let totalPD = 0.0;

            const usePrep = Boolean(opts.preparation && opts.preparation.type && opts.preparation.type !== 'none' && PrepMod);
            for (let i = 0; i < M; i++) {
                const t1 = Math.max(1, isSoA ? spins.T1[i] : Number(spinList[i].T1 || 800));
                const pd = isSoA ? spins.PD[i] : Number(spinList[i].PD !== undefined ? spinList[i].PD : 1.0);
                const E1 = Math.exp(-TR / t1);
                if (usePrep) {
                    ssScale[i] = 1.0;
                } else if (scenario === 'GRE') {
                    const denom = 1.0 - E1 * Math.cos(flipRad);
                    ssScale[i] = denom > 1e-6 ? ((1.0 - E1) / denom) : 1.0;
                } else {
                    ssScale[i] = 1.0 - E1;
                }
                xArr[i] = isSoA ? spins.x[i] : Number(spinList[i].x || 0);
                yArr[i] = isSoA ? (spins.y ? spins.y[i] : 0) : Number(spinList[i].y || 0);
                zArr[i] = isSoA ? (spins.z ? spins.z[i] : 0) : Number(spinList[i].z || 0);
                t1Arr[i] = t1;
                t2Arr[i] = Math.max(1, isSoA ? spins.T2[i] : Number(spinList[i].T2 || 80));
                pdArr[i] = pd * ssScale[i];
                wArr[i] = isSoA ? spins.w[i] : Number(spinList[i].w || 0);
                totalPD += pdArr[i];
            }

            const soaSpins = {
                count: M,
                x: xArr,
                y: yArr,
                z: zArr,
                T1: t1Arr,
                T2: t2Arr,
                PD: pdArr,
                w: wArr,
                isSoA: true
            };

            let preparedInitMag = null;
            if (usePrep) {
                preparedInitMag = PrepMod.prepare(soaSpins, opts.preparation, {
                    scenario,
                    flipAngle: flipAngleDeg,
                    TE,
                    TR,
                    rfDurationMs: rfDurMs,
                    frameType: 'rotating',
                    precision: 'f64'
                }).initialMagnetization;
            }

            const rfCenterS = 0.5 * rfDurS;
            const teS = TE * 0.001;
            const echoCenterS = rfCenterS + teS;
            const readStartS = echoCenterS - 0.5 * readoutS;
            const readEndS = echoCenterS + 0.5 * readoutS;
            const refCenterS = rfCenterS + 0.5 * teS;
            const refStartS = refCenterS - 0.5 * rfDurS;
            const refEndS = refCenterS + 0.5 * rfDurS;

            // Phase/prewinder window after excitation RF (or after 180° for SE)
            const prepStartS = scenario === 'SE' ? refEndS : rfDurS;
            const prepDurS = Math.max(1e-4, readStartS - prepStartS);

            // Readout gradient amplitude (negative sign aligns Bloch +i*omega*t with DFT e^{-i*2*pi*k*x})
            const gxRead = -(N * kStepRad) / readoutS;
            // Prewinder area brings kx from 0 to -N/2 * kStepRad (plus tiny +0.5*dtS offset so samples fall at sample centers)
            const gxPre = (0.5 * N * kStepRad) / prepDurS;

            const halfN = Math.floor(N / 2);
            const simDurMs = (readEndS + dtS) * 1000.0;
            const omegaEx = flipRad / rfDurS;
            const omegaRef = Math.PI / rfDurS;

            for (let row = 0; row < N; row++) {
                const kyIdx = row < halfN ? row : row - N; // DFT index ordering: 0..N/2-1, -N/2..-1
                const gyPhase = (-kyIdx * kStepRad) / prepDurS;

                const sim = new BlochMod(soaSpins, simDurMs, dtMs, 'rotating', scenario, {
                    precision: 'f64',
                    rfDurationMs: rfDurMs,
                    TE,
                    TR,
                    initialMagnetization: preparedInitMag || undefined,
                    recordHistory: false,
                    returnRawSums: true,
                    adaptive: true,
                    rfSubStepMs: Math.max(0.1, rfDurMs * 0.25),
                    breakpoints: scenario === 'SE'
                        ? [0, rfDurS, refStartS, refEndS, prepStartS, readStartS, readEndS]
                        : [0, rfDurS, prepStartS, readStartS, readEndS],
                    customStateFn: (tEff) => {
                        let omegaX = 0.0;
                        let omegaY = 0.0;
                        let Gx = 0.0;
                        let Gy = 0.0;
                        let isAdc = false;

                        if (tEff >= 0 && tEff < rfDurS) {
                            omegaX = omegaEx;
                        } else if (scenario === 'SE' && tEff >= refStartS && tEff < refEndS) {
                            omegaY = omegaRef;
                        } else if (tEff >= prepStartS && tEff < readStartS) {
                            Gx = gxPre;
                            Gy = gyPhase;
                        } else if (tEff >= readStartS && tEff < readEndS) {
                            Gx = gxRead;
                            isAdc = true;
                        }
                        return { omegaX, omegaY, Gx, Gy, Gz: 0.0, isAdc };
                    }
                });

                const res = sim.run();
                const sumMx = res.rawSums.sumMx;
                const sumMy = res.rawSums.sumMy;

                for (let col = 0; col < N; col++) {
                    const kxIdx = col < halfN ? col : col - N;
                    // Sample at the exact time corresponding to kxIdx = -N/2 .. N/2-1
                    const kxOffset = kxIdx + halfN; // 0 .. N-1 from start of readout
                    const sampleT = readStartS + kxOffset * dtS;
                    const stepIdx = Math.min(sumMx.length - 1, Math.max(0, Math.round(sampleT / dtS)));

                    // Rotate excitation phase (-90 deg around +x puts M along -y, shift to +x/+re)
                    // and shift spatial origin from x=0 to x=-1 (matching ix=0 in MRIReconstruction)
                    const reRaw = sumMy[stepIdx] !== undefined ? -sumMy[stepIdx] : 0.0;
                    const imRaw = sumMx[stepIdx] !== undefined ? sumMx[stepIdx] : 0.0;
                    const originShift = (kxIdx + kyIdx) * Math.PI * ((N - 1) / N);
                    const cs = Math.cos(originShift);
                    const sn = Math.sin(originShift);
                    kRe[row][col] = reRaw * cs - imRaw * sn;
                    kIm[row][col] = reRaw * sn + imRaw * cs;
                }
            }

            return this._finalizeKspace({ re: kRe, im: kIm }, N, opts, 'bloch-2d', totalPD);
        }

        _finalizeKspace(k, N, opts, engine, totalPD = null) {
            let noiseSigma = 0;
            let kOut = k;

            if (this.noiseModel && Number(opts.noiseLevel || 0) > 0) {
                const noisy = this.noiseModel.addComplexGaussianNoise(k.re, k.im, {
                    noiseLevel: Number(opts.noiseLevel),
                    seed: opts.seed || 1337
                });
                kOut = { re: noisy.re, im: noisy.im };
                noiseSigma = noisy.sigma;
            }

            const kMag = kOut.re.map((row, y) => Float64Array.from(row, (v, x) => Math.log1p(Math.hypot(v, kOut.im[y][x]))));
            const kspaceLogMag = fftShift2D(kMag).map(r => Array.from(r));

            return {
                kspaceRe: kOut.re,
                kspaceIm: kOut.im,
                kspaceLogMag,
                matrixSize: N,
                noiseSigma,
                meta: {
                    engine,
                    scenario: opts.scenario || 'SE',
                    TE: opts.TE || 60,
                    TR: opts.TR || 500,
                    noiseLevel: Number(opts.noiseLevel || 0),
                    totalPD
                }
            };
        }
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { MRIAcquisition, fft1D, dft2D };
    }
    global.MRIAcquisition = MRIAcquisition;
})(typeof window !== 'undefined' ? window : globalThis);
