const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { AbstractPlotBackend, MRIPlots } = require('../mri-plots.js');
const {
    AbstractWidgetInterpreter,
    AbstractWidgetUI,
    widgetRegistry
} = require('../workshop/widget-architecture.js');
require('../workshop/widget-interpreters.js');
const { WORKSHOP_DESCRIPTORS } = require('../workshop/widget-descriptors.js');

describe('MRIjs Workshop Architecture & Interpreters', () => {
    it('prevents direct instantiation of abstract base classes', () => {
        assert.throws(() => new AbstractPlotBackend(), TypeError);
        assert.throws(() => new AbstractWidgetInterpreter(), TypeError);
        assert.throws(() => new AbstractWidgetUI(new MRIPlots()), TypeError);
    });

    it('computes every registered workshop descriptor cleanly across multiple frames', () => {
        assert.ok(WORKSHOP_DESCRIPTORS.size > 0);

        for (const [id, desc] of WORKSHOP_DESCRIPTORS.entries()) {
            assert.ok(widgetRegistry.has(desc.engine), `Missing interpreter for ${desc.engine}`);
            const interp = widgetRegistry.create(desc.engine);
            const state = desc.getDefaultState();
            const sim = interp.compute(state, desc);

            for (const frac of [0, 0.5, 1.0]) {
                const frame = interp.getFrame(sim, frac, state);
                assert.ok(frame && frame.views, `Missing views for ${id} at frac=${frac}`);
                assert.ok(!String(frame.readout || '').includes('NaN'), `NaN in readout for ${id}`);
                for (const v of desc.views) {
                    assert.ok(frame.views[v.id], `Missing view "${v.id}" in widget "${id}"`);
                }
            }
        }
    });

    it('validates T2* frequency distribution decay (constant vs lorentzian)', () => {
        const desc = WORKSHOP_DESCRIPTORS.get('w-freq-dist');
        const interp = widgetRegistry.create(desc.engine);
        const simConst = interp.compute({ distType: 'constant', spreadHz: 20 }, desc);
        const simLor = interp.compute({ distType: 'lorentzian', spreadHz: 20 }, desc);
        assert.ok(simConst.mag[simConst.mag.length - 1] > 0.95);
        assert.ok(simLor.mag[simLor.mag.length - 1] < simConst.mag[simConst.mag.length - 1]);
    });

    it('validates 2D gradient matrix frequency spreading', () => {
        const desc = WORKSHOP_DESCRIPTORS.get('w-grad-2d');
        const interp = widgetRegistry.create(desc.engine);
        const simOff = interp.compute({ enableGx: false, enableGy: false, nonLinear: false, gxAmp: 12 }, desc);
        const simOn = interp.compute({ enableGx: true, enableGy: true, nonLinear: false, gxAmp: 12 }, desc);
        const maxFreqOff = Math.max(...simOff.timeline[0].nodes.map(n => Math.abs(n.freqHz)));
        const maxFreqOn = Math.max(...simOn.timeline[0].nodes.map(n => Math.abs(n.freqHz)));
        assert.equal(maxFreqOff, 0);
        assert.ok(maxFreqOn > 50);
    });

    it('validates SENSE parallel imaging unfolding vs aliased reconstruction', () => {
        const desc = WORKSHOP_DESCRIPTORS.get('w-parallel-sense');
        const interp = widgetRegistry.create(desc.engine);
        const simOff = interp.compute({ acceleration: 2, enableSense: false }, desc);
        const simOn = interp.compute({ acceleration: 2, enableSense: true }, desc);
        const imgOff = simOff.staticViews.recon.data.z;
        const imgOn = simOn.staticViews.recon.data.z;
        assert.ok(imgOn[0][0] < 0.05);
        assert.notEqual(imgOff[9][18], imgOn[9][18]);
    });

    it('validates FID T2 decay widget against analytical exponential curve', () => {
        const desc = WORKSHOP_DESCRIPTORS.get('w-fid-t2');
        const interp = widgetRegistry.create(desc.engine);
        const sim = interp.compute({ tissue: 'gray', offResHz: 15 }, desc);
        const peak = Math.max(...sim.mag);
        assert.ok(peak > 0.90);
        const idx100 = sim.tMs.findIndex(t => t >= 100);
        assert.ok(sim.mag[idx100] > 0.25 && sim.mag[idx100] < 0.48);
    });
});
