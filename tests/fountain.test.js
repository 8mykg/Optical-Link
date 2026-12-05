const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Fountain = require('../FountainTransport.js');

test('packEnvelope compresses repetitive text with gzip and unpacks losslessly', async () => {
  const originalText = 'Optical Link Fountain Code Test — 日本語データ圧縮検証!\n'.repeat(40);
  const rawBytes = Fountain.utf8Encode(originalText);

  const packed = await Fountain.packEnvelope(rawBytes, {
    name: 'sample.txt',
    mime: 'text/plain;charset=utf-8'
  });

  assert.equal(packed.compressed, true);
  assert.ok(packed.wireSize < packed.originalSize, 'Compressed wire size should be smaller than original');

  const unpacked = await Fountain.unpackEnvelope(packed.envelope);
  assert.equal(unpacked.verified, true);
  assert.equal(unpacked.meta.name, 'sample.txt');
  assert.equal(unpacked.meta.mime, 'text/plain;charset=utf-8');
  assert.equal(Fountain.utf8Decode(unpacked.data), originalText);
});

test('packEnvelope skips gzip for incompressible random binary data (e.g., JPEG/MP3)', async () => {
  const randomBytes = new Uint8Array(crypto.randomBytes(1500));
  const packed = await Fountain.packEnvelope(randomBytes, {
    name: 'photo.jpg',
    mime: 'image/jpeg'
  });

  assert.equal(packed.compressed, false);

  const unpacked = await Fountain.unpackEnvelope(packed.envelope);
  assert.equal(unpacked.verified, true);
  assert.equal(unpacked.meta.name, 'photo.jpg');
  assert.equal(unpacked.meta.mime, 'image/jpeg');
  assert.deepEqual(unpacked.data, randomBytes);
});

test('FountainEncoder/Decoder recovers binary file with 0% overhead when lossless (systematic pass)', async () => {
  const binary = new Uint8Array(crypto.randomBytes(1234));
  const packed = await Fountain.packEnvelope(binary, { name: 'clip.wav', mime: 'audio/wav' });
  const encoder = new Fountain.FountainEncoder(packed.envelope, { blockSize: 120, sessionId: 'sys01' });
  const decoder = new Fountain.FountainDecoder();

  for (let i = 0; i < encoder.K; i++) {
    const droplet = encoder.nextDroplet();
    const res = decoder.addPacket(droplet.packet);
    assert.equal(res.accepted, true);
  }

  assert.equal(decoder.isComplete(), true);
  assert.equal(decoder.receivedDroplets, encoder.K);

  const restored = await Fountain.unpackEnvelope(decoder.assembledEnvelope);
  assert.deepEqual(restored.data, binary);
});

test('FountainDecoder recovers binary file even when entire systematic pass is lost (coded droplets only)', async () => {
  const binary = new Uint8Array(crypto.randomBytes(3600));
  const packed = await Fountain.packEnvelope(binary, { name: 'image.png', mime: 'image/png' });
  const encoder = new Fountain.FountainEncoder(packed.envelope, { blockSize: 120, sessionId: 'drop01' });
  const decoder = new Fountain.FountainDecoder();

  // Skip the entire first K systematic frames!
  for (let i = 0; i < encoder.K; i++) {
    encoder.nextDroplet();
  }

  let sent = 0;
  const maxAttempts = encoder.K * 3;
  while (!decoder.isComplete() && sent < maxAttempts) {
    const droplet = encoder.nextDroplet();
    // Simulate additional 35% random frame drops on coded droplets
    if (sent % 3 !== 0) {
      decoder.addPacket(droplet.packet);
    }
    sent += 1;
  }

  assert.equal(decoder.isComplete(), true, `Expected full recovery, got ${decoder.solved.size}/${encoder.K}`);
  // Overhead should stay modest thanks to Peeling + GF(2) rescue
  assert.ok(decoder.receivedDroplets <= Math.ceil(encoder.K * 1.45), `Too much overhead: ${decoder.receivedDroplets} for K=${encoder.K}`);

  const restored = await Fountain.unpackEnvelope(decoder.assembledEnvelope);
  assert.equal(restored.meta.name, 'image.png');
  assert.deepEqual(restored.data, binary);
});

