/**
 * Declarative Widget Descriptors for all 5 Blocks of the Spanish MRI Workshop.
 * Consumed by HtmlWidgetUI -> AbstractWidgetInterpreter -> MRIjs / MRIPlots.
 */
(function (global) {
    'use strict';

    const arch = (typeof module !== 'undefined' && module.exports)
        ? require('./widget-architecture.js')
        : global;

    const { WidgetDescriptor } = arch;

    const DESCRIPTOR_SPECS = [
        // Block 1
        {
            id: 'w-isotopes',
            engine: 'isotope-larmor',
            title: 'Isótopos y Frecuencia de Larmor',
            controls: [
                { key: 'B0', type: 'slider', label: 'Campo B₀', min: 0.5, max: 7.0, step: 0.5, value: 1.5, unit: 'T' }
            ],
            views: [
                { id: 'chart', type: 'plot_bar', title: 'Frecuencia f₀ (MHz) y Señal relativa', span: 2 }
            ]
        },
        {
            id: 'w-b0-magnets',
            engine: 'b0-magnets',
            title: 'Explorador de Imanes Clínicos B₀',
            controls: [
                {
                    key: 'field', type: 'select', label: 'Campo B₀', value: '1.5',
                    options: [
                        { value: '0.5', label: '0.5 T (Bajo campo)' },
                        { value: '1.5', label: '1.5 T (Estándar clínico)' },
                        { value: '3.0', label: '3.0 T (Alta resolución)' },
                        { value: '7.0', label: '7.0 T (Ultra alto campo)' }
                    ]
                }
            ],
            views: [
                { id: 'metrics', type: 'plot_bar', title: 'Comparación física y técnica por campo B₀', span: 2 }
            ]
        },
        {
            id: 'w-t1-pol',
            engine: 't1-polarization',
            title: 'Polarización y Relajación T₁',
            playback: { enabled: true, speeds: [0.1, 0.25, 0.5, 1, 2], defaultSpeed: 0.5 },
            controls: [
                { key: 'B0', type: 'slider', label: 'B₀', min: 0.05, max: 7.0, step: 0.05, value: 1.5, unit: 'T' },
                {
                    key: 'tissue', type: 'select', label: 'Tejido destacado', value: 'gray',
                    options: [
                        { value: 'water', label: 'Agua / LCR' },
                        { value: 'gray', label: 'Sustancia Gris' },
                        { value: 'white', label: 'Sustancia Blanca' },
                        { value: 'fat', label: 'Grasa' }
                    ]
                }
            ],
            views: [
                { id: 't1_curve', type: 'plot_line', title: 'Recuperación longitudinal Mz(t) / M₀(7 T)' },
                { id: 'iso_z', type: 'plot_isochromats', title: 'Isocroma y vector Mz(t)' }
            ]
        },
        {
            id: 'w-freq-dist',
            engine: 'freq-dist-t2star',
            title: 'Distribución de Frecuencias y Decaimiento T₂*',
            playback: { enabled: true, speeds: [0.1, 0.25, 0.5, 1, 2], defaultSpeed: 0.25 },
            controls: [
                {
                    key: 'distType', type: 'select', label: 'Distribución Δω', value: 'lorentzian',
                    options: [
                        { value: 'constant', label: 'Constante (ΔB₀ = 0, Δω = 0)' },
                        { value: 'gaussian', label: 'Gaussiana' },
                        { value: 'lorentzian', label: 'Lorentziana (T₂* clásico)' }
                    ]
                },
                {
                    key: 'tissue', type: 'select', label: 'Especie / Tejido', value: 'gray',
                    options: [
                        { value: 'water', label: 'Agua / LCR' },
                        { value: 'gray', label: 'Sustancia Gris' },
                        { value: 'white', label: 'Sustancia Blanca' },
                        { value: 'fat', label: 'Grasa' }
                    ]
                },
                { key: 'spreadHz', type: 'slider', label: 'Dispersión ΔB₀', min: 5, max: 45, step: 5, value: 20, unit: 'Hz' }
            ],
            views: [
                { id: 'spectrum', type: 'plot_spectrum', title: 'Distribución de frecuencias', span: 2 },
                { id: 'isochromats', type: 'plot_isochromats', title: 'Abanico de Isocromas' },
                { id: 'decay', type: 'plot_line', title: 'Decaimiento T₂* vs. T₂ puro' }
            ]
        },
        {
            id: 'w-snr',
            engine: 'snr-simulator',
            title: 'Simulador de SNR en MRI',
            controls: [
                { key: 'B0', type: 'slider', label: 'B₀', min: 0.5, max: 7.0, step: 0.5, value: 1.5, unit: 'T' },
                { key: 'voxelMm', type: 'slider', label: 'Voxel', min: 1.0, max: 4.0, step: 0.5, value: 2.0, unit: 'mm' },
                { key: 'navg', type: 'slider', label: 'Promedios (NEX)', min: 1, max: 8, step: 1, value: 1, unit: '' },
                { key: 'bwKHz', type: 'slider', label: 'Ancho de banda', min: 16, max: 128, step: 16, value: 32, unit: 'kHz' }
            ],
            views: [
                { id: 'img', type: 'plot_image', title: 'Imagen 2D con ruido' },
                { id: 'profile', type: 'plot_line', title: 'Perfil 1D de corte' }
            ]
        },

        // Block 2
        {
            id: 'w-rf-nutation',
            engine: 'rf-nutation',
            title: 'Pulso B₁, Resonancia, Flip Angle y Fase',
            playback: { enabled: true, speeds: [0.1, 0.25, 0.5, 1, 2], defaultSpeed: 0.5 },
            controls: [
                { key: 'flipAngle', type: 'slider', label: 'Flip Angle α', min: 15, max: 180, step: 15, value: 90, unit: '°' },
                { key: 'offResHz', type: 'slider', label: 'Desajuste ω_rf - ω₀', min: -300, max: 300, step: 50, value: 0, unit: 'Hz' },
                {
                    key: 'b1PhaseDeg', type: 'select', label: 'Fase de B₁', value: '0',
                    options: [
                        { value: '0', label: '0° (eje x\')' },
                        { value: '90', label: '90° (eje y\')' },
                        { value: '180', label: '180° (eje -x\')' },
                        { value: '270', label: '270° (eje -y\')' }
                    ]
                }
            ],
            views: [
                { id: 'seq', type: 'plot_seq', title: 'Pulso RF', span: 2 },
                { id: 'transverse', type: 'plot_isochromats', title: 'Plano transversal (Mx, My)' },
                { id: 'signal', type: 'plot_signal', title: 'Evolución (Mx, My, Mz)' }
            ]
        },
        {
            id: 'w-fid-t2',
            engine: 'fid-t2',
            title: 'Detección FID y Relajación T₂',
            playback: { enabled: true, speeds: [0.1, 0.25, 0.5, 1, 2], defaultSpeed: 0.25 },
            controls: [
                {
                    key: 'tissue', type: 'select', label: 'Tejido', value: 'gray',
                    options: [
                        { value: 'water', label: 'Agua / LCR (T₂ largo)' },
                        { value: 'gray', label: 'Sustancia Gris' },
                        { value: 'white', label: 'Sustancia Blanca' },
                        { value: 'fat', label: 'Grasa (T₂ corto)' }
                    ]
                },
                { key: 'offResHz', type: 'slider', label: 'Frecuencia Δf', min: 0, max: 40, step: 5, value: 15, unit: 'Hz' }
            ],
            views: [
                { id: 'transverse', type: 'plot_isochromats', title: 'Vector Mxy rotando' },
                { id: 'fid', type: 'plot_signal', title: 'Señal FID (|Mxy|, Re, Im)' }
            ]
        },
        {
            id: 'w-bloch-step',
            engine: 'bloch-step',
            title: 'Ecuaciones de Bloch Numéricas (Paso Δt)',
            controls: [
                { key: 'dtMs', type: 'slider', label: 'Paso temporal Δt', min: 0.5, max: 6.0, step: 0.5, value: 1.5, unit: 'ms' }
            ],
            views: [
                { id: 'bloch_num', type: 'plot_line', title: 'Integración discreta vs Referencia', span: 2 }
            ]
        },
        {
            id: 'w-rf-envelope',
            engine: 'rf-envelope',
            title: 'Envolvente RF y Selección de Corte',
            controls: [
                {
                    key: 'shape', type: 'select', label: 'Forma del pulso RF', value: 'sinc',
                    options: [
                        { value: 'sinc', label: 'Sinc (selectivo de corte)' },
                        { value: 'gauss', label: 'Gaussiano' },
                        { value: 'hard', label: 'Rectangular (Hard)' }
                    ]
                }
            ],
            views: [
                { id: 'seq', type: 'plot_seq', title: 'Pulso RF + Gradiente Gz' },
                { id: 'spectrum', type: 'plot_spectrum', title: 'Perfil de excitación en frecuencia' }
            ]
        },

        // Block 3
        {
            id: 'w-grad-2d',
            engine: 'gradient-2d-matrix',
            title: 'Matriz / Cuerpo 2D de Isocromas bajo Gradientes',
            playback: { enabled: true, speeds: [0.1, 0.25, 0.5, 1, 2], defaultSpeed: 0.25 },
            controls: [
                { key: 'enableGx', type: 'checkbox', label: 'Habilitar Gx', value: true },
                { key: 'enableGy', type: 'checkbox', label: 'Habilitar Gy', value: false },
                { key: 'nonLinear', type: 'checkbox', label: 'Gradiente no lineal', value: false },
                { key: 'gxAmp', type: 'slider', label: 'Amplitud Gx', min: 2, max: 20, step: 2, value: 12, unit: 'mT/m' },
                { key: 'gyAmp', type: 'slider', label: 'Amplitud Gy', min: 2, max: 20, step: 2, value: 8, unit: 'mT/m' }
            ],
            views: [
                { id: 'grid2d', type: 'plot_isochromats_2d', title: 'Cuerpo 2D de Isocromas (Fase + Δf)' },
                { id: 'profile', type: 'plot_line', title: 'Perfil espacial Δf(x) y Δf(y)' }
            ]
        },
        {
            id: 'w-seq-gre',
            engine: 'seq-echo-isochromats',
            title: 'Gradient Echo (GRE) con Isocromas',
            playback: { enabled: true, speeds: [0.1, 0.25, 0.5, 1, 2], defaultSpeed: 0.25 },
            controls: [
                { key: 'sequence', type: 'select', label: 'Secuencia', value: 'GRE', options: [{ value: 'GRE', label: 'Gradient Echo (GRE)' }, { value: 'SE', label: 'Spin Echo (SE)' }] },
                { key: 'TE', type: 'slider', label: 'TE', min: 30, max: 90, step: 10, value: 60, unit: 'ms' },
                { key: 'inhomogHz', type: 'slider', label: 'Inhomogeneidad ΔB₀', min: 0, max: 45, step: 5, value: 25, unit: 'Hz' }
            ],
            views: [
                { id: 'seq', type: 'plot_seq', title: 'Diagrama de secuencia', span: 2 },
                { id: 'isochromats', type: 'plot_isochromats', title: 'Isocromas (desfase/refase)' },
                { id: 'signal', type: 'plot_signal', title: 'Señal y Eco' }
            ]
        },
        {
            id: 'w-seq-se',
            engine: 'seq-echo-isochromats',
            title: 'Spin Echo (SE) e Inversion Recovery con Isocromas',
            playback: { enabled: true, speeds: [0.1, 0.25, 0.5, 1, 2], defaultSpeed: 0.25 },
            controls: [
                { key: 'sequence', type: 'select', label: 'Secuencia', value: 'SE', options: [{ value: 'SE', label: 'Spin Echo (SE)' }, { value: 'IR-SE', label: 'Inversion Recovery + SE' }, { value: 'GRE', label: 'Gradient Echo (GRE)' }] },
                { key: 'TE', type: 'slider', label: 'TE', min: 30, max: 90, step: 10, value: 60, unit: 'ms' },
                { key: 'TI', type: 'slider', label: 'TI (solo IR)', min: 15, max: 65, step: 5, value: 35, unit: 'ms' },
                { key: 'inhomogHz', type: 'slider', label: 'ΔB₀', min: 0, max: 45, step: 5, value: 25, unit: 'Hz' }
            ],
            views: [
                { id: 'seq', type: 'plot_seq', title: 'Diagrama de secuencia', span: 2 },
                { id: 'isochromats', type: 'plot_isochromats', title: 'Isocromas (refase 180°)' },
                { id: 'signal', type: 'plot_signal', title: 'Señal y Eco' }
            ]
        },
        {
            id: 'w-contrast',
            engine: 'contrast-te-tr',
            title: 'Contraste por TE, TR y TI',
            controls: [
                { key: 'TE', type: 'slider', label: 'TE', min: 10, max: 140, step: 10, value: 80, unit: 'ms' },
                { key: 'TR', type: 'slider', label: 'TR', min: 300, max: 9000, step: 100, value: 2500, unit: 'ms' },
                { key: 'TI', type: 'slider', label: 'TI (0 = sin IR)', min: 0, max: 2500, step: 100, value: 0, unit: 'ms' }
            ],
            views: [
                { id: 'contrast', type: 'plot_bar', title: 'Señal relativa por tejido (SE vs GRE)' },
                { id: 'phantom', type: 'plot_image', title: 'Fantoma cerebral simulado (SE)' }
            ]
        },

        // Block 4
        {
            id: 'w-fourier-approx',
            engine: 'fourier-approx',
            title: 'Fourier como Suma de Ondas (1D y 2D)',
            controls: [
                { key: 'numHarmonics', type: 'slider', label: 'Nº de frecuencias (ondas)', min: 1, max: 25, step: 1, value: 3, unit: '' }
            ],
            views: [
                { id: 'approx1d', type: 'plot_line', title: 'Aproximación 1D por suma de senos/cosenos' },
                { id: 'approx2d', type: 'plot_image', title: 'Aproximación 2D acumulada' }
            ]
        },
        {
            id: 'w-kspace-waves',
            engine: 'kspace-waves',
            title: 'Centro vs Periferia del Espacio k',
            controls: [
                {
                    key: 'filter', type: 'select', label: 'Filtro en espacio k', value: 'full',
                    options: [
                        { value: 'full', label: 'Espacio k completo' },
                        { value: 'lowpass', label: 'Solo centro (bajas frecuencias)' },
                        { value: 'highpass', label: 'Solo periferia (altas frecuencias)' }
                    ]
                },
                { key: 'cutoff', type: 'slider', label: 'Radio de corte', min: 2, max: 14, step: 1, value: 5, unit: 'px' }
            ],
            views: [
                { id: 'kspace', type: 'plot_kspace', title: 'Espacio k (log |K|)' },
                { id: 'recon', type: 'plot_image', title: 'Imagen reconstruida' }
            ]
        },
        {
            id: 'w-kspace-traj',
            engine: 'kspace-trajectory',
            title: 'Trayectorias en el Espacio k (Cartesiana, Radial, Espiral)',
            playback: { enabled: true, speeds: [0.1, 0.25, 0.5, 1, 2], defaultSpeed: 0.5 },
            controls: [
                {
                    key: 'trajectory', type: 'select', label: 'Trayectoria', value: 'cartesian',
                    options: [
                        { value: 'cartesian', label: 'Cartesiana (línea por línea)' },
                        { value: 'epi', label: 'EPI (zigzag en un disparo)' },
                        { value: 'radial', label: 'Radial (proyecciones por el centro)' },
                        { value: 'spiral', label: 'Espiral (centro → periferia)' }
                    ]
                }
            ],
            views: [
                { id: 'kspace', type: 'plot_kspace', title: 'Espacio k recorrido' },
                { id: 'recon', type: 'plot_image', title: 'Reconstrucción progresiva (IFFT)' }
            ]
        },
        {
            id: 'w-parallel-sense',
            engine: 'parallel-sense',
            title: 'Submuestreo y Reconstrucción vía SENSE (4 bobinas)',
            controls: [
                {
                    key: 'acceleration', type: 'select', label: 'Factor aceleración R', value: 2,
                    options: [
                        { value: 1, label: '1× (sin aceleración)' },
                        { value: 2, label: '2×' },
                        { value: 3, label: '3×' },
                        { value: 4, label: '4× (límite 4 bobinas)' },
                        { value: 8, label: '8× (subdeterminado)' },
                        { value: 16, label: '16×' },
                        { value: 32, label: '32×' }
                    ]
                },
                {
                    key: 'coilIndex', type: 'select', label: 'Máscara de sensibilidad', value: 'all',
                    options: [
                        { value: 'all', label: 'Combinada (4 esquinas)' },
                        { value: '0', label: 'Solo Bobina 1 (Sup-Izq)' },
                        { value: '1', label: 'Solo Bobina 2 (Sup-Der)' },
                        { value: '2', label: 'Solo Bobina 3 (Inf-Izq)' },
                        { value: '3', label: 'Solo Bobina 4 (Inf-Der)' }
                    ]
                },
                { key: 'enableSense', type: 'checkbox', label: 'Habilitar reconstrucción SENSE', value: false }
            ],
            views: [
                { id: 'coil_map', type: 'plot_image', title: 'Mapa de sensibilidad (4 esquinas)' },
                { id: 'recon', type: 'plot_image', title: 'Imagen reconstruida' }
            ]
        },

        // Block 5
        {
            id: 'w-susceptibility',
            engine: 'artifacts-2d',
            title: 'Susceptibilidad Magnética (SE vs GRE)',
            controls: [
                { key: 'mode', type: 'select', label: 'Modo', value: 'susceptibility', options: [{ value: 'susceptibility', label: 'Susceptibilidad' }] },
                { key: 'sequence', type: 'select', label: 'Secuencia', value: 'GRE', options: [{ value: 'GRE', label: 'GRE (sensible a T₂*)' }, { value: 'SE', label: 'SE (refasa ΔB₀)' }] },
                { key: 'dipoleStrength', type: 'slider', label: 'Intensidad dipolo', min: 0, max: 80, step: 10, value: 40, unit: '' }
            ],
            views: [
                { id: 'db0', type: 'plot_image', title: 'Mapa de distorsión ΔB₀' },
                { id: 'img', type: 'plot_image', title: 'Imagen resultante' }
            ]
        },
        {
            id: 'w-discretization',
            engine: 'artifacts-2d',
            title: 'Discretización 1D + 2D y Artefacto de Gibbs',
            controls: [
                { key: 'mode', type: 'select', label: 'Modo', value: 'discretization', options: [{ value: 'discretization', label: 'Discretización' }] },
                {
                    key: 'matrixSize', type: 'select', label: 'Resolución de matriz', value: '32',
                    options: [
                        { value: '16', label: '16 × 16' },
                        { value: '24', label: '24 × 24' },
                        { value: '32', label: '32 × 32' },
                        { value: '64', label: '64 × 64' }
                    ]
                },
                { key: 'zeroPad', type: 'checkbox', label: 'Zero-padding en espacio k (→ 64×64)', value: false }
            ],
            views: [
                { id: 'img2d', type: 'plot_image', title: 'Imagen 2D reconstruida' },
                { id: 'prof1d', type: 'plot_line', title: 'Perfil 1D (Gibbs ringing)' }
            ]
        },
        {
            id: 'w-motion',
            engine: 'artifacts-2d',
            title: 'Artefacto de Movimiento en Dirección de Fase',
            controls: [
                { key: 'mode', type: 'select', label: 'Modo', value: 'motion', options: [{ value: 'motion', label: 'Movimiento' }] },
                { key: 'motionAmp', type: 'slider', label: 'Amplitud de movimiento', min: 0, max: 6, step: 0.5, value: 3.0, unit: 'px' },
                { key: 'motionComp', type: 'checkbox', label: 'Compensación por movimiento (software)', value: false }
            ],
            views: [
                { id: 'img', type: 'plot_image', title: 'Imagen reconstruida (dirección de fase)', span: 2 }
            ]
        },
        {
            id: 'w-water-fat',
            engine: 'artifacts-2d',
            title: 'Desplazamiento Químico Agua–Grasa (3.5 ppm)',
            playback: { enabled: true, speeds: [0.1, 0.25, 0.5, 1, 2], defaultSpeed: 0.25 },
            controls: [
                { key: 'mode', type: 'select', label: 'Modo', value: 'water-fat', options: [{ value: 'water-fat', label: 'Agua-Grasa' }] },
                { key: 'B0', type: 'slider', label: 'Campo B₀', min: 0.5, max: 3.0, step: 0.5, value: 1.5, unit: 'T' }
            ],
            views: [
                { id: 'vectors', type: 'plot_isochromats', title: 'Vectores: Agua vs. Grasa' },
                { id: 'beat', type: 'plot_signal', title: 'Interferencia En Fase / Oposición' }
            ]
        },
        {
            id: 'w-fat-sat',
            engine: 'artifacts-2d',
            title: 'Saturación Espectral de Grasa (Fat-Sat)',
            controls: [
                { key: 'mode', type: 'select', label: 'Modo', value: 'fat-sat', options: [{ value: 'fat-sat', label: 'Fat-Sat' }] },
                { key: 'enableFatSat', type: 'checkbox', label: 'Activar pulso Fat-Sat', value: false }
            ],
            views: [
                { id: 'spectrum', type: 'plot_spectrum', title: 'Espectro Agua / Grasa' },
                { id: 'img', type: 'plot_image', title: 'Imagen resultante' }
            ]
        }
    ];

    const WORKSHOP_DESCRIPTORS = new Map();
    for (const spec of DESCRIPTOR_SPECS) {
        WORKSHOP_DESCRIPTORS.set(spec.id, new WidgetDescriptor(spec));
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { DESCRIPTOR_SPECS, WORKSHOP_DESCRIPTORS };
    }
    global.WORKSHOP_DESCRIPTORS = WORKSHOP_DESCRIPTORS;
})(typeof window !== 'undefined' ? window : globalThis);
