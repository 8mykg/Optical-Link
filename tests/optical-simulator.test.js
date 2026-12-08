const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const Fountain = require('../FountainTransport.js');
const ColorMultiplex = require('../ColorMultiplex.js');
const OpticalSimulator = require('../OpticalSimulator.js');
const jsQR = require('../vendor/jsQR.min.js');

function createQrMatrixExtractor() {
  const sandbox = {
    navigator: { userAgent: '' },
    document: {
      documentElement: { tagName: 'HTML' },
      createElement: () => ({
        getContext: () => ({ clearRect() {}, fillRect() {}, strokeRect() {} }),
        style: {},
        appendChild() {}
      })
    },
    CanvasRenderingContext2D: function () {}
  };
  const qrSrc = fs.readFileSync(path.join(__dirname, '..', 'vendor', 'qrcode.min.js'), 'utf8');
  vm.runInNewContext(qrSrc, sandbox);
  const dummy = sandbox.document.createElement('div');
  const engine = new sandbox.QRCode(dummy, { width: 1, height: 1, correctLevel: sandbox.QRCode.CorrectLevel.L });
  engine._oDrawing = { draw() {}, makeImage() {}, clear() {} };

  return (text) => {
    engine.makeCode(text);
    const model = engine._oQRCode;
    const count = model.getModuleCount();
    const bits = new Uint8Array(count * count);
    let p = 0;
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) {
        bits[p++] = model.isDark(r, c) ? 1 : 0;
      }
    }
    return { count, bits };
  };
}

const makeQrMatrix = createQrMatrixExtractor();

function renderMonoQrRgba(text, size = 320, darkMode = false) {
  const m = makeQrMatrix(text);
  return ColorMultiplex.composeRgbQrRgba([m, m, m], size, { inverted: darkMode, includeCalBar: false });
}

test('OpticalSimulator ideal preset preserves 100% jsQR decode fidelity', () => {
  const pkt = 'FT1|sim001|0|1|64|64|' + Buffer.alloc(64, 0x55).toString('base64') + '|abcdef12';
  const src = renderMonoQrRgba(pkt, 320, false);
  const out = OpticalSimulator.simulateOpticalCapture(src.data, src.width, src.height, {
    ...OpticalSimulator.PRESETS.ideal,
    seed: 101
  });
  const decoded = jsQR(out.data, out.width, out.height, { inversionAttempts: 'dontInvert' });
  assert.ok(decoded && decoded.data === pkt);
});

test('OpticalSimulator handheld preset decodes standard block sizes while harsh blur penalizes dense 440B more than chunky 48B', async () => {
  const payload = new Uint8Array(900);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 37 + 11) & 0xff;
  const packed = await Fountain.packEnvelope(payload, { name: 'sim.bin', compress: false });

  const testBlock = (blockSize, preset) => {
    const enc = new Fountain.FountainEncoder(packed.envelope, { blockSize, sessionId: `s${blockSize}` });
    let hits = 0;
    const trials = 4;
    for (let t = 0; t < trials; t++) {
      const d = enc.nextDroplet();
      const src = renderMonoQrRgba(d.packet, 320, false);
      const sim = OpticalSimulator.simulateOpticalCapture(src.data, src.width, src.height, {
        ...preset,
        seed: 500 + blockSize * 10 + t
      });
      const res = jsQR(sim.data, sim.width, sim.height, { inversionAttempts: 'dontInvert' });
      if (res && res.data === d.packet) hits += 1;
    }
    return hits / trials;
  };

  // Standard handheld conditions should decode chunky 48B & standard 120B reliably
  const rate48Handheld = testBlock(48, OpticalSimulator.PRESETS.handheld);
  const rate120Handheld = testBlock(120, OpticalSimulator.PRESETS.handheld);
  assert.ok(rate48Handheld >= 0.75, `Expected 48B handheld >= 75%, got ${rate48Handheld * 100}%`);
  assert.ok(rate120Handheld >= 0.75, `Expected 120B handheld >= 75%, got ${rate120Handheld * 100}%`);

  // Under severe blur + shake, chunky 48B should maintain higher or equal recognition than extreme 440B
  const rate48Harsh = testBlock(48, OpticalSimulator.PRESETS.harsh_blur);
  const rate440Harsh = testBlock(440, OpticalSimulator.PRESETS.harsh_blur);
  assert.ok(
    rate48Harsh >= rate440Harsh,
    `Expected chunky 48B (${rate48Harsh}) >= ultra-dense 440B (${rate440Harsh}) under harsh blur`
  );
});

test('OpticalSimulator rankBlockSizeResults picks highest effective goodput among reliable candidates', () => {
  const ranked = OpticalSimulator.rankBlockSizeResults([
    { blockSize: 64, trials: 5, decoded: 5, avgDecodeMs: 6.1 },   // 100% -> 320 B/s
    { blockSize: 120, trials: 5, decoded: 5, avgDecodeMs: 8.4 },  // 100% -> 600 B/s
    { blockSize: 240, trials: 5, decoded: 4, avgDecodeMs: 11.2 }, // 80%  -> 960 B/s (reliable best!)
    { blockSize: 440, trials: 5, decoded: 2, avgDecodeMs: 15.0 }  // 40%  -> 880 B/s (unreliable!)
  ], { fps: 5, channels: 1 });

  assert.ok(ranked.recommended);
  assert.equal(ranked.recommended.blockSize, 240);
  assert.equal(ranked.recommended.effectiveBps, 960);
  assert.equal(ranked.recommended.reliable, true);
});
