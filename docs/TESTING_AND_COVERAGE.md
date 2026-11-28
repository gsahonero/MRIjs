# Testing & Code Coverage Guide

MRIjs uses **Node.js's built-in test runner (`node:test`) and native V8 code coverage** (`--experimental-test-coverage` with the built-in `lcov` reporter). No external test frameworks or `node_modules` installation are required.

---

## 1. Running Tests Locally

Requires **Node.js ≥ 20** (tested on Node 22 and Node 24).

```bash
# Run dedicated unit & integration test suite (tests/*.test.js)
npm test

# Run tests with V8 coverage summary + generate coverage/lcov.info
npm run test:coverage

# Run legacy standalone verification scripts (physics, imaging, workshop, notebooks, i18n)
npm run test:legacy

# Run everything (coverage suite + legacy scripts)
npm run test:all
```

---

## 2. Test Suite Organization

| Test File | Scope |
|---|---|
| `tests/bloch.test.js` | `BlochSimulator`: Rodrigues norm preservation, trapezoidal ramps, `preDelay`, FID $T_1$/$T_2$ analytical decay, GRE echo & TE clamping, SE refocusing, lab frame precession, zero-PD/empty guards, Pulseq integration |
| `tests/pulseq.test.js` | `PulseqParser` & `PulseqSequence`: derivative run-length compression/decompression, all built-in `.seq` presets, timeline lookup (`findBlockAt`, `getStateAt`), summary metadata |
| `tests/phantoms.test.js` | `phantoms.js`: `TISSUE_DEFS` physical bounds, 24×24 BrainWeb map, all 7+ presets, anatomical tissue groups, density clamping, unknown preset fallback |
| `tests/imaging_pipeline.test.js` | `MRINoise`, `MRIAcquisition`, `MRIReconstruction`: seeded RNG determinism, zero-noise passthrough, SE/GRE/FID contrast weighting, matrix clamping, co-located spin averaging, 2D DFT/IDFT roundtrip, phase bounds, Hamming apodization |
| `tests/mri_plots.test.js` | `AbstractPlotBackend` & `MRIPlots`: abstract instantiation & `_notImplemented` guards, missing Plotly error, full trace/layout verification across all 9 `plot_*` methods and `purge` |
| `tests/workshop.test.js` | `workshop/`: abstract contracts, registry lookup, frame-by-frame computation without `NaN` across all 22 workshop widgets, physical verification of $T_2^*$ distributions, 2D gradients, SENSE unfolding, and FID decay |

---

## 3. Codecov Integration & Badge Setup

The repository includes:
- **`.github/workflows/ci.yml`**: Runs `npm run test:coverage` and `npm run test:legacy` on every push and pull request, then uploads `coverage/lcov.info` via `codecov/codecov-action@v5`.
- **`codecov.yml`**: Configures coverage precision, targets, and excludes `tests/`, `vendor/`, `scripts/`, and generated translation bundles.

### Activating the Codecov Badge on GitHub
1. Sign in to [codecov.io](https://codecov.io/) with your GitHub account and enable the **`gsahonero/MRIjs`** repository.
2. Copy the repository upload token from Codecov Settings.
3. In GitHub, navigate to **Settings → Secrets and variables → Actions** and add a repository secret named **`CODECOV_TOKEN`** with that token.
4. Push to `main` (or open a Pull Request). Once the **Tests & Coverage** workflow completes, the Codecov badge in `README.md` will automatically display live coverage.
