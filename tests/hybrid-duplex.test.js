const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const Fountain = require('../FountainTransport.js');
const AcousticModem = require('../AcousticModem.js');

/**
 * Deterministic PRNG for reproducible noisy + reverberant room audio tests.
 */
function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * Simulate real room acoustic uplink channel (Receiver Speaker -> Sender Mic)
 * with attenuation, multipath room echo, and ambient noise.
 */
function transmitAcousticControlOverRoomPcm(ctrlObj, demod, options = {}) {
  const sampleRate = options.sampleRate || 48000;
  const band = options.band || 'audible';
  const symbolMs = options.symbolMs || 24;
  const guardTail = options.guardTail !== undefined ? options.guardTail : 0.25;
  const noiseAmp = options.noiseAmp !== undefined ? options.noiseAmp : 0.015;
  const rng = options.rng || makeRng(0x51a7c0de);

  const frameBytes = AcousticModem.encodeAcousticControlFrame(ctrlObj);
  const mod = AcousticModem.modulateFrameToPcm(frameBytes, {
    sampleRate,
    band,
    symbolMs,
    guardTail,
    gain: 0.72
  });

  const pad = Math.round(sampleRate * 0.05);
  const echoDelay = Math.round(sampleRate * 0.016);
  const chan = new Float32Array(pad + mod.pcm.length + pad);
  for (let i = 0; i < mod.pcm.length; i++) {
    const echo = i >= echoDelay ? mod.pcm[i - echoDelay] * 0.16 : 0;
    const noise = (rng() * 2 - 1) * noiseAmp;
    chan[pad + i] = mod.pcm[i] * 0.62 + echo + noise;
  }

  const decoded = demod.pushSamples(chan);
  return { frameBytes, decoded, durationSec: mod.durationSec };
}

test('Hybrid Duplex cross-medium ECDH P-256 (Optical FT1PING 65B <-> Acoustic PCM 33B) derives identical AES-256-GCM key', async () => {
  const senderPeer = 'optS01';
  const recvPeer = 'audR02';
  const senderKp = await Fountain.generateEcdhKeyPair();
  const recvKp = await Fountain.generateEcdhKeyPair();

  // 1. Sender displays Optical FT1PING QR carrying 65-byte uncompressed P-256 public key
  const optPingQr = Fountain.buildPingPacket(senderPeer, null, senderKp.publicKeyB64u);
  const parsedOptPing = Fountain.parsePingPacket(optPingQr);
  assert.ok(parsedOptPing);
  assert.equal(parsedOptPing.peerId, senderPeer);
  assert.equal(parsedOptPing.publicKey, senderKp.publicKeyB64u);

  // 2. Receiver scans QR, derives shared key, and replies with 33B compressed key over Acoustic 16-FSK PCM
  const recvSess = await Fountain.deriveEcdhSessionKey(recvKp, parsedOptPing.publicKey);
  const senderDemod = new AcousticModem.AcousticDemodulator({
    sampleRate: 48000,
    band: 'audible',
    symbolMs: 24
  });
  const pcmRes = transmitAcousticControlOverRoomPcm(
    {
      ctrlType: 'PING',
      peerId: recvPeer,
      seenPeerId: senderPeer,
      isSenderRole: false,
      hasPeerKey: true,
      pubKeyRaw: recvKp.publicKeyBytes
    },
    senderDemod
  );

  assert.equal(pcmRes.frameBytes.length, 54);
  const rxCtrl = pcmRes.decoded.find((f) => f.kind === 'control' && f.ctrlType === 'PING');
  assert.ok(rxCtrl, 'Sender mic must decode Receiver Acoustic PING frame');
  assert.equal(rxCtrl.peerId, recvPeer);
  assert.equal(rxCtrl.seenPeerId, senderPeer);
  assert.equal(rxCtrl.pubKeyB64u, recvKp.publicKeyB64u);

  // 3. Sender derives session key from decompressed 33B key -> must match Receiver bit-for-bit!
  const senderSess = await Fountain.deriveEcdhSessionKey(senderKp, rxCtrl.pubKeyB64u);
  assert.equal(senderSess.safetyCode, recvSess.safetyCode);

  const secret = Buffer.from('Cross-medium Optical QR + Acoustic 16-FSK E2EE 日本語テスト 2026', 'utf8');
  const packed = await Fountain.packEnvelope(new Uint8Array(secret), {
    name: 'hybrid_secret.txt',
    mime: 'text/plain;charset=utf-8',
    compress: false,
    encryption: { mode: 'ecdh', aesKey: senderSess.aesKey, safetyCode: senderSess.safetyCode }
  });
  const restored = await Fountain.unpackEnvelope(packed.envelope, { aesKey: recvSess.aesKey });
  assert.equal(restored.verified, true);
  assert.equal(restored.encrypted, true);
  assert.equal(restored.safetyCode, senderSess.safetyCode);
  assert.deepEqual(Buffer.from(restored.data), secret);
});

