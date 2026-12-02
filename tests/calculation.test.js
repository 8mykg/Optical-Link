const test = require('node:test');
const assert = require('node:assert/strict');
const Calculation = require('../Calculation.js');

test('preparePackets creates a canonical packet header with escaped payload', () => {
  Calculation.config.gridSize = 2;
  Calculation.config.protocol = 'qr';
  Calculation.resetReceiver();

  const packets = Calculation.preparePackets('Hello|World');

  assert.equal(packets.length, 1);
  assert.equal(packets[0].protocol, 'QR');
  assert.equal(packets[0].gridSize, '2x2');
  assert.equal(packets[0].headerText.startsWith('QR|2x2|1/1|'), true);
  assert.ok(!packets[0].headerText.includes('|Hello|World|'));
  assert.match(packets[0].headerText, /\|[0-9a-fA-F]{8}$/);
});

test('processReceivedPacket restores escaped payload text', () => {
  Calculation.resetReceiver();

  const packet = Calculation.preparePackets('Hello|World')[0];
  const result = Calculation.processReceivedPacket(packet.headerText);

  assert.equal(result.protocol, 'QR');
  assert.equal(result.currentIdx, 1);
  assert.equal(result.totalChunks, 1);
  assert.equal(result.payload, 'Hello|World');
  assert.equal(result.checksum, packet.checksum);
});

test('processReceivedPacket rejects invalid checksum payloads', () => {
  Calculation.resetReceiver();

  const result = Calculation.processReceivedPacket('QR|2x2|1/1|Hello%7CWorld|deadbeef');
  assert.equal(result, null);
});

test('processReceivedPacket ignores duplicate chunks from repeated reads', () => {
  Calculation.resetReceiver();

  const packet = Calculation.preparePackets('Hello World')[0];
  const first = Calculation.processReceivedPacket(packet.headerText);
  const second = Calculation.processReceivedPacket(packet.headerText);

  assert.equal(first.isNew, true);
  assert.equal(second.isNew, false);
  assert.equal(second.reason, 'duplicate');
});

test('getProgressSummary reports missing chunks for retry-oriented recovery', () => {
  Calculation.config.chunkSize = 2;
  Calculation.config.gridSize = 2;
  Calculation.config.protocol = 'qr';
  Calculation.resetReceiver();

  const packets = Calculation.preparePackets('ABCDEF');
  Calculation.processReceivedPacket(packets[0].headerText);
  Calculation.processReceivedPacket(packets[2].headerText);

  const summary = Calculation.getProgressSummary();

  assert.equal(summary.receivedCount, 2);
  assert.equal(summary.totalChunks, 3);
  assert.equal(summary.missingCount, 1);
  assert.deepEqual(summary.missingIndexes, [2]);
});

test('buildRetryQueue prioritizes missing chunks and duplicates are skipped', () => {
  Calculation.config.chunkSize = 2;
  Calculation.config.gridSize = 2;
  Calculation.config.protocol = 'qr';
  Calculation.resetReceiver();

  const packets = Calculation.preparePackets('ABCDEF');
  Calculation.processReceivedPacket(packets[0].headerText);
  Calculation.processReceivedPacket(packets[2].headerText);

  const retryQueue = Calculation.buildRetryQueue();

  assert.deepEqual(retryQueue, [2]);
});

test('getRetryStatus identifies the next retry target', () => {
  Calculation.config.chunkSize = 2;
  Calculation.config.gridSize = 2;
  Calculation.config.protocol = 'qr';
  Calculation.resetReceiver();

  const packets = Calculation.preparePackets('ABCDEF');
  Calculation.processReceivedPacket(packets[0].headerText);
  Calculation.processReceivedPacket(packets[2].headerText);

  const status = Calculation.getRetryStatus();

  assert.equal(status.isRetryRequired, true);
  assert.equal(status.nextRetryIndex, 2);
  assert.deepEqual(status.retryQueue, [2]);
});

test('scheduleRetry creates a timed retry window for missing chunks', () => {
  Calculation.resetReceiver();
  Calculation.receiverState.totalExpected = 3;
  Calculation.receiverState.chunks = { 1: 'A', 3: 'C' };

  const retryState = Calculation.scheduleRetry();

  assert.equal(retryState.enabled, true);
  assert.equal(retryState.retryQueue.length, 1);
  assert.equal(retryState.retryQueue[0], 2);
  assert.equal(retryState.timeoutMs > 0, true);
});

test('buildAckPacket and parseAckPacket support TCP-like session acknowledgement', () => {
  const sessionId = 'demo-session';
  const ack = Calculation.buildAckPacket(sessionId, 2);
  const parsed = Calculation.parseAckPacket(ack);

  assert.equal(parsed.type, 'ACK');
  assert.equal(parsed.sessionId, sessionId);
  assert.equal(parsed.chunkIdx, 2);
  assert.equal(parsed.status, 'ok');
});

