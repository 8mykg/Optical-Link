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

test('8-patch Calibration Chart + mergeCalibrations locks accurate unmixing and decodes Light CMY QR inside a dark cluttered room', () => {
  // Step 1: Sender shows the 8-patch Calibration Chart; Receiver captures 5 frames under heavy camera crosstalk
  const chart = ColorMultiplex.renderCalibrationChartRgba(400, { inverted: false });
  assert.equal(chart.patches.length, 8);
  const frames = [];
  for (let f = 0; f < 5; f++) {
    const cap = simulateCameraCapture(chart.data, chart.width, chart.height);
    frames.push(ColorMultiplex.estimateColorCalibration(cap, chart.width, chart.height, { centerFraction: 0.85 }));
  }
  const lockedCal = ColorMultiplex.mergeCalibrations(frames);
  assert.ok(lockedCal && lockedCal.locked, 'Locked calibration should succeed');
  assert.equal(lockedCal.framesAveraged, 5);
  assert.ok(lockedCal.qualityScore >= 40, `Expected meaningful separation quality score, got ${lockedCal.qualityScore}`);

  // Step 2: Compose a chunky-dot (48B) Light CMY RGB QR and embed it inside a much larger dark cluttered room frame
  const p0 = 'FT1|cal001|0|3|48|144|' + Buffer.alloc(48, 0x41).toString('base64') + '|11111111';
  const p1 = 'FT1|cal001|1|3|48|144|' + Buffer.alloc(48, 0x42).toString('base64') + '|22222222';
  const p2 = 'FT1|cal001|2|3|48|144|' + Buffer.alloc(48, 0x43).toString('base64') + '|33333333';
  const qr = ColorMultiplex.composeRgbQrRgba([makeQrMatrix(p0), makeQrMatrix(p1), makeQrMatrix(p2)], 384, { inverted: false });
  const capturedQr = simulateCameraCapture(qr.data, qr.width, qr.height);

  // Build 640x640 cluttered dark room frame (dark shadow + bright window lamp + orange desk clutter around QR)
  const W = 640, H = 640;
  const room = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = (y * W + x) * 4;
      if (y < 40 && x < 80) {
        // Blown-out bright room lamp in corner
        room[idx] = 255; room[idx + 1] = 255; room[idx + 2] = 255; room[idx + 3] = 255;
      } else if (y > 580) {
        // Warm orange wooden desk at bottom
        room[idx] = 220; room[idx + 1] = 110; room[idx + 2] = 35; room[idx + 3] = 255;
      } else {
        // Dark room background (>60% of frame area!)
        room[idx] = 10; room[idx + 1] = 10; room[idx + 2] = 12; room[idx + 3] = 255;
      }
    }
  }
  const ox = Math.floor((W - qr.width) / 2);
  const oy = Math.floor((H - qr.height) / 2);
  for (let y = 0; y < qr.height; y++) {
    for (let x = 0; x < qr.width; x++) {
      const src = (y * qr.width + x) * 4;
      const dst = ((oy + y) * W + (ox + x)) * 4;
      room[dst] = capturedQr[src];
      room[dst + 1] = capturedQr[src + 1];
      room[dst + 2] = capturedQr[src + 2];
      room[dst + 3] = 255;
    }
  }

  // Separate using the locked calibration & explicit Light polarity (invertOutput: false)
  const sep = ColorMultiplex.extractRgbChannels(room, W, H, {
    calibration: lockedCal,
    invertOutput: false
  });
  assert.equal(sep.usedUnmix, true);
  assert.equal(sep.invertedOutput, false);

  const decoded = [];
  for (let ch = 0; ch < 3; ch++) {
    const res = jsQR(sep.channels[ch], W, H, { inversionAttempts: 'dontInvert' });
    assert.ok(res && res.data, `Channel ${ch} failed in cluttered dark room`);
    decoded.push(res.data);
  }
  assert.deepEqual(decoded, [p0, p1, p2]);
  assert.ok(lockedCal.channelScores && lockedCal.channelScores.r >= 40 && lockedCal.channelScores.g >= 40 && lockedCal.channelScores.b >= 40);
});

test('ColorMultiplex.enhanceChannelForQr rescues a low-contrast glare-washed channel for jsQR', () => {
  const text = 'FT1|glare1|0|1|32|32|AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=|12345678';
  const m = makeQrMatrix(text);
  const qr = ColorMultiplex.composeRgbQrRgba([m, m, m], 320, { inverted: false, includeCalBar: false });
  const W = qr.width;
  const H = qr.height;

  // Apply severe diagonal lighting glare + low-contrast compression (simulates washed-out Blue channel on tilted phone)
  const washed = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = (y * W + x) * 4;
      const base = qr.data[idx] > 128 ? 1 : 0;
      const glare = 60 + ((x + y) / (W + H)) * 165; // strong 60..225 diagonal lighting ramp
      const v = Math.max(0, Math.min(255, Math.round(glare + (base ? 14 : -14))));
      washed[idx] = v;
      washed[idx + 1] = v;
      washed[idx + 2] = v;
      washed[idx + 3] = 255;
    }
  }

  const enhanced = ColorMultiplex.enhanceChannelForQr(washed, W, H);
  const res = jsQR(enhanced, W, H, { inversionAttempts: 'dontInvert' });
  assert.ok(res && res.data === text, 'enhanceChannelForQr should recover QR despite steep glare ramp & low contrast');
});