test('FountainDecoder recovers medium ~10KB binary payload under 40% packet loss and out-of-order arrival', async () => {
  const binary = new Uint8Array(crypto.randomBytes(9600));
  const packed = await Fountain.packEnvelope(binary, { name: 'archive.bin', mime: 'application/octet-stream' });
  const encoder = new Fountain.FountainEncoder(packed.envelope, { blockSize: 120, sessionId: 'med96' });
  const decoder = new Fountain.FountainDecoder();

  // Generate 2.2x droplets, keep ~60%, and shuffle arrival order
  const pool = [];
  for (let i = 0; i < Math.ceil(encoder.K * 2.2); i++) {
    const d = encoder.nextDroplet();
    if (i % 5 !== 1 && i % 5 !== 3) {
      pool.push(d.packet);
    }
  }
  // Reverse order to simulate completely out-of-order reception
  pool.reverse();

  for (const pkt of pool) {
    decoder.addPacket(pkt);
    if (decoder.isComplete()) break;
  }

  assert.equal(decoder.isComplete(), true);
  const restored = await Fountain.unpackEnvelope(decoder.assembledEnvelope);
  assert.deepEqual(restored.data, binary);
});

test('FountainDecoder handles K=1 tiny payload cleanly', async () => {
  const tiny = Fountain.utf8Encode('Hi');
  const packed = await Fountain.packEnvelope(tiny, { name: 'tiny.txt', mime: 'text/plain' });
  const encoder = new Fountain.FountainEncoder(packed.envelope, { blockSize: 120, sessionId: 'k1test' });
  assert.equal(encoder.K, 1);

  const decoder = new Fountain.FountainDecoder();
  const res = decoder.addPacket(encoder.nextDroplet().packet);
  assert.equal(res.isComplete, true);

  const restored = await Fountain.unpackEnvelope(res.envelope);
  assert.equal(Fountain.utf8Decode(restored.data), 'Hi');
});

test('parseDropletPacket rejects corrupted payload, bad checksum, and duplicate packets are ignored', async () => {
  const data = Fountain.utf8Encode('integrity check payload');
  const packed = await Fountain.packEnvelope(data, { name: 'chk.txt', mime: 'text/plain' });
  const encoder = new Fountain.FountainEncoder(packed.envelope, { blockSize: 64, sessionId: 'chk01' });
  const droplet = encoder.nextDroplet();

  // Flip a character in the Base64 payload
  const parts = droplet.packet.split('|');
  const flipped = parts[6][0] === 'A' ? 'B' + parts[6].slice(1) : 'A' + parts[6].slice(1);
  parts[6] = flipped;
  assert.equal(Fountain.parseDropletPacket(parts.join('|')), null);

  // Bad checksum
  assert.equal(Fountain.parseDropletPacket(droplet.packet.slice(0, -8) + 'deadbeef'), null);

  // Duplicate handling on decoder
  const decoder = new Fountain.FountainDecoder();
  const first = decoder.addPacket(droplet.packet);
  assert.equal(first.accepted, true);
  const second = decoder.addPacket(droplet.packet);
  assert.equal(second.accepted, false);
  assert.equal(second.reason, 'duplicate');
});

test('FountainDecoder auto-switches to a new session if previous session was incomplete', async () => {
  const d1 = await Fountain.packEnvelope(new Uint8Array(crypto.randomBytes(500)), { name: 'a.bin', mime: 'application/octet-stream' });
  const d2 = await Fountain.packEnvelope(Fountain.utf8Encode('Session B payload'), { name: 'b.txt', mime: 'text/plain' });

  const enc1 = new Fountain.FountainEncoder(d1.envelope, { blockSize: 64, sessionId: 'sessA' });
  const enc2 = new Fountain.FountainEncoder(d2.envelope, { blockSize: 120, sessionId: 'sessB' });
  const decoder = new Fountain.FountainDecoder();

  // Feed 1 droplet of incomplete session A
  decoder.addPacket(enc1.nextDroplet().packet);
  assert.equal(decoder.sessionId, 'sessA');
  assert.equal(decoder.isComplete(), false);

  // Now feed session B — decoder should smoothly switch and complete session B
  while (!decoder.isComplete()) {
    decoder.addPacket(enc2.nextDroplet().packet);
  }
  assert.equal(decoder.sessionId, 'sessB');
  const restored = await Fountain.unpackEnvelope(decoder.assembledEnvelope);
  assert.equal(restored.meta.name, 'b.txt');
  assert.equal(Fountain.utf8Decode(restored.data), 'Session B payload');
});

