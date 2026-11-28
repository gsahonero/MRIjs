# MRIjs API Reference

Every core module in MRIjs uses a **dual Browser / CommonJS** pattern:
- **In Node.js**: `const BlochSimulator = require('./bloch.js');`
- **In the Browser**: Loaded via `<script>` tags and attached to `window` (`window.BlochSimulator`, `window.MRIAcquisition`, etc.).

All physical quantities follow explicit units documented below.

---

## 1. `bloch.js` — `BlochSimulator`

Numerical Bloch equation solver using Rodrigues' rotation formula and exact per-step $T_1$/$T_2$ exponential relaxation.

### Constructor
```js
new BlochSimulator(isochromats, simulationTimeMs, dtMs, frameType, scenario, params)
```

| Parameter | Type | Units / Values | Description |
|---|---|---|---|
| `isochromats` | `Array<Spin>` | `{ id, x, T1, T2, PD, w }` | `x` in `[-1, 1]`, `T1`/`T2` in **ms**, `PD` in `[0, 1]`, `w` off-resonance in **Hz** |
| `simulationTimeMs` | `number` | **ms** | Total duration to simulate |
| `dtMs` | `number` | **ms** | Time step (typical: `0.2` ms; adaptive `0.5` ms for $N > 90$) |
| `frameType` | `string` | `'rotating' \| 'lab'` | Rotating frame ($\omega_0 = 0$) or Lab frame ($f_0 = 2\text{ Hz}$) |
| `scenario` | `string` | `'FID' \| 'GRE' \| 'SE' \| 'PULSEQ'` | Pulse sequence type |
| `params` | `Object` | optional | `{ flipAngle, TE, TR, preDelayMs, rampTimeMs, pulseqSequence }` |

### Key Methods
- **`run()`** → `{ timeSteps, signals, spinHistory, sequenceRF, sequenceGrad, sequenceADC }`
  - `timeSteps`: `number[]` in ms (length `Math.ceil(simTime / dt) + 1`).
  - `signals`: `Array<{ t, Mxy, Mz }>` normalized by total `PD`.
  - `spinHistory`: `Array<Array<[Mx, My, Mz]>>` per-step magnetization vectors for every isochromat.
  - `sequenceRF`, `sequenceGrad`, `sequenceADC`: sequence waveform arrays.
- **`getSequenceState(tSec)`** → `{ omegaX, omegaY, G, isAdc?, rfMag? }` at time `tSec` (seconds).
- **`rotateVector(M, unitW, thetaRad)`** → `[rx, ry, rz]` Rodrigues rotation of `M` around unit axis `unitW`.

### Example
```js
const BlochSimulator = require('./bloch.js');

const spins = [
  { id: 's1', x: -0.5, T1: 800, T2: 80, PD: 1.0, w: -10 },
  { id: 's2', x:  0.5, T1: 800, T2: 80, PD: 1.0, w:  10 }
];
const sim = new BlochSimulator(spins, 100, 0.2, 'rotating', 'SE', { TE: 60, TR: 150 });
const { signals } = sim.run();
console.log('Echo at TE=60ms:', signals[Math.round(60 / 0.2)].Mxy);
```

---

## 2. `bloch-gpu.js` — `BlochSimulatorGPU` (WebGPU + Automatic CPU Fallback)

Exports `{ BlochSimulatorGPU }`. Runs the exact same Bloch physics on the GPU using two WGSL compute passes (register-resident Rodrigues 3D / exact 2D $z$-rotation + shared-memory workgroup reduction + per-step reduction), automatically falling back to CPU `BlochSimulator` if WebGPU is unavailable or if per-spin `recordHistory: true` is requested.

### Key Methods
- **`BlochSimulatorGPU.isSupported()`** → `boolean`
- **`await BlochSimulatorGPU.init(options?)`** → `{ available, device?, adapterInfo?, pipelines?, reason? }`
- **`await BlochSimulatorGPU.run(isochromats, simulationTimeMs, dtMs, frameType, scenario, params)`** → `{ timeSteps, signals, sequenceRF, sequenceGrad, sequenceADC, totalPD, simulatedSpins, backend, chunksExecuted, timingMs }`
  - `backend`: `'webgpu'` or `'cpu-fallback'`.
  - Automatically chunks large ensembles (e.g., `8,000,000` isochromats) to fit within `device.limits.maxStorageBufferBindingSize` (~100 MB peak VRAM).

### Example
```js
const soa = BlochSimulator.createSoAEnsemble(1_000_000, { precision: 'f32' });
const res = await BlochSimulatorGPU.run(soa, 200, 0.2, 'rotating', 'GRE', {
  flipAngle: 90, TE: 40, TR: 100
});
console.log(res.backend, res.simulatedSpins, res.timingMs);
```

---

## 3. `pulseq.js` — Pulseq `.seq` Parser & Sequence Runtime

Exports `{ PulseqParser, PulseqSequence, decompressPulseqShape, compressPulseqShape }`.

- **`PulseqParser.parse(seqText)`** → `PulseqSequence`
  - Parses `[VERSION]`, `[DEFINITIONS]`, `[BLOCKS]`, `[RF]`, `[TRAP]`, `[GRADIENTS]`, `[ADC]`, `[DELAYS]`, and `[SHAPES]` (Pulseq v1.2–v1.5).
