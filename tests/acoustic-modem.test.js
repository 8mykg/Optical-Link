const test = require('node:test');
const assert = require('node:assert/strict');

const Fountain = require('../FountainTransport.js');
const AcousticModem = require('../AcousticModem.js');

/**
 * Simulate real room acoustic channel:
 * - Additive white room noise
 * - Multipath room echo (14 ms delay at 22% amplitude)
 * - Optional sample-rate clock drift (+0.2% crystal offset between devices)
 */
function simulateRoomAudio(srcPcm, sampleRate, options = {}) {
  const noiseAmp = options.noiseAmp !== undefined ? options.noiseAmp : 0.04;
  const echoGain = options.echoGain !== undefined ? options.echoGain : 0.22;
  const clockDrift = options.clockDrift !== undefined ? options.clockDrift : 0.002;
  const echoDelay = Math.round(sampleRate * 0.014);

  const outLen = Math.floor(srcPcm.length / (1 + clockDrift));
  const out = new Float32Array(outLen);
  let seed = 0x9e3779b9;
  const rng = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  for (let i = 0; i < outLen; i++) {
    const srcPos = i * (1 + clockDrift);
    const i0 = Math.floor(srcPos);
    const frac = srcPos - i0;
    const s0 = i0 < srcPcm.length ? srcPcm[i0] : 0;
    const s1 = i0 + 1 < srcPcm.length ? srcPcm[i0 + 1] : s0;
    let v = s0 * (1 - frac) + s1 * frac;

    if (i0 >= echoDelay && i0 - echoDelay < srcPcm.length) {
      v += srcPcm[i0 - echoDelay] * echoGain;
    }
    v += (rng() + rng() - 1) * noiseAmp;
    out[i] = Math.max(-1, Math.min(1, v));
  }
  return out;
}

test('AcousticModem audible band transfers LT-coded Fountain payload end-to-end through noisy echo + clock drift', async () => {
  const text = 'Optical Link Acoustic FSK Modem 音響通信テスト! ' + 'Hello sound waves! '.repeat(5);
  const packed = await Fountain.packEnvelope(Fountain.utf8Encode(text), {
    name: 'sound-msg.txt',
    mime: 'text/plain;charset=utf-8',
    compress: true
  });

  const sid = 'ac7a3f';
  const encoder = new Fountain.FountainEncoder(packed.envelope, { blockSize: 28, sessionId: sid });
  const decoder = new Fountain.FountainDecoder();
  const sampleRate = 48000;
  const demod = new AcousticModem.AcousticDemodulator({
    sampleRate,
    band: 'audible',
    symbolMs: 24
  });

  // Skip systematic droplet #0 to prove LT-coded droplets (seq >= K) also reconstruct via exact acXXXX sid!
  for (let i = 0; i < encoder.K + 6 && !decoder.isComplete(); i++) {
    const droplet = encoder.nextDroplet();
    if (i === 0 && encoder.K >= 2) continue; // drop first frame

    // Reconstruct raw binary payload from droplet indices
    const payload = new Uint8Array(encoder.blockSize);
    for (const idx of droplet.indices) {
      const blk = encoder.blocks[idx];
      for (let b = 0; b < payload.length; b++) payload[b] ^= blk[b];
    }
    const frameBytes = AcousticModem.encodeAcousticDropletFrame({
      sessionId: sid,
      seq: droplet.seq,
      K: droplet.K,
      totalBytes: droplet.totalBytes,
      payload
    });

    const mod = AcousticModem.modulateFrameToPcm(frameBytes, {
      sampleRate,
      band: 'audible',
      symbolMs: 24,
      gain: 0.6
    });
    const noisy = simulateRoomAudio(mod.pcm, sampleRate, {
      noiseAmp: 0.045,
      echoGain: 0.22,
      clockDrift: 0.002
    });

    // Stream in realistic Web Audio 2048-sample chunks
    for (let pos = 0; pos < noisy.length; pos += 2048) {
      const frames = demod.pushSamples(noisy.subarray(pos, Math.min(noisy.length, pos + 2048)));
      for (const f of frames) {
        decoder.addPacket({
          sessionId: f.sessionId,
          seq: f.seq,
          K: f.K,
          totalBytes: f.totalBytes,
          blockSize: f.blockSize,
          payload: f.payload,
          indices: Fountain.getDropletIndices(f.sessionId, f.seq, f.K)
        });
      }
    }
  }

  assert.equal(decoder.isComplete(), true, `Acoustic audible decoder incomplete: ${JSON.stringify(decoder.getStats())}`);
  const restored = await Fountain.unpackEnvelope(decoder.assembledEnvelope);
  assert.equal(restored.verified, true);
  assert.equal(Fountain.utf8Decode(restored.data), text);
});