test('Duplex control packets (FT1PING / FT1ACK / FT1FIN) round-trip cleanly and stay compact', () => {
  const ping = Fountain.buildPingPacket('peer01');
  assert.ok(ping.length <= 36);
  assert.deepEqual(Fountain.parsePingPacket(ping), { type: 'PING', peerId: 'peer01', seenPeerId: null });
  assert.equal(Fountain.parsePingPacket(ping.slice(0, -1) + (ping.endsWith('0') ? '1' : '0')), null);

  // Mutual visibility beacon: peer02 confirms it can see peer01
  const mutualPing = Fountain.buildPingPacket('peer02', 'peer01');
  assert.ok(mutualPing.length <= 42);
  assert.deepEqual(Fountain.parsePingPacket(mutualPing), { type: 'PING', peerId: 'peer02', seenPeerId: 'peer01' });

  const ackProg = Fountain.buildAckPacket('sid99', 'P', 7, 12, { missing: [2, 5, 11] });
  assert.ok(ackProg.length <= 64, `Expected compact ACK QR, got ${ackProg.length} chars`);
  assert.deepEqual(Fountain.parseAckPacket(ackProg), {
    type: 'ACK',
    status: 'P',
    sessionId: 'sid99',
    solved: 7,
    K: 12,
    missing: [2, 5, 11],
    dataCrc32: null
  });

  const ackDone = Fountain.buildAckPacket('sid99', 'D', 12, 12, { dataCrc32: 'e5798f79' });
  assert.deepEqual(Fountain.parseAckPacket(ackDone), {
    type: 'ACK',
    status: 'D',
    sessionId: 'sid99',
    solved: 12,
    K: 12,
    missing: [],
    dataCrc32: 'e5798f79'
  });

  const fin = Fountain.buildFinPacket('sid99');
  assert.deepEqual(Fountain.parseFinPacket(fin), { type: 'FIN', sessionId: 'sid99' });
  assert.equal(Fountain.parseFinPacket(fin.replace('sid99', 'other')), null);

  const bye = Fountain.buildByePacket('peer01');
  assert.ok(bye.length <= 32);
  assert.deepEqual(Fountain.parseByePacket(bye), { type: 'BYE', peerId: 'peer01' });
  assert.equal(Fountain.parseByePacket(bye.replace('peer01', 'peer99')), null);

  const byeAck = Fountain.buildByeAckPacket('peer02', 'peer01');
  assert.ok(byeAck.length <= 40);
  assert.deepEqual(Fountain.parseByeAckPacket(byeAck), { type: 'BYEACK', peerId: 'peer02', targetPeerId: 'peer01' });
  assert.equal(Fountain.parseByeAckPacket(byeAck.slice(0, -1) + (byeAck.endsWith('0') ? '1' : '0')), null);
});

test('DuplexArqSender performs selective repeat under packet loss & stale ACKs and confirms CRC32 delivery', async () => {
  const binary = new Uint8Array(crypto.randomBytes(2400));
  const packed = await Fountain.packEnvelope(binary, { name: 'audio.mp3', mime: 'audio/mpeg' });
  const encoder = new Fountain.FountainEncoder(packed.envelope, { blockSize: 120, sessionId: 'arq01' });
  const arqSender = new Fountain.DuplexArqSender(encoder, packed.meta.crc32);
  const decoder = new Fountain.FountainDecoder();

  // Drop specific blocks [2, 5, 11, 14] on first encounter
  const dropOnce = new Set([2, 5, 11, 14]);
  let latestAck = null;
  let steps = 0;

  while (!arqSender.delivered && steps < encoder.K * 3) {
    steps += 1;
    const droplet = arqSender.nextDroplet();
    assert.ok(droplet !== null);

    // Simulate dropping specific blocks the first time they are sent
    if (droplet.isSystematic && dropOnce.has(droplet.seq)) {
      dropOnce.delete(droplet.seq);
    } else {
      decoder.addPacket(droplet.packet);
    }

    // Receiver generates updated ACK (or sometimes lags by reusing stale ACK)
    if (decoder.isComplete()) {
      const restored = await Fountain.unpackEnvelope(decoder.assembledEnvelope);
      latestAck = Fountain.buildAckPacket(decoder.sessionId, 'D', decoder.K, decoder.K, {
        dataCrc32: restored.meta.crc32
      });
    } else if (steps % 2 === 0 || !latestAck) {
      latestAck = decoder.buildProgressAckPacket(10);
    }

    // Feed ACK back to Sender (including stale ACKs on odd steps)
    if (latestAck) {
      arqSender.handleAck(latestAck);
    }
  }

  assert.equal(arqSender.delivered, true);
  assert.equal(arqSender.deliveredCrc32, packed.meta.crc32);
  assert.ok(arqSender.selectiveRetryCount >= 4, 'Should have selectively retransmitted dropped blocks');
  assert.equal(arqSender.nextDroplet(), null, 'Sender should stop emitting droplets once delivered');

  const restored = await Fountain.unpackEnvelope(decoder.assembledEnvelope);
  assert.deepEqual(restored.data, binary);
});

