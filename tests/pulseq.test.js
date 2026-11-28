const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
    PulseqParser,
    PulseqSequence,
    decompressPulseqShape,
    compressPulseqShape
} = require('../pulseq.js');

describe('Pulseq Shape Compression & Parser', () => {
    it('roundtrips derivative run-length compressed shapes accurately', () => {
        const raw = new Array(100).fill(0.0);
        for (let i = 20; i < 80; i++) raw[i] = 1.0;

        const compressed = compressPulseqShape(raw);
        assert.ok(compressed.length < raw.length, 'Compressed waveform should be shorter than raw');

        const decompressed = decompressPulseqShape(compressed, raw.length);
        assert.equal(decompressed.length, raw.length);
        for (let i = 0; i < raw.length; i++) {
            assert.ok(Math.abs(decompressed[i] - raw[i]) < 1e-5, `Mismatch at sample ${i}`);
        }
    });

    it('returns uncompressed shapes unchanged when length equals numSamples', () => {
        const raw = [0.0, 0.25, 0.5, 0.75, 1.0];
        const out = decompressPulseqShape(raw, raw.length);
        assert.equal(out.length, raw.length);
        for (let i = 0; i < raw.length; i++) {
            assert.ok(Math.abs(out[i] - raw[i]) < 1e-9);
        }
    });

    it('parses all built-in sample sequences and generates valid summaries', () => {
        const samples = [
            PulseqSequence.createSampleFid(90, 200),
            PulseqSequence.createSampleGRE(90, 40, 100),
            PulseqSequence.createSampleSE(60, 150),
            PulseqSequence.createSampleSinc(90, 100)
        ];

        for (const text of samples) {
            const seq = PulseqParser.parse(text);
            assert.ok(seq instanceof PulseqSequence);
            assert.ok(seq.blocks.length >= 1);
            assert.ok(seq.totalDuration > 0);
            const summary = seq.getSummary();
            assert.equal(summary.numBlocks, seq.blocks.length);
            assert.ok(summary.totalDurationMs > 0);
            assert.ok(typeof summary.version === 'string');
        }
    });

    it('evaluates block lookup and instantaneous RF, gradient, and ADC state along timeline', () => {
        const seq = PulseqParser.parse(PulseqSequence.createSampleGRE(90, 40, 100));

        // Out-of-bounds times return zero state cleanly
        const before = seq.getStateAt(-0.01);
        assert.equal(before.omegaX, 0);
        assert.equal(before.G, 0);
        assert.equal(before.isAdc, false);

        const after = seq.getStateAt(seq.totalDuration + 1.0);
        assert.equal(after.omegaX, 0);
        assert.equal(after.G, 0);

        // During initial RF excitation block (t = 1 ms), RF magnitude must be > 0
        const duringRf = seq.getStateAt(0.001);
        assert.ok(duringRf.rfMag > 0, `Expected positive rfMag during excitation, got ${duringRf.rfMag}`);

        // During readout around TE = 40 ms, gradient must be active
        const duringEcho = seq.getStateAt(0.040);
        assert.ok(Math.abs(duringEcho.G) > 0, 'Expected non-zero readout gradient at TE');

        // findBlockAt returns valid block inside duration and null outside
        assert.ok(seq.findBlockAt(0.001) !== null);
        assert.equal(seq.findBlockAt(seq.totalDuration + 1.0), null);
    });

    it('scales normalized RF phase shapes by 2*pi, computes TE from RF center to ADC center, and extracts breakpoints', () => {
        const seqText = `[VERSION]
major 1
minor 5
revision 0
[DEFINITIONS]
BlockDurationRaster 1e-05
RadiofrequencyRasterTime 1e-05
GradientRasterTime 1e-05
rfDeadTime 0.0005
[BLOCKS]
1 250 1 0 0 0 0 0
2 1000 0 1 2 3 1 0
[RF]
1 100 1 2 0 1000 500 0 0 0 0 e
[TRAP]
1 50 1000 8000 1000 0
2 -25 0 10000 0 0
3 10 0 10000 0 0
[ADC]
1 100 100000 0 10 0.5
[SHAPES]
shape_id 1
num_samples 2
1
1
shape_id 2
num_samples 2
0.25
0.25
`;
        const seq = PulseqParser.parse(seqText);
        // Phase shape 0.25 -> 0.25 * 2*pi = pi/2 -> omegaX ~ 0, omegaY > 0
        const rfState = seq.getStateAt(0.001);
        assert.ok(Math.abs(rfState.omegaX) < 1e-6);
        assert.ok(rfState.omegaY > 0);

        // 3-axis gradients and ADC metadata
        const gState = seq.getStateAt(0.005);
        assert.ok(gState.Gx > 0 && gState.Gy < 0 && gState.Gz > 0);
        assert.ok(Math.abs(gState.GyRad - 2 * Math.PI * (-25)) < 1e-6);
        assert.ok(Math.abs(gState.GzRad - 2 * Math.PI * 10) < 1e-6);
        assert.equal(gState.isAdc, true);
        assert.equal(gState.adcFreq, 10);
        assert.equal(gState.adcPhase, 0.5);

        // TE = adcCenter(2.5ms + 5ms = 7.5ms) - rfCenter(0.5ms + 1.0ms = 1.5ms) = 6.0 ms
        assert.ok(Math.abs(seq.getTE() * 1000 - 6.0) < 1e-6);

        // Breakpoints cover block/RF/trap/ADC transitions
        const bps = seq.getBreakpoints();
        assert.ok(bps.length >= 6);
        for (let i = 1; i < bps.length; i++) {
            assert.ok(bps[i] > bps[i - 1]);
        }

        // Custom rfDurationMs & rfDeadTimeUs in sample generators
        const customGre = PulseqParser.parse(PulseqSequence.createSampleGRE(90, 40, 100, {
            rfDurationMs: 4.0,
            rfDeadTimeUs: 1000,
            gradAmpHzPerM: 40
        }));
        assert.ok(Math.abs(customGre.getTE() * 1000 - 40.0) < 0.05);
    });
});