test('AcousticModem near-ultrasonic band decodes cleanly under room noise', () => {
  const sampleRate = 48000;
  const payload = new Uint8Array(24);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 19 + 5) & 0xff;
  const frame = AcousticModem.encodeAcousticDropletFrame({
    sessionId: 'ac1234',
    seq: 0,
    K: 1,
    totalBytes: 24,
    payload
  });
  const mod = AcousticModem.modulateFrameToPcm(frame, {
    sampleRate,
    band: 'ultrasonic',
    symbolMs: 24,
    gain: 0.55
  });
  const noisy = simulateRoomAudio(mod.pcm, sampleRate, {
    noiseAmp: 0.035,
    echoGain: 0.18,
    clockDrift: -0.0002
  });

  const demod = new AcousticModem.AcousticDemodulator({
    sampleRate,
    band: 'ultrasonic',
    symbolMs: 24
  });
  const decoded = demod.pushSamples(noisy);
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0].sessionId, 'ac1234');
  assert.deepEqual(decoded[0].payload, payload);
});

test('AcousticModem calibration detects ultrasonic roll-off and recommends audible band automatically', () => {
  const sampleRate = 48000;
  const probe = AcousticModem.modulateCalibrationSweepPcm({ sampleRate, gain: 0.5 });

  // 1. Clean wideband mic -> both audible and ultrasonic have high SNR -> recommends ultrasonic
  const wideband = simulateRoomAudio(probe.pcm, sampleRate, { noiseAmp: 0.01, echoGain: 0, clockDrift: 0 });
  const calWide = AcousticModem.analyzeBandCalibration(wideband, sampleRate);
  assert.equal(calWide.audibleOk, true);
  assert.equal(calWide.ultrasonicOk, true);
  assert.equal(calWide.recommendedBand, 'ultrasonic');

  // 2. Apply simple 4-tap moving-average low-pass filter (kills >12kHz ultrasonic like a cheap phone mic)
  const lowpass = new Float32Array(wideband.length);
  for (let i = 3; i < wideband.length; i++) {
    lowpass[i] = (wideband[i] + wideband[i - 1] + wideband[i - 2] + wideband[i - 3]) * 0.25;
  }
  const calLow = AcousticModem.analyzeBandCalibration(lowpass, sampleRate);
  assert.equal(calLow.audibleOk, true);
  assert.equal(calLow.recommendedBand, 'audible');
  assert.equal(calLow.audibleEq.length, 16);
});

