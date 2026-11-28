/**
 * MRINoise: Modular complex Gaussian noise model for k-space acquisition.
 */
(function (global) {
    'use strict';

    class MRINoise {
        constructor(seed = 1337) {
            this.seed = seed;
        }

        _createRng(seed) {
            let s = (seed || this.seed) % 2147483647;
            if (s <= 0) s += 2147483646;
            return () => {
                s = (s * 16807) % 2147483647;
                return (s - 1) / 2147483646;
            };
        }

        /**
         * Adds zero-mean complex Gaussian noise to a 2D k-space matrix.
         * @param {Array<Float64Array>} kRe
         * @param {Array<Float64Array>} kIm
         * @param {Object} opts - { noiseLevel: 0..1 (relative to max |K| / sqrt(N)), seed? }
         */
        addComplexGaussianNoise(kRe, kIm, opts = {}) {
            const level = Math.max(0, Number(opts.noiseLevel || 0));
            const H = kRe.length;
            const W = kRe[0].length;
            const outRe = kRe.map(r => new Float64Array(r));
            const outIm = kIm.map(r => new Float64Array(r));

            if (level <= 0) {
                return { re: outRe, im: outIm, sigma: 0 };
            }

            let peakMag = 0;
            for (let y = 0; y < H; y++) {
                for (let x = 0; x < W; x++) {
                    const m = Math.hypot(kRe[y][x], kIm[y][x]);
                    if (m > peakMag) peakMag = m;
                }
            }

            // Scale k-space noise so reconstructed image-domain noise std ~ level * max(image)
            const sigma = (level * peakMag) / Math.sqrt(H * W * 0.25);
            const rng = this._createRng(opts.seed || this.seed);

            for (let y = 0; y < H; y++) {
                for (let x = 0; x < W; x++) {
                    const u1 = Math.max(1e-7, rng());
                    const u2 = rng();
                    const r = Math.sqrt(-2.0 * Math.log(u1)) * sigma;
                    const theta = 2.0 * Math.PI * u2;
                    outRe[y][x] += r * Math.cos(theta);
                    outIm[y][x] += r * Math.sin(theta);
                }
            }

            return { re: outRe, im: outIm, sigma };
        }
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { MRINoise };
    }
    global.MRINoise = MRINoise;
})(typeof window !== 'undefined' ? window : globalThis);