test('Hybrid Duplex full transfer (Optical FT1 QR Downlink + Acoustic 16-FSK PCM ACK Uplink + AIMD + E2EE) across audible & midhigh bands', async () => {
  for (const band of ['audible', 'midhigh']) {
    const rng = makeRng(band === 'audible' ? 0x11223344 : 0x55667788);
    const senderKp = await Fountain.generateEcdhKeyPair();
    const recvKp = await Fountain.generateEcdhKeyPair();
    const senderSess = await Fountain.deriveEcdhSessionKey(senderKp, recvKp.publicKeyB64u);
    const recvSess = await Fountain.deriveEcdhSessionKey(recvKp, senderKp.publicKeyB64u);

    const payload = Buffer.concat([
      Buffer.from(`Hybrid Duplex ARQ Binary Test [${band}]\n`, 'utf8'),
      crypto.randomBytes(2100)
    ]);

    const packed = await Fountain.packEnvelope(new Uint8Array(payload), {
      name: `hybrid_${band}.bin`,
      mime: 'application/octet-stream',
      compress: true,
      encryption: { mode: 'ecdh', aesKey: senderSess.aesKey, safetyCode: senderSess.safetyCode }
    });

    const sid = AcousticModem.createAcousticSessionId();
    const encoder = new Fountain.FountainEncoder(packed.envelope, {
      blockSize: 120,
      sessionId: sid
    });
    const arqSender = new Fountain.DuplexArqSender(encoder, packed.meta.crc32, {
      retryCooldownFrames: 4
    });
    const rateController = new Fountain.OpticalRateController({
      initialFps: 5,
      minFps: 2,
      maxFps: 18,
      ssthresh: 10,
      stallTimeoutMs: 5200,
      duplicateAckGraceMs: 3200,
      minWindowFrames: 3
    });
    const decoder = new Fountain.FountainDecoder();
    const senderDemod = new AcousticModem.AcousticDemodulator({
      sampleRate: 48000,
      band,
      symbolMs: 24
    });

    // Inject deterministic optical burst drops during first systematic pass
    const dropSeqs = new Set([2, 3, 9, 14]);
    let simNowMs = 1000;
    let audioAckCount = 0;
    let restoredResult = null;

    for (let step = 0; step < encoder.K * 6 + 20; step++) {
      const droplet = arqSender.nextDroplet();
      if (!droplet) break;
      simNowMs += rateController.getIntervalMs();
      rateController.onFrameSent(simNowMs);

      if (droplet.isSystematic && dropSeqs.has(droplet.seq)) {
        dropSeqs.delete(droplet.seq);
        continue; // Simulated optical camera drop
      }

      const rxRes = decoder.addPacket(droplet.packet);
      if (!rxRes) continue;

      if (decoder.isComplete()) {
        const restored = await Fountain.unpackEnvelope(decoder.assembledEnvelope, {
          aesKey: recvSess.aesKey
        });
        const ackCrc = restored.outerCrc32 || restored.meta.crc32;
        const donePcm = transmitAcousticControlOverRoomPcm(
          {
            ctrlType: 'ACK',
            sessionId: sid,
            solvedCount: encoder.K,
            K: encoder.K,
            isDone: true,
            dataCrc32Hex: ackCrc
          },
          senderDemod,
          { band, rng }
        );
        const doneCtrl = donePcm.decoded.find((f) => f.kind === 'control' && f.ctrlType === 'ACK' && f.isDone);
        assert.ok(doneCtrl, `[${band}] Sender mic must decode Acoustic ACK-D`);
        assert.equal(doneCtrl.sidHash, AcousticModem.hashSessionId16(sid));
        audioAckCount += 1;

        const evt = arqSender.handleAck({
          type: 'ACK',
          status: 'D',
          sessionId: sid,
          solved: doneCtrl.K,
          K: doneCtrl.K,
          missing: [],
          dataCrc32: doneCtrl.dataCrc32Hex
        });
        assert.equal(evt.event, 'delivered');

        const finQr = Fountain.buildFinPacket(sid);
        const parsedFin = Fountain.parseFinPacket(finQr);
        assert.equal(parsedFin.sessionId, sid);

        restoredResult = restored;
        break;
      }

      // Receiver emits periodic Acoustic ACK-P every 4 received optical droplets
      if (decoder.receivedDroplets % 4 === 0) {
        const missing = decoder.getConfirmedMissingIndices(8);
        const ackPcm = transmitAcousticControlOverRoomPcm(
          {
            ctrlType: 'ACK',
            sessionId: sid,
            solvedCount: decoder.solved.size,
            K: encoder.K,
            isDone: false,
            missing
          },
          senderDemod,
          { band, rng }
        );
        const ackCtrl = ackPcm.decoded.find((f) => f.kind === 'control' && f.ctrlType === 'ACK' && !f.isDone);
        assert.ok(ackCtrl, `[${band}] Sender mic must decode Acoustic ACK-P`);
        assert.equal(ackCtrl.sidHash, AcousticModem.hashSessionId16(sid));
        audioAckCount += 1;

        arqSender.handleAck({
          type: 'ACK',
          status: 'P',
          sessionId: sid,
          solved: ackCtrl.solvedCount,
          K: ackCtrl.K,
          missing: ackCtrl.missing,
          dataCrc32: null
        });
        rateController.onAck(arqSender.peerSolvedCount, simNowMs);
      }
    }

    assert.ok(restoredResult, `[${band}] Hybrid Duplex transfer did not complete`);
    assert.equal(restoredResult.verified, true);
    assert.equal(restoredResult.encrypted, true);
    assert.deepEqual(Buffer.from(restoredResult.data), payload);
    assert.ok(arqSender.selectiveRetryCount >= 2, `[${band}] Expected selective retries driven by Acoustic ACK-P`);
    assert.ok(audioAckCount >= 3, `[${band}] Expected multiple Acoustic PCM ACK frames`);
    assert.ok(rateController.adjustments >= 1, `[${band}] Expected AIMD FPS adjustments`);
  }
});