test('AcousticModem decodes quiet distant microphone signal (-36 dB, ~50-100cm) with strong 38% room reverb', () => {
  const sampleRate = 48000;
  const payload = new Uint8Array(24);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 29 + 3) & 0xff;
  const frame = AcousticModem.encodeAcousticDropletFrame({
    sessionId: 'ac9f01',
    seq: 0,
    K: 1,
    totalBytes: 24,
    payload
  });
  const mod = AcousticModem.modulateFrameToPcm(frame, {
    sampleRate,
    band: 'audible',
    symbolMs: 24,
    gain: 0.55
  });

  // Attenuate by 0.018 (~-35 dB, realistic 50-100cm mic distance!) + heavy 38% 18ms room reverb + low room noise
  const echoDelay = Math.round(sampleRate * 0.018);
  const distant = new Float32Array(mod.pcm.length + echoDelay);
  let seed = 424242;
  const rng = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = 0; i < distant.length; i++) {
    const direct = i < mod.pcm.length ? mod.pcm[i] * 0.018 : 0;
    const reverb = (i >= echoDelay && i - echoDelay < mod.pcm.length) ? mod.pcm[i - echoDelay] * 0.018 * 0.38 : 0;
    const noise = (rng() + rng() - 1) * 0.0008;
    distant[i] = direct + reverb + noise;
  }

  // Feed 0.4s of quiet room noise first, then the distant packet (just like real mic listening!)
  const lead = new Float32Array(Math.round(sampleRate * 0.4));
  for (let i = 0; i < lead.length; i++) lead[i] = (rng() + rng() - 1) * 0.0008;

  const demod = new AcousticModem.AcousticDemodulator({
    sampleRate,
    band: 'audible',
    symbolMs: 24
  });
  demod.pushSamples(lead);
  const decoded = demod.pushSamples(distant);
  assert.equal(decoded.length, 1, `Failed to decode -35dB distant signal with 38% reverb: ${JSON.stringify(demod.getStats())}`);
  assert.deepEqual(decoded[0].payload, payload);
});

test('AcousticModem soft-decision CRC32 rescue recovers a frame with an impulsive symbol corruption in longrange 44ms mode', () => {
  const sampleRate = 48000;
  const payload = new Uint8Array(16);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 13 + 7) & 0xff;
  const frame = AcousticModem.encodeAcousticDropletFrame({
    sessionId: 'acbeef',
    seq: 2,
    K: 3,
    totalBytes: 48,
    payload
  });
  const mod = AcousticModem.modulateFrameToPcm(frame, {
    sampleRate,
    band: 'audible',
    symbolMs: 44,
    guardTail: 0.22,
    gain: 0.55
  });

  // Add heavy 48% room echo + deliberately wipe out 1 entire data symbol with an interfering tone burst!
  const echoDelay = Math.round(sampleRate * 0.022);
  const corrupted = new Float32Array(mod.pcm.length + echoDelay);
  for (let i = 0; i < corrupted.length; i++) {
    let v = i < mod.pcm.length ? mod.pcm[i] : 0;
    if (i >= echoDelay && i - echoDelay < mod.pcm.length) {
      v += mod.pcm[i - echoDelay] * 0.48;
    }
    corrupted[i] = v * 0.05; // quiet distant level (~-26 dB)
  }

  // Corrupt data symbol #25 (inside payload) by overwriting it with a wrong-frequency tone burst
  const symSamples = mod.symbolSamples;
  const corruptStart = Math.round(sampleRate * 0.04) + (6 + 25) * symSamples;
  for (let i = 0; i < symSamples && corruptStart + i < corrupted.length; i++) {
    corrupted[corruptStart + i] += Math.sin((2 * Math.PI * 3000 * i) / sampleRate) * 0.09;
  }

  const demod = new AcousticModem.AcousticDemodulator({
    sampleRate,
    band: 'audible',
    symbolMs: 44
  });
  const decoded = demod.pushSamples(corrupted);
  assert.equal(decoded.length, 1, `Soft rescue failed: ${JSON.stringify(demod.getStats())}`);
  assert.deepEqual(decoded[0].payload, payload);
  assert.ok(demod.getStats().rescuedFrames >= 1, 'Expected soft-decision rescue counter to increment');
});

test('AcousticModem midhigh band (5.8-9.7 kHz) decodes cleanly under room noise and echo', () => {
  const sampleRate = 48000;
  const payload = new Uint8Array(24);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 23 + 9) & 0xff;
  const frame = AcousticModem.encodeAcousticDropletFrame({
    sessionId: 'ac6096',
    seq: 0,
    K: 1,
    totalBytes: 24,
    payload
  });
  const mod = AcousticModem.modulateFrameToPcm(frame, {
    sampleRate,
    band: 'midhigh',
    symbolMs: 24,
    gain: 0.55
  });
  const noisy = simulateRoomAudio(mod.pcm, sampleRate, {
    noiseAmp: 0.03,
    echoGain: 0.18,
    clockDrift: 0.0002
  });
  const demod = new AcousticModem.AcousticDemodulator({ sampleRate, band: 'midhigh', symbolMs: 24 });
  const out = demod.pushSamples(noisy);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].payload, payload);
});