test('DuplexArqSender rejects DONE ACK with mismatched CRC32 and falls back to LT droplets when ACK stops', async () => {
  const binary = new Uint8Array(crypto.randomBytes(1200));
  const packed = await Fountain.packEnvelope(binary, { name: 'safe.bin', mime: 'application/octet-stream' });
  const encoder = new Fountain.FountainEncoder(packed.envelope, { blockSize: 120, sessionId: 'crc01' });
  const arqSender = new Fountain.DuplexArqSender(encoder, packed.meta.crc32);
  const decoder = new Fountain.FountainDecoder();

  // Bad CRC32 DONE ACK must be rejected
  const badDone = Fountain.buildAckPacket('crc01', 'D', encoder.K, encoder.K, { dataCrc32: '00000000' });
  const badRes = arqSender.handleAck(badDone);
  assert.equal(badRes.event, 'crc_mismatch');
  assert.equal(arqSender.delivered, false);

  // Even with ZERO ACKs coming back and 30% drops, sender still falls back to LT coded droplets and receiver finishes!
  let i = 0;
  while (!decoder.isComplete() && i < encoder.K * 3) {
    const droplet = arqSender.nextDroplet();
    if (i % 3 !== 1) {
      decoder.addPacket(droplet.packet);
    }
    i += 1;
  }
  assert.equal(decoder.isComplete(), true);
  const restored = await Fountain.unpackEnvelope(decoder.assembledEnvelope);
  assert.deepEqual(restored.data, binary);
});

test('OpticalRateController ramps up in slow start, backs off on drop, and handles ACK stalls', () => {
  const rc = new Fountain.OpticalRateController({
    initialFps: 5,
    minFps: 2,
    maxFps: 18,
    ssthresh: 9,
    minWindowFrames: 3,
    stallTimeoutMs: 1500
  });

  // High capture ratio (3/3 = 100%) -> slow start (+2 FPS: 5 -> 7 -> 9)
  let t = 1000;
  for (let i = 0; i < 3; i++) rc.onFrameSent(t);
  let res = rc.onAck(3, t + 400);
  assert.equal(res.changed, true);
  assert.equal(res.currentFps, 7);
  assert.equal(res.phase, 'slow_start');

  t += 500;
  for (let i = 0; i < 3; i++) rc.onFrameSent(t);
  res = rc.onAck(6, t + 400);
  assert.equal(res.currentFps, 9);

  // At ssthresh (9), additive increase (+1 FPS: 9 -> 10)
  t += 500;
  for (let i = 0; i < 3; i++) rc.onFrameSent(t);
  res = rc.onAck(9, t + 400);
  assert.equal(res.currentFps, 10);
  assert.equal(res.phase, 'additive_inc');

  // Heavy packet loss (1/4 = 25% < 55%) -> multiplicative decrease (10 * 0.7 = 7)
  t += 500;
  for (let i = 0; i < 4; i++) rc.onFrameSent(t);
  res = rc.onAck(10, t + 400);
  assert.equal(res.changed, true);
  assert.equal(res.currentFps, 7);
  assert.equal(res.phase, 'backoff');

  // ACK stall (> 1500ms without ACK while sending) -> stall backoff (7 * 0.7 = 4)
  for (let i = 0; i < 3; i++) rc.onFrameSent(t + 1000);
  res = rc.onTick(t + 2200);
  assert.equal(res.changed, true);
  assert.equal(res.currentFps, 4);
  assert.equal(res.phase, 'stall_backoff');
  assert.ok(rc.getIntervalMs() >= 200 && rc.getIntervalMs() <= 300);
});

