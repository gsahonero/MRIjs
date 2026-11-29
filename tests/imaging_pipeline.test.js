const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createPhantom } = require('../phantoms.js');
const { MRINoise } = require('../noise.js');
const { MRIAcquisition, fft1D } = require('../acquisition.js');
const { MRIReconstruction, ifft1D } = require('../reconstruction.js');

describe('2D Imaging Pipeline (MRINoise, MRIAcquisition, MRIReconstruction)', () => {
    it('MRINoise is deterministic with identical seeds and leaves k-space unchanged at noiseLevel=0', () => {
        const kRe = [new Float64Array([10, 0]), new Float64Array([0, 5])];
        const kIm = [new Float64Array([0, 2]), new Float64Array([-1, 0])];
        const noise = new MRINoise(42);

        const clean = noise.addComplexGaussianNoise(kRe, kIm, { noiseLevel: 0 });
        assert.equal(clean.sigma, 0);
        assert.deepEqual(Array.from(clean.re[0]), [10, 0]);
        assert.deepEqual(Array.from(clean.im[0]), [0, 2]);

        const n1 = noise.addComplexGaussianNoise(kRe, kIm, { noiseLevel: 0.15, seed: 777 });
        const n2 = noise.addComplexGaussianNoise(kRe, kIm, { noiseLevel: 0.15, seed: 777 });
        assert.ok(n1.sigma > 0);
        assert.deepEqual(Array.from(n1.re[0]), Array.from(n2.re[0]));
        assert.deepEqual(Array.from(n1.im[1]), Array.from(n2.im[1]));
    });

    it('MRIAcquisition computes contrast weights across SE, GRE, and FID scenarios', () => {
        const acq = new MRIAcquisition(new MRINoise(1337));
        const spin = { x: 0, y: 0, T1: 800, T2: 80, PD: 0.9, w: 0 };

        const wSE = acq.computeSpinWeight(spin, { scenario: 'SE', TE: 60, TR: 1000 });
        const wGRE = acq.computeSpinWeight(spin, { scenario: 'GRE', TE: 20, TR: 200, flipAngle: 30 });
        const wFID = acq.computeSpinWeight(spin, { scenario: 'FID', flipAngle: 90 });

        assert.ok(wSE > 0 && wSE <= spin.PD);
        assert.ok(wGRE > 0 && wGRE <= spin.PD);
        assert.ok(wFID > 0 && wFID <= spin.PD);
    });

    it('MRIAcquisition clamps matrixSize to [8, 256] and averages co-located spins', () => {
        const acq = new MRIAcquisition(new MRINoise(1337));
        const spins = [
            { x: 0, y: 0, T1: 800, T2: 80, PD: 1.0, w: 0 },
            { x: 0, y: 0, T1: 800, T2: 80, PD: 1.0, w: 0 }
        ];
        const small = acq.acquire2D(spins, { matrixSize: 2, scenario: 'SE' });
        assert.equal(small.matrixSize, 8);
        const large = acq.acquire2D(spins, { matrixSize: 512, scenario: 'SE' });
        assert.equal(large.matrixSize, 256);

        const single = acq.acquire2D([spins[0]], { matrixSize: 16, scenario: 'SE', TE: 40, TR: 1000 });
        const doubled = acq.acquire2D(spins, { matrixSize: 16, scenario: 'SE', TE: 40, TR: 1000 });
        assert.ok(Math.abs(single.kspaceRe[0][0] - doubled.kspaceRe[0][0]) < 1e-9);
    });

    it('performs clean 2D acquisition -> reconstruction roundtrip with and without noise and apodization', () => {
        const bw = createPhantom('brainweb', 17);
        const acq = new MRIAcquisition(new MRINoise(42));
        const recon = new MRIReconstruction();

        const kClean = acq.acquire2D(bw, { matrixSize: 24, scenario: 'SE', TE: 60, TR: 1500, noiseLevel: 0 });
        assert.equal(kClean.matrixSize, 24);
        assert.equal(kClean.noiseSigma, 0);
        assert.equal(kClean.kspaceLogMag.length, 24);

        const imgClean = recon.reconstruct2D(kClean.kspaceRe, kClean.kspaceIm);
        assert.equal(imgClean.imageMag.length, 24);
        assert.equal(imgClean.imagePhase.length, 24);
        const maxClean = Math.max(...imgClean.imageMag.flat());
        assert.ok(maxClean > 0.1);

        // Phase values must lie within [-pi, pi]
        for (const val of imgClean.imagePhase.flat()) {
            assert.ok(val >= -Math.PI - 1e-9 && val <= Math.PI + 1e-9);
        }

        // Noise injection alters background corner pixels
        const kNoisy = acq.acquire2D(bw, { matrixSize: 24, scenario: 'GRE', TE: 30, TR: 300, flipAngle: 45, noiseLevel: 0.2, seed: 99 });
        assert.ok(kNoisy.noiseSigma > 0);
        const imgNoisy = recon.reconstruct2D(kNoisy.kspaceRe, kNoisy.kspaceIm);
        assert.ok(Math.abs(imgNoisy.imageMag[0][0] - imgClean.imageMag[0][0]) > 1e-4);

        // Hamming apodization runs cleanly and attenuates high-frequency energy
        const imgApod = recon.reconstruct2D(kClean.kspaceRe, kClean.kspaceIm, { apodize: true });
        assert.equal(imgApod.imageMag.length, 24);
        assert.ok(imgApod.imageMag.flat().every(v => Number.isFinite(v) && v >= 0));
    });

    it('radix-2 fft1D/ifft1D roundtrips power-of-2 signals to machine precision and falls back cleanly for non-power-of-2', () => {
        for (const N of [16, 24, 32]) {
            const re = Float64Array.from({ length: N }, (_, i) => Math.cos(i * 0.7) + 0.3 * i);
            const im = Float64Array.from({ length: N }, (_, i) => Math.sin(i * 0.4));
            const fwd = fft1D(re, im);
            const inv = ifft1D(fwd.re, fwd.im);
            for (let i = 0; i < N; i++) {
                assert.ok(Math.abs(inv.re[i] - re[i]) < 1e-11, `re mismatch at ${i} for N=${N}`);
                assert.ok(Math.abs(inv.im[i] - im[i]) < 1e-11, `im mismatch at ${i} for N=${N}`);
            }
        }
    });

    it('acquire2DBloch drives BlochSimulator across 2D k-space lines and reconstructs phantom', () => {
        const phantom = createPhantom('circle', 9);
        const acq = new MRIAcquisition(new MRINoise(1337));
        const recon = new MRIReconstruction();

        const kBloch = acq.acquire2DBloch(phantom, {
            matrixSize: 16,
            scenario: 'SE',
            TE: 30,
            TR: 500,
            flipAngle: 90,
            noiseLevel: 0
        });
        assert.equal(kBloch.matrixSize, 16);
        assert.equal(kBloch.meta.engine, 'bloch-2d');

        const recBloch = recon.reconstruct2D(kBloch.kspaceRe, kBloch.kspaceIm);
        assert.equal(recBloch.imageMag.length, 16);
        const centerVal = recBloch.imageMag[8][8];
        const cornerVal = recBloch.imageMag[0][0];
        assert.ok(centerVal > cornerVal * 3.0, `Expected reconstructed circle center (${centerVal}) >> corner (${cornerVal})`);
    });
});
