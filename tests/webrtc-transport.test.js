const test = require('node:test');
const assert = require('node:assert/strict');
const WebRtcTransport = require('../WebRtcTransport.js');

const SAMPLE_CHROME_OFFER_SDP = [
  'v=0',
  'o=- 8742918472918472918 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'a=extmap-allow-mixed',
  'a=msid-semantic: WMS',
  'm=application 58321 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 192.168.1.42',
  'a=candidate:2456891234 1 udp 2122260223 192.168.1.42 58321 typ host generation 0 network-id 1',
  'a=candidate:192837465 1 udp 2122194687 fe80::1a2b:3c4d:5e6f:7890 58322 typ host generation 0 network-id 2',
  'a=candidate:99887766 1 udp 2122129151 a1b2c3d4-e5f6-7890-abcd-ef1234567890.local 58323 typ host generation 0',
  'a=candidate:44556677 1 tcp 1518280447 192.168.1.42 9 typ host tcptype active generation 0',
  'a=candidate:33445566 1 udp 1686052607 203.0.113.55 61001 typ srflx raddr 192.168.1.42 rport 58321 generation 0',
  'a=ice-ufrag:AbCd1234',
  'a=ice-pwd:0123456789abcdefGHIJKLMN',
  'a=ice-options:trickle',
  'a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
  'a=setup:actpass',
  'a=mid:0',
  'a=sctp-port:5000',
  'a=max-message-size:262144',
  ''
].join('\r\n');

const SAMPLE_SAFARI_ANSWER_SDP = [
  'v=0',
  'o=- 1122334455667788 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'm=application 51200 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 192.168.1.88',
  'a=ice-ufrag:ZyXw9876',
  'a=ice-pwd:ZYXWVUTSRQPONMLK98765432',
  'a=fingerprint:sha-256 10:20:30:40:50:60:70:80:90:A0:B0:C0:D0:E0:F0:01:12:23:34:45:56:67:78:89:9A:AB:BC:CD:DE:EF:F1:02',
  'a=setup:active',
  'a=mid:0',
  'a=sctp-port:5000',
  'a=candidate:1 1 udp 2122260223 192.168.1.88 51200 typ host generation 0',
  ''
].join('\r\n');

test('WebRtcTransport compresses realistic Chrome Offer & Safari Answer into compact single-QR WR1O/WR1A packets', () => {
  const offerPkt = WebRtcTransport.encodeSignalPacket(SAMPLE_CHROME_OFFER_SDP, 'offer');
  const answerPkt = WebRtcTransport.encodeSignalPacket(SAMPLE_SAFARI_ANSWER_SDP, 'answer');

  assert.ok(offerPkt.startsWith('WR1O|'));
  assert.ok(answerPkt.startsWith('WR1A|'));
  // Must fit comfortably in a single crisp QR code (< 450 chars)
  assert.ok(offerPkt.length < 450, `Expected compact offer < 450 chars, got ${offerPkt.length}`);
  assert.ok(answerPkt.length < 320, `Expected compact answer < 320 chars, got ${answerPkt.length}`);

  const decodedOffer = WebRtcTransport.decodeSignalPacket(offerPkt);
  assert.equal(decodedOffer.ok, true);
  assert.equal(decodedOffer.type, 'offer');
  assert.equal(decodedOffer.candidateCount, 4); // TCP candidate dropped, 4 UDP kept
  assert.ok(decodedOffer.sdp.includes('a=ice-ufrag:AbCd1234'));
  assert.ok(decodedOffer.sdp.includes('a=ice-pwd:0123456789abcdefGHIJKLMN'));
  assert.ok(decodedOffer.sdp.includes('a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99'));
  assert.ok(decodedOffer.sdp.includes('a=setup:actpass'));
  assert.ok(decodedOffer.sdp.includes('192.168.1.42 58321 typ host'));
  assert.ok(decodedOffer.sdp.includes('203.0.113.55 61001 typ srflx raddr 0.0.0.0 rport 0'));
  // Private IPv4 host must be prioritized first over mDNS / IPv6
  assert.equal(decodedOffer.compact.c[0][0], '192.168.1.42');

  const decodedAnswer = WebRtcTransport.decodeSignalPacket(answerPkt);
  assert.equal(decodedAnswer.ok, true);
  assert.equal(decodedAnswer.type, 'answer');
  assert.ok(decodedAnswer.sdp.includes('a=setup:active'));
  assert.ok(decodedAnswer.sdp.includes('192.168.1.88 51200 typ host'));
});

