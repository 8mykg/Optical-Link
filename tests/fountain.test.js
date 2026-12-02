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