test('OpticalRateController ignores repeated scans of unchanged ACK QR during optical RTT', () => {
  const rc = new Fountain.OpticalRateController({
    initialFps: 8,
    minFps: 2,
    maxFps: 18,
    ssthresh: 12,
    minWindowFrames: 3,
    duplicateAckGraceMs: 1100
  });

  // Advance normally to 10 FPS
  let t = 1000;
  for (let i = 0; i < 3; i++) rc.onFrameSent(t);
  let res = rc.onAck(3, t + 300);
  assert.equal(res.currentFps, 10);

  // Send 4 new frames while camera repeatedly reads the SAME unchanged ACK (solved=3) within RTT (< 1100ms)
  for (let i = 0; i < 4; i++) rc.onFrameSent(t + 400 + i * 80);
  for (let scan = 0; scan < 6; scan++) {
    res = rc.onAck(3, t + 450 + scan * 70);
    assert.equal(res.changed, false);
    assert.equal(res.duplicateAck, true);
    assert.equal(res.currentFps, 10, 'Duplicate ACK scans during RTT must not cause false backoff');
  }

  // Once fresh ACK arrives (solved=7, delta=4 for 4 frames = 100%), FPS ramps up to 12
  res = rc.onAck(7, t + 950);
  assert.equal(res.changed, true);
  assert.equal(res.currentFps, 12);
});

test('DuplexArqSender respects RTT retry cooldown so stale ACKs do not halt systematic streaming', async () => {
  const binary = new Uint8Array(crypto.randomBytes(2400));
  const packed = await Fountain.packEnvelope(binary, { name: 'pipe.bin', mime: 'application/octet-stream' });
  const encoder = new Fountain.FountainEncoder(packed.envelope, { blockSize: 120, sessionId: 'pipe1' });
  const arqSender = new Fountain.DuplexArqSender(encoder, packed.meta.crc32, { retryCooldownFrames: 4 });

  // Stream first 6 systematic blocks (0..5)
  for (let i = 0; i < 6; i++) {
    const d = arqSender.nextDroplet();
    assert.equal(d.isSelectiveRetry, false);
  }

  // Peer reports block #2 missing, and keeps displaying that stale ACK for several ticks
  const staleAck = Fountain.buildAckPacket('pipe1', 'P', 5, encoder.K, { missing: [2] });
  arqSender.handleAck(staleAck);

  // First tick retransmits block #2
  const retry1 = arqSender.nextDroplet();
  assert.equal(retry1.isSelectiveRetry, true);
  assert.equal(retry1.seq, 2);

  // Next 3 ticks while stale ACK persists must continue streaming fresh systematic blocks (6, 7, 8), NOT spam block #2
  for (let expectedSeq = 6; expectedSeq <= 8; expectedSeq++) {
    arqSender.handleAck(staleAck);
    const d = arqSender.nextDroplet();
    assert.equal(d.isSelectiveRetry, false);
    assert.equal(d.seq, expectedSeq);
  }

  // After cooldown (4 frames elapsed), if still missing, block #2 becomes eligible again
  const retry2 = arqSender.nextDroplet();
  assert.equal(retry2.isSelectiveRetry, true);
  assert.equal(retry2.seq, 2);
});

test('parseDropletPacket and FountainDecoder support large files with K > 10000 (e.g. 3.6MB FLAC at 64B blocks)', () => {
  const K = 59069;
  const blockSize = 64;
  const totalBytes = K * blockSize - 17;
  const payload = new Uint8Array(blockSize);
  payload.fill(0x5a);
  const b64 = Fountain.bytesToBase64Url(payload);

  const makePacket = (seq) => {
    const body = `FT1|flac01|${seq}|${K}|${totalBytes}|${blockSize}|${b64}`;
    const crc = Fountain.crc32Hex(Fountain.utf8Encode(body));
    return `${body}|${crc}`;
  };

  const p0 = Fountain.parseDropletPacket(makePacket(0));
  assert.ok(p0 !== null, 'K=59069 packet must be accepted (previously rejected at K>10000)');
  assert.equal(p0.K, K);

  const decoder = new Fountain.FountainDecoder();
  const r0 = decoder.addPacket(p0);
  assert.equal(r0.accepted, true);
  assert.equal(r0.stats.solvedCount, 1);
  assert.equal(r0.stats.highestSolved, 1);
  assert.equal(r0.stats.firstUnsolved, 2);

  // Out-of-order packet near the end
  const rLast = decoder.addPacket(makePacket(K - 1));
  assert.equal(rLast.accepted, true);
  assert.equal(rLast.stats.solvedCount, 2);
  assert.equal(rLast.stats.highestSolved, K);
  assert.deepEqual(decoder.getMissingIndices(4), [1, 2, 3, 4]);
});

