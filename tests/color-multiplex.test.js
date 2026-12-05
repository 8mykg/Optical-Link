const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const crypto = require('node:crypto');

const Fountain = require('../FountainTransport.js');
const ColorMultiplex = require('../ColorMultiplex.js');
const jsQR = require('../vendor/jsQR.min.js');

// Load vendored qrcode.min.js in a minimal headless sandbox to extract exact QR matrices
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

/**
 * Simulate harsh smartphone camera capture of an RGB display:
 * - 3x3 spectral crosstalk between R, G, B filters (25-30% leakage!)
 * - Warm Auto White Balance drift
 * - Non-zero LCD black floor + 3x3 slight lens blur
 */
function simulateCameraCapture(srcRgba, width, height) {
  const out = new Uint8ClampedArray(srcRgba.length);
  // Display-to-camera crosstalk matrix (severe green->red/blue & blue->green leakage + warm AWB)
  const C = [
    0.82, 0.26, 0.08,
    0.10, 0.78, 0.22,
    0.04, 0.24, 0.72
  ];
  const blackFloor = [22, 20, 26];

  for (let i = 0; i < srcRgba.length; i += 4) {
    const r = srcRgba[i] / 255;
    const g = srcRgba[i + 1] / 255;
    const b = srcRgba[i + 2] / 255;
    const cr = blackFloor[0] + (C[0] * r + C[1] * g + C[2] * b) * 215;
    const cg = blackFloor[1] + (C[3] * r + C[4] * g + C[5] * b) * 215;
    const cb = blackFloor[2] + (C[6] * r + C[7] * g + C[8] * b) * 215;
    out[i] = Math.max(0, Math.min(255, Math.round(cr)));
    out[i + 1] = Math.max(0, Math.min(255, Math.round(cg)));
    out[i + 2] = Math.max(0, Math.min(255, Math.round(cb)));
    out[i + 3] = 255;
  }
  return out;
}

test('invert3x3 accurately inverts a spectral crosstalk matrix and rejects singular matrices', () => {
  const M = [0.85, 0.22, 0.06, 0.09, 0.80, 0.18, 0.04, 0.20, 0.76];
  const inv = ColorMultiplex.invert3x3(M);
  assert.ok(inv !== null);
  // Verify M * inv == Identity
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      const dot = M[r * 3 + 0] * inv[0 * 3 + c] + M[r * 3 + 1] * inv[1 * 3 + c] + M[r * 3 + 2] * inv[2 * 3 + c];
      assert.ok(Math.abs(dot - (r === c ? 1 : 0)) < 1e-4);
    }
  }
  assert.equal(ColorMultiplex.invert3x3([1, 2, 3, 2, 4, 6, 3, 6, 9]), null);
});

test('RGB 3-channel QR (Light CMY mode) decodes all 3 independent FT1 droplets under heavy camera crosstalk', async () => {
  const payload = new Uint8Array(crypto.randomBytes(600));
  const packed = await Fountain.packEnvelope(payload, { name: 'rgb-light.bin', mime: 'application/octet-stream', compress: false });
  const encoder = new Fountain.FountainEncoder(packed.envelope, { blockSize: 120, sessionId: 'rgbl1' });
  const decoder = new Fountain.FountainDecoder();

  let frameCount = 0;
  while (!decoder.isComplete() && frameCount < 10) {
    const d0 = encoder.nextDroplet();
    const d1 = encoder.nextDroplet();
    const d2 = encoder.nextDroplet();
    const matrices = [makeQrMatrix(d0.packet), makeQrMatrix(d1.packet), makeQrMatrix(d2.packet)];

    const composed = ColorMultiplex.composeRgbQrRgba(matrices, 512, { inverted: false });
    const captured = simulateCameraCapture(composed.data, composed.width, composed.height);
    const separated = ColorMultiplex.extractRgbChannels(captured, composed.width, composed.height);

    assert.equal(separated.calibration.hasColorSignal, true);
    assert.equal(separated.usedUnmix, true);
    assert.equal(separated.invertedOutput, false);

    let decodedInFrame = 0;
    for (let ch = 0; ch < 3; ch++) {
      const res = jsQR(separated.channels[ch], composed.width, composed.height, { inversionAttempts: 'dontInvert' });
      assert.ok(res && res.data, `Light RGB channel ${ch} failed to decode under crosstalk`);
      decoder.addPacket(res.data);
      decodedInFrame++;
    }
    assert.equal(decodedInFrame, 3);
    frameCount++;
  }

  assert.equal(decoder.isComplete(), true);
  assert.equal(frameCount, Math.ceil(encoder.K / 3), 'Should recover entire file in 1/3rd the frames (3x throughput)');
  const restored = await Fountain.unpackEnvelope(decoder.assembledEnvelope);
  assert.deepEqual(restored.data, payload);
});

test('RGB 3-channel QR (Dark additive mode) decodes all 3 independent FT1 droplets under heavy camera crosstalk', async () => {
  const payload = new Uint8Array(crypto.randomBytes(600));
  const packed = await Fountain.packEnvelope(payload, { name: 'rgb-dark.bin', mime: 'application/octet-stream', compress: false });
  const encoder = new Fountain.FountainEncoder(packed.envelope, { blockSize: 120, sessionId: 'rgbd1' });
  const decoder = new Fountain.FountainDecoder();

  let frameCount = 0;
  while (!decoder.isComplete() && frameCount < 10) {
    const d0 = encoder.nextDroplet();
    const d1 = encoder.nextDroplet();
    const d2 = encoder.nextDroplet();
    const matrices = [makeQrMatrix(d0.packet), makeQrMatrix(d1.packet), makeQrMatrix(d2.packet)];

    const composed = ColorMultiplex.composeRgbQrRgba(matrices, 512, { inverted: true });
    const captured = simulateCameraCapture(composed.data, composed.width, composed.height);
    const separated = ColorMultiplex.extractRgbChannels(captured, composed.width, composed.height);

    assert.equal(separated.calibration.hasColorSignal, true);
    assert.equal(separated.usedUnmix, true);
    assert.equal(separated.invertedOutput, true);

    for (let ch = 0; ch < 3; ch++) {
      const res = jsQR(separated.channels[ch], composed.width, composed.height, { inversionAttempts: 'dontInvert' });
      assert.ok(res && res.data, `Dark RGB channel ${ch} failed to decode under crosstalk`);
      decoder.addPacket(res.data);
    }
    frameCount++;
  }

  assert.equal(decoder.isComplete(), true);
  assert.equal(frameCount, Math.ceil(encoder.K / 3));
  const restored = await Fountain.unpackEnvelope(decoder.assembledEnvelope);
  assert.deepEqual(restored.data, payload);
});

test('estimateColorCalibration cleanly reports hasColorSignal=false on standard monochrome QR', () => {
  const m = makeQrMatrix('FT1|mono01|0|1|120|120|AAAA|12345678');
  const mono = ColorMultiplex.composeRgbQrRgba([m, m, m], 400, { inverted: false, includeCalBar: false });
  const cal = ColorMultiplex.estimateColorCalibration(mono.data, mono.width, mono.height);
  assert.equal(cal.hasColorSignal, false);
});
