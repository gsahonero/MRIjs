const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
    TISSUE_DEFS,
    PHANTOM_PRESETS,
    BRAINWEB_AXIAL_24,
    createPhantom
} = require('../phantoms.js');

describe('MRIjs Phantoms', () => {
    it('exports valid tissue relaxation definitions and 24x24 BrainWeb map', () => {
        assert.equal(BRAINWEB_AXIAL_24.length, 24);
        for (const row of BRAINWEB_AXIAL_24) {
            assert.equal(row.length, 24);
        }
        for (const [key, def] of Object.entries(TISSUE_DEFS)) {
            assert.ok(def.T1 > 0, `${key} T1 must be > 0`);
            assert.ok(def.T2 > 0 && def.T2 <= def.T1, `${key} T2 must satisfy 0 < T2 <= T1`);
            assert.ok(def.PD > 0 && def.PD <= 1.0, `${key} PD must be in (0, 1]`);
        }
    });

    it('builds every registered phantom preset with valid spin coordinates and properties', () => {
        const keys = Object.keys(PHANTOM_PRESETS);
        assert.ok(keys.length >= 7);

        for (const key of keys) {
            const spins = createPhantom(key);
            assert.ok(Array.isArray(spins) && spins.length > 0, `Preset ${key} returned empty array`);
            for (const s of spins) {
                assert.ok(Number.isFinite(s.x) && Math.abs(s.x) <= 1.0);
                assert.ok(Number.isFinite(s.y) && Math.abs(s.y) <= 1.0);
                assert.ok(Number.isFinite(s.z) && Math.abs(s.z) <= 1.0);
                assert.ok(s.T1 > 0 && s.T2 > 0 && s.PD > 0);
                assert.ok(typeof s.group === 'string' && s.group.length > 0);
            }
        }
    });

    it('produces distinct anatomical tissue groups for BrainWeb and Shepp-Logan', () => {
        const bw = createPhantom('brainweb', 17);
        const bwGroups = new Set(bw.map(s => s.group));
        assert.ok(bw.length > 100);
        assert.ok(bwGroups.has('White Matter'));
        assert.ok(bwGroups.has('Gray Matter'));
        assert.ok(bwGroups.has('CSF'));
        assert.ok(bwGroups.has('Muscle / Skin'));

        const sl = createPhantom('shepp_logan', 15);
        const slGroups = new Set(sl.map(s => s.group));
        assert.ok(slGroups.has('White Matter'));
        assert.ok(slGroups.has('Gray Matter'));
        assert.ok(slGroups.has('CSF'));
        assert.ok(slGroups.has('Fat / Scalp'));
    });

    it('clamps extreme densities and falls back to default preset on unknown key', () => {
        const lowLine = createPhantom('line_default', 1);
        assert.equal(lowLine.length, 3);
        const highLine = createPhantom('line_default', 100);
        assert.equal(highLine.length, 25);

        const fallback = createPhantom('non_existent_preset');
        assert.equal(fallback.length, PHANTOM_PRESETS.line_default.defaultDensity);
    });

    it('builds high-density SoA BrainWeb phantom up to 5,000,000 isochromats', () => {
        const { createPhantomSoA } = require('../phantoms.js');
        const soa = createPhantomSoA('brainweb', 5000000);
        assert.equal(soa.isSoA, true);
        assert.ok(soa.count >= 4500000 && soa.count <= 5000000, `Expected ~5M spins, got ${soa.count}`);
        assert.ok(soa.groupMeta.some(g => g.name === 'White Matter' && g.count > 0));
        assert.ok(soa.groupMeta.some(g => g.name === 'Gray Matter' && g.count > 0));
        assert.ok(soa.groupMeta.some(g => g.name === 'CSF' && g.count > 0));
    });
});