test('AcousticModem 33-byte P-256 point compression round-trips cleanly with real WebCrypto ECDH & AES-256-GCM', async () => {
  const keyA = await Fountain.generateEcdhKeyPair();
  const keyB = await Fountain.generateEcdhKeyPair();

  const compA = AcousticModem.compressP256PublicKeyB64u(keyA.publicKeyB64u);
  const compB = AcousticModem.compressP256PublicKeyB64u(keyB.publicKeyB64u);
  assert.equal(compA.length, 33);
  assert.equal(compB.length, 33);

  const restoredA = AcousticModem.decompressP256PublicKeyToB64u(compA);
  const restoredB = AcousticModem.decompressP256PublicKeyToB64u(compB);
  assert.equal(restoredA, keyA.publicKeyB64u);
  assert.equal(restoredB, keyB.publicKeyB64u);

  const sessA = await Fountain.deriveEcdhSessionKey(keyA, restoredB);
  const sessB = await Fountain.deriveEcdhSessionKey(keyB, restoredA);
  assert.equal(sessA.safetyCode, sessB.safetyCode);
});

test('AcousticModem Duplex ARQ + 33B ECDH E2EE transfers encrypted payload end-to-end over noisy reverberant PCM', async () => {
  const sampleRate = 48000;
  const demodA = new AcousticModem.AcousticDemodulator({ sampleRate, band: 'audible', symbolMs: 24 });
  const demodB = new AcousticModem.AcousticDemodulator({ sampleRate, band: 'audible', symbolMs: 24 });

  const txOverRoom = (frameBytes, rxDemod, seed) => {
    const mod = AcousticModem.modulateFrameToPcm(frameBytes, {
      sampleRate,
      band: 'audible',
      symbolMs: 24,
      gain: 0.55
    });
    const noisy = simulateRoomAudio(mod.pcm, sampleRate, {
      noiseAmp: 0.025,
      echoGain: 0.18,
      clockDrift: 0.0002,
      seed
    });
    return rxDemod.pushSamples(noisy);
  };

  // 1. Acoustic ECDH handshake via compact 54-byte PING control frames
  const keyA = await Fountain.generateEcdhKeyPair();
  const keyB = await Fountain.generateEcdhKeyPair();

  const pingA = AcousticModem.encodeAcousticControlFrame({
    ctrlType: 'PING',
    peerId: 'host01',
    seenPeerId: '',
    isSenderRole: true,
    pubKeyB64u: keyA.publicKeyB64u
  });
  assert.equal(pingA.length, 54);
  const rxPingB = txOverRoom(pingA, demodB, 101);
  assert.equal(rxPingB.length, 1);
  assert.equal(rxPingB[0].kind, 'control');
  assert.equal(rxPingB[0].ctrlType, 'PING');
  assert.equal(rxPingB[0].peerId, 'host01');
  assert.equal(rxPingB[0].pubKeyB64u, keyA.publicKeyB64u);

  const sessB = await Fountain.deriveEcdhSessionKey(keyB, rxPingB[0].pubKeyB64u);

  const pingB = AcousticModem.encodeAcousticControlFrame({
    ctrlType: 'PING',
    peerId: 'peer02',
    seenPeerId: 'host01',
    hasPeerKey: true,
    pubKeyB64u: keyB.publicKeyB64u
  });
  const rxPingA = txOverRoom(pingB, demodA, 202);
  assert.equal(rxPingA.length, 1);
  assert.equal(rxPingA[0].seenPeerId, 'host01');
  assert.equal(rxPingA[0].hasPeerKey, true);
  const sessA = await Fountain.deriveEcdhSessionKey(keyA, rxPingA[0].pubKeyB64u);
  assert.equal(sessA.safetyCode, sessB.safetyCode);

  // 2. Encrypt payload with AES-256-GCM, drop seq #1, recover via Acoustic ACK-P selective repeat -> ACK-D -> FIN
  const secretText = 'Acoustic Duplex E2EE Secret Message — 音だけで鍵交換・選択再送・暗号化完了!';
  const packed = await Fountain.packEnvelope(Fountain.utf8Encode(secretText), {
    name: 'secret-audio.txt',
    mime: 'text/plain;charset=utf-8',
    compress: false,
    encryption: { mode: 'ecdh', aesKey: sessA.aesKey, safetyCode: sessA.safetyCode }
  });
  const sid = AcousticModem.createAcousticSessionId();
  const encoder = new Fountain.FountainEncoder(packed.envelope, { blockSize: 24, sessionId: sid });
  const arqSender = new Fountain.DuplexArqSender(encoder, packed.meta.crc32, { retryCooldownFrames: 1 });
  const decoder = new Fountain.FountainDecoder();

  let droppedOnce = false;
  for (let round = 0; round < 30 && !arqSender.delivered; round++) {
    // Burst of 2 droplets
    for (let b = 0; b < 2 && !decoder.isComplete(); b++) {
      const d = arqSender.nextDroplet();
      if (!droppedOnce && d.isSystematic && d.seq === 1) {
        droppedOnce = true;
        continue; // Simulate packet lost in room noise
      }
      const rawBlk = new Uint8Array(encoder.blockSize);
      for (let i = 0; i < d.indices.length; i++) {
        const blk = encoder.blocks[d.indices[i]];
        for (let j = 0; j < rawBlk.length; j++) rawBlk[j] ^= blk[j];
      }
      const frame = AcousticModem.encodeAcousticDropletFrame({
        sessionId: sid,
        seq: d.seq,
        K: d.K,
        totalBytes: d.totalBytes,
        payload: rawBlk
      });
      const rx = txOverRoom(frame, demodB, 300 + round * 10 + b);
      assert.equal(rx.length, 1);
      decoder.addPacket({
        sessionId: rx[0].sessionId,
        seq: rx[0].seq,
        K: rx[0].K,
        totalBytes: rx[0].totalBytes,
        blockSize: rx[0].blockSize,
        payload: rx[0].payload,
        indices: Fountain.getDropletIndices(rx[0].sessionId, rx[0].seq, rx[0].K)
      });
    }

    if (decoder.isComplete()) {
      const restored = await Fountain.unpackEnvelope(decoder.assembledEnvelope, { aesKey: sessB.aesKey });
      assert.equal(restored.encrypted, true);
      assert.equal(restored.verified, true);
      assert.equal(Fountain.utf8Decode(restored.data), secretText);

      const ackDone = AcousticModem.encodeAcousticControlFrame({
        ctrlType: 'ACK',
        sessionId: sid,
        isDone: true,
        solvedCount: encoder.K,
        K: encoder.K,
        dataCrc32Hex: restored.outerCrc32
      });
      const rxAckD = txOverRoom(ackDone, demodA, 900);
      assert.equal(rxAckD.length, 1);
      assert.equal(rxAckD[0].isDone, true);
      const evt = arqSender.handleAck(Fountain.buildAckPacket(sid, 'D', encoder.K, encoder.K, { dataCrc32: rxAckD[0].dataCrc32Hex }));
      assert.equal(evt.event, 'delivered');

      const finFrame = AcousticModem.encodeAcousticControlFrame({ ctrlType: 'FIN', sessionId: sid });
      const rxFin = txOverRoom(finFrame, demodB, 901);
      assert.equal(rxFin.length, 1);
      assert.equal(rxFin[0].ctrlType, 'FIN');
    } else {
      const missing = decoder.getConfirmedMissingIndices(6);
      const ackProg = AcousticModem.encodeAcousticControlFrame({
        ctrlType: 'ACK',
        sessionId: sid,
        isDone: false,
        solvedCount: decoder.solved.size,
        K: encoder.K,
        missing
      });
      const rxAckP = txOverRoom(ackProg, demodA, 700 + round);
      assert.equal(rxAckP.length, 1);
      assert.equal(rxAckP[0].ctrlType, 'ACK');
      assert.equal(rxAckP[0].isDone, false);
      arqSender.handleAck(Fountain.buildAckPacket(sid, 'P', rxAckP[0].solvedCount, rxAckP[0].K, { missing: rxAckP[0].missing }));
    }
  }

  assert.equal(arqSender.delivered, true);
  assert.ok(arqSender.selectiveRetryCount >= 1, 'Expected selective retransmission of dropped block #2');
});

