const assert = require('assert');
const { createPhantom } = require('./phantoms.js');
const { MRINoise } = require('./noise.js');
const { MRIAcquisition } = require('./acquisition.js');
const { MRIReconstruction } = require('./reconstruction.js');

console.log('Running Modular Imaging Pipeline Tests (phantoms, noise, acquisition, reconstruction)...');

// 1. Both BrainWeb (discrete) and Shepp-Logan (analytical) exist and have distinct multi-tissue groups
const bw = createPhantom('brainweb', 17);
const sl = createPhantom('shepp_logan', 15);
const bwGroups = new Set(bw.map(s => s.group));
const slGroups = new Set(sl.map(s => s.group));
assert(bw.length > 100, `BrainWeb should have >100 spins at density 17, got ${bw.length}`);
assert(bwGroups.has('White Matter') && bwGroups.has('Gray Matter') && bwGroups.has('CSF') && bwGroups.has('Muscle / Skin'));
assert(slGroups.has('White Matter') && slGroups.has('Gray Matter') && slGroups.has('CSF') && slGroups.has('Fat / Scalp'));

// 2. Acquisition -> Reconstruction roundtrip without noise
const acq = new MRIAcquisition(new MRINoise(42));
const recon = new MRIReconstruction();

const kClean = acq.acquire2D(bw, { matrixSize: 24, scenario: 'SE', TE: 60, TR: 1500, noiseLevel: 0 });
assert.strictEqual(kClean.matrixSize, 24);
assert.strictEqual(kClean.noiseSigma, 0);

const imgClean = recon.reconstruct2D(kClean.kspaceRe, kClean.kspaceIm);
assert.strictEqual(imgClean.imageMag.length, 24);
const maxClean = Math.max(...imgClean.imageMag.flat());
assert(maxClean > 0.1, 'Reconstructed BrainWeb image should have non-zero signal');

// 3. Noise injection increases background variance
const kNoisy = acq.acquire2D(bw, { matrixSize: 24, scenario: 'SE', TE: 60, TR: 1500, noiseLevel: 0.2, seed: 99 });
assert(kNoisy.noiseSigma > 0, 'Noise sigma should be positive when noiseLevel > 0');
const imgNoisy = recon.reconstruct2D(kNoisy.kspaceRe, kNoisy.kspaceIm);
assert(Math.abs(imgNoisy.imageMag[0][0] - imgClean.imageMag[0][0]) > 1e-4, 'Noise should alter reconstructed corner pixel');

// 4. Hamming apodization runs cleanly
const imgApod = recon.reconstruct2D(kClean.kspaceRe, kClean.kspaceIm, { apodize: true });
assert.strictEqual(imgApod.imageMag.length, 24);

console.log('All modular imaging pipeline tests passed!');
