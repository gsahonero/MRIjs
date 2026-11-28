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

    // Discrete 24x24 BrainWeb-style axial brain segmentation (mid-ventricular slice)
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
            label: 'BrainWeb Axial Slice (Discrete Model)',
            defaultDensity: 17,
            build(density = 17) {
                const N = Math.max(9, Math.min(24, Math.round(density)));
                const srcH = BRAINWEB_AXIAL_24.length;
                const srcW = BRAINWEB_AXIAL_24[0].length;
                const spins = [];

                for (let j = 0; j < N; j++) {
                    const sy = Math.min(srcH - 1, Math.floor((j / N) * srcH));
                    const y = 0.92 - (2 * 0.92 * j) / (N - 1);
                    for (let i = 0; i < N; i++) {
                        const sx = Math.min(srcW - 1, Math.floor((i / N) * srcW));
                        const code = BRAINWEB_AXIAL_24[sy][sx];
                        const def = BRAINWEB_CODE_MAP[code];
                        if (!def) continue;
                        const x = -0.92 + (2 * 0.92 * i) / (N - 1);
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
        shepp_logan: {
            label: 'Shepp-Logan (Multi-Tissue)',
            defaultDensity: 15,
            build(density = 15) {
                const N = Math.max(7, Math.min(21, Math.round(density)));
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
            defaultDensity: 11,
            build(density = 11) {
                const N = Math.max(5, Math.min(21, Math.round(density)));
                const vals = linspace(-0.85, 0.85, N);
                const spins = [];
                for (const y of vals) {
                    for (const x of vals) {
                        if (x * x + y * y > 0.76) continue;
                        spins.push({
                            x: Number(x.toFixed(3)), y: Number(y.toFixed(3)), z: 0,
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
            defaultDensity: 9,
            build(density = 9) {
                const N = Math.max(4, Math.min(19, Math.round(density)));
                const vals = linspace(-0.82, 0.82, N);
                const spins = [];
                for (const y of vals) {
                    for (const x of vals) {
                        spins.push({
                            x: Number(x.toFixed(3)), y: Number(y.toFixed(3)), z: 0,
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

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { TISSUE_DEFS, PHANTOM_PRESETS, BRAINWEB_AXIAL_24, createPhantom };
    }
    global.MRI_PHANTOMS = { TISSUE_DEFS, PHANTOM_PRESETS, BRAINWEB_AXIAL_24, createPhantom };
})(typeof window !== 'undefined' ? window : globalThis);