test('AcousticModem preserves requestAck (EOB) flag on droplets and rescues corrupted 54B PING+KEY control frame', async () => {
  const sampleRate = 48000;
  const payload = new Uint8Array(24);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 11 + 5) & 0xff;

  // 1. Verify EOB (requestAck) flag round-trips cleanly over PCM without altering blockSize
  const dNoAck = AcousticModem.encodeAcousticDropletFrame({ sessionId: 'ac1234', seq: 0, K: 2, totalBytes: 48, requestAck: false, payload });
  const dWithAck = AcousticModem.encodeAcousticDropletFrame({ sessionId: 'ac1234', seq: 1, K: 2, totalBytes: 48, requestAck: true, payload });
  const mod0 = AcousticModem.modulateFrameToPcm(dNoAck, { sampleRate, band: 'audible', symbolMs: 24, gain: 0.55 });
  const mod1 = AcousticModem.modulateFrameToPcm(dWithAck, { sampleRate, band: 'audible', symbolMs: 24, gain: 0.55 });
  const combined = new Float32Array(mod0.pcm.length + mod1.pcm.length);
  combined.set(mod0.pcm, 0);
  combined.set(mod1.pcm, mod0.pcm.length);

  const demod = new AcousticModem.AcousticDemodulator({ sampleRate, band: 'audible', symbolMs: 24 });
  const rx = demod.pushSamples(combined);
  assert.equal(rx.length, 2);
  assert.equal(rx[0].blockSize, 24);
  assert.equal(rx[0].requestAck, false);
  assert.equal(rx[1].blockSize, 24);
  assert.equal(rx[1].requestAck, true);

  // 2. Corrupt 1 symbol inside a 54-byte PING+33B-P256-key control frame and confirm soft-decision rescue recovers it!
  const key = await Fountain.generateEcdhKeyPair();
  const pingFrame = AcousticModem.encodeAcousticControlFrame({
    ctrlType: 'PING',
    peerId: 'host99',
    seenPeerId: '',
    isSenderRole: true,
    pubKeyB64u: key.publicKeyB64u
  });
  const modPing = AcousticModem.modulateFrameToPcm(pingFrame, { sampleRate, band: 'audible', symbolMs: 32, gain: 0.55 });
  const corrupted = new Float32Array(modPing.pcm);
  const targetNibbleIdx = 40;
  const origNibble = (targetNibbleIdx % 2 === 0)
    ? ((pingFrame[targetNibbleIdx >> 1] >>> 4) & 0x0f)
    : (pingFrame[targetNibbleIdx >> 1] & 0x0f);
  const wrongNibble = (origNibble + 5) & 0x0f;
  const wrongFreq = AcousticModem.BANDS.audible.dataBaseHz + wrongNibble * AcousticModem.BANDS.audible.dataStepHz;
  const corruptOff = Math.round(sampleRate * 0.04) + (6 + targetNibbleIdx) * modPing.symbolSamples;
  for (let i = 0; i < modPing.symbolSamples && corruptOff + i < corrupted.length; i++) {
    // Inject a guaranteed wrong-frequency tone stronger than the original symbol
    corrupted[corruptOff + i] += Math.sin((2 * Math.PI * wrongFreq * i) / sampleRate) * 0.65;
  }
  const demodCtrl = new AcousticModem.AcousticDemodulator({ sampleRate, band: 'audible', symbolMs: 32 });
  const rescuedPing = demodCtrl.pushSamples(corrupted);
  assert.equal(rescuedPing.length, 1);
  assert.equal(rescuedPing[0].ctrlType, 'PING');
  assert.equal(rescuedPing[0].pubKeyB64u, key.publicKeyB64u);
  assert.ok(demodCtrl.getStats().rescuedFrames >= 1);
});