test('Optical ECDH P-256 key exchange via FT1PING derives identical safety code and encrypts/decrypts AES-256-GCM', async () => {
  assert.equal(Fountain.isCryptoSupported(), true);

  const keyA = await Fountain.generateEcdhKeyPair();
  const keyB = await Fountain.generateEcdhKeyPair();
  const keyEve = await Fountain.generateEcdhKeyPair();

  // Exchange public keys inside compact 5-part FT1PING beacons
  const pingA = Fountain.buildPingPacket('peerA', null, keyA.publicKeyB64u);
  const pingB = Fountain.buildPingPacket('peerB', 'peerA', keyB.publicKeyB64u);
  assert.ok(pingA.length <= 125, `Expected compact E2EE PING QR, got ${pingA.length} chars`);
  assert.ok(pingB.length <= 125);

  const parsedA = Fountain.parsePingPacket(pingA);
  const parsedB = Fountain.parsePingPacket(pingB);
  assert.equal(parsedA.peerId, 'peerA');
  assert.equal(parsedA.publicKey, keyA.publicKeyB64u);
  assert.equal(parsedB.seenPeerId, 'peerA');
  assert.equal(parsedB.publicKey, keyB.publicKeyB64u);

  // Both sides derive identical session key & 8-hex safety verification code
  const sessA = await Fountain.deriveEcdhSessionKey(keyA, parsedB.publicKey);
  const sessB = await Fountain.deriveEcdhSessionKey(keyB, parsedA.publicKey);
  const sessEve = await Fountain.deriveEcdhSessionKey(keyEve, parsedA.publicKey);

  assert.match(sessA.safetyCode, /^[0-9A-F]{4}-[0-9A-F]{4}$/);
  assert.equal(sessA.safetyCode, sessB.safetyCode);
  assert.notEqual(sessA.safetyCode, sessEve.safetyCode);

  // Encrypt payload with secret filename and secret content
  const secretBytes = Fountain.utf8Encode('Top-secret optical transfer payload 1234567890!');
  const packed = await Fountain.packEnvelope(secretBytes, {
    name: 'top-secret-blueprint.txt',
    mime: 'text/plain;charset=utf-8',
    encryption: { mode: 'ecdh', aesKey: sessA.aesKey, safetyCode: sessA.safetyCode }
  });

  assert.equal(packed.encrypted, true);
  assert.equal(packed.encryptionMode, 'ecdh');

  // Wire envelope must NOT leak inner filename or plaintext
  const wireAscii = Buffer.from(packed.envelope).toString('utf8');
  assert.equal(wireAscii.includes('top-secret-blueprint.txt'), false);
  assert.equal(wireAscii.includes('Top-secret optical'), false);

  // Missing key fails with ECDH_KEY_REQUIRED
  await assert.rejects(
    () => Fountain.unpackEnvelope(packed.envelope),
    (err) => err && err.code === 'ECDH_KEY_REQUIRED'
  );

  // Wrong peer key (Eve) fails with DECRYPT_FAILED
  await assert.rejects(
    () => Fountain.unpackEnvelope(packed.envelope, { aesKey: sessEve.aesKey }),
    (err) => err && err.code === 'DECRYPT_FAILED'
  );

  // Intended peer B decrypts losslessly and outerCrc32 matches packed.meta.crc32 for Duplex ARQ ACK
  const restored = await Fountain.unpackEnvelope(packed.envelope, { aesKey: sessB.aesKey });
  assert.equal(restored.verified, true);
  assert.equal(restored.encrypted, true);
  assert.equal(restored.encryptionMode, 'ecdh');
  assert.equal(restored.safetyCode, sessA.safetyCode);
  assert.equal(restored.outerCrc32, packed.meta.crc32);
  assert.equal(restored.meta.name, 'top-secret-blueprint.txt');
  assert.deepEqual(restored.data, secretBytes);
});

