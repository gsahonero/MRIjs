const assert = require('assert');
const { AbstractPlotBackend, MRIPlots } = require('./mri-plots.js');
const {
    AbstractWidgetInterpreter,
    AbstractWidgetUI,
    widgetRegistry
} = require('./workshop/widget-architecture.js');
require('./workshop/widget-interpreters.js');
const { WORKSHOP_DESCRIPTORS } = require('./workshop/widget-descriptors.js');

console.log('Running MRIjs Workshop Architecture & Physics Tests...');

// 1. Abstract classes cannot be instantiated directly
assert.throws(() => new AbstractPlotBackend(), TypeError);
assert.throws(() => new AbstractWidgetInterpreter(), TypeError);
assert.throws(() => new AbstractWidgetUI(new MRIPlots()), TypeError);

// 2. Every descriptor computes cleanly and produces all declared views
for (const [id, desc] of WORKSHOP_DESCRIPTORS.entries()) {
    assert(widgetRegistry.has(desc.engine), `Missing interpreter for ${desc.engine}`);
    const interp = widgetRegistry.create(desc.engine);
    const state = desc.getDefaultState();
    const sim = interp.compute(state, desc);
    const frame = interp.getFrame(sim, 0, state);
    assert(frame && frame.views, `Missing views for ${id}`);
    assert(!String(frame.readout || '').includes('NaN'), `NaN found in readout for ${id}: ${frame.readout}`);
    for (const v of desc.views) {
        assert(frame.views[v.id], `Missing view "${v.id}" in widget "${id}"`);
    }
}

// 3. Specific workshop behaviors
// 3a. Frequency distributions: constant (no T2* decay) vs lorentzian (decays)
{
    const desc = WORKSHOP_DESCRIPTORS.get('w-freq-dist');
    const interp = widgetRegistry.create(desc.engine);
    const simConst = interp.compute({ distType: 'constant', spreadHz: 20 }, desc);
    const simLor = interp.compute({ distType: 'lorentzian', spreadHz: 20 }, desc);
    assert(simConst.mag[simConst.mag.length - 1] > 0.95, 'Constant distribution should not decay via T2*');
    assert(simLor.mag[simLor.mag.length - 1] < simConst.mag[simConst.mag.length - 1], 'Lorentzian T2* should decay');
}

// 3b. 2D Gradient matrix with Gx disabled vs enabled
{
    const desc = WORKSHOP_DESCRIPTORS.get('w-grad-2d');
    const interp = widgetRegistry.create(desc.engine);
    const simOff = interp.compute({ enableGx: false, enableGy: false, nonLinear: false, gxAmp: 12 }, desc);
    const simOn = interp.compute({ enableGx: true, enableGy: true, nonLinear: false, gxAmp: 12 }, desc);
    const maxFreqOff = Math.max(...simOff.timeline[0].nodes.map(n => Math.abs(n.freqHz)));
    const maxFreqOn = Math.max(...simOn.timeline[0].nodes.map(n => Math.abs(n.freqHz)));
    assert.strictEqual(maxFreqOff, 0, 'Disabled gradients must yield 0 Hz offset');
    assert(maxFreqOn > 50, 'Enabled gradients must spread frequencies across 2D body');
}

// 3c. Parallel Imaging SENSE checkbox unfolds aliasing
{
    const desc = WORKSHOP_DESCRIPTORS.get('w-parallel-sense');
    const interp = widgetRegistry.create(desc.engine);
    const simOff = interp.compute({ acceleration: 2, enableSense: false }, desc);
    const simOn = interp.compute({ acceleration: 2, enableSense: true }, desc);
    const imgOff = simOff.staticViews.recon.data.z;
    const imgOn = simOn.staticViews.recon.data.z;
    // Top corner outside skull (row 0, col 0) has aliased brain energy when SENSE is off, ~0 when SENSE unfolds
    assert(imgOn[0][0] < 0.05, 'SENSE should unfold corner outside object');
    assert(imgOff[9][18] !== imgOn[9][18], 'SENSE reconstruction should differ from aliased SoS');
}

// 3d. FID & T2 decay reaches >90% post-90° pulse and decays according to T2
{
    const desc = WORKSHOP_DESCRIPTORS.get('w-fid-t2');
    const interp = widgetRegistry.create(desc.engine);
    const sim = interp.compute({ tissue: 'gray', offResHz: 15 }, desc);
    const peak = Math.max(...sim.mag);
    assert(peak > 0.90, `FID peak should be >0.90, got ${peak}`);
    const idx100 = sim.tMs.findIndex(t => t >= 100);
    assert(sim.mag[idx100] > 0.25 && sim.mag[idx100] < 0.48, `At T2=100ms, |Mxy| should be near e^-1 (0.37), got ${sim.mag[idx100]}`);
}

console.log(`All ${WORKSHOP_DESCRIPTORS.size} workshop descriptors and abstract contracts passed!`);
