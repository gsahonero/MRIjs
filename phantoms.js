/**
 * MRIjs Phantom & Spin-Group Generator
 * Provides:
 *  - BrainWeb Axial Slice (Discrete 24x24 multi-tissue segmentation map: CSF, GM, WM, Fat, Muscle/Skin)
 *  - Shepp-Logan (Multi-Tissue analytical phantom)
 *  - Geometric phantoms (3D Sphere, 2D Circle, 2D Square, Water+Fat, Inhomogeneity Fan, 1D Line)
 */
(function (global) {
    'use strict';

    const TISSUE_DEFS = {
        csf:    { group: 'CSF',           T1: 3000, T2: 1500, PD: 1.0,  w: 0,    color: '#38bdf8' },
        gm:     { group: 'Gray Matter',   T1: 1200, T2: 100,  PD: 0.85, w: 0,    color: '#a78bfa' },
        wm:     { group: 'White Matter',  T1: 800,  T2: 80,   PD: 0.75, w: 0,    color: '#34d399' },
        fat:    { group: 'Fat / Scalp',   T1: 350,  T2: 60,   PD: 0.90, w: -15,  color: '#fbbf24' },
        muscle: { group: 'Muscle / Skin', T1: 900,  T2: 50,   PD: 0.80, w: 0,    color: '#f87171' },
        core:   { group: 'Core Tissue',   T1: 900,  T2: 90,   PD: 1.0,  w: 0,    color: '#3b82f6' },
        shell:  { group: 'Outer Shell',   T1: 500,  T2: 50,   PD: 0.85, w: 0,    color: '#ec4899' }
    };

    // Discrete 24x24 BrainWeb-style axial brain segmentation (kept for legacy reference/tests)
    // Legend: '.'=bg, '1'=CSF, '2'=Gray Matter, '3'=White Matter, '4'=Fat/Scalp, '5'=Muscle/Skin
    const BRAINWEB_AXIAL_24 = [
        '.........555555.........',
        '.......5544444455.......',
        '......544111111445......',
        '.....54122211222145.....',
        '....5412233212332145....',
        '...541233332123332145...',
        '...541233333233332145...',
        '..54122333333333322145..',
        '..541233311333113332145.',
        '..541233111222111332145.',
        '..541123112222211321145.',
        '..541223311222113322145.',
        '..541233321111123332145.',
        '..541233322111223332145.',
        '..541123332222233321145.',
        '..541223311333113322145.',
        '...5412311333331132145..',
        '...5412333321233332145..',
        '....54123332123332145...',
        '.....541222112222145....',
        '......5411221221145.....',
        '.......54411111445......',
        '........554444455.......',
        '..........55555.........'
    ];

    const BRAINWEB_CODE_MAP = {
        '1': TISSUE_DEFS.csf,
        '2': TISSUE_DEFS.gm,
        '3': TISSUE_DEFS.wm,
        '4': TISSUE_DEFS.fat,
        '5': TISSUE_DEFS.muscle
    };

    /**
     * Continuous high-resolution anatomical BrainWeb mid-ventricular axial slice classifier.
     * Coordinates (x, y) in [-1, 1] x [-1, 1] (y > 0 anterior/frontal, y < 0 posterior/occipital).
     * Returns a TISSUE_DEFS entry or null (background / cortical bone).
     */
    function classifyBrainWebAxial(x, y) {
        // Cranial contour: slightly narrower frontally, broader occipitally
        const rxHead = 0.70 * (1.0 - 0.085 * y);
        const ryHead = 0.88;
        const rHead = Math.hypot(x / rxHead, y / ryHead);
        if (rHead > 1.0) return null;

        // Scalp (skin/muscle) & subcutaneous fat / diploe marrow
        if (rHead >= 0.955) return TISSUE_DEFS.muscle;
        if (rHead >= 0.905) return TISSUE_DEFS.fat;
        // Cortical bone (skull) is signal-void in MRI -> dark rim between 0.855 and 0.905
        if (rHead >= 0.855) return null;

        // Brain envelope
        const rxBrain = 0.59 * (1.0 - 0.095 * y);
        const ryBrain = 0.75;
        const nx = x / rxBrain;
        const ny = y / ryBrain;
        const rBrain = Math.hypot(nx, ny);
        const ax = Math.abs(x);
        const theta = Math.atan2(ny, nx);

        // Interhemispheric (longitudinal) fissure at anterior & posterior midline
        const inLongFissure = ax < 0.018 && (y > 0.25 || y < -0.25);

        // Bilateral Sylvian fissures (lateral sulci)
        const sylvianL = Math.hypot((x + 0.41) / 0.16, (y - 0.05) / 0.045);
        const sylvianR = Math.hypot((x - 0.41) / 0.16, (y - 0.05) / 0.045);
        const inSylvian = sylvianL < 0.85 || sylvianR < 0.85;

        // Cortical gyral/sulcal folding modulation (asymmetric harmonics for organic look)
        const sulci = 0.055 * Math.sin(10 * theta + 0.4 * Math.sin(3 * theta))
                    + 0.032 * Math.cos(17 * theta - 0.7)
                    + 0.018 * Math.sin(26 * theta + 1.1);
        const rSurface = 0.95 + sulci * 0.55;

        // Subarachnoid CSF outside folded cortex or inside fissures
        if (rBrain > rSurface || inLongFissure || inSylvian) {
            return TISSUE_DEFS.csf;
        }

        // Lateral ventricles (butterfly-shaped frontal horns, body, and occipital/trigone horns)
        // Septum pellucidum separates left & right ventricles at midline
        if (ax >= 0.011) {
            // Frontal horn curve: (ax, y) from (0.025, 0.08) to (0.12, 0.23)
            const dFront = Math.hypot((ax - (0.03 + 0.45 * Math.max(0, y - 0.04))) / 0.036, (y - 0.14) / 0.11);
            // Ventricular body: (ax, y) around (0.048, -0.05..0.09)
            const dBody = Math.hypot((ax - 0.048) / 0.030, (y - 0.02) / 0.10);
            // Occipital/trigone horn curve: (ax, y) from (0.045, -0.08) to (0.145, -0.29)
            const dOcc = Math.hypot((ax - (0.045 + 0.42 * Math.max(0, -0.06 - y))) / 0.038, (y + 0.18) / 0.13);
            if (dFront < 1.0 || dBody < 1.0 || dOcc < 1.0) {
                return TISSUE_DEFS.csf;
            }
        }
        // 3rd ventricle slit at midline
        if (ax < 0.012 && y > -0.12 && y < 0.04) {
            return TISSUE_DEFS.csf;
        }

        // Deep Gray Matter nuclei (Thalamus, Caudate head, Lentiform/Putamen)
        const dThalamus = Math.hypot((ax - 0.085) / 0.058, (y + 0.08) / 0.095);
        const dCaudate  = Math.hypot((ax - 0.115) / 0.035, (y - 0.15) / 0.065);
        const dPutamen  = Math.hypot((ax - 0.215) / 0.052, (y - 0.01) / 0.115);
        if (dThalamus < 1.0 || dCaudate < 1.0 || dPutamen < 1.0) {
            return TISSUE_DEFS.gm;
        }

        // Cortical Gray Matter ribbon (follows sulcal folds + fissure borders)
        const wmOuter = 0.80 + sulci * 0.95;
        const nearMidlineCortex = ax < 0.042 && (y > 0.25 || y < -0.25);
        const nearSylvianCortex = sylvianL < 1.18 || sylvianR < 1.18;
        if (rBrain > wmOuter || nearMidlineCortex || nearSylvianCortex) {
            return TISSUE_DEFS.gm;
        }

        // White Matter (centrum semiovale, corona radiata, corpus callosum, internal capsule)
        return TISSUE_DEFS.wm;
    }

    function linspace(min, max, n) {
        if (n <= 1) return [(min + max) / 2];
        const out = [];
        for (let i = 0; i < n; i++) {
            out.push(min + ((max - min) * i) / (n - 1));
        }
        return out;
    }

    const PHANTOM_PRESETS = {
        line_default: {
            label: 'Default 1D Line',
            defaultDensity: 5,
            build(density = 5) {
                const N = Math.max(3, Math.min(25, Math.round(density)));
                const xs = linspace(-0.85, 0.85, N);
                return xs.map(x => ({
                    x: Number(x.toFixed(3)), y: 0, z: 0,
                    T1: 600, T2: 80, PD: 1.0,
                    w: Number((x * 10).toFixed(1)),
                    group: '1D Isochromats', color: '#3b82f6'
                }));
            }
        },
        brainweb: {
            label: 'BrainWeb Axial Slice (Anatomical)',
            defaultDensity: 32,
            build(density = 32) {
                const N = Math.max(9, Math.min(256, Math.round(density)));
                const spins = [];

                for (let j = 0; j < N; j++) {
                    const y = 0.92 - (2 * 0.92 * j) / (N - 1);
                    for (let i = 0; i < N; i++) {
                        const x = -0.92 + (2 * 0.92 * i) / (N - 1);
                        const def = classifyBrainWebAxial(x, y);
                        if (!def) continue;
                        spins.push({
                            x: Number(x.toFixed(4)),
                            y: Number(y.toFixed(4)),
                            z: 0,
                            T1: def.T1, T2: def.T2, PD: def.PD,
                            w: def.w,
                            group: def.group,
                            color: def.color
                        });
                    }
                }
                return spins;
            }
        },
        shepp_logan: {
            label: 'Shepp-Logan (Multi-Tissue)',
            defaultDensity: 25,
            build(density = 25) {
                const N = Math.max(7, Math.min(256, Math.round(density)));
                const coords = linspace(-0.92, 0.92, N);
                const spins = [];

                for (const y of coords) {
                    for (const x of coords) {
                        const rOuter = (x * x) / (0.69 * 0.69) + (y * y) / (0.92 * 0.92);
                        if (rOuter > 1.0) continue;

                        let def = TISSUE_DEFS.wm;
                        if (rOuter >= 0.86) {
                            def = TISSUE_DEFS.fat; // Outer skull/rim
                        } else {
                            // Classic Shepp-Logan internal ellipses
                            const eRight = ((x - 0.22) ** 2) / (0.11 ** 2) + ((y - 0.0) ** 2) / (0.31 ** 2);
                            const eLeft  = ((x + 0.22) ** 2) / (0.16 ** 2) + ((y - 0.0) ** 2) / (0.41 ** 2);
                            const eTop   = ((x - 0.0) ** 2) / (0.21 ** 2) + ((y - 0.35) ** 2) / (0.25 ** 2);
                            const eBot   = ((x - 0.0) ** 2) / (0.08 ** 2) + ((y + 0.60) ** 2) / (0.08 ** 2);
                            if (eRight < 1.0 || eLeft < 1.0) {
                                def = TISSUE_DEFS.csf;
                            } else if (eTop < 1.0 || eBot < 1.0) {
                                def = TISSUE_DEFS.gm;
                            }
                        }

                        spins.push({
                            x: Number(x.toFixed(3)),
                            y: Number(y.toFixed(3)),
                            z: 0,
                            T1: def.T1, T2: def.T2, PD: def.PD,
                            w: def.w,
                            group: def.group,
                            color: def.color
                        });
                    }
                }
                return spins;
            }
        },
        sphere: {
            label: '3D Sphere (Core + Shell)',
            defaultDensity: 7,
            build(density = 7) {
                const N = Math.max(5, Math.min(9, Math.round(5 + ((density - 5) / 16) * 4)));
                const vals = linspace(-0.78, 0.78, N);
                const spins = [];
                for (const z of vals) {
                    for (const y of vals) {
                        for (const x of vals) {
                            const r = Math.hypot(x, y, z);
                            if (r > 0.80) continue;
                            const def = r <= 0.44 ? TISSUE_DEFS.core : TISSUE_DEFS.shell;
                            spins.push({
                                x: Number(x.toFixed(3)),
                                y: Number(y.toFixed(3)),
                                z: Number(z.toFixed(3)),
                                T1: def.T1, T2: def.T2, PD: def.PD, w: 0,
                                group: def.group, color: def.color
                            });
                        }
                    }
                }
                return spins;
            }
        },
        circle: {
            label: '2D Circle (Disk)',
            defaultDensity: 15,
            build(density = 15) {
                const N = Math.max(5, Math.min(256, Math.round(density)));
                const vals = linspace(-0.85, 0.85, N);
                const spins = [];
                for (const y of vals) {
                    for (const x of vals) {
                        if (x * x + y * y > 0.76) continue;
                        spins.push({
                            x: Number(x.toFixed(4)), y: Number(y.toFixed(4)), z: 0,
                            T1: 800, T2: 90, PD: 1.0, w: 0,
                            group: 'Circle Phantom', color: '#38bdf8'
                        });
                    }
                }
                return spins;
            }
        },
        square: {
            label: '2D Square Grid',
            defaultDensity: 15,
            build(density = 15) {
                const N = Math.max(4, Math.min(256, Math.round(density)));
                const vals = linspace(-0.82, 0.82, N);
                const spins = [];
                for (const y of vals) {
                    for (const x of vals) {
                        spins.push({
                            x: Number(x.toFixed(4)), y: Number(y.toFixed(4)), z: 0,
                            T1: 800, T2: 90, PD: 1.0, w: 0,
                            group: 'Square Phantom', color: '#10b981'
                        });
                    }
                }
                return spins;
            }
        },
        water_fat: {
            label: 'Water + Fat (Chemical Shift)',
            defaultDensity: 6,
            build(density = 6) {
                const N = Math.max(2, Math.min(16, Math.round(density / 2) * 2));
                const half = Math.max(1, Math.floor(N / 2));
                const wxs = linspace(-0.8, -0.15, half);
                const fxs = linspace(0.15, 0.8, half);
                return [
                    ...wxs.map(x => ({ x: Number(x.toFixed(3)), y: 0, z: 0, T1: 3000, T2: 1200, PD: 1.0, w: 0,   group: 'Water', color: '#38bdf8' })),
                    ...fxs.map(x => ({ x: Number(x.toFixed(3)), y: 0, z: 0, T1: 350,  T2: 60,   PD: 0.9, w: -20, group: 'Fat',   color: '#fbbf24' }))
                ];
            }
        },
        inhomog_fan: {
            label: 'Inhomogeneity Fan (T₂* / SE Demo)',
            defaultDensity: 11,
            build(density = 11) {
                const N = Math.max(5, Math.min(25, Math.round(density)));
                const spins = [];
                for (let i = 0; i < N; i++) {
                    const frac = (i / (N - 1)) * 2 - 1;
                    spins.push({
                        x: Number((frac * 0.85).toFixed(3)),
                        y: 0, z: 0,
                        T1: 800, T2: 120, PD: 1.0,
                        w: Number((frac * 25).toFixed(1)),
                        group: 'Off-Resonance Ensemble',
                        color: '#8b5cf6'
                    });
                }
                return spins;
            }
        }
    };

    function createPhantom(presetKey, density) {
        const preset = PHANTOM_PRESETS[presetKey] || PHANTOM_PRESETS.line_default;
        const d = density !== undefined ? density : preset.defaultDensity;
        return preset.build(d);
    }

    /**
     * Build a Struct-of-Arrays (SoA) TypedArray phantom supporting up to 5,000,000+ isochromats
     * with minimal memory footprint and zero per-spin object allocation.
     * @param {string} presetKey
     * @param {number} targetCount - desired total isochromat count (clamped to [1, 8_000_000])
     */
    function createPhantomSoA(presetKey, targetCount = 10000) {
        const target = Math.max(1, Math.min(8000000, Math.round(targetCount)));
        const key = PHANTOM_PRESETS[presetKey] ? presetKey : 'line_default';

        // Helper to pack any classifier (x, y, z) -> TISSUE_DEFS or null into SoA
        const groupMap = new Map();
        const groupMeta = [];
        const getGroupId = (name, color, T1, T2) => {
            if (groupMap.has(name)) return groupMap.get(name);
            const id = groupMeta.length;
            groupMap.set(name, id);
            groupMeta.push({ name, color, T1, T2, count: 0, visible: true });
            return id;
        };

        // Allocate up to target (or slightly above for grid rounding, then slice)
        const alloc = (cap) => ({
            x: new Float32Array(cap),
            y: new Float32Array(cap),
            z: new Float32Array(cap),
            T1: new Float32Array(cap),
            T2: new Float32Array(cap),
            PD: new Float32Array(cap),
            w: new Float32Array(cap),
            groupIdx: new Uint8Array(cap)
        });

        let bufs;
        let idx = 0;

        if (key === 'line_default' || key === 'inhomog_fan') {
            bufs = alloc(target);
            const isFan = key === 'inhomog_fan';
            const gId = getGroupId(
                isFan ? 'Off-Resonance Ensemble' : '1D Isochromats',
                isFan ? '#8b5cf6' : '#3b82f6',
                isFan ? 800 : 600,
                isFan ? 120 : 80
            );
            for (let i = 0; i < target; i++) {
                const frac = target <= 1 ? 0 : (i / (target - 1)) * 2 - 1;
                const x = frac * 0.85;
                bufs.x[idx] = x;
                bufs.y[idx] = 0;
                bufs.z[idx] = 0;
                bufs.T1[idx] = isFan ? 800 : 600;
                bufs.T2[idx] = isFan ? 120 : 80;
                bufs.PD[idx] = 1.0;
                bufs.w[idx] = isFan ? frac * 25 : x * 10;
                bufs.groupIdx[idx] = gId;
                groupMeta[gId].count++;
                idx++;
            }
        } else if (key === 'water_fat') {
            bufs = alloc(target);
            const half = Math.max(1, Math.floor(target / 2));
            const wId = getGroupId('Water', '#38bdf8', 3000, 1200);
            const fId = getGroupId('Fat', '#fbbf24', 350, 60);
            for (let i = 0; i < half; i++) {
                const t = half <= 1 ? 0.5 : i / (half - 1);
                bufs.x[idx] = -0.8 + 0.65 * t;
                bufs.y[idx] = 0; bufs.z[idx] = 0;
                bufs.T1[idx] = 3000; bufs.T2[idx] = 1200; bufs.PD[idx] = 1.0; bufs.w[idx] = 0;
                bufs.groupIdx[idx] = wId; groupMeta[wId].count++; idx++;
            }
            const rest = target - half;
            for (let i = 0; i < rest; i++) {
                const t = rest <= 1 ? 0.5 : i / (rest - 1);
                bufs.x[idx] = 0.15 + 0.65 * t;
                bufs.y[idx] = 0; bufs.z[idx] = 0;
                bufs.T1[idx] = 350; bufs.T2[idx] = 60; bufs.PD[idx] = 0.9; bufs.w[idx] = -20;
                bufs.groupIdx[idx] = fId; groupMeta[fId].count++; idx++;
            }
        } else if (key === 'sphere') {
            // 3D sphere fill factor ~ (pi/6) * (0.8/0.78)^3 ~ 0.56
            const N = Math.max(5, Math.ceil(Math.cbrt(target / 0.54)));
            bufs = alloc(target);
            const coreId = getGroupId('Core Tissue', TISSUE_DEFS.core.color, TISSUE_DEFS.core.T1, TISSUE_DEFS.core.T2);
            const shellId = getGroupId('Outer Shell', TISSUE_DEFS.shell.color, TISSUE_DEFS.shell.T1, TISSUE_DEFS.shell.T2);
            for (let kz = 0; kz < N && idx < target; kz++) {
                const z = -0.78 + (1.56 * kz) / (N - 1);
                for (let ky = 0; ky < N && idx < target; ky++) {
                    const y = -0.78 + (1.56 * ky) / (N - 1);
                    for (let kx = 0; kx < N && idx < target; kx++) {
                        const x = -0.78 + (1.56 * kx) / (N - 1);
                        const r = Math.hypot(x, y, z);
                        if (r > 0.80) continue;
                        const isCore = r <= 0.44;
                        const def = isCore ? TISSUE_DEFS.core : TISSUE_DEFS.shell;
                        const gId = isCore ? coreId : shellId;
                        bufs.x[idx] = x; bufs.y[idx] = y; bufs.z[idx] = z;
                        bufs.T1[idx] = def.T1; bufs.T2[idx] = def.T2; bufs.PD[idx] = def.PD; bufs.w[idx] = 0;
                        bufs.groupIdx[idx] = gId; groupMeta[gId].count++; idx++;
                    }
                }
            }
        } else {
            // 2D presets: brainweb, shepp_logan, circle, square
            const fillFactor = key === 'square' ? 1.0 : (key === 'circle' ? 0.72 : (key === 'shepp_logan' ? 0.62 : 0.54));
            const N = Math.max(8, Math.ceil(Math.sqrt(target / fillFactor)));
            bufs = alloc(target);
            const span = key === 'circle' ? 0.85 : (key === 'square' ? 0.82 : 0.92);

            for (let j = 0; j < N && idx < target; j++) {
                const y = span - (2 * span * j) / (N - 1);
                for (let i = 0; i < N && idx < target; i++) {
                    const x = -span + (2 * span * i) / (N - 1);
                    let def = null;
                    if (key === 'brainweb') {
                        def = classifyBrainWebAxial(x, y);
                    } else if (key === 'shepp_logan') {
                        const rOuter = (x * x) / (0.69 * 0.69) + (y * y) / (0.92 * 0.92);
                        if (rOuter <= 1.0) {
                            def = TISSUE_DEFS.wm;
                            if (rOuter >= 0.86) {
                                def = TISSUE_DEFS.fat;
                            } else {
                                const eRight = ((x - 0.22) ** 2) / (0.11 ** 2) + (y ** 2) / (0.31 ** 2);
                                const eLeft = ((x + 0.22) ** 2) / (0.16 ** 2) + (y ** 2) / (0.41 ** 2);
                                const eTop = (x ** 2) / (0.21 ** 2) + ((y - 0.35) ** 2) / (0.25 ** 2);
                                const eBot = (x ** 2) / (0.08 ** 2) + ((y + 0.60) ** 2) / (0.08 ** 2);
                                if (eRight < 1.0 || eLeft < 1.0) def = TISSUE_DEFS.csf;
                                else if (eTop < 1.0 || eBot < 1.0) def = TISSUE_DEFS.gm;
                            }
                        }
                    } else if (key === 'circle') {
                        if (x * x + y * y <= 0.76) {
                            def = { group: 'Circle Phantom', color: '#38bdf8', T1: 800, T2: 90, PD: 1.0, w: 0 };
                        }
                    } else if (key === 'square') {
                        def = { group: 'Square Phantom', color: '#10b981', T1: 800, T2: 90, PD: 1.0, w: 0 };
                    }
                    if (!def) continue;
                    const gId = getGroupId(def.group, def.color, def.T1, def.T2);
                    bufs.x[idx] = x; bufs.y[idx] = y; bufs.z[idx] = 0;
                    bufs.T1[idx] = def.T1; bufs.T2[idx] = def.T2; bufs.PD[idx] = def.PD; bufs.w[idx] = def.w || 0;
                    bufs.groupIdx[idx] = gId;
                    groupMeta[gId].count++;
                    idx++;
                }
            }
        }

        return {
            isSoA: true,
            count: idx,
            x: bufs.x.subarray(0, idx),
            y: bufs.y.subarray(0, idx),
            z: bufs.z.subarray(0, idx),
            T1: bufs.T1.subarray(0, idx),
            T2: bufs.T2.subarray(0, idx),
            PD: bufs.PD.subarray(0, idx),
            w: bufs.w.subarray(0, idx),
            groupIdx: bufs.groupIdx.subarray(0, idx),
            groupMeta
        };
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { TISSUE_DEFS, PHANTOM_PRESETS, BRAINWEB_AXIAL_24, classifyBrainWebAxial, createPhantom, createPhantomSoA };
    }
    global.MRI_PHANTOMS = { TISSUE_DEFS, PHANTOM_PRESETS, BRAINWEB_AXIAL_24, classifyBrainWebAxial, createPhantom, createPhantomSoA };
})(typeof window !== 'undefined' ? window : globalThis);
