/**
 * MRIReconstruction: Modular 2D image reconstruction engine from Cartesian k-space.
 * Uses iterative Cooley-Tukey radix-2 IFFT for power-of-2 sizes with DFT fallback.
 */
(function (global) {
    'use strict';

    function isPowerOf2(n) {
        return n > 0 && (n & (n - 1)) === 0;
    }

    /**
     * Iterative Cooley-Tukey radix-2 1D IFFT (normalized by 1/N).
     * Falls back to O(N^2) IDFT for non-power-of-2 sizes (e.g., 24).
     */
    function ifft1D(re, im) {
        const N = re.length;
        if (!isPowerOf2(N)) {
            return idft1D(re, im);
        }

        const outRe = new Float64Array(re);
        const outIm = new Float64Array(im);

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

        for (let len = 2; len <= N; len <<= 1) {
            const half = len >> 1;
            const ang = (2.0 * Math.PI) / len;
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

        const invN = 1.0 / N;
        for (let i = 0; i < N; i++) {
            outRe[i] *= invN;
            outIm[i] *= invN;
        }
        return { re: outRe, im: outIm };
    }

    function idft1D(re, im) {
        const N = re.length;
        const outRe = new Float64Array(N);
        const outIm = new Float64Array(N);
        for (let n = 0; n < N; n++) {
            let sr = 0, si = 0;
            const base = (2 * Math.PI * n) / N;
            for (let k = 0; k < N; k++) {
                const ang = base * k;
                const c = Math.cos(ang), s = Math.sin(ang);
                sr += re[k] * c - im[k] * s;
                si += re[k] * s + im[k] * c;
            }
            outRe[n] = sr / N;
            outIm[n] = si / N;
        }
        return { re: outRe, im: outIm };
    }

    function idft2D(matRe, matIm) {
        const H = matRe.length;
        const W = matRe[0].length;
        const tmpRe = Array.from({ length: H }, () => new Float64Array(W));
        const tmpIm = Array.from({ length: H }, () => new Float64Array(W));
        for (let y = 0; y < H; y++) {
            const row = ifft1D(matRe[y], matIm[y]);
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
            const col = ifft1D(colRe, colIm);
            for (let y = 0; y < H; y++) {
                outRe[y][x] = col.re[y];
                outIm[y][x] = col.im[y];
            }
        }
        return { re: outRe, im: outIm };
    }

    class MRIReconstruction {
        /**
         * Reconstructs 2D magnitude & phase images from acquired k-space.
         * @param {Array<Float64Array>} kspaceRe
         * @param {Array<Float64Array>} kspaceIm
         * @param {Object} opts - { apodize?: boolean }
         */
        reconstruct2D(kspaceRe, kspaceIm, opts = {}) {
            const H = kspaceRe.length;
            const W = kspaceRe[0].length;
            let inRe = kspaceRe;
            let inIm = kspaceIm;

            if (opts.apodize) {
                // Optional Hamming k-space window to reduce Gibbs ringing
                inRe = kspaceRe.map((row, ky) => {
                    const sy = ky > H / 2 ? ky - H : ky;
                    const wy = 0.54 + 0.46 * Math.cos((2 * Math.PI * sy) / H);
                    return Float64Array.from(row, (v, kx) => {
                        const sx = kx > W / 2 ? kx - W : kx;
                        const wx = 0.54 + 0.46 * Math.cos((2 * Math.PI * sx) / W);
                        return v * wx * wy;
                    });
                });
                inIm = kspaceIm.map((row, ky) => {
                    const sy = ky > H / 2 ? ky - H : ky;
                    const wy = 0.54 + 0.46 * Math.cos((2 * Math.PI * sy) / H);
                    return Float64Array.from(row, (v, kx) => {
                        const sx = kx > W / 2 ? kx - W : kx;
                        const wx = 0.54 + 0.46 * Math.cos((2 * Math.PI * sx) / W);
                        return v * wx * wy;
                    });
                });
            }

            const rec = idft2D(inRe, inIm);
            const imageMag = rec.re.map((row, y) =>
                Array.from(row, (v, x) => Math.hypot(v, rec.im[y][x]))
            );
            const imagePhase = rec.re.map((row, y) =>
                Array.from(row, (v, x) => Math.atan2(rec.im[y][x], v))
            );

            return {
                imageMag,
                imagePhase,
                matrixSize: H
            };
        }
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { MRIReconstruction, ifft1D, idft2D };
    }
    global.MRIReconstruction = MRIReconstruction;
})(typeof window !== 'undefined' ? window : globalThis);
