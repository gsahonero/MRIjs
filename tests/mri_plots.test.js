const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { AbstractPlotBackend, MRIPlots } = require('../mri-plots.js');

describe('AbstractPlotBackend & MRIPlots', () => {
    let calls;
    let savedPlotly;

    beforeEach(() => {
        calls = [];
        savedPlotly = globalThis.Plotly;
        globalThis.Plotly = {
            react(container, traces, layout, config) {
                calls.push({ op: 'react', container, traces, layout, config });
                return { container, traces, layout, config };
            },
            purge(container) {
                calls.push({ op: 'purge', container });
            }
        };
    });

    afterEach(() => {
        if (savedPlotly === undefined) {
            delete globalThis.Plotly;
        } else {
            globalThis.Plotly = savedPlotly;
        }
    });

    it('enforces abstract contract on AbstractPlotBackend subclasses', () => {
        assert.throws(() => new AbstractPlotBackend(), TypeError);

        class IncompleteBackend extends AbstractPlotBackend {}
        const backend = new IncompleteBackend();
        const methods = [
            'plot_seq', 'plot_signal', 'plot_isochromats', 'plot_isochromats_2d',
            'plot_kspace', 'plot_image', 'plot_spectrum', 'plot_line', 'plot_bar', 'purge'
        ];
        for (const m of methods) {
            assert.throws(() => backend[m](), /must implement/);
        }
    });

    it('throws descriptive error when Plotly is unavailable', () => {
        delete globalThis.Plotly;
        const plotter = new MRIPlots();
        assert.throws(() => plotter.plot_line({}, { series: [] }), /Plotly\.js is not loaded/);
    });

    it('renders sequence diagrams with RF, Gx/Gy/Gz, ADC windows, and cursor', () => {
        const plotter = new MRIPlots({ paper_bgcolor: '#111' });
        const container = { id: 'seq' };
        plotter.plot_seq(container, {
            tMs: [0, 1, 2],
            rf: [0, 10, 0],
            gx: [0, 5, -5],
            gy: [0, 2, 0],
            gz: [0, 0, 3],
            adcWindows: [{ startMs: 1.0, endMs: 2.0 }]
        }, { currentTimeMs: 1.5, xRange: [0, 2], title: 'GRE' });

        assert.equal(calls.length, 1);
        assert.equal(calls[0].traces.length, 5); // RF, Gx, Gy, Gz, ADC legend
        assert.equal(calls[0].layout.yaxis2, undefined); // merged single-axis plot
        assert.equal(calls[0].layout.shapes.length, 2);
        assert.equal(calls[0].layout.paper_bgcolor, '#111');

        // Also renders Gx, Gy, Gz tracks even when gy/gz are omitted
        plotter.plot_seq(container, {
            tMs: [0, 1, 2],
            rf: [0, 10, 0],
            gx: [0, 0, 0],
            adcWindows: []
        });
        assert.equal(calls.at(-1).traces.length, 4); // RF, Gx, Gy, Gz
    });

    it('renders signal, isochromats (1D fan & 2D grid), k-space, image, spectrum, line, bar, and purge', () => {
        const plotter = new MRIPlots();
        const el = { id: 'plot' };

        plotter.plot_signal(el, {
            tMs: [0, 10, 20],
            mag: [1, 0.8, 0.6],
            mx: [1, 0.5, 0.2],
            my: [0, 0.6, 0.56],
            mz: [0, 0.1, 0.2],
            markers: [{ tMs: 10, label: 'TE' }]
        }, { currentTimeMs: 10, yRange: [-1, 1] });
        assert.equal(calls.at(-1).traces.length, 4);
        assert.equal(calls.at(-1).layout.annotations.length, 1);

        plotter.plot_isochromats(el, {
            vectors: [{ mx: 1, my: 0, freqHz: 0 }, { mx: 0, my: 1, freqHz: 10 }],
            netVector: { mx: 0.5, my: 0.5 }
        });
        assert.equal(calls.at(-1).traces.length, 4); // unit circle + segments + tips + netVector

        plotter.plot_isochromats_2d(el, {
            nodes: [{ x: -1, y: 0, mx: 1, my: 0, freqHz: -10 }, { x: 1, y: 0, mx: 0, my: 1, freqHz: 10 }]
        });
        assert.equal(calls.at(-1).traces.length, 2);

        plotter.plot_kspace(el, {
            z: [[0, 1], [1, 2]],
            trajX: [0, 1],
            trajY: [0, 1],
            curX: 1,
            curY: 1
        });
        assert.equal(calls.at(-1).traces.length, 3);

        plotter.plot_image(el, { z: [[0, 0.5], [0.5, 1]], sliceRow: 1 }, { showColorbar: true });
        assert.equal(calls.at(-1).layout.shapes.length, 1);

        plotter.plot_spectrum(el, { freqs: [-10, 0, 10], amplitudes: [0.2, 1.0, 0.2], barMode: false });
        assert.equal(calls.at(-1).traces[0].type, 'scatter');
        plotter.plot_spectrum(el, { freqs: [-10, 0, 10], amplitudes: [0.2, 1.0, 0.2], barMode: true });
        assert.equal(calls.at(-1).traces[0].type, 'bar');

        plotter.plot_line(el, { series: [{ x: [0, 1], y: [0, 1], name: 'S1' }] });
        assert.equal(calls.at(-1).traces[0].name, 'S1');

        plotter.plot_bar(el, { series: [{ x: ['WM', 'GM'], y: [0.8, 0.6], color: '#3b82f6' }] });
        assert.equal(calls.at(-1).traces[0].type, 'bar');

        plotter.purge(el);
        assert.equal(calls.at(-1).op, 'purge');
    });
});