test('session state exposes handshake and retry context together', () => {
  const sessionId = Calculation.createSession('session-ctx');
  Calculation.receiverState.totalExpected = 4;
  Calculation.receiverState.chunks = { 1: 'A', 3: 'C' };

  const session = Calculation.getSessionContext();

  assert.equal(session.sessionId, sessionId);
  assert.equal(session.isReady, false);
  assert.equal(session.retryQueue.length, 2);
  assert.deepEqual(session.retryQueue, [2, 4]);
  assert.equal(session.nextRetryIndex, 2);
});

test('preparePackets does not split UTF-16 surrogate pairs across chunks', () => {
  Calculation.config.chunkSize = 1;
  Calculation.config.gridSize = 1;
  Calculation.config.protocol = 'qr';
  Calculation.resetReceiver();

  const text = 'A🚀B🎉';
  const packets = Calculation.preparePackets(text);
  assert.equal(packets.length, 4);

  for (const packet of packets) {
    const res = Calculation.processReceivedPacket(packet.headerText);
    assert.equal(res.isNew, true);
  }
  assert.equal(Calculation.assembleData(), text);
});

test('processReceivedPacket rejects out-of-range chunk indexes and total mismatch', () => {
  Calculation.config.chunkSize = 2;
  Calculation.resetReceiver();

  assert.equal(Calculation.processReceivedPacket('QR|1x1|0/3|AB|' + Calculation.checksumFor('AB')), null);
  assert.equal(Calculation.processReceivedPacket('QR|1x1|4/3|AB|' + Calculation.checksumFor('AB')), null);
  assert.equal(Calculation.processReceivedPacket('QR|1x1|1/0|AB|' + Calculation.checksumFor('AB')), null);

  const valid = Calculation.preparePackets('ABCDEF');
  assert.equal(Calculation.processReceivedPacket(valid[0].headerText).isNew, true);

  // 別セッション等の totalChunks が異なるパケットは拒否される
  const other = Calculation.preparePackets('XY');
  assert.equal(Calculation.processReceivedPacket(other[0].headerText), null);
});

test('processReceivedPacket rejects malformed 5th checksum field and preserves 4-part 8-hex payload', () => {
  Calculation.resetReceiver();

  // 5フィールド目が不正なチェックサム形式なら拒否（ペイロードに混入させない）
  assert.equal(Calculation.processReceivedPacket('QR|1x1|1/1|Hello|nothex!!'), null);

  // 4フィールド旧形式でペイロードが偶然8桁16進数でも誤ってチェックサム扱いしない
  const legacy = Calculation.processReceivedPacket('QR|1x1|1/1|deadbeef');
  assert.equal(legacy.isNew, true);
  assert.equal(legacy.payload, 'deadbeef');
  assert.equal(legacy.checksum, null);
});

test('processReceivedPacket handles empty payload and detects conflicting replacement', () => {
  Calculation.resetReceiver();

  const emptyChecksum = Calculation.checksumFor('');
  const first = Calculation.processReceivedPacket(`QR|1x1|1/2||${emptyChecksum}`);
  assert.equal(first.isNew, true);
  assert.equal(first.payload, '');

  // 空文字の重複受信は duplicate 扱い（未受信扱いにならない）
  const dup = Calculation.processReceivedPacket(`QR|1x1|1/2||${emptyChecksum}`);
  assert.equal(dup.isNew, false);
  assert.equal(dup.reason, 'duplicate');

  // 同じチャンク番号に異なる内容が届いた場合は conflict を返し既存値を破壊しない
  const altChecksum = Calculation.checksumFor('X');
  const conflict = Calculation.processReceivedPacket(`QR|1x1|1/2|X|${altChecksum}`);
  assert.equal(conflict.isNew, false);
  assert.equal(conflict.reason, 'conflict');
  assert.equal(Calculation.receiverState.chunks[1], '');
});

test('recordAck clears retryQueue on ok ACK and getRetryStatus resolves sender packet', () => {
  Calculation.config.chunkSize = 2;
  Calculation.resetReceiver();
  Calculation.resetSender();
  Calculation.resetSession();

  const sessionId = Calculation.createSession('ack-clear');
  const packets = Calculation.preparePackets('ABCDEF');
  Calculation.senderState = { sessionId, packets, retryQueue: [] };

  Calculation.processReceivedPacket(packets[0].headerText);
  Calculation.processReceivedPacket(packets[2].headerText);

  const retryStatus = Calculation.getRetryStatus();
  assert.equal(retryStatus.nextRetryIndex, 2);
  assert.equal(retryStatus.nextRetryChunk.chunkIdx, 2);
  assert.equal(retryStatus.nextRetryChunk.payload, 'CD');

  Calculation.recordAck(sessionId, 2, 'missing');
  assert.deepEqual(Calculation.senderState.retryQueue, [2]);

  Calculation.recordAck(sessionId, 2, 'ok');
  assert.deepEqual(Calculation.senderState.retryQueue, []);
});

test('preparePackets guards against invalid chunkSize and handles numeric zero', () => {
  Calculation.config.chunkSize = 0;
  Calculation.config.gridSize = 99;
  const packets = Calculation.preparePackets(0);
  assert.equal(packets.length, 1);
  assert.equal(packets[0].payload, '0');
  assert.equal(packets[0].gridSize, '4x4');
  // restore default
  Calculation.config.chunkSize = 20;
  Calculation.config.gridSize = 2;
});