- **`PulseqSequence` methods**:
  - `getStateAt(tSec)` → `{ omegaX, omegaY, G, isAdc, rfMag }`
  - `findBlockAt(tSec)` → active block descriptor or `null`
  - `getSummary()` → `{ name, version, totalDurationMs, numBlocks, numRfPulses, numGradients, numAdcReadouts, fov }`
- **Built-in sample generators (static on `PulseqSequence`)**:
  - `PulseqSequence.createSampleFid(flipAngleDeg = 90, durationMs = 200)`
  - `PulseqSequence.createSampleGRE(flipAngleDeg = 90, teMs = 40, trMs = 100)`
  - `PulseqSequence.createSampleSE(teMs = 60, trMs = 150)`
  - `PulseqSequence.createSampleSinc(flipAngleDeg = 90, durationMs = 100)`
- **Shape codecs**:
  - `compressPulseqShape(samples)` → compressed derivative run-length array.
  - `decompressPulseqShape(shapeData, numSamples, forceDecompression = false)` → reconstructed `Float64Array`/`number[]`.

---

## 3. `phantoms.js` — Digital Phantoms & Tissue Definitions

Exports `{ TISSUE_DEFS, PHANTOM_PRESETS, BRAINWEB_AXIAL_24, createPhantom }` (browser: `window.MRI_PHANTOMS`).

- **`createPhantom(presetKey, density?)`** → `Array<Spin>`
  - Available `presetKey` values: `'line_default'`, `'brainweb'`, `'shepp_logan'`, `'sphere'`, `'circle'`, `'square'`, `'water_fat'`, `'inhomog_fan'`.
  - Unknown keys safely fall back to `'line_default'`. Extreme densities are automatically clamped to safe bounds per preset.
- **`TISSUE_DEFS`**: Predefined tissue relaxation presets (`csf`, `gm`, `wm`, `fat`, `muscle`, `core`, `shell`) with `{ group, T1, T2, PD, w, color }`.

---

## 4. `noise.js` — `MRINoise`

Exports `{ MRINoise }`. Deterministic complex Gaussian noise generator for 2D k-space using a seeded Park-Miller LCG + Box-Muller transform.

```js
const { MRINoise } = require('./noise.js');
const noise = new MRINoise(1337);
const { re, im, sigma } = noise.addComplexGaussianNoise(kRe, kIm, {
  noiseLevel: 0.15, // relative to peak |K| / sqrt(0.25 * H * W)
  seed: 42
});
```

---

## 5. `acquisition.js` — `MRIAcquisition`

Exports `{ MRIAcquisition }`. Rasterizes isochromats onto an $N \times N$ Cartesian grid, applies analytical steady-state/echo contrast weighting, computes the forward 2D DFT, and optionally injects complex noise.

- **`new MRIAcquisition(noiseModel = null)`**
- **`computeSpinWeight(spin, seqParams)`** → scalar weight for `'SE'`, `'GRE'`, or `'FID'`.
- **`acquire2D(spins, opts)`** → `{ kspaceRe, kspaceIm, kspaceLogMag, matrixSize, noiseSigma, meta }`
  - `opts`: `{ matrixSize = 32 (clamped 8..64), scenario = 'SE', TE = 60, TR = 500, flipAngle = 90, noiseLevel = 0, seed = 1337 }`.

---

## 6. `reconstruction.js` — `MRIReconstruction`

Exports `{ MRIReconstruction }`. Reconstructs 2D magnitude and phase images from Cartesian k-space via 2D Inverse DFT.

- **`reconstruct2D(kspaceRe, kspaceIm, opts = {})`** → `{ imageMag, imagePhase, matrixSize }`
  - `opts.apodize` (`boolean`): applies a separable 2D Hamming window in k-space prior to IDFT to reduce Gibbs ringing.

---

## 7. `mri-plots.js` — `AbstractPlotBackend` & `MRIPlots`

Exports `{ AbstractPlotBackend, MRIPlots }`. KomaMRIPlots-inspired declarative plotting layer backed by Plotly.js.

- **`AbstractPlotBackend`**: Abstract base class enforcing the plotting contract (`plot_seq`, `plot_signal`, `plot_isochromats`, `plot_isochromats_2d`, `plot_kspace`, `plot_image`, `plot_spectrum`, `plot_line`, `plot_bar`, `purge`). Direct instantiation throws `TypeError`.
- **`MRIPlots`**: Concrete Plotly.js implementation accepting an optional `defaultTheme` override in `new MRIPlots(theme)`.

---

## 9. Core Widget Architecture (`workshop/widget-*.js`)

The widget architecture and declarative descriptors are **core, general-purpose components of MRIjs** that can be embedded in any web application, notebook, or interactive course (`workshop.html` is one concrete consumer of this layer):

- **`workshop/widget-architecture.js`**: Defines `AbstractWidgetDescriptor`, `WidgetDescriptor`, `AbstractWidgetInterpreter`, `AbstractWidgetUI`, `HtmlWidgetUI`, and the singleton `widgetRegistry`.
- **`workshop/widget-interpreters.js`**: Reusable physics simulation interpreters registered via `widgetRegistry.register(name, cls)`.
- **`workshop/widget-descriptors.js`**: Declarative catalog (`WORKSHOP_DESCRIPTORS`) binding controls, default state, playback settings, engine names, and `MRIPlots` views.