test('One-way Passphrase E2EE (PBKDF2-SHA256 + AES-256-GCM) hides metadata and rejects wrong passphrases or tampering', async () => {
  const payload = new Uint8Array(crypto.randomBytes(512));
  const packed = await Fountain.packEnvelope(payload, {
    name: 'private-photo.webp',
    mime: 'image/webp',
    encryption: { mode: 'passphrase', passphrase: 'optical-secret-pass', iterations: 20000 }
  });

  assert.equal(packed.encrypted, true);
  assert.equal(packed.encryptionMode, 'passphrase');
  assert.equal(Buffer.from(packed.envelope).toString('utf8').includes('private-photo.webp'), false);

  // Missing passphrase throws PASSPHRASE_REQUIRED so UI can prompt post-transfer unlock
  await assert.rejects(
    () => Fountain.unpackEnvelope(packed.envelope),
    (err) => err && err.code === 'PASSPHRASE_REQUIRED'
  );

  // Wrong passphrase throws DECRYPT_FAILED
  await assert.rejects(
    () => Fountain.unpackEnvelope(packed.envelope, { passphrase: 'wrong-password' }),
    (err) => err && err.code === 'DECRYPT_FAILED'
  );

  // Flipping a single bit in ciphertext fails integrity/auth verification
  const tampered = packed.envelope.slice();
  tampered[tampered.length - 1] ^= 0x01;
  await assert.rejects(
    () => Fountain.unpackEnvelope(tampered, { passphrase: 'optical-secret-pass' }),
    (err) => err && err.code === 'DECRYPT_FAILED'
  );

  // Correct passphrase restores full binary + hidden filename/MIME losslessly
  const restored = await Fountain.unpackEnvelope(packed.envelope, { passphrase: 'optical-secret-pass' });
  assert.equal(restored.verified, true);
  assert.equal(restored.encrypted, true);
  assert.equal(restored.encryptionMode, 'passphrase');
  assert.equal(restored.meta.name, 'private-photo.webp');
  assert.equal(restored.meta.mime, 'image/webp');
  assert.deepEqual(restored.data, payload);
});

test('FountainDecoder.buildProgressAckPacket and DuplexArqSender never flag unsent future blocks as missing', async () => {
  const binary = new Uint8Array(crypto.randomBytes(2400));
  const packed = await Fountain.packEnvelope(binary, { name: 'gap.bin', mime: 'application/octet-stream' });
  const encoder = new Fountain.FountainEncoder(packed.envelope, { blockSize: 120, sessionId: 'gap01' });
  const arqSender = new Fountain.DuplexArqSender(encoder, packed.meta.crc32);
  const decoder = new Fountain.FountainDecoder();

  // Send blocks 0, 1, (drop 2), 3, 4 (total K >= 20, blocks 5..K-1 are NOT sent yet)
  const d0 = arqSender.nextDroplet();
  const d1 = arqSender.nextDroplet();
  const d2 = arqSender.nextDroplet(); // dropped
  const d3 = arqSender.nextDroplet();
  const d4 = arqSender.nextDroplet();

  decoder.addPacket(d0.packet);
  decoder.addPacket(d1.packet);
  assert.deepEqual(decoder.getConfirmedMissingIndices(10), [], 'Lossless prefix must report zero missing blocks');

  decoder.addPacket(d3.packet);
  decoder.addPacket(d4.packet);

  // Only block #2 (dropped gap < highestSeqSeen=4) should appear — NEVER unsent blocks 5..19!
  assert.deepEqual(decoder.getConfirmedMissingIndices(10), [2]);
  const ackStr = decoder.buildProgressAckPacket(10);
  const parsedAck = Fountain.parseAckPacket(ackStr);
  assert.deepEqual(parsedAck.missing, [2]);

  // Even if an older peer sends unsent indices [2, 8, 9, 10], DuplexArqSender.getStats().peerMissing filters them out
  const legacyAck = Fountain.buildAckPacket('gap01', 'P', 4, encoder.K, { missing: [2, 8, 9, 10] });
  arqSender.handleAck(legacyAck);
  assert.deepEqual(arqSender.getStats().peerMissing, [2]);
  void d2;
});