test('Hybrid Duplex graceful teardown works across Optical FT1BYE <-> Acoustic PCM BYEACK in both directions', () => {
  const senderDemod = new AcousticModem.AcousticDemodulator({
    sampleRate: 48000,
    band: 'audible',
    symbolMs: 24
  });

  // Direction 1: Sender Optical FT1BYE -> Receiver Acoustic PCM BYEACK
  const optBye = Fountain.buildByePacket('hybS11');
  const parsedOptBye = Fountain.parseByePacket(optBye);
  assert.equal(parsedOptBye.peerId, 'hybS11');

  const pcmByeAck = transmitAcousticControlOverRoomPcm(
    { ctrlType: 'BYEACK', peerId: 'hybR22' },
    senderDemod
  );
  const rxByeAck = pcmByeAck.decoded.find((f) => f.kind === 'control' && f.ctrlType === 'BYEACK');
  assert.ok(rxByeAck);
  assert.equal(rxByeAck.peerId, 'hybR22');

  // Direction 2: Receiver Acoustic PCM BYE -> Sender Optical FT1BYEACK
  const pcmBye = transmitAcousticControlOverRoomPcm(
    { ctrlType: 'BYE', peerId: 'hybR22' },
    senderDemod
  );
  const rxBye = pcmBye.decoded.find((f) => f.kind === 'control' && f.ctrlType === 'BYE');
  assert.ok(rxBye);
  assert.equal(rxBye.peerId, 'hybR22');

  const optByeAck = Fountain.buildByeAckPacket('hybS11', rxBye.peerId);
  const parsedOptByeAck = Fountain.parseByeAckPacket(optByeAck);
  assert.equal(parsedOptByeAck.peerId, 'hybS11');
  assert.equal(parsedOptByeAck.targetPeerId, 'hybR22');
});
