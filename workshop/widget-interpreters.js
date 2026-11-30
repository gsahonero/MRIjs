/**
 * Concrete Widget Interpreters for the MRI Workshop
 * Connects WidgetDescriptors to MRIjs (BlochSimulator) and MRIPlots (Plotly.js).
 */
(function (global) {
    'use strict';

    const arch = (typeof module !== 'undefined' && module.exports)
        ? require('./widget-architecture.js')
        : global;
    const BlochSim = (typeof module !== 'undefined' && module.exports)
        ? require('../bloch.js').BlochSimulator || require('../bloch.js')
        : global.BlochSimulator;

    const AbstractWidgetInterpreter = arch.AbstractWidgetInterpreter;
    const widgetRegistry = arch.widgetRegistry || arch.mriWidgetRegistry;

    // -------------------------------------------------------------------------
    // Shared Numerical & Phantom Helpers
    // -------------------------------------------------------------------------
    const TISSUES = {
        water: { name: 'Agua / LCR', T1: 3000, T2: 1500, PD: 1.0, color: '#38bdf8' },
        gray:  { name: 'Sustancia Gris', T1: 1200, T2: 100, PD: 0.85, color: '#a78bfa' },
        white: { name: 'Sustancia Blanca', T1: 800, T2: 80, PD: 0.75, color: '#34d399' },
        fat:   { name: 'Grasa', T1: 350, T2: 60, PD: 0.9, color: '#fbbf24' }
    };

    function generateBrainPhantom2D(N) {
        const img = Array.from({ length: N }, () => new Float64Array(N));
        for (let y = 0; y < N; y++) {
            const ny = (y / (N - 1)) * 2 - 1;
            for (let x = 0; x < N; x++) {
                const nx = (x / (N - 1)) * 2 - 1;
                const ang = Math.atan2(ny, nx);
                const rSkull = (nx * nx) / 0.68 + (ny * ny) / 0.86;
                if (rSkull <= 1.0 && rSkull >= 0.89) {
                    img[y][x] = 0.22; // Skull / scalp rim
                } else if (rSkull < 0.89 && rSkull >= 0.82) {
                    img[y][x] = 0.14; // Subarachnoid CSF rim
                } else if (rSkull < 0.82) {
                    // Cortical gray matter with subtle gyri/sulci undulations
                    const sulci = 0.04 * Math.sin(10 * ang) + 0.025 * Math.cos(16 * ang);
                    const wmBoundary = 0.62 + sulci;
                    if (rSkull >= wmBoundary) {
                        img[y][x] = 0.56; // Gray matter cortex
                    } else {
                        img[y][x] = 0.74; // White matter core
                    }
                    // Thalami / deep gray nuclei
                    const th1 = ((nx - 0.11) ** 2) / 0.012 + ((ny - 0.08) ** 2) / 0.018;
                    const th2 = ((nx + 0.11) ** 2) / 0.012 + ((ny - 0.08) ** 2) / 0.018;
                    if (th1 < 1.0 || th2 < 1.0) img[y][x] = 0.58;
                    // Lateral ventricles (butterfly-like CSF)
                    const v1 = ((nx - 0.12 - 0.04 * ny) ** 2) / 0.012 + ((ny + 0.06) ** 2) / 0.052;
                    const v2 = ((nx + 0.12 + 0.04 * ny) ** 2) / 0.012 + ((ny + 0.06) ** 2) / 0.052;
                    if (v1 < 1.0 || v2 < 1.0) img[y][x] = 0.98;
                    // Corpus callosum bridge
                    const cc = (nx ** 2) / 0.025 + ((ny + 0.14) ** 2) / 0.004;
                    if (cc < 1.0) img[y][x] = 0.80;
                    // Focal lesion
                    const c1 = ((nx - 0.32) ** 2) / 0.018 + ((ny - 0.22) ** 2) / 0.018;
                    if (c1 < 1.0) img[y][x] = 0.36;
                }
            }
        }
        return img;
    }

    function dft1D(re, im, inverse = false) {
        const N = re.length;
        const outRe = new Float64Array(N);
        const outIm = new Float64Array(N);
        const sign = inverse ? 1 : -1;
        const scale = inverse ? 1 / N : 1;
        for (let k = 0; k < N; k++) {
            let sr = 0, si = 0;
            const base = (sign * 2 * Math.PI * k) / N;
            for (let n = 0; n < N; n++) {
                const ang = base * n;
                const c = Math.cos(ang), s = Math.sin(ang);
                sr += re[n] * c - im[n] * s;
                si += re[n] * s + im[n] * c;
            }
            outRe[k] = sr * scale;
            outIm[k] = si * scale;
        }
        return { re: outRe, im: outIm };
    }

    function dft2D(matRe, matIm, inverse = false) {
        const H = matRe.length;
        const W = matRe[0].length;
        const tmpRe = Array.from({ length: H }, () => new Float64Array(W));
        const tmpIm = Array.from({ length: H }, () => new Float64Array(W));
        for (let y = 0; y < H; y++) {
            const row = dft1D(matRe[y], matIm ? matIm[y] : new Float64Array(W), inverse);
            tmpRe[y] = row.re;
            tmpIm[y] = row.im;
        }
        const outRe = Array.from({ length: H }, () => new Float64Array(W));
        const outIm = Array.from({ length: H }, () => new Float64Array(W));
        for (let x = 0; x < W; x++) {
            const colRe = new Float64Array(H);
            const colIm = new Float64Array(H);
            for (let y = 0; y < H; y++) {
                colRe[y] = tmpRe[y][x];
                colIm[y] = tmpIm[y][x];
            }
            const col = dft1D(colRe, colIm, inverse);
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

    function seededNoise(seed) {
        let s = seed % 2147483647;
        if (s <= 0) s += 2147483646;
        return () => {
            s = (s * 16807) % 2147483647;
            return (s - 1) / 2147483646;
        };
    }

    // -------------------------------------------------------------------------
    // 1. Isotope & Larmor Frequency Interpreter
    // -------------------------------------------------------------------------
    class IsotopeLarmorInterpreter extends AbstractWidgetInterpreter {
        compute(state) {
            const B0 = state.B0 || 1.5;
            const isotopes = [
                { label: '¹H (Agua/Grasa)', gammaMHzT: 42.58, relSignal: 100 },
                { label: '³¹P (ATP/Metabolitos)', gammaMHzT: 17.24, relSignal: 6.6 },
                { label: '²³Na (Sodio)', gammaMHzT: 11.26, relSignal: 9.2 },
                { label: '⁴³Ca (Calcio)', gammaMHzT: 2.86, relSignal: 0.6 }
            ];
            const freqs = isotopes.map(iso => Number((iso.gammaMHzT * B0).toFixed(2)));
            const rels = isotopes.map(iso => Number((iso.relSignal * (B0 / 1.5)).toFixed(2)));

            return {
                staticViews: {
                    chart: {
                        plotType: 'plot_bar',
                        data: {
                            series: [
                                { x: isotopes.map(i => i.label), y: freqs, name: 'f₀ Larmor (MHz)', color: '#38bdf8' },
                                { x: isotopes.map(i => i.label), y: rels, name: 'Señal relativa (%)', color: '#34d399' }
                            ]
                        },
                        opts: { yLabel: 'MHz / % relativa' }
                    }
                },
                readout: `B₀ = <b>${B0.toFixed(1)} T</b> → ¹H precesa a <b>${freqs[0]} MHz</b> (banda FM/VHF), mientras ⁴³Ca apenas alcanza <b>${freqs[3]} MHz</b>.`
            };
        }
    }
    widgetRegistry.register('isotope-larmor', IsotopeLarmorInterpreter);

    // -------------------------------------------------------------------------
    // 1b. Clinical B0 Magnet Architecture & Physics Explorer
    // -------------------------------------------------------------------------
    class B0MagnetsInterpreter extends AbstractWidgetInterpreter {
        compute(state) {
            const fieldStr = String(state.field || '1.5');
            const specs = {
                '0.5': {
                    label: '0.5 T (Permanente / Bajo campo)',
                    B0: 0.5, f0: 21.3, snrRel: 33, costRel: 25, suscIdx: 17,
                    arch: 'Imán permanente o superconductor compacto',
                    cryo: 'Mínima / sin helio líquido en permanentes',
                    use: 'Acceso amplio, ortopedia, menos artefactos metálicos'
                },
                '1.5': {
                    label: '1.5 T (Superconductor clínico)',
                    B0: 1.5, f0: 63.9, snrRel: 100, costRel: 55, suscIdx: 50,
                    arch: 'Bobinas NbTi superconductoras + shimming pasivo/activo',
                    cryo: 'Helio líquido (~4 K), recarga periódica / circuito cerrado',
                    use: 'Estándar clínico universal y compatibilidad con implantes'
                },
                '3.0': {
                    label: '3.0 T (Alta resolución)',
                    B0: 3.0, f0: 127.7, snrRel: 200, costRel: 80, suscIdx: 100,
                    arch: 'Superconductor NbTi de alta homogeneidad (< 1 ppm)',
                    cryo: 'Helio líquido (~4 K) + blindaje activo',
                    use: 'Neuroimagen avanzada, fMRI, espectroscopía'
                },
                '7.0': {
                    label: '7.0 T (Ultra alto campo)',
                    B0: 7.0, f0: 298.0, snrRel: 467, costRel: 100, suscIdx: 233,
                    arch: 'Superconductor masivo + bobinas shim de orden superior',
                    cryo: 'Sistema criogénico complejo de alta capacidad',
                    use: 'Investigación submilimétrica, reto de homogeneidad RF y SAR'
                }
            };
            const cur = specs[fieldStr] || specs['1.5'];
            const fields = ['0.5', '1.5', '3.0', '7.0'];
            const labels = fields.map(f => `${f} T`);

            return {
                staticViews: {
                    metrics: {
                        plotType: 'plot_bar',
                        data: {
                            series: [
                                { x: labels, y: fields.map(f => specs[f].f0), name: 'f₀ Larmor (MHz)', color: '#1b2152' },
                                { x: labels, y: fields.map(f => specs[f].snrRel), name: 'SNR relativo (%)', color: '#2563eb' },
                                { x: labels, y: fields.map(f => specs[f].suscIdx), name: 'Susceptibilidad (%)', color: '#d97706' }
                            ]
                        },
                        opts: { yLabel: 'Magnitud física / %', title: `Arquitectura seleccionada: ${cur.label}` }
                    }
                },
                readout: `<b>${cur.label}</b> | ${cur.arch} | Criogenia: ${cur.cryo} | Uso: ${cur.use}`
            };
        }
    }
    widgetRegistry.register('b0-magnets', B0MagnetsInterpreter);

    // -------------------------------------------------------------------------
    // 2. T1 Polarization & Relaxation Interpreter
    // -------------------------------------------------------------------------
    class T1PolarizationInterpreter extends AbstractWidgetInterpreter {
        compute(state) {
            const B0 = state.B0 || 1.5;
            const tissueKey = state.tissue || 'gray';
            const scaleT1 = Math.pow(B0 / 1.5, 0.3);
            const polScale7T = B0 / 7.0;
            const tMs = [];
            const mzCurves = {};
            const keys = ['water', 'gray', 'white', 'fat'];
            for (const k of keys) mzCurves[k] = [];

            const maxT = 3500;
            const steps = 70;
            for (let i = 0; i <= steps; i++) {
                const t = (i / steps) * maxT;
                tMs.push(t);
                for (const k of keys) {
                    const effT1 = TISSUES[k].T1 * scaleT1;
                    mzCurves[k].push(polScale7T * (1 - Math.exp(-t / effT1)));
                }
            }

            const timeline = tMs.map((t, idx) => ({
                tMs: t,
                mzActive: mzCurves[tissueKey][idx],
                effT1: TISSUES[tissueKey].T1 * scaleT1
            }));

            return { tMs, mzCurves, timeline, tissueKey, B0, polScale7T };
        }

        getFrame(sim, timeIndex) {
            const cur = sim.timeline[timeIndex] || sim.timeline[0];
            const series = ['water', 'gray', 'white', 'fat'].map(k => ({
                x: sim.tMs,
                y: sim.mzCurves[k],
                name: TISSUES[k].name,
                color: TISSUES[k].color,
                width: k === sim.tissueKey ? 3.5 : 1.5,
                dash: k === sim.tissueKey ? 'solid' : 'dot'
            }));

            // Build spin/isochromat ensemble aligning along longitudinal axis (+Mz), scaled to 7T reference
            const nSpins = 12;
            const vectors = [];
            for (let i = 0; i < nSpins; i++) {
                const baseAngle = ((i + 0.5) / nSpins) * Math.PI * 2;
                const align = cur.mzActive;
                const vx = Math.cos(baseAngle) * (1 - align);
                const vz = Math.sin(baseAngle) * (1 - align) + align;
                const norm = Math.hypot(vx, vz) || 1;
                vectors.push({
                    mx: (vx / norm) * 0.85,
                    my: (vz / norm) * 0.85,
                    freqHz: (i - (nSpins - 1) / 2) * 2
                });
            }

            return {
                views: {
                    t1_curve: {
                        plotType: 'plot_line',
                        data: { series },
                        opts: { xLabel: 'Tiempo tras entrar a B₀ (ms)', yLabel: 'Polarización Mz / M₀(7 T)', yRange: [0, 1.05] }
                    },
                    iso_z: {
                        plotType: 'plot_isochromats',
                        data: {
                            vectors,
                            netVector: { mx: 0, my: cur.mzActive }
                        },
                        opts: {
                            xLabel: 'Plano transversal (Mxy)',
                            yLabel: 'Eje longitudinal Mz / M₀(7 T)',
                            showColorbar: false
                        }
                    }
                },
                readout: `t = <b>${cur.tMs.toFixed(0)} ms</b> | ${TISSUES[sim.tissueKey].name}: T₁ ≈ <b>${cur.effT1.toFixed(0)} ms</b> | Mz = <b>${(cur.mzActive * 100).toFixed(1)}% de M₀(7 T)</b> (máx. a ${sim.B0.toFixed(2)} T: <b>${(sim.polScale7T * 100).toFixed(1)}%</b>)`
            };
        }
    }
    widgetRegistry.register('t1-polarization', T1PolarizationInterpreter);

    // -------------------------------------------------------------------------
    // 3. Frequency Distribution & T2* Ensemble (Constant / Gaussian / Lorentzian)
    // -------------------------------------------------------------------------
    class FreqDistT2StarInterpreter extends AbstractWidgetInterpreter {
        compute(state) {
            const distType = state.distType || 'lorentzian';
            const tissueKey = state.tissue || 'gray';
            const tissue = TISSUES[tissueKey] || TISSUES.gray;
            const spreadHz = state.spreadHz !== undefined ? state.spreadHz : 18;
            const N = 41;
            const maxF = 60;
            const freqs = [];
            const weights = [];

            for (let i = 0; i < N; i++) {
                const f = -maxF + (2 * maxF * i) / (N - 1);
                freqs.push(f);
                let w = 0;
                if (distType === 'constant') {
                    w = Math.abs(f) < 2.0 ? 1.0 : 0.0;
                } else if (distType === 'gaussian') {
                    const sigma = Math.max(2, spreadHz * 0.6);
                    w = Math.exp(-0.5 * (f / sigma) ** 2);
                } else {
                    const gamma = Math.max(2, spreadHz * 0.45);
                    w = (gamma * gamma) / (f * f + gamma * gamma);
                }
                weights.push(w);
            }
            const sumW = weights.reduce((a, b) => a + b, 0) || 1;
            const normW = weights.map(w => w / sumW);

            const tMs = [];
            const mag = [];
            const t2Pure = [];
            const t2StarCurve = [];
            const timeline = [];
            const numSteps = 80;
            const maxTMs = 120;

            for (let s = 0; s <= numSteps; s++) {
                const t = (s / numSteps) * maxTMs;
                tMs.push(t);
                const tSec = t / 1000;
                const envT2 = Math.exp(-t / tissue.T2);
                let netX = 0, netY = 0;
                const vectors = [];

                for (let i = 0; i < N; i++) {
                    if (normW[i] < 0.002 && distType === 'constant') continue;
                    const phi = 2 * Math.PI * freqs[i] * tSec;
                    const mx = Math.cos(phi);
                    const my = Math.sin(phi);
                    netX += normW[i] * mx;
                    netY += normW[i] * my;
                    if (normW[i] > 0.004) {
                        vectors.push({ mx, my, freqHz: freqs[i] });
                    }
                }
                const mMag = Math.hypot(netX, netY);
                mag.push(mMag);
                t2Pure.push(envT2);
                t2StarCurve.push(mMag * envT2);
                timeline.push({ tMs: t, vectors, netVector: { mx: netX * envT2, my: netY * envT2 }, mag: mMag, envT2, magTotal: mMag * envT2 });
            }

            return { distType, tissueKey, tissue, spreadHz, freqs, normW, tMs, mag, t2Pure, t2StarCurve, timeline };
        }

        getFrame(sim, timeIndex) {
            const cur = sim.timeline[timeIndex] || sim.timeline[0];
            const labels = {
                constant: 'Constante (ΔB₀=0 → Δω=0)',
                gaussian: 'Gaussiana (caída e^{-(t/τ)²})',
                lorentzian: 'Lorentziana (T₂* exponencial)'
            };
            return {
                views: {
                    spectrum: {
                        plotType: 'plot_spectrum',
                        data: { freqs: sim.freqs, amplitudes: sim.normW, name: labels[sim.distType] },
                        opts: { xLabel: 'Δf (Hz)', yLabel: 'P(Δf)' }
                    },
                    isochromats: {
                        plotType: 'plot_isochromats',
                        data: { vectors: cur.vectors, netVector: cur.netVector },
                        opts: { showColorbar: false }
                    },
                    decay: {
                        plotType: 'plot_line',
                        data: {
                            series: [
                                { x: sim.tMs, y: sim.t2Pure, name: `T₂ puro (${sim.tissue.name}, ${sim.tissue.T2} ms)`, color: sim.tissue.color, width: 2, dash: 'dash' },
                                { x: sim.tMs, y: sim.t2StarCurve, name: 'T₂* (con ΔB₀)', color: '#38bdf8', width: 3 }
                            ]
                        },
                        opts: { xLabel: 'Tiempo (ms)', yLabel: '|Mxy(t)| / M₀', yRange: [0, 1.05] }
                    }
                },
                readout: `${sim.tissue.name} (T₂=${sim.tissue.T2} ms) | <b>${labels[sim.distType]}</b> | t = <b>${cur.tMs.toFixed(1)} ms</b> | T₂*: <b>${(cur.magTotal * 100).toFixed(1)}%</b> vs. T₂: <b>${(cur.envT2 * 100).toFixed(1)}%</b>`
            };
        }
    }
    widgetRegistry.register('freq-dist-t2star', FreqDistT2StarInterpreter);

    // -------------------------------------------------------------------------
    // 4. SNR Simulator Interpreter
    // -------------------------------------------------------------------------
    class SnrSimulatorInterpreter extends AbstractWidgetInterpreter {
        compute(state) {
            const B0 = state.B0 || 1.5;
            const voxelMm = state.voxelMm || 2.0;
            const navg = state.navg || 1;
            const bwKHz = state.bwKHz || 32;

            // Reference: 1.5T, 2mm voxel, 1 avg, 32 kHz -> SNR ~ 25
            const relSnr = 25 * (B0 / 1.5) * Math.pow(voxelMm / 2.0, 3) * Math.sqrt(navg / (bwKHz / 32));
            const noiseStd = 1.0 / Math.max(1.5, relSnr);

            const N = 48;
            const clean = generateBrainPhantom2D(N);
            const rand = seededNoise(42);
            const noisy = Array.from({ length: N }, (_, y) => {
                const row = new Float64Array(N);
                for (let x = 0; x < N; x++) {
                    // Box-Muller approx
                    const u1 = Math.max(1e-6, rand());
                    const u2 = rand();
                    const g = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
                    row[x] = Math.max(0, Math.min(1.25, clean[y][x] + g * noiseStd));
                }
                return row;
            });

            const midRow = Math.floor(N / 2);
            const xAxis = Array.from({ length: N }, (_, i) => i);

            return {
                staticViews: {
                    img: {
                        plotType: 'plot_image',
                        data: { z: noisy, sliceRow: midRow },
                        opts: { zmin: 0, zmax: 1.1 }
                    },
                    profile: {
                        plotType: 'plot_line',
                        data: {
                            series: [
                                { x: xAxis, y: Array.from(clean[midRow]), name: 'Señal ideal', color: '#38bdf8', dash: 'dash' },
                                { x: xAxis, y: Array.from(noisy[midRow]), name: 'Señal + Ruido', color: '#facc15' }
                            ]
                        },
                        opts: { xLabel: 'Posición x (px)', yLabel: 'Intensidad', yRange: [-0.1, 1.25] }
                    }
                },
                readout: `SNR estimado ≈ <b>${relSnr.toFixed(1)}</b> | B₀=${B0}T, Voxel=${voxelMm.toFixed(1)}³ mm³, NEX=${navg}, BW=${bwKHz} kHz`
            };
        }
    }
    widgetRegistry.register('snr-simulator', SnrSimulatorInterpreter);

    // -------------------------------------------------------------------------
    // 5. RF Resonance, Flip Angle & B1 Phase Interpreter (MRIjs BlochSimulator)
    // -------------------------------------------------------------------------
    class RfNutationInterpreter extends AbstractWidgetInterpreter {
        compute(state) {
            const flipAngle = state.flipAngle !== undefined ? state.flipAngle : 90;
            const offResHz = state.offResHz !== undefined ? state.offResHz : 0;
            const b1PhaseDeg = Number(state.b1PhaseDeg || 0);
            const phaseRad = (b1PhaseDeg * Math.PI) / 180;

            const rfDurMs = 4.0;
            const dtMs = 0.1;
            const totalMs = 12.0;
            const steps = Math.round(totalMs / dtMs);
            const sim = new BlochSim([{ x: 0, T1: 1000, T2: 100, PD: 1, w: 2 * Math.PI * offResHz, id: 0 }], totalMs, dtMs, 'rotating', 'FID', { flipAngle });

            let M = [0, 0, 1];
            const tMs = [], rf = [], mx = [], my = [], mz = [], mag = [], timeline = [];
            const omega1Mag = ((flipAngle * Math.PI) / 180) / (rfDurMs / 1000);

            for (let s = 0; s <= steps; s++) {
                const t = s * dtMs;
                tMs.push(t);
                const inRf = t < rfDurMs;
                rf.push(inRf ? flipAngle / 90 : 0);
                mx.push(M[0]);
                my.push(M[1]);
                mz.push(M[2]);
                mag.push(Math.hypot(M[0], M[1]));
                timeline.push({
                    tMs: t,
                    mx: M[0], my: M[1], mz: M[2],
                    vectors: [{ mx: M[0], my: M[1], freqHz: offResHz }],
                    netVector: { mx: M[0], my: M[1] }
                });

                const wx = inRf ? omega1Mag * Math.cos(phaseRad) : 0;
                const wy = inRf ? omega1Mag * Math.sin(phaseRad) : 0;
                const wz = 2 * Math.PI * offResHz;
                const wNorm = Math.hypot(wx, wy, wz);
                if (wNorm > 1e-9) {
                    M = sim.rotateVector(M, [wx / wNorm, wy / wNorm, wz / wNorm], wNorm * (dtMs / 1000));
                }
            }

            return { tMs, rf, mx, my, mz, mag, timeline, b1PhaseDeg, flipAngle, offResHz };
        }

        getFrame(sim, timeIndex) {
            const cur = sim.timeline[timeIndex] || sim.timeline[0];
            return {
                views: {
                    seq: {
                        plotType: 'plot_seq',
                        data: { tMs: sim.tMs, rf: sim.rf, gx: sim.tMs.map(() => 0) },
                        opts: { currentTimeMs: cur.tMs }
                    },
                    transverse: {
                        plotType: 'plot_isochromats',
                        data: { vectors: cur.vectors, netVector: cur.netVector },
                        opts: { showColorbar: false }
                    },
                    signal: {
                        plotType: 'plot_signal',
                        data: { tMs: sim.tMs, mx: sim.mx, my: sim.my, mz: sim.mz },
                        opts: { currentTimeMs: cur.tMs, yRange: [-1.05, 1.05] }
                    }
                },
                readout: `t = <b>${cur.tMs.toFixed(1)} ms</b> | Fase B₁ = <b>${sim.b1PhaseDeg}°</b> | Δf = <b>${sim.offResHz} Hz</b> → M=(${cur.mx.toFixed(2)}, ${cur.my.toFixed(2)}, ${cur.mz.toFixed(2)})`
            };
        }
    }
    widgetRegistry.register('rf-nutation', RfNutationInterpreter);

    // -------------------------------------------------------------------------
    // 6. FID & T2 Decay Interpreter (using MRIjs BlochSimulator)
    // -------------------------------------------------------------------------
    class FidT2Interpreter extends AbstractWidgetInterpreter {
        compute(state) {
            const tissueKey = state.tissue || 'gray';
            const offResHz = state.offResHz !== undefined ? state.offResHz : 15;
            const tInfo = TISSUES[tissueKey];
            const totalMs = 240;
            const dtMs = 0.5;

            const sim = new BlochSim(
                [{ x: 0, T1: tInfo.T1, T2: tInfo.T2, PD: tInfo.PD, w: offResHz, id: 0 }],
                totalMs, dtMs, 'rotating', 'FID', { flipAngle: 90, TR: 1000 }
            );
            const res = sim.run();
            const tMs = [], mx = [], my = [], mag = [], timeline = [];
            const pd = tInfo.PD || 1;

            for (let i = 0; i < res.timeSteps.length; i += 4) {
                const mVec = res.spinHistory[i][0];
                const sig = res.signals[i];
                const vx = mVec[0] / pd;
                const vy = mVec[1] / pd;
                const mm = sig.Mxy;
                tMs.push(res.timeSteps[i]);
                mx.push(vx);
                my.push(vy);
                mag.push(mm);
                timeline.push({
                    tMs: res.timeSteps[i],
                    vectors: [{ mx: vx, my: vy, freqHz: offResHz }],
                    netVector: { mx: vx, my: vy },
                    mag: mm
                });
            }

            return { tMs, mx, my, mag, timeline, tInfo };
        }

        getFrame(sim, timeIndex) {
            const cur = sim.timeline[timeIndex] || sim.timeline[0];
            return {
                views: {
                    transverse: {
                        plotType: 'plot_isochromats',
                        data: { vectors: cur.vectors, netVector: cur.netVector },
                        opts: { showColorbar: false }
                    },
                    fid: {
                        plotType: 'plot_signal',
                        data: { tMs: sim.tMs, mag: sim.mag, mx: sim.mx, my: sim.my },
                        opts: { currentTimeMs: cur.tMs, yRange: [-1.05, 1.05] }
                    }
                },
                readout: `${sim.tInfo.name} (T₂=${sim.tInfo.T2} ms) | t = <b>${cur.tMs.toFixed(0)} ms</b> | |Mxy| = <b>${(cur.mag * 100).toFixed(1)}%</b>`
            };
        }
    }
    widgetRegistry.register('fid-t2', FidT2Interpreter);

    // -------------------------------------------------------------------------
    // 7. Numerical Bloch Step-by-Step Interpreter
    // -------------------------------------------------------------------------
    class BlochStepInterpreter extends AbstractWidgetInterpreter {
        compute(state) {
            const dtMs = state.dtMs || 1.0;
            const totalMs = 30.0;
            const freqHz = 45;
            const T2 = 25;

            const refT = [], refMx = [];
            for (let t = 0; t <= totalMs; t += 0.2) {
                refT.push(t);
                refMx.push(Math.exp(-t / T2) * Math.cos(2 * Math.PI * freqHz * (t / 1000)));
            }

            const numT = [], numMx = [];
            let mx = 1, my = 0;
            const steps = Math.floor(totalMs / dtMs);
            for (let s = 0; s <= steps; s++) {
                numT.push(s * dtMs);
                numMx.push(mx);
                const dPhi = 2 * Math.PI * freqHz * (dtMs / 1000);
                const decay = Math.exp(-dtMs / T2);
                const nx = (mx * Math.cos(dPhi) - my * Math.sin(dPhi)) * decay;
                const ny = (mx * Math.sin(dPhi) + my * Math.cos(dPhi)) * decay;
                mx = nx;
                my = ny;
            }

            return {
                staticViews: {
                    bloch_num: {
                        plotType: 'plot_line',
                        data: {
                            series: [
                                { x: refT, y: refMx, name: 'Referencia continua', color: '#38bdf8', width: 2 },
                                { x: numT, y: numMx, name: `Pasos discretos (Δt=${dtMs} ms)`, color: '#facc15', mode: 'lines+markers' }
                            ]
                        },
                        opts: { xLabel: 'Tiempo (ms)', yLabel: 'Mx(t)', yRange: [-1.05, 1.05] }
                    }
                },
                readout: `Paso temporal Δt = <b>${dtMs.toFixed(1)} ms</b> (${steps} iteraciones) — cada paso aplica rotación + decaimiento sin resolver EDOs a mano.`
            };
        }
    }
    widgetRegistry.register('bloch-step', BlochStepInterpreter);

    // -------------------------------------------------------------------------
    // 8. RF Envelope & Slice Selection Spectrum Interpreter
    // -------------------------------------------------------------------------
    class RfEnvelopeInterpreter extends AbstractWidgetInterpreter {
        compute(state) {
            const shape = state.shape || 'sinc';
            const N = 64;
            const durMs = 4.0;
            const dtSec = (durMs / (N - 1)) / 1000;
            const tMs = [];
            const rf = [];
            for (let i = 0; i < N; i++) {
                const t = (i / (N - 1)) * durMs - durMs / 2; // -2 to +2 ms
                tMs.push(t + durMs / 2);
                let val = 0;
                if (shape === 'hard') {
                    val = Math.abs(t) <= 0.35 ? 1.0 : 0.0;
                } else if (shape === 'gauss') {
                    val = Math.exp(-0.5 * (t / 0.55) ** 2);
                } else {
                    const x = Math.PI * t * 2.2;
                    val = Math.abs(x) < 1e-6 ? 1.0 : (Math.sin(x) / x) * (0.54 + 0.46 * Math.cos(Math.PI * t / 2.0));
                }
                rf.push(val);
            }

            // Normalize RF integral so on-resonance flip angle = 90 deg (pi/2 rad)
            const area = rf.reduce((a, b) => a + b, 0) * dtSec || 1;
            const omega1Scale = (Math.PI / 2) / area;

            // Bloch simulation of spins initially aligned along +z: M = [0, 0, 1]
            const numFreqs = 65;
            const maxFreqKHz = 4.0;
            const freqs = [];
            const amps = [];
            for (let fi = 0; fi < numFreqs; fi++) {
                const fKHz = -maxFreqKHz + (2 * maxFreqKHz * fi) / (numFreqs - 1);
                freqs.push(fKHz);
                const dw = 2 * Math.PI * fKHz * 1000;
                let mx = 0, my = 0, mz = 1;

                for (let s = 0; s < N; s++) {
                    const wx = omega1Scale * rf[s];
                    const wz = dw;
                    const wMag = Math.hypot(wx, wz);
                    if (wMag > 1e-9) {
                        const theta = wMag * dtSec;
                        const kx = wx / wMag;
                        const kz = wz / wMag;
                        const cosT = Math.cos(theta);
                        const sinT = Math.sin(theta);
                        const kDotM = kx * mx + kz * mz;
                        // Rodrigues' rotation formula around (kx, 0, kz)
                        const nmx = mx * cosT + (-kz * my) * sinT + kx * kDotM * (1 - cosT);
                        const nmy = my * cosT + (kz * mx - kx * mz) * sinT;
                        const nmz = mz * cosT + (kx * my) * sinT + kz * kDotM * (1 - cosT);
                        mx = nmx; my = nmy; mz = nmz;
                    }
                }
                amps.push(Math.hypot(mx, my));
            }

            return {
                staticViews: {
                    seq: {
                        plotType: 'plot_seq',
                        data: { tMs, rf, gx: tMs.map(() => 0), gz: tMs.map(() => shape === 'hard' ? 0 : 12) }
                    },
                    spectrum: {
                        plotType: 'plot_spectrum',
                        data: { freqs, amplitudes: amps, name: 'Perfil de corte |Mxy(z)| (Bloch)' },
                        opts: { xLabel: 'Frecuencia / Posición relativa (kHz)', yLabel: 'Excitación |Mxy|' }
                    }
                },
                readout: `Pulso <b>${shape.toUpperCase()}</b> (simulación Bloch 90° desde +z): ${shape === 'sinc' ? 'selecciona un corte (slice) rectangular limpio' : shape === 'gauss' ? 'perfil suave sin lóbulos laterales' : 'excita un rango ancho en frecuencia (no selectivo)'}.`
            };
        }
    }
    widgetRegistry.register('rf-envelope', RfEnvelopeInterpreter);

    // -------------------------------------------------------------------------
    // 9. 2D Matrix / Body Isochromats with Toggleable Gx / Gy Gradients
    // -------------------------------------------------------------------------
    class Gradient2DMatrixInterpreter extends AbstractWidgetInterpreter {
        compute(state) {
            const enableGx = state.enableGx !== false;
            const enableGy = Boolean(state.enableGy);
            const nonLinear = Boolean(state.nonLinear);
            const gxVal = enableGx ? (state.gxAmp !== undefined ? state.gxAmp : 12) : 0;
            const gyVal = enableGy ? (state.gyAmp !== undefined ? state.gyAmp : 12) : 0;

            const coords = [-4, -3, -2, -1, 0, 1, 2, 3, 4];
            const nodesBase = [];
            for (const y of coords) {
                for (const x of coords) {
                    if (x * x + y * y <= 20) {
                        let effX = x;
                        let effY = y;
                        if (nonLinear) {
                            effX = x + 0.045 * x * x * Math.sign(x);
                            effY = y + 0.045 * y * y * Math.sign(y);
                        }
                        const freqHz = gxVal * effX * 1.8 + gyVal * effY * 1.8;
                        nodesBase.push({ x, y, freqHz });
                    }
                }
            }

            const tMs = [];
            const timeline = [];
            const steps = 60;
            for (let s = 0; s <= steps; s++) {
                const t = s * 1.0; // ms
                tMs.push(t);
                const tSec = t / 1000;
                const nodes = nodesBase.map(n => {
                    const phi = 2 * Math.PI * n.freqHz * tSec;
                    return { x: n.x, y: n.y, freqHz: n.freqHz, mx: Math.cos(phi), my: Math.sin(phi) };
                });
                timeline.push({ tMs: t, nodes });
            }

            const profX = coords;
            const profFreqX = coords.map(x => {
                const effX = nonLinear ? x + 0.045 * x * x * Math.sign(x) : x;
                return gxVal * effX * 1.8;
            });
            const profFreqY = coords.map(y => {
                const effY = nonLinear ? y + 0.045 * y * y * Math.sign(y) : y;
                return gyVal * effY * 1.8;
            });

            return { timeline, profX, profFreq: profFreqX, profFreqX, profFreqY, enableGx, enableGy, gxVal, gyVal, nonLinear };
        }

        getFrame(sim, timeIndex) {
            const cur = sim.timeline[timeIndex] || sim.timeline[0];
            return {
                views: {
                    grid2d: {
                        plotType: 'plot_isochromats_2d',
                        data: { nodes: cur.nodes, arrowScale: 0.42 }
                    },
                    profile: {
                        plotType: 'plot_line',
                        data: {
                            series: [
                                { x: sim.profX, y: sim.profFreqX, name: `Δf(x) por Gx (${sim.gxVal} mT/m)`, color: '#34d399', width: 2.5 },
                                { x: sim.profX, y: sim.profFreqY, name: `Δf(y) por Gy (${sim.gyVal} mT/m)`, color: '#38bdf8', width: 2.5 }
                            ]
                        },
                        opts: { xLabel: 'Posición x / y (cm)', yLabel: 'Δf (Hz)', yRange: [-180, 180] }
                    }
                },
                readout: `t = <b>${cur.tMs.toFixed(0)} ms</b> | Gx: <b>${sim.enableGx ? `${sim.gxVal} mT/m` : 'OFF'}</b> | Gy: <b>${sim.enableGy ? `${sim.gyVal} mT/m` : 'OFF'}</b> | Linealidad: <b>${sim.nonLinear ? 'Distorsionada' : 'Ideal'}</b>`
            };
        }
    }
    widgetRegistry.register('gradient-2d-matrix', Gradient2DMatrixInterpreter);

    // -------------------------------------------------------------------------
    // 10. Sequence Echoes (GRE / SE / IR-SE) with Isochromats + MRIPlots
    // -------------------------------------------------------------------------
    class SeqEchoIsochromatsInterpreter extends AbstractWidgetInterpreter {
        compute(state) {
            const seqType = state.sequence || 'SE';
            const TE = state.TE || 60;
            const inhomogHz = state.inhomogHz !== undefined ? state.inhomogHz : 25;
            const TI = state.TI || 35;

            const echoTime = seqType === 'IR-SE' ? (TI + TE) : TE;
            const tStart = -4.0;
            const totalMs = Math.max(115, echoTime + 25);
            const dtMs = 0.5;
            const steps = Math.round((totalMs - tStart) / dtMs);

            const N = 15;
            const isos = [];
            for (let i = 0; i < N; i++) {
                const frac = (i / (N - 1)) * 2 - 1;
                isos.push({
                    x: frac,
                    freqInhomog: frac * inhomogHz,
                    T1: 800,
                    T2: 90
                });
            }

            const tMs = [], rf = [], gx = [], adcWindows = [];
            const mag = [], mxArr = [], myArr = [], timeline = [];

            // Initial state
            let phases = isos.map(() => 0);
            let amps = isos.map(() => seqType === 'IR-SE' ? -1 : 1); // Mz for IR, Mxy for GRE/SE
            let inTransverse = seqType !== 'IR-SE';

            const preStart = seqType === 'IR-SE' ? (TI + 4) : 4;
            const preEnd = preStart + 10;
            const readStart = echoTime - 10;
            const readEnd = echoTime + 10;
            const rf180Center = seqType === 'IR-SE' ? (TI + TE / 2) : (TE / 2);
            adcWindows.push({ startMs: readStart, endMs: readEnd });

            for (let s = 0; s <= steps; s++) {
                const t = tStart + s * dtMs;
                tMs.push(t);

                let rfVal = 0, gxVal = 0;
                if (seqType === 'GRE') {
                    if (t >= -1.0 && t <= 1.0) rfVal = 1.0;
                    if (t >= preStart && t <= preEnd) gxVal = -15;
                    else if (t >= readStart && t <= readEnd) gxVal = 15;
                } else if (seqType === 'SE') {
                    if (t >= -1.0 && t <= 1.0) rfVal = 1.0;
                    else if (Math.abs(t - rf180Center) <= 1.0) rfVal = 2.0; // 180° refocusing
                    if (t >= preStart && t <= preEnd) gxVal = 15;
                    else if (t >= readStart && t <= readEnd) gxVal = 15;
                } else {
                    // IR-SE: 180° inversion at t=0, 90° excitation at TI, 180° refocusing at TI+TE/2
                    if (t >= -1.0 && t <= 1.0) rfVal = 2.0;
                    else if (Math.abs(t - TI) <= 1.0) rfVal = 1.0;
                    else if (Math.abs(t - rf180Center) <= 1.0) rfVal = 2.0;
                    if (t >= preStart && t <= preEnd) gxVal = 15;
                    else if (t >= readStart && t <= readEnd) gxVal = 15;
                }

                rf.push(rfVal);
                gx.push(gxVal);

                // Instantaneous RF flip events
                if (seqType === 'SE' && Math.abs(t - rf180Center) < dtMs * 0.6) {
                    phases = phases.map(p => -p); // 180° phase inversion
                }
                if (seqType === 'IR-SE') {
                    if (Math.abs(t - TI) < dtMs * 0.6) {
                        inTransverse = true;
                        phases = isos.map(() => 0);
                    }
                    if (Math.abs(t - rf180Center) < dtMs * 0.6) {
                        phases = phases.map(p => -p);
                    }
                }

                let netX = 0, netY = 0;
                const vectors = [];
                for (let i = 0; i < N; i++) {
                    const a = (t >= 0 && inTransverse) ? amps[i] : 0;
                    const vx = a * Math.cos(phases[i]);
                    const vy = a * Math.sin(phases[i]);
                    netX += vx / N;
                    netY += vy / N;
                    vectors.push({ mx: vx, my: vy, freqHz: isos[i].freqInhomog });
                }

                const mm = Math.hypot(netX, netY);
                mag.push(mm);
                mxArr.push(netX);
                myArr.push(netY);
                timeline.push({ tMs: t, vectors, netVector: { mx: netX, my: netY }, mag: mm });

                // Advance physics by dtMs for t >= 0
                if (t >= 0) {
                    const dtSec = dtMs / 1000;
                    for (let i = 0; i < N; i++) {
                        if (!inTransverse) {
                            amps[i] = 1 - (1 - amps[i]) * Math.exp(-dtMs / 55); // fast demo T1
                        } else {
                            const gradFreq = gxVal * isos[i].x * 2.2;
                            phases[i] += 2 * Math.PI * (isos[i].freqInhomog + gradFreq) * dtSec;
                            amps[i] *= Math.exp(-dtMs / isos[i].T2);
                        }
                    }
                }
            }

            return { seqType, TE, TI, echoTime, inhomogHz, tMs, rf, gx, adcWindows, mag, mxArr, myArr, timeline };
        }

        getFrame(sim, timeIndex) {
            const cur = sim.timeline[timeIndex] || sim.timeline[0];
            return {
                views: {
                    seq: {
                        plotType: 'plot_seq',
                        data: { tMs: sim.tMs, rf: sim.rf, gx: sim.gx, adcWindows: sim.adcWindows },
                        opts: { currentTimeMs: cur.tMs, separateRfAxis: true }
                    },
                    isochromats: {
                        plotType: 'plot_isochromats',
                        data: { vectors: cur.vectors, netVector: cur.netVector },
                        opts: { showColorbar: false }
                    },
                    signal: {
                        plotType: 'plot_signal',
                        data: { tMs: sim.tMs, mag: sim.mag, mx: sim.mxArr },
                        opts: { currentTimeMs: cur.tMs, yRange: [-1.05, 1.05] }
                    }
                },
                readout: `Secuencia: <b>${sim.seqType}</b> | TE=${sim.TE} ms | ΔB₀=±${sim.inhomogHz} Hz | t = <b>${cur.tMs.toFixed(0)} ms</b> | Eco |Mxy| = <b>${(cur.mag * 100).toFixed(1)}%</b>`
            };
        }
    }
    widgetRegistry.register('seq-echo-isochromats', SeqEchoIsochromatsInterpreter);

    // -------------------------------------------------------------------------
    // 11. Contrast (TE, TR, TI) Interpreter
    // -------------------------------------------------------------------------
    class ContrastTeTrInterpreter extends AbstractWidgetInterpreter {
        compute(state) {
            const TE = state.TE || 80;
            const TR = state.TR || 2000;
            const TI = state.TI || 0;

            const keys = ['water', 'gray', 'white', 'fat'];
            const labels = keys.map(k => TISSUES[k].name);
            const seVals = keys.map(k => {
                const t = TISSUES[k];
                const mLong = TI > 0 ? Math.abs(1 - 2 * Math.exp(-TI / t.T1) + Math.exp(-TR / t.T1)) : (1 - Math.exp(-TR / t.T1));
                return Number((t.PD * mLong * Math.exp(-TE / t.T2) * 100).toFixed(1));
            });
            const greVals = keys.map(k => {
                const t = TISSUES[k];
                const t2star = t.T2 * 0.55;
                const mLong = 1 - Math.exp(-TR / t.T1);
                return Number((t.PD * mLong * Math.exp(-TE / t2star) * 100).toFixed(1));
            });

            // Synthesize 64x64 brain phantom shaded by Spin Echo signal per tissue
            const N = 64;
            const z = [];
            const [sWater, sGray, sWhite, sFat] = seVals;
            const sLesion = Number((0.95 * (TI > 0 ? Math.abs(1 - 2 * Math.exp(-TI / 1300) + Math.exp(-TR / 1300)) : (1 - Math.exp(-TR / 1300))) * Math.exp(-TE / 160) * 100).toFixed(1));

            for (let r = 0; r < N; r++) {
                const row = [];
                const y = (r / (N - 1)) * 2 - 1;
                for (let c = 0; c < N; c++) {
                    const x = (c / (N - 1)) * 2 - 1;
                    const rr = (x * x) / 0.64 + (y * y) / 0.81;
                    let val = 0;
                    if (rr <= 1.0) {
                        if (rr > 0.86) val = sFat; // subcutaneous fat / scalp rim
                        else if (rr > 0.78) val = sWater * 0.35; // cortical CSF / skull interface
                        else val = sGray; // gray matter cortex
                        if (rr < 0.60) val = sWhite; // white matter core
                        // Ventricles (CSF)
                        const vL = ((x + 0.16) ** 2) / 0.015 + ((y + 0.05) ** 2) / 0.065;
                        const vR = ((x - 0.16) ** 2) / 0.015 + ((y + 0.05) ** 2) / 0.065;
                        if (vL < 1.0 || vR < 1.0) val = sWater;
                        // Periventricular lesion
                        const les = ((x - 0.30) ** 2) / 0.012 + ((y - 0.18) ** 2) / 0.012;
                        if (les < 1.0) val = sLesion;
                    }
                    row.push(val);
                }
                z.push(row);
            }

            return {
                staticViews: {
                    contrast: {
                        plotType: 'plot_bar',
                        data: {
                            series: [
                                { x: labels, y: seVals, name: 'Spin Echo (T₂)', color: '#38bdf8' },
                                { x: labels, y: greVals, name: 'Gradient Echo (T₂*)', color: '#f472b6' }
                            ]
                        },
                        opts: { yLabel: 'Señal relativa (%)', yRange: [0, 105] }
                    },
                    phantom: {
                        plotType: 'plot_image',
                        data: { z },
                        opts: { zmin: 0, zmax: 95, colorscale: 'Greys', reversescale: true }
                    }
                },
                readout: `TE=${TE} ms, TR=${TR} ms${TI > 0 ? `, TI=${TI} ms` : ''} → ${TI > 1800 ? 'Modo tipo FLAIR (suprime LCR)' : TI > 120 && TI < 300 ? 'Modo tipo STIR (suprime grasa)' : TR < 700 && TE < 30 ? 'Ponderación T₁' : TE > 70 && TR > 1500 ? 'Ponderación T₂' : 'Densidad Protónica / Mixto'}`
            };
        }
    }
    widgetRegistry.register('contrast-te-tr', ContrastTeTrInterpreter);

    // -------------------------------------------------------------------------
    // 12. Fourier Approximation by Summing Waves (1D + 2D)
    // -------------------------------------------------------------------------
    class FourierApproxInterpreter extends AbstractWidgetInterpreter {
        compute(state) {
            const numHarmonics = state.numHarmonics || 5;
            const M = 128;
            const x = [], target = [], approx = [];

            for (let i = 0; i < M; i++) {
                const xi = (i / M) * 2 * Math.PI;
                x.push(i);
                const tVal = (xi > Math.PI * 0.45 && xi < Math.PI * 1.55) ? 1.0 : 0.0;
                target.push(tVal);

                let sum = 0.55; // DC
                for (let k = 1; k <= numHarmonics; k++) {
                    // Analytical Fourier coefficients of rectangular window
                    const a = (Math.sin(k * Math.PI * 1.55) - Math.sin(k * Math.PI * 0.45)) / (k * Math.PI);
                    const b = (-Math.cos(k * Math.PI * 1.55) + Math.cos(k * Math.PI * 0.45)) / (k * Math.PI);
                    sum += a * Math.cos(k * xi) + b * Math.sin(k * xi);
                }
                approx.push(sum);
            }

            // Also 2D approximation of 32x32 brain phantom keeping <= numHarmonics radius
            const N2 = 32;
            const ph = generateBrainPhantom2D(N2);
            const K = dft2D(ph, null, false);
            const maskR = (numHarmonics / 25) * (N2 / 2);
            const fRe = Array.from({ length: N2 }, () => new Float64Array(N2));
            const fIm = Array.from({ length: N2 }, () => new Float64Array(N2));
            for (let ky = 0; ky < N2; ky++) {
                const sy = ky > N2 / 2 ? ky - N2 : ky;
                for (let kx = 0; kx < N2; kx++) {
                    const sx = kx > N2 / 2 ? kx - N2 : kx;
                    if (Math.hypot(sx, sy) <= maskR) {
                        fRe[ky][kx] = K.re[ky][kx];
                        fIm[ky][kx] = K.im[ky][kx];
                    }
                }
            }
            const rec = dft2D(fRe, fIm, true);
            const recMag = rec.re.map((row, y) => Array.from(row, (v, x) => Math.hypot(v, rec.im[y][x])));

            return {
                staticViews: {
                    approx1d: {
                        plotType: 'plot_line',
                        data: {
                            series: [
                                { x, y: target, name: 'Figura real', color: '#38bdf8', dash: 'dash' },
                                { x, y: approx, name: `Suma de ${numHarmonics} ondas`, color: '#facc15', width: 2.5 }
                            ]
                        },
                        opts: { xLabel: 'Posición x', yLabel: 'Amplitud', yRange: [-0.25, 1.3] }
                    },
                    approx2d: {
                        plotType: 'plot_image',
                        data: { z: recMag },
                        opts: { zmin: 0, zmax: 1.05 }
                    }
                },
                readout: `Sumando <b>${numHarmonics}</b> frecuencias espaciales: pocas frecuencias dan la silueta global; muchas frecuencias afinan los bordes.`
            };
        }
    }
    widgetRegistry.register('fourier-approx', FourierApproxInterpreter);

    // -------------------------------------------------------------------------
    // 13. k-Space & Spatial Waves Studio
    // -------------------------------------------------------------------------
    class KSpaceWavesInterpreter extends AbstractWidgetInterpreter {
        compute(state) {
            const filter = state.filter || 'full';
            const cutoff = state.cutoff || 5;
            const N = 32;
            const ph = generateBrainPhantom2D(N);
            const K = dft2D(ph, null, false);

            const fRe = Array.from({ length: N }, () => new Float64Array(N));
            const fIm = Array.from({ length: N }, () => new Float64Array(N));
            const kLog = Array.from({ length: N }, () => new Float64Array(N));

            for (let ky = 0; ky < N; ky++) {
                const sy = ky > N / 2 ? ky - N : ky;
                for (let kx = 0; kx < N; kx++) {
                    const sx = kx > N / 2 ? kx - N : kx;
                    const r = Math.hypot(sx, sy);
                    const keep = filter === 'full' || (filter === 'lowpass' && r <= cutoff) || (filter === 'highpass' && r > cutoff);
                    if (keep) {
                        fRe[ky][kx] = K.re[ky][kx];
                        fIm[ky][kx] = K.im[ky][kx];
                        kLog[ky][kx] = Math.log1p(Math.hypot(K.re[ky][kx], K.im[ky][kx]));
                    }
                }
            }

            const rec = dft2D(fRe, fIm, true);
            const recMag = rec.re.map((row, y) => Array.from(row, (v, x) => Math.hypot(v, rec.im[y][x])));
            const kVis = fftShift2D(kLog).map(r => Array.from(r));

            return {
                staticViews: {
                    kspace: { plotType: 'plot_kspace', data: { z: kVis } },
                    recon: { plotType: 'plot_image', data: { z: recMag }, opts: { zmin: 0, zmax: 1.05 } }
                },
                readout: `Filtro: <b>${filter === 'full' ? 'Espacio k completo' : filter === 'lowpass' ? 'Solo centro (bajas frecuencias = contraste)' : 'Solo periferia (altas frecuencias = bordes)'}</b>`
            };
        }
    }
    widgetRegistry.register('kspace-waves', KSpaceWavesInterpreter);

    // -------------------------------------------------------------------------
    // 14. k-Space Trajectory + SE vs GRE 2D Acquisition
    // -------------------------------------------------------------------------
    class KSpaceTrajectoryInterpreter extends AbstractWidgetInterpreter {
        compute(state) {
            const trajType = state.trajectory || 'cartesian';
            const N = 32;
            const half = N / 2;
            const ph = generateBrainPhantom2D(N);
            const K = dft2D(ph, null, false);
            const kReShift = fftShift2D(K.re);
            const kImShift = fftShift2D(K.im);
            const kMagFull = kReShift.map((r, y) => r.map((v, x) => Math.log1p(Math.hypot(v, kImShift[y][x]))));

            // Build dense ordered sample points (x, y) in [0, N-1] plus display path (trajX, trajY)
            const pts = [];
            const trajX = [], trajY = [];
            if (trajType === 'cartesian' || trajType === 'epi') {
                for (let ky = 0; ky < N; ky++) {
                    const even = ky % 2 === 0;
                    for (let i = 0; i < N; i++) {
                        const kx = even ? i : (N - 1 - i);
                        pts.push({ x: kx, y: ky });
                    }
                    if (trajType === 'cartesian') {
                        trajX.push(0, N - 1, null);
                        trajY.push(ky, ky, null);
                    } else {
                        // EPI continuous boustrophedon zig-zag with blipped ky transitions
                        trajX.push(even ? 0 : N - 1, even ? N - 1 : 0);
                        trajY.push(ky, ky);
                    }
                }
            } else if (trajType === 'radial') {
                const numSpokes = 24;
                for (let s = 0; s < numSpokes; s++) {
                    const theta = (s / numSpokes) * Math.PI;
                    const cosT = Math.cos(theta), sinT = Math.sin(theta);
                    for (let r = -half + 0.5; r <= half - 0.5; r += 0.5) {
                        const kx = Math.min(N - 1, Math.max(0, Math.round(half + r * cosT - 0.5)));
                        const ky = Math.min(N - 1, Math.max(0, Math.round(half + r * sinT - 0.5)));
                        pts.push({ x: kx, y: ky });
                    }
                    trajX.push(half + (-half + 0.5) * cosT - 0.5, half + (half - 0.5) * cosT - 0.5, null);
                    trajY.push(half + (-half + 0.5) * sinT - 0.5, half + (half - 0.5) * sinT - 0.5, null);
                }
            } else {
                // Archimedean spiral from center to periphery
                const turns = 12;
                const totalSteps = 900;
                for (let i = 0; i <= totalSteps; i++) {
                    const f = i / totalSteps;
                    const angle = f * turns * 2 * Math.PI;
                    const radius = f * (half - 0.5);
                    const fx = half - 0.5 + radius * Math.cos(angle);
                    const fy = half - 0.5 + radius * Math.sin(angle);
                    const kx = Math.min(N - 1, Math.max(0, Math.round(fx)));
                    const ky = Math.min(N - 1, Math.max(0, Math.round(fy)));
                    pts.push({ x: kx, y: ky, fx, fy });
                    trajX.push(fx);
                    trajY.push(fy);
                }
            }

            // Build 33 smooth animation frames with progressive k-space masking & IFFT reconstruction
            const numFrames = 32;
            const timeline = [];
            for (let f = 0; f <= numFrames; f++) {
                const frac = Math.max(0.03, f / numFrames);
                const endIdx = Math.min(pts.length, Math.max(1, Math.round(frac * pts.length)));
                const mask = Array.from({ length: N }, () => new Uint8Array(N));
                for (let i = 0; i < endIdx; i++) {
                    mask[pts[i].y][pts[i].x] = 1;
                }

                const subRe = Array.from({ length: N }, (_, y) => {
                    const row = new Float64Array(N);
                    const epiDecay = trajType === 'epi' ? Math.exp(-y * 0.025) : 1.0;
                    for (let x = 0; x < N; x++) row[x] = mask[y][x] ? kReShift[y][x] * epiDecay : 0;
                    return row;
                });
                const subIm = Array.from({ length: N }, (_, y) => {
                    const row = new Float64Array(N);
                    const epiDecay = trajType === 'epi' ? Math.exp(-y * 0.025) : 1.0;
                    for (let x = 0; x < N; x++) row[x] = mask[y][x] ? kImShift[y][x] * epiDecay : 0;
                    return row;
                });

                const rec = dft2D(fftShift2D(subRe), fftShift2D(subIm), true);
                const recImg = rec.re.map((r, y) => Array.from(r, (v, x) => Math.hypot(v, rec.im[y][x])));
                const kVis = kMagFull.map((r, y) => r.map((v, x) => (mask[y][x] ? v : 0)));
                const lastPt = pts[endIdx - 1];

                timeline.push({
                    kx: lastPt.fx !== undefined ? lastPt.fx : lastPt.x,
                    ky: lastPt.fy !== undefined ? lastPt.fy : lastPt.y,
                    progress: (f / numFrames) * 100,
                    kVis,
                    recImg
                });
            }

            return { trajType, trajX, trajY, timeline, kShift: kMagFull, ph };
        }

        getFrame(sim, timeIndex) {
            const cur = sim.timeline[timeIndex] || sim.timeline[0];
            const names = { cartesian: 'Cartesiana', epi: 'EPI (single-shot)', radial: 'Radial', spiral: 'Espiral' };
            return {
                views: {
                    kspace: {
                        plotType: 'plot_kspace',
                        data: { z: cur.kVis, trajX: sim.trajX, trajY: sim.trajY, curX: cur.kx, curY: cur.ky }
                    },
                    recon: {
                        plotType: 'plot_image',
                        data: { z: cur.recImg },
                        opts: { zmin: 0, zmax: 1.05 }
                    }
                },
                readout: `Trayectoria <b>${names[sim.trajType]}</b>: (kx=${cur.kx.toFixed(1)}, ky=${cur.ky.toFixed(1)}) — <b>${cur.progress.toFixed(0)}%</b> adquirido`
            };
        }
    }
    widgetRegistry.register('kspace-trajectory', KSpaceTrajectoryInterpreter);

    // -------------------------------------------------------------------------
    // 15. Parallel Imaging & SENSE Reconstruction Checkbox Interpreter
    // -------------------------------------------------------------------------
    class ParallelSenseInterpreter extends AbstractWidgetInterpreter {
        compute(state) {
            const R = Math.max(1, Number(state.acceleration || 2));
            const enableSense = Boolean(state.enableSense);
            const coilIndex = state.coilIndex !== undefined ? String(state.coilIndex) : 'all';
            // N = 96 is divisible by 1, 2, 3, 4, 8, 16, 32
            const N = 96;
            const ph = generateBrainPhantom2D(N);

            // 4 corner coil sensitivity maps with non-separable 1/(1 + k*d^2) profile (rank 4 along y)
            const coils = [
                { cx: -1.0, cy: -1.05, name: 'Bobina 1 (Sup-Izq)' },
                { cx: 1.0, cy: -0.55, name: 'Bobina 2 (Sup-Der)' },
                { cx: -1.0, cy: 0.55, name: 'Bobina 3 (Inf-Izq)' },
                { cx: 1.0, cy: 1.05, name: 'Bobina 4 (Inf-Der)' }
            ];

            const sensMaps = coils.map(c => {
                return Array.from({ length: N }, (_, y) => {
                    const ny = (y / (N - 1)) * 2 - 1;
                    return Array.from({ length: N }, (_, x) => {
                        const nx = (x / (N - 1)) * 2 - 1;
                        const d2 = (nx - c.cx) ** 2 + (ny - c.cy) ** 2;
                        return 1.0 / (1.0 + 1.8 * d2);
                    });
                });
            });

            const activeCoils = coilIndex === 'all' ? [0, 1, 2, 3] : [Number(coilIndex) || 0];
            const combinedSens = Array.from({ length: N }, (_, y) =>
                Array.from({ length: N }, (_, x) => {
                    let ss = 0;
                    for (const c of activeCoils) ss += sensMaps[c][y][x] ** 2;
                    return Math.sqrt(ss);
                })
            );
            const selectedCoilMap = coilIndex === 'all' ? combinedSens : sensMaps[activeCoils[0]];

            // Exact periodic folding from undersampling ky by R (DFT aliasing theorem, N % R === 0)
            const stepY = N / R;
            const aliasedCoils = sensMaps.map(S => {
                return Array.from({ length: N }, (_, y) => {
                    const y0 = y % stepY;
                    return Array.from({ length: N }, (_, x) => {
                        let sum = 0;
                        for (let r = 0; r < R; r++) {
                            const yr = (y0 + r * stepY) % N;
                            sum += S[yr][x] * ph[yr][x];
                        }
                        return sum;
                    });
                });
            });

            let outputImg;
            if (!enableSense || R === 1) {
                if (R === 1 && coilIndex === 'all') {
                    outputImg = ph.map(r => Array.from(r));
                } else {
                    outputImg = Array.from({ length: N }, (_, y) =>
                        Array.from({ length: N }, (_, x) => {
                            let ss = 0;
                            for (const c of activeCoils) ss += aliasedCoils[c][y][x] ** 2;
                            return Math.sqrt(ss);
                        })
                    );
                }
            } else {
                // Unfold R-aliased pixels using only the activeCoils selected by the user
                outputImg = Array.from({ length: N }, () => new Array(N).fill(0));
                const reg = R > activeCoils.length ? 0.05 : 1e-6;
                for (let y0 = 0; y0 < stepY; y0++) {
                    for (let x = 0; x < N; x++) {
                        const rows = [];
                        for (let r = 0; r < R; r++) rows.push((y0 + r * stepY) % N);
                        const A = Array.from({ length: R }, () => new Array(R).fill(0));
                        const b = new Array(R).fill(0);
                        for (let i = 0; i < R; i++) {
                            A[i][i] += reg;
                            for (const c of activeCoils) {
                                const sic = sensMaps[c][rows[i]][x];
                                b[i] += sic * aliasedCoils[c][y0][x];
                                for (let j = 0; j < R; j++) {
                                    A[i][j] += sic * sensMaps[c][rows[j]][x];
                                }
                            }
                        }
                        for (let i = 0; i < R; i++) {
                            const piv = A[i][i] || 1e-8;
                            for (let j = i; j < R; j++) A[i][j] /= piv;
                            b[i] /= piv;
                            for (let k = 0; k < R; k++) {
                                if (k === i) continue;
                                const f = A[k][i];
                                for (let j = i; j < R; j++) A[k][j] -= f * A[i][j];
                                b[k] -= f * b[i];
                            }
                        }
                        for (let r = 0; r < R; r++) {
                            outputImg[rows[r]][x] = Math.max(0, b[r]);
                        }
                    }
                }
            }

            const coilLabel = coilIndex === 'all' ? 'Combinada (4 bobinas)' : coils[activeCoils[0]].name;
            return {
                staticViews: {
                    coil_map: {
                        plotType: 'plot_image',
                        data: { z: selectedCoilMap },
                        opts: { colorscale: 'Viridis', reversescale: false, showColorbar: true }
                    },
                    recon: {
                        plotType: 'plot_image',
                        data: { z: outputImg },
                        opts: { zmin: 0, zmax: 1.05 }
                    }
                },
                readout: `Aceleración <b>R = ${R}×</b> (${Math.round(100 / R)}% de líneas · ${coilLabel}) | SENSE: <b>${enableSense ? (R > activeCoils.length ? `Subdeterminado (R=${R} > ${activeCoils.length} bobina${activeCoils.length > 1 ? 's' : ''})` : 'ACTIVADA (imagen desplegada)') : 'DESACTIVADA (aliasing visible)'}</b>`
            };
        }
    }
    widgetRegistry.register('parallel-sense', ParallelSenseInterpreter);

    // -------------------------------------------------------------------------
    // 16. Artifacts Suite: Susceptibility, Discretization 1D+2D (Gibbs), Motion, Water-Fat, Fat-Sat
    // -------------------------------------------------------------------------
    class Artifacts2DInterpreter extends AbstractWidgetInterpreter {
        compute(state) {
            const mode = state.mode || 'discretization';

            if (mode === 'discretization') {
                const res = Number(state.matrixSize || 64);
                const zeroPad = Boolean(state.zeroPad);
                const N = 64;
                const ph = generateBrainPhantom2D(N);
                const K = dft2D(ph, null, false);
                const keepHalf = Math.min(N / 2, Math.floor(res / 2));

                let img2d, profY, xAxis, mid;
                if (zeroPad || res >= N) {
                    const fRe = Array.from({ length: N }, () => new Float64Array(N));
                    const fIm = Array.from({ length: N }, () => new Float64Array(N));
                    for (let ky = 0; ky < N; ky++) {
                        const sy = ky > N / 2 ? ky - N : ky;
                        for (let kx = 0; kx < N; kx++) {
                            const sx = kx > N / 2 ? kx - N : kx;
                            if (Math.abs(sx) < keepHalf && Math.abs(sy) < keepHalf) {
                                fRe[ky][kx] = K.re[ky][kx];
                                fIm[ky][kx] = K.im[ky][kx];
                            }
                        }
                    }
                    const rec = dft2D(fRe, fIm, true);
                    img2d = rec.re.map((r, y) => Array.from(r, (v, x) => Math.hypot(v, rec.im[y][x])));
                    mid = Math.floor(N / 2);
                    profY = img2d[mid];
                    xAxis = Array.from({ length: N }, (_, i) => i);
                } else {
                    // Native res x res matrix without k-space zero-padding
                    const nRe = Array.from({ length: res }, () => new Float64Array(res));
                    const nIm = Array.from({ length: res }, () => new Float64Array(res));
                    const scale = (res * res) / (N * N);
                    for (let ky = 0; ky < res; ky++) {
                        const srcY = ky < res / 2 ? ky : N - (res - ky);
                        for (let kx = 0; kx < res; kx++) {
                            const srcX = kx < res / 2 ? kx : N - (res - kx);
                            nRe[ky][kx] = K.re[srcY][srcX] * scale;
                            nIm[ky][kx] = K.im[srcY][srcX] * scale;
                        }
                    }
                    const rec = dft2D(nRe, nIm, true);
                    img2d = rec.re.map((r, y) => Array.from(r, (v, x) => Math.hypot(v, rec.im[y][x])));
                    mid = Math.floor(res / 2);
                    profY = img2d[mid];
                    xAxis = Array.from({ length: res }, (_, i) => (i / res) * N);
                }

                const refMid = Math.floor(N / 2);
                const refX = Array.from({ length: N }, (_, i) => i);

                return {
                    staticViews: {
                        img2d: { plotType: 'plot_image', data: { z: img2d, sliceRow: mid }, opts: { zmin: 0, zmax: 1.1 } },
                        prof1d: {
                            plotType: 'plot_line',
                            data: {
                                series: [
                                    { x: refX, y: Array.from(ph[refMid]), name: 'Continuo / Ideal (64)', color: '#38bdf8', dash: 'dash' },
                                    { x: xAxis, y: profY, name: zeroPad ? `${res}×${res} + zero-pad 64×64` : `Matriz nativa ${res}×${res}`, color: '#facc15', mode: zeroPad ? 'lines' : 'lines+markers' }
                                ]
                            },
                            opts: { xLabel: 'Posición x', yLabel: 'Intensidad', yRange: [-0.08, 1.18] }
                        }
                    },
                    readout: `Matriz <b>${res}×${res}</b> ${zeroPad ? '(zero-padding en espacio k → 64×64)' : '(resolución nativa)'}: truncar frecuencias produce pixelación y anillos de <b>Gibbs</b>.`
                };
            }

            if (mode === 'susceptibility') {
                const strength = state.dipoleStrength !== undefined ? state.dipoleStrength : 40;
                const seqType = state.sequence || 'GRE';
                const N = 64;
                const ph = generateBrainPhantom2D(N);
                const dB0 = Array.from({ length: N }, (_, y) =>
                    Array.from({ length: N }, (_, x) => {
                        const dx = x - N * 0.60, dy = y - N * 0.44;
                        const r2 = dx * dx + dy * dy + 6;
                        return (strength * (dx * dx - dy * dy)) / (r2 * r2) * 28;
                    })
                );
                // Both T2* signal dropout AND geometric spatial shift along readout x
                const out = Array.from({ length: N }, (_, y) =>
                    Array.from({ length: N }, (_, x) => {
                        const shift = Math.round(dB0[y][x] * (seqType === 'GRE' ? 0.18 : 0.09));
                        const srcX = Math.min(N - 1, Math.max(0, x - shift));
                        const drop = seqType === 'GRE' ? Math.exp(-Math.abs(dB0[y][x]) * 0.12) : Math.exp(-Math.abs(dB0[y][x]) * 0.015);
                        return ph[y][srcX] * drop;
                    })
                );
                return {
                    staticViews: {
                        db0: { plotType: 'plot_image', data: { z: dB0 }, opts: { colorscale: 'RdBu', reversescale: true, showColorbar: true } },
                        img: { plotType: 'plot_image', data: { z: out }, opts: { zmin: 0, zmax: 1.05 } }
                    },
                    readout: `Susceptibilidad (${seqType}): el dipolo ΔB₀ desplaza píxeles (distorsión geométrica) y ${seqType === 'GRE' ? 'causa vacío de señal T₂*' : 'SE refasa gran parte de la pérdida de señal'}.`
                };
            }

            if (mode === 'motion') {
                const amp = state.motionAmp !== undefined ? Number(state.motionAmp) : 3.0;
                const comp = Boolean(state.motionComp);
                const N = 64;
                const ph = generateBrainPhantom2D(N);
                let out;
                if (amp === 0 || comp) {
                    out = ph.map(r => Array.from(r));
                } else {
                    const K = dft2D(ph, null, false);
                    for (let ky = 0; ky < N; ky++) {
                        const shift = amp * Math.sin(ky * 0.9);
                        for (let kx = 0; kx < N; kx++) {
                            const ang = (2 * Math.PI * ky * shift) / N;
                            const r = K.re[ky][kx], im = K.im[ky][kx];
                            K.re[ky][kx] = r * Math.cos(ang) - im * Math.sin(ang);
                            K.im[ky][kx] = r * Math.sin(ang) + im * Math.cos(ang);
                        }
                    }
                    const rec = dft2D(K.re, K.im, true);
                    out = rec.re.map((r, y) => Array.from(r, (v, x) => Math.hypot(v, rec.im[y][x])));
                }
                return {
                    staticViews: {
                        img: { plotType: 'plot_image', data: { z: out }, opts: { zmin: 0, zmax: 1.05 } }
                    },
                    readout: amp === 0
                        ? 'Amplitud <b>0.0 px</b>: sin movimiento durante el escaneo, imagen nítida sin fantasmas.'
                        : comp
                            ? `Compensación por software <b>ACTIVA</b> (desplazamiento ±${amp.toFixed(1)} px corregido en espacio k): fantasmas eliminados.`
                            : `Movimiento amplitud <b>${amp.toFixed(1)} px</b>: inconsistencias de fase entre líneas ky generan fantasmas en dirección de fase (vertical).`
                };
            }

            if (mode === 'water-fat') {
                const B0 = state.B0 || 1.5;
                const chemShiftHz = 3.5 * 42.58 * B0; // 3.5 ppm
                const tMs = [], mag = [], timeline = [];
                for (let i = 0; i <= 100; i++) {
                    const t = i * 0.15; // up to 15 ms
                    tMs.push(t);
                    const phi = 2 * Math.PI * chemShiftHz * (t / 1000);
                    const wx = 0.5, wy = 0;
                    const fx = 0.5 * Math.cos(phi), fy = -0.5 * Math.sin(phi);
                    const nx = wx + fx, ny = wy + fy;
                    const mm = Math.hypot(nx, ny);
                    mag.push(mm);
                    timeline.push({
                        tMs: t,
                        vectors: [
                            { mx: 1, my: 0, freqHz: 0, label: 'Agua (0 Hz)' },
                            { mx: Math.cos(phi), my: -Math.sin(phi), freqHz: -chemShiftHz, label: `Grasa (-${chemShiftHz.toFixed(0)} Hz)` }
                        ],
                        netVector: { mx: nx, my: ny },
                        mag: mm
                    });
                }
                return { B0, chemShiftHz, tMs, mag, timeline, mode };
            }

            // fat-sat
            const enableFatSat = Boolean(state.enableFatSat);
            const freqs = [], amps = [];
            for (let f = -300; f <= 100; f += 5) {
                freqs.push(f);
                const waterPeak = Math.exp(-0.5 * (f / 18) ** 2);
                const fatPeak = (enableFatSat ? 0.08 : 0.85) * Math.exp(-0.5 * ((f + 220) / 20) ** 2);
                amps.push(waterPeak + fatPeak);
            }
            const N = 36;
            const ph = generateBrainPhantom2D(N);
            const out = ph.map((row, y) => row.map((v, x) => {
                // Make skull/scalp ring bright fat when FatSat is off
                const nx = (x / (N - 1)) * 2 - 1, ny = (y / (N - 1)) * 2 - 1;
                const r2 = (nx * nx) / 0.68 + (ny * ny) / 0.85;
                if (r2 <= 1.0 && r2 >= 0.86) return enableFatSat ? 0.06 : 0.95;
                return v;
            }));
            return {
                staticViews: {
                    spectrum: { plotType: 'plot_spectrum', data: { freqs, amplitudes: amps, name: 'Espectro Agua/Grasa' }, opts: { xLabel: 'Δf (Hz)', yLabel: 'Amplitud', yRange: [0, 1.1] } },
                    img: { plotType: 'plot_image', data: { z: out }, opts: { zmin: 0, zmax: 1.05 } }
                },
                readout: `Saturación espectral de grasa (Fat-Sat): <b>${enableFatSat ? 'ACTIVA (grasa suprimida)' : 'INACTIVA (grasa brillante)'}</b>`
            };
        }

        getFrame(sim, timeIndex) {
            if (sim.mode === 'water-fat') {
                const cur = sim.timeline[timeIndex] || sim.timeline[0];
                return {
                    views: {
                        vectors: { plotType: 'plot_isochromats', data: { vectors: cur.vectors, netVector: cur.netVector }, opts: { showColorbar: false } },
                        beat: { plotType: 'plot_signal', data: { tMs: sim.tMs, mag: sim.mag }, opts: { currentTimeMs: cur.tMs, yRange: [0, 1.05] } }
                    },
                    readout: `B₀=${sim.B0}T (Δf=${sim.chemShiftHz.toFixed(0)} Hz) | t=<b>${cur.tMs.toFixed(2)} ms</b> | Señal=<b>${(cur.mag * 100).toFixed(0)}%</b>`
                };
            }
            return super.getFrame(sim, timeIndex);
        }
    }
    widgetRegistry.register('artifacts-2d', Artifacts2DInterpreter);

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { TISSUES, generateBrainPhantom2D, dft1D, dft2D };
    }
})(typeof window !== 'undefined' ? window : globalThis);
