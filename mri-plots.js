/**
 * MRIPlots: KomaMRIPlots-inspired Visualization Module built on Plotly.js
 * Provides a unified, declarative plotting backend with abstract base class support.
 */
(function (global) {
    'use strict';

    /**
     * Abstract base class defining the plotting contract for MRIjs widgets.
     * Subclasses must implement all plot_* methods.
     */
    class AbstractPlotBackend {
        constructor() {
            if (new.target === AbstractPlotBackend) {
                throw new TypeError('AbstractPlotBackend cannot be instantiated directly.');
            }
        }

        _notImplemented(name) {
            throw new Error(`Plot backend must implement ${name}()`);
        }

        plot_seq(container, seqData, opts) { this._notImplemented('plot_seq'); }
        plot_signal(container, signalData, opts) { this._notImplemented('plot_signal'); }
        plot_isochromats(container, isoData, opts) { this._notImplemented('plot_isochromats'); }
        plot_isochromats_2d(container, gridData, opts) { this._notImplemented('plot_isochromats_2d'); }
        plot_kspace(container, kData, opts) { this._notImplemented('plot_kspace'); }
        plot_image(container, imgData, opts) { this._notImplemented('plot_image'); }
        plot_spectrum(container, specData, opts) { this._notImplemented('plot_spectrum'); }
        plot_line(container, lineData, opts) { this._notImplemented('plot_line'); }
        plot_bar(container, barData, opts) { this._notImplemented('plot_bar'); }
        purge(container) { this._notImplemented('purge'); }
    }

    /**
     * Concrete Plotly.js implementation emulating KomaMRIPlots style & behavior.
     */
    class MRIPlots extends AbstractPlotBackend {
        constructor(defaultTheme = {}) {
            super();
            this.theme = Object.assign({
                paper_bgcolor: '#ffffff',
                plot_bgcolor: '#f8fafc',
                fontColor: '#1e2356',
                gridColor: 'rgba(30, 35, 86, 0.10)',
                zeroLineColor: 'rgba(30, 35, 86, 0.28)',
                rfColor: '#2563eb',
                gxColor: '#16a34a',
                gyColor: '#d97706',
                gzColor: '#7c3aed',
                adcColor: 'rgba(225, 29, 72, 0.16)',
                magColor: '#1d4ed8',
                realColor: '#16a34a',
                imagColor: '#db2777',
                mzColor: '#7c3aed'
            }, defaultTheme);

            this.plotlyConfig = {
                responsive: true,
                displayModeBar: 'hover',
                displaylogo: false,
                modeBarButtonsToRemove: ['lasso2d', 'select2d', 'autoScale2d']
            };
        }

        _getPlotly() {
            if (typeof global.Plotly !== 'undefined') return global.Plotly;
            throw new Error('Plotly.js is not loaded.');
        }

        _baseLayout(opts = {}) {
            return {
                paper_bgcolor: this.theme.paper_bgcolor,
                plot_bgcolor: this.theme.plot_bgcolor,
                font: {
                    family: 'Outfit, Space Grotesk, sans-serif',
                    size: 11,
                    color: this.theme.fontColor
                },
                margin: opts.margin || { l: 48, r: 18, t: opts.title ? 30 : 12, b: 36 },
                title: opts.title ? {
                    text: opts.title,
                    font: { size: 12, color: this.theme.fontColor },
                    x: 0.02,
                    xanchor: 'left'
                } : undefined,
                hovermode: opts.hovermode || 'x unified',
                showlegend: opts.showlegend !== undefined ? opts.showlegend : true,
                legend: {
                    orientation: 'h',
                    x: 1,
                    xanchor: 'right',
                    y: 1.08,
                    font: { size: 10 },
                    bgcolor: 'rgba(0,0,0,0)'
                }
            };
        }

        _axisStyle(title, extra = {}) {
            return Object.assign({
                title: title ? { text: title, font: { size: 10 } } : undefined,
                gridcolor: this.theme.gridColor,
                zerolinecolor: this.theme.zeroLineColor,
                tickfont: { size: 10 },
                automargin: true
            }, extra);
        }

        _render(container, traces, layout) {
            const Plotly = this._getPlotly();
            return Plotly.react(container, traces, layout, this.plotlyConfig);
        }

        purge(container) {
            if (typeof global.Plotly !== 'undefined' && container) {
                global.Plotly.purge(container);
            }
        }

        /**
         * KomaMRIPlots-style Sequence Diagram:
         * Merged single-axis plot for RF |B1|, Gradients (Gx, Gy, Gz), and ADC readout windows.
         */
        plot_seq(container, seqData, opts = {}) {
            const { tMs = [], rf = [], gx = [], gy = null, gz = null, adcWindows = [] } = seqData;
            const zeros = tMs.length ? new Array(tMs.length).fill(0) : [];
            const gyVals = (gy && gy.length) ? gy : zeros;
            const gzVals = (gz && gz.length) ? gz : zeros;
            const showAdc = opts.showAdc !== false;
            const separateRf = Boolean(opts.separateRfAxis);

            const traces = [
                {
                    x: tMs, y: rf, name: '|B₁| (μT)', type: 'scatter', mode: 'lines',
                    line: { color: this.theme.rfColor, width: 2 },
                    fill: 'tozeroy', fillcolor: 'rgba(56, 189, 248, 0.16)',
                    yaxis: separateRf ? 'y2' : 'y'
                },
                {
                    x: tMs, y: gx, name: 'Gx (mT/m)', type: 'scatter', mode: 'lines',
                    line: { color: this.theme.gxColor, width: 2 }
                },
                {
                    x: tMs, y: gyVals, name: 'Gy (mT/m)', type: 'scatter', mode: 'lines',
                    line: { color: this.theme.gyColor, width: 1.8 }
                },
                {
                    x: tMs, y: gzVals, name: 'Gz (mT/m)', type: 'scatter', mode: 'lines',
                    line: { color: this.theme.gzColor, width: 1.8 }
                }
            ];

            // Legend entry for ADC windows (Plotly shapes do not appear in the legend)
            if (showAdc && adcWindows.length > 0) {
                traces.push({
                    x: [null], y: [null], name: 'ADC', type: 'scatter', mode: 'lines',
                    fill: 'tozeroy', fillcolor: this.theme.adcColor,
                    line: { color: 'rgba(244, 63, 94, 0.75)', width: 1.5 },
                    showlegend: true,
                    hoverinfo: 'skip'
                });
            }

            const shapes = [];
            const annotations = [];
            if (opts.prepWindow && opts.prepWindow.endMs > opts.prepWindow.startMs) {
                shapes.push({
                    type: 'rect', xref: 'x', yref: 'paper',
                    x0: opts.prepWindow.startMs, x1: opts.prepWindow.endMs, y0: 0, y1: 1,
                    fillcolor: 'rgba(250, 204, 21, 0.06)',
                    line: { color: 'rgba(250, 204, 21, 0.45)', width: 1, dash: 'dash' }
                });
                annotations.push({
                    x: 0.5 * (opts.prepWindow.startMs + opts.prepWindow.endMs),
                    y: 0.98,
                    xref: 'x',
                    yref: 'paper',
                    text: opts.prepWindow.label || 'Prep',
                    showarrow: false,
                    font: { size: 9, color: 'rgba(250, 204, 21, 0.85)' },
                    yanchor: 'top'
                });
            }
            if (showAdc) {
                for (const win of adcWindows) {
                    shapes.push({
                        type: 'rect', xref: 'x', yref: 'paper',
                        x0: win.startMs, x1: win.endMs,
                        y0: 0, y1: separateRf ? 0.58 : 1,
                        fillcolor: this.theme.adcColor,
                        line: { color: 'rgba(244, 63, 94, 0.55)', width: 1 }
                    });
                }
            }

            if (typeof opts.currentTimeMs === 'number') {
                shapes.push({
                    type: 'line', xref: 'x', yref: 'paper',
                    x0: opts.currentTimeMs, x1: opts.currentTimeMs, y0: 0, y1: 1,
                    line: { color: '#facc15', width: 2, dash: 'solid' }
                });
            }

            const xExtra = opts.xRange
                ? { range: opts.xRange, autorange: false, minallowed: opts.xRange[0], maxallowed: opts.xRange[1] }
                : {};
            const xLabel = opts.xLabel || 'Tiempo (ms)';
            const yLabel = opts.yLabel || 'Amplitude (norm.)';
            const gridOpt = opts.showGrid === false ? { showgrid: false } : {};

            const layout = Object.assign(this._baseLayout(opts), {
                uirevision: opts.uirevision,
                xaxis: this._axisStyle(xLabel, Object.assign(
                    { title: { text: xLabel, font: { size: 10 }, standoff: 6 } },
                    gridOpt,
                    xExtra
                )),
                yaxis: this._axisStyle(separateRf ? 'G (mT/m)' : yLabel, Object.assign(
                    {
                        title: { text: separateRf ? 'G (mT/m)' : yLabel, font: { size: 10 }, standoff: 4 },
                        zeroline: true,
                        domain: separateRf ? [0, 0.56] : undefined
                    },
                    gridOpt
                )),
                shapes,
                annotations
            });
            if (separateRf) {
                layout.yaxis2 = this._axisStyle('B₁', Object.assign(
                    {
                        title: { text: 'B₁ (norm.)', font: { size: 10 }, standoff: 4 },
                        zeroline: true,
                        range: [0, 2.3],
                        domain: [0.64, 1.0],
                        anchor: 'x'
                    },
                    gridOpt
                ));
            }

            return this._render(container, traces, layout);
        }

        /**
         * KomaMRIPlots-style Signal Plot:
         * |Mxy|, Mx (Real), My (Imag), and optional Mz with moving time cursor.
         */
        plot_signal(container, signalData, opts = {}) {
            const { tMs = [], mag = [], mx = [], my = [], mz = null, markers = [] } = signalData;
            const traces = [];

            if (mag && mag.length) {
                traces.push({
                    x: tMs, y: mag, name: '|Mxy|', type: 'scatter', mode: 'lines',
                    line: { color: this.theme.magColor, width: 2.5 }
                });
            }
            if (mx && mx.length) {
                traces.push({
                    x: tMs, y: mx, name: 'Mx (Re)', type: 'scatter', mode: 'lines',
                    line: { color: this.theme.realColor, width: 1.6 }
                });
            }
            if (my && my.length) {
                traces.push({
                    x: tMs, y: my, name: 'My (Im)', type: 'scatter', mode: 'lines',
                    line: { color: this.theme.imagColor, width: 1.6 }
                });
            }
            if (mz && mz.length) {
                traces.push({
                    x: tMs, y: mz, name: 'Mz', type: 'scatter', mode: 'lines',
                    line: { color: this.theme.mzColor, width: 2, dash: 'dash' }
                });
            }

            const shapes = [];
            const sigAnnotations = [];
            if (opts.prepWindow && opts.prepWindow.endMs > opts.prepWindow.startMs) {
                shapes.push({
                    type: 'rect', xref: 'x', yref: 'paper',
                    x0: opts.prepWindow.startMs, x1: opts.prepWindow.endMs, y0: 0, y1: 1,
                    fillcolor: 'rgba(250, 204, 21, 0.06)',
                    line: { color: 'rgba(250, 204, 21, 0.45)', width: 1, dash: 'dash' }
                });
                sigAnnotations.push({
                    x: 0.5 * (opts.prepWindow.startMs + opts.prepWindow.endMs),
                    y: 0.98,
                    xref: 'x',
                    yref: 'paper',
                    text: opts.prepWindow.label || 'Prep',
                    showarrow: false,
                    font: { size: 9, color: 'rgba(250, 204, 21, 0.85)' },
                    yanchor: 'top'
                });
            }
            if (typeof opts.currentTimeMs === 'number') {
                shapes.push({
                    type: 'line', xref: 'x', yref: 'paper',
                    x0: opts.currentTimeMs, x1: opts.currentTimeMs, y0: 0, y1: 1,
                    line: { color: '#facc15', width: 2 }
                });
            }

            const annotations = [
                ...sigAnnotations,
                ...(markers || []).map(m => ({
                    x: m.tMs, y: m.y !== undefined ? m.y : 0.95,
                    xref: 'x', yref: m.y !== undefined ? 'y' : 'paper',
                    text: m.label, showarrow: true, arrowhead: 2,
                    ax: 0, ay: -22, font: { size: 10, color: '#fde047' },
                    arrowcolor: '#fde047'
                }))
            ];

            const xExtra = opts.xRange
                ? { range: opts.xRange, autorange: false, minallowed: opts.xRange[0], maxallowed: opts.xRange[1] }
                : {};
            const gridOpt = opts.showGrid === false ? { showgrid: false } : {};
            const layout = Object.assign(this._baseLayout(opts), {
                uirevision: opts.uirevision,
                xaxis: this._axisStyle(opts.xLabel || 'Tiempo (ms)', Object.assign({}, gridOpt, xExtra)),
                yaxis: this._axisStyle(opts.yLabel || 'Magnetización (u.a.)', Object.assign({}, gridOpt, opts.yRange ? { range: opts.yRange } : {})),
                shapes,
                annotations
            });

            return this._render(container, traces, layout);
        }

        /**
         * Transverse Isochromat Fan Plot (Mx vs My) with Net Magnetization vector.
         */
        plot_isochromats(container, isoData, opts = {}) {
            const { vectors = [], netVector = null } = isoData;
            const segX = [];
            const segY = [];
            const tipX = [];
            const tipY = [];
            const tipColors = [];

            for (const v of vectors) {
                segX.push(0, v.mx, null);
                segY.push(0, v.my, null);
                tipX.push(v.mx);
                tipY.push(v.my);
                tipColors.push(v.freqHz !== undefined ? v.freqHz : 0);
            }

            const hasLabels = vectors.some(v => v.label);
            const traces = [
                {
                    x: segX, y: segY, type: 'scatter', mode: 'lines',
                    line: { color: 'rgba(148, 163, 184, 0.45)', width: 1.5 },
                    hoverinfo: 'skip', showlegend: false
                },
                {
                    x: tipX, y: tipY, type: 'scatter', mode: hasLabels ? 'markers+text' : 'markers',
                    name: 'Isocromas',
                    text: hasLabels ? vectors.map(v => v.label || '') : undefined,
                    textposition: 'top center',
                    textfont: { size: 11, color: this.theme.fontColor },
                    cliponaxis: false,
                    marker: {
                        size: 7,
                        color: tipColors,
                        colorscale: 'RdBu',
                        reversescale: true,
                        showscale: opts.showColorbar !== false,
                        colorbar: { title: 'Δf (Hz)', thickness: 10, len: 0.7, tickfont: { size: 9 } }
                    },
                    hovertemplate: 'Mx: %{x:.2f}<br>My: %{y:.2f}<br>Δf: %{marker.color:.1f} Hz<extra></extra>'
                }
            ];

            if (netVector) {
                traces.push({
                    x: [0, netVector.mx], y: [0, netVector.my],
                    type: 'scatter', mode: 'lines+markers',
                    name: 'M_neto',
                    line: { color: '#facc15', width: 4 },
                    marker: { size: [0, 10], color: '#facc15', symbol: 'diamond' }
                });
            }

            // Unit circle reference
            const theta = [];
            const cx = [];
            const cy = [];
            for (let i = 0; i <= 64; i++) {
                const a = (i / 64) * 2 * Math.PI;
                theta.push(a);
                cx.push(Math.cos(a));
                cy.push(Math.sin(a));
            }
            traces.unshift({
                x: cx, y: cy, type: 'scatter', mode: 'lines',
                line: { color: 'rgba(148, 163, 184, 0.2)', width: 1, dash: 'dot' },
                hoverinfo: 'skip', showlegend: false
            });

            const layout = Object.assign(this._baseLayout(opts), {
                hovermode: 'closest',
                xaxis: this._axisStyle(opts.xLabel || 'Mx', { range: [-1.18, 1.18], scaleanchor: 'y' }),
                yaxis: this._axisStyle(opts.yLabel || 'My', { range: [-1.18, 1.18] })
            });

            return this._render(container, traces, layout);
        }

        /**
         * 2D Matrix / Body Isochromat Array:
         * Shows spatial grid of isochromats with phase arrows and local precession frequency colors.
         */
        plot_isochromats_2d(container, gridData, opts = {}) {
            const { nodes = [], arrowScale = 0.38 } = gridData;
            const segX = [];
            const segY = [];
            const cx = [];
            const cy = [];
            const freqs = [];
            const hoverTexts = [];

            for (const n of nodes) {
                cx.push(n.x);
                cy.push(n.y);
                freqs.push(n.freqHz || 0);
                segX.push(n.x, n.x + n.mx * arrowScale, null);
                segY.push(n.y, n.y + n.my * arrowScale, null);
                hoverTexts.push(`(${n.x.toFixed(1)}, ${n.y.toFixed(1)})<br>Δf: ${(n.freqHz || 0).toFixed(1)} Hz<br>φ: ${((Math.atan2(n.my, n.mx) * 180) / Math.PI).toFixed(0)}°`);
            }

            const maxAbsFreq = Math.max(10, ...freqs.map(f => Math.abs(f)));

            const traces = [
                {
                    x: cx, y: cy, type: 'scatter', mode: 'markers',
                    name: 'Frecuencia ω(x,y)',
                    marker: {
                        size: opts.nodeSize || 16,
                        color: freqs,
                        colorscale: 'Turbo',
                        cmin: -maxAbsFreq,
                        cmax: maxAbsFreq,
                        opacity: 0.72,
                        colorbar: { title: 'Δf (Hz)', thickness: 10, len: 0.75, tickfont: { size: 9 } }
                    },
                    text: hoverTexts,
                    hoverinfo: 'text'
                },
                {
                    x: segX, y: segY, type: 'scatter', mode: 'lines',
                    name: 'Fase Mxy',
                    line: { color: '#1e2356', width: 2.2 },
                    hoverinfo: 'skip'
                }
            ];

            const layout = Object.assign(this._baseLayout(opts), {
                hovermode: 'closest',
                xaxis: this._axisStyle('Posición x (cm)', { scaleanchor: 'y' }),
                yaxis: this._axisStyle('Posición y (cm)')
            });

            return this._render(container, traces, layout);
        }

        /**
         * 2D k-space Heatmap + optional trajectory overlay.
         */
        plot_kspace(container, kData, opts = {}) {
            const { z = [], trajX = null, trajY = null, curX = null, curY = null } = kData;
            const traces = [
                {
                    z, type: 'heatmap', colorscale: 'Viridis', showscale: false,
                    hovertemplate: 'kx: %{x}<br>ky: %{y}<br>log|K|: %{z:.2f}<extra></extra>'
                }
            ];

            if (trajX && trajY) {
                traces.push({
                    x: trajX, y: trajY, type: 'scatter', mode: 'lines',
                    name: 'Trayectoria k',
                    line: { color: '#38bdf8', width: 1.5 }
                });
            }
            if (curX !== null && curY !== null) {
                traces.push({
                    x: [curX], y: [curY], type: 'scatter', mode: 'markers',
                    name: 'k(t)',
                    marker: { color: '#facc15', size: 10, symbol: 'circle-open', line: { width: 2.5 } }
                });
            }

            const layout = Object.assign(this._baseLayout(opts), {
                hovermode: 'closest',
                xaxis: this._axisStyle('kx', { scaleanchor: 'y', constrain: 'domain' }),
                yaxis: this._axisStyle('ky', { constrain: 'domain' })
            });

            return this._render(container, traces, layout);
        }

        /**
         * 2D Reconstructed Image / Sensitivity Map Heatmap.
         */
        plot_image(container, imgData, opts = {}) {
            const {
                z = [],
                sliceRow = null,
                colorscale = [[0, '#000000'], [1, '#ffffff']],
                reversescale = false
            } = imgData;
            const traces = [
                {
                    z, type: 'heatmap', colorscale, reversescale,
                    showscale: !!opts.showColorbar,
                    zmin: opts.zmin, zmax: opts.zmax,
                    hovertemplate: 'x: %{x}<br>y: %{y}<br>Intensidad: %{z:.2f}<extra></extra>'
                }
            ];

            const shapes = [];
            if (typeof sliceRow === 'number') {
                shapes.push({
                    type: 'line', xref: 'paper', yref: 'y',
                    x0: 0, x1: 1, y0: sliceRow, y1: sliceRow,
                    line: { color: '#38bdf8', width: 1.8, dash: 'dash' }
                });
            }

            const layout = Object.assign(this._baseLayout(opts), {
                hovermode: 'closest',
                xaxis: this._axisStyle(opts.xLabel || 'x (px)', { scaleanchor: 'y', constrain: 'domain' }),
                yaxis: this._axisStyle(opts.yLabel || 'y (px)', { constrain: 'domain' }),
                shapes
            });

            return this._render(container, traces, layout);
        }

        /**
         * Frequency Distribution / Chemical Shift Spectrum Plot.
         */
        plot_spectrum(container, specData, opts = {}) {
            const { freqs = [], amplitudes = [], barMode = false, name = 'Densidad espectral' } = specData;
            const traces = [
                barMode ? {
                    x: freqs, y: amplitudes, type: 'bar', name,
                    marker: { color: this.theme.rfColor }
                } : {
                    x: freqs, y: amplitudes, type: 'scatter', mode: 'lines', name,
                    line: { color: this.theme.rfColor, width: 2.2 },
                    fill: 'tozeroy', fillcolor: 'rgba(56, 189, 248, 0.22)'
                }
            ];

            const layout = Object.assign(this._baseLayout(opts), {
                xaxis: this._axisStyle(opts.xLabel || 'Desplazamiento Δf (Hz)'),
                yaxis: this._axisStyle(opts.yLabel || 'Densidad', opts.yRange ? { range: opts.yRange } : {})
            });

            return this._render(container, traces, layout);
        }

        /**
         * General 1D Multi-series Line Plot (Fourier approximation, Gibbs 1D profile, Bz(x), etc.).
         */
        plot_line(container, lineData, opts = {}) {
            const { series = [] } = lineData;
            const traces = series.map((s, idx) => ({
                x: s.x, y: s.y, name: s.name || `Serie ${idx + 1}`,
                type: 'scatter', mode: s.mode || 'lines',
                line: {
                    color: s.color || undefined,
                    width: s.width || 2.2,
                    dash: s.dash || 'solid'
                }
            }));

            const layout = Object.assign(this._baseLayout(opts), {
                xaxis: this._axisStyle(opts.xLabel || 'x'),
                yaxis: this._axisStyle(opts.yLabel || 'Amplitud', opts.yRange ? { range: opts.yRange } : {})
            });

            return this._render(container, traces, layout);
        }

        /**
         * Bar Chart (Isotope comparison, SE vs GRE tissue contrast, etc.).
         */
        plot_bar(container, barData, opts = {}) {
            const { series = [] } = barData;
            const traces = series.map((s, idx) => ({
                x: s.x, y: s.y, name: s.name || `Grupo ${idx + 1}`,
                type: 'bar',
                marker: s.color ? { color: s.color } : undefined
            }));

            const layout = Object.assign(this._baseLayout(opts), {
                barmode: opts.barmode || 'group',
                xaxis: this._axisStyle(opts.xLabel || ''),
                yaxis: this._axisStyle(opts.yLabel || 'Valor', opts.yRange ? { range: opts.yRange } : {})
            });

            return this._render(container, traces, layout);
        }
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { AbstractPlotBackend, MRIPlots };
    }
    global.AbstractPlotBackend = AbstractPlotBackend;
    global.MRIPlots = MRIPlots;
})(typeof window !== 'undefined' ? window : globalThis);