test('WebRtcTransport rejects tampered or malformed WR1O/WR1A signaling packets via CRC32', () => {
  const offerPkt = WebRtcTransport.encodeSignalPacket(SAMPLE_CHROME_OFFER_SDP, 'offer');
  const tampered = offerPkt.slice(0, 12) + (offerPkt[12] === 'A' ? 'B' : 'A') + offerPkt.slice(13);
  const resTampered = WebRtcTransport.decodeSignalPacket(tampered);
  assert.equal(resTampered.ok, false);
  assert.match(resTampered.error, /CRC32/);

  const resWrongPrefix = WebRtcTransport.decodeSignalPacket('FT1|abc|12345678');
  assert.equal(resWrongPrefix.ok, false);
});

test('WebRtcTransport.analyzeIceCandidates classifies LAN IPv4, mDNS-only, and offline environments', () => {
  const lanDiag = WebRtcTransport.analyzeIceCandidates([
    'candidate:1 1 udp 2122260223 192.168.0.15 51000 typ host',
    'candidate:2 1 tcp 1518280447 192.168.0.15 9 typ host tcptype active'
  ]);
  assert.equal(lanDiag.status, 'lan_ready');
  assert.equal(lanDiag.lanReady, true);
  assert.equal(lanDiag.ipv4HostCount, 1);

  const mdnsDiag = WebRtcTransport.analyzeIceCandidates([
    'candidate:1 1 udp 2122260223 12345678-abcd-1234-abcd-1234567890ab.local 52000 typ host'
  ]);
  assert.equal(mdnsDiag.status, 'mdns_ready');
  assert.equal(mdnsDiag.lanReady, true);
  assert.equal(mdnsDiag.mdnsCount, 1);

  const emptyDiag = WebRtcTransport.analyzeIceCandidates([]);
  assert.equal(emptyDiag.status, 'no_candidates');
  assert.equal(emptyDiag.lanReady, false);
});

test('WebRtcFileReceiver reassembles multi-chunk binary transfer and verifies CRC32 end-to-end', () => {
  const payload = new Uint8Array(65536 + 1234);
  for (let i = 0; i < payload.length; i++) {
    payload[i] = (i * 31 + 17) & 0xff;
  }
  const meta = WebRtcTransport.createTransferMeta(payload, {
    kind: 'file',
    name: 'sample.webp',
    mime: 'image/webp'
  });

  const receiver = new WebRtcTransport.WebRtcFileReceiver();
  const metaEvt = receiver.handleMessage(JSON.stringify(meta), 1000);
  assert.equal(metaEvt.event, 'meta');
  assert.equal(metaEvt.meta.size, payload.length);

  for (let offset = 0; offset < payload.length; offset += WebRtcTransport.CHUNK_SIZE) {
    const slice = payload.subarray(offset, Math.min(payload.length, offset + WebRtcTransport.CHUNK_SIZE));
    const progEvt = receiver.handleMessage(slice, 1100);
    assert.equal(progEvt.event, 'progress');
  }

  const doneEvt = receiver.handleMessage(
    JSON.stringify({ t: 'done', id: meta.id, crc32: meta.crc32, size: meta.size }),
    1200
  );
  assert.equal(doneEvt.event, 'complete');
  assert.equal(doneEvt.crcOk, true);
  assert.equal(doneEvt.name, 'sample.webp');
  assert.equal(doneEvt.mime, 'image/webp');
  assert.deepEqual(doneEvt.bytes, payload);

  const ackParsed = JSON.parse(doneEvt.ackPacket);
  assert.equal(ackParsed.t, 'ack');
  assert.equal(ackParsed.ok, true);
  assert.equal(ackParsed.crc32, meta.crc32);
});
