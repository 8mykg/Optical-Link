const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');

const Fountain = require('../FountainTransport.js');

const REPO_ROOT = path.join(__dirname, '..');

function runPythonJson(code, inputObj) {
  const stdout = execFileSync('python3', ['-c', code], {
    cwd: REPO_ROOT,
    input: JSON.stringify(inputObj),
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024
  });
  return JSON.parse(stdout);
}

test('JS and Python derive bit-exact identical getDropletIndices across multiple K values', () => {
  const cases = [];
  for (const K of [1, 2, 3, 7, 19, 64, 200]) {
    const sid = `sid_${K}`;
    for (let seq = 0; seq < Math.min(K + 35, 90); seq++) {
      cases.push({
        sid,
        seq,
        K,
        jsIndices: Fountain.getDropletIndices(sid, seq, K)
      });
    }
  }

  const pyRes = runPythonJson(
    `
import json, sys
import fountain_transport as ft
req = json.loads(sys.stdin.read())
out = [ft.get_droplet_indices(c["sid"], c["seq"], c["K"]) for c in req["cases"]]
print(json.dumps(out))
    `,
    { cases }
  );

  assert.equal(pyRes.length, cases.length);
  for (let i = 0; i < cases.length; i++) {
    assert.deepEqual(
      pyRes[i],
      cases[i].jsIndices,
      `Mismatch for sid=${cases[i].sid}, seq=${cases[i].seq}, K=${cases[i].K}`
    );
  }
});

test('JS FountainEncoder -> Python FountainDecoder recovers gzipped binary under 40% packet loss', async () => {
  const payload = Buffer.concat([
    Buffer.from('Optical Link JS -> Python FT1 Interop 日本語テスト\n', 'utf8'),
    Buffer.from('Repeating compressible segment 0123456789abcdef. '.repeat(60), 'utf8'),
    crypto.randomBytes(1800)
  ]);

  const packed = await Fountain.packEnvelope(new Uint8Array(payload), {
    name: 'interop_js_to_py.bin',
    mime: 'application/octet-stream',
    compress: true
  });
  const encoder = new Fountain.FountainEncoder(packed.envelope, {
    blockSize: 120,
    sessionId: 'js2py1'
  });

  // Drop 40% of frames including systematic pass frames; send coded LT droplets so Python Peeling + GF(2) must work
  const packets = [];
  for (let i = 0; i < encoder.K * 3; i++) {
    const d = encoder.nextDroplet();
    if (i % 5 === 1 || i % 5 === 3) continue; // 40% loss
    packets.push(d.packet);
  }

  const pyRes = runPythonJson(
    `
import base64, json, sys
import fountain_transport as ft
req = json.loads(sys.stdin.read())
dec = ft.FountainDecoder()
for pkt in req["packets"]:
    res = dec.add_packet(pkt)
    if res and res["is_complete"]:
        break
assert dec.is_complete(), f"Decoder incomplete: {dec.get_stats()}"
unpacked = ft.unpack_envelope(dec.assembled_envelope)
print(json.dumps({
    "name": unpacked["meta"]["name"],
    "mime": unpacked["meta"]["mime"],
    "compressed": unpacked["meta"]["compressed"],
    "crc32": unpacked["meta"]["crc32"],
    "verified": unpacked["verified"],
    "data_b64": base64.b64encode(unpacked["data"]).decode("ascii")
}))
    `,
    { packets }
  );

  assert.equal(pyRes.verified, true);
  assert.equal(pyRes.name, 'interop_js_to_py.bin');
  assert.equal(pyRes.mime, 'application/octet-stream');
  assert.equal(pyRes.compressed, packed.compressed);
  assert.deepEqual(Buffer.from(pyRes.data_b64, 'base64'), payload);
});

test('Python FountainEncoder -> JS FountainDecoder recovers binary under 40% packet loss & out-of-order', async () => {
  const payload = Buffer.concat([
    Buffer.from('Optical Link Python -> JS FT1 Interop 日本語テスト\n', 'utf8'),
    crypto.randomBytes(3400)
  ]);

  const pyRes = runPythonJson(
    `
import base64, json, sys
import fountain_transport as ft
req = json.loads(sys.stdin.read())
raw = base64.b64decode(req["data_b64"])
packed = ft.pack_envelope(raw, name="interop_py_to_js.bin", mime="application/octet-stream", compress=True)
enc = ft.FountainEncoder(packed["envelope"], block_size=120, session_id="py2js1")
packets = [enc.next_droplet().packet for _ in range(enc.K * 3)]
print(json.dumps({
    "K": enc.K,
    "packets": packets
}))
    `,
    { data_b64: payload.toString('base64') }
  );

  // Drop 40% and reverse order to stress GF(2) + Peeling on JS decoder
  const kept = pyRes.packets.filter((_, idx) => idx % 5 !== 0 && idx % 5 !== 2).reverse();
  const decoder = new Fountain.FountainDecoder();
  for (const pkt of kept) {
    const res = decoder.addPacket(pkt);
    if (res && res.isComplete) break;
  }

  assert.equal(decoder.isComplete(), true);
  const restored = await Fountain.unpackEnvelope(decoder.assembledEnvelope);
  assert.equal(restored.verified, true);
  assert.equal(restored.meta.name, 'interop_py_to_js.bin');
  assert.equal(restored.meta.mime, 'application/octet-stream');
  assert.deepEqual(Buffer.from(restored.data), payload);
});

test('JS <-> Python PBKDF2 + AES-256-GCM passphrase E2EE interop (when Python cryptography is available)', async () => {
  const pyCheck = runPythonJson(
    `
import json
import fountain_transport as ft
print(json.dumps({"supported": ft.is_crypto_supported()}))
    `,
    {}
  );
  if (!pyCheck.supported || !Fountain.isCryptoSupported()) {
    return; // Gracefully skip optional cryptography interop if not installed
  }

  const secret = Buffer.from('Top-secret Optical Link E2EE payload 暗号化相互検証', 'utf8');
  const passphrase = 'optical-shared-passphrase-2026';

  // 1. JS encrypt -> Python decrypt
  const jsPacked = await Fountain.packEnvelope(new Uint8Array(secret), {
    name: 'secret_js.txt',
    mime: 'text/plain;charset=utf-8',
    compress: false,
    encryption: { mode: 'passphrase', passphrase }
  });
  const pyDec = runPythonJson(
    `
import base64, json, sys
import fountain_transport as ft
req = json.loads(sys.stdin.read())
env = base64.b64decode(req["env_b64"])
res = ft.unpack_envelope(env, passphrase=req["passphrase"])
print(json.dumps({
    "encrypted": res["encrypted"],
    "name": res["meta"]["name"],
    "data_b64": base64.b64encode(res["data"]).decode("ascii")
}))
    `,
    { env_b64: Buffer.from(jsPacked.envelope).toString('base64'), passphrase }
  );
  assert.equal(pyDec.encrypted, true);
  assert.equal(pyDec.name, 'secret_js.txt');
  assert.deepEqual(Buffer.from(pyDec.data_b64, 'base64'), secret);

  // 2. Python encrypt -> JS decrypt
  const pyEnc = runPythonJson(
    `
import base64, json, sys
import fountain_transport as ft
req = json.loads(sys.stdin.read())
raw = base64.b64decode(req["data_b64"])
packed = ft.pack_envelope(raw, name="secret_py.txt", mime="text/plain;charset=utf-8", compress=False, passphrase=req["passphrase"])
print(json.dumps({"env_b64": base64.b64encode(packed["envelope"]).decode("ascii")}))
    `,
    { data_b64: secret.toString('base64'), passphrase }
  );
  const jsDec = await Fountain.unpackEnvelope(
    new Uint8Array(Buffer.from(pyEnc.env_b64, 'base64')),
    { passphrase }
  );
  assert.equal(jsDec.encrypted, true);
  assert.equal(jsDec.meta.name, 'secret_py.txt');
  assert.deepEqual(Buffer.from(jsDec.data), secret);
});

test('JS <-> Python Duplex control packets (FT1PING / FT1ACK / FT1FIN / FT1BYE / FT1BYEACK) are bit-exact', async () => {
  const kp = await Fountain.generateEcdhKeyPair();
  const jsPackets = {
    pingPlain: Fountain.buildPingPacket('peerA1', 'peerB2'),
    pingEcdh: Fountain.buildPingPacket('peerA1', 'peerB2', kp.publicKeyB64u),
    ackP: Fountain.buildAckPacket('sid99', 'P', 12, 20, { missing: [2, 5, 9] }),
    ackD: Fountain.buildAckPacket('sid99', 'D', 20, 20, { dataCrc32: 'deadbeef' }),
    fin: Fountain.buildFinPacket('sid99'),
    bye: Fountain.buildByePacket('peerA1'),
    byeAck: Fountain.buildByeAckPacket('peerB2', 'peerA1')
  };

  const pyRes = runPythonJson(
    `
import json, sys
import fountain_transport as ft
req = json.loads(sys.stdin.read())
pkts = req["jsPackets"]
pub = req["pubKeyB64u"]

py_packets = {
    "pingPlain": ft.build_ping_packet("peerA1", "peerB2"),
    "pingEcdh": ft.build_ping_packet("peerA1", "peerB2", pub),
    "ackP": ft.build_ack_packet("sid99", "P", 12, 20, missing=[2, 5, 9]),
    "ackD": ft.build_ack_packet("sid99", "D", 20, 20, data_crc32="deadbeef"),
    "fin": ft.build_fin_packet("sid99"),
    "bye": ft.build_bye_packet("peerA1"),
    "byeAck": ft.build_bye_ack_packet("peerB2", "peerA1"),
}

parsed = {
    "pingPlain": ft.parse_ping_packet(pkts["pingPlain"]),
    "pingEcdh": ft.parse_ping_packet(pkts["pingEcdh"]),
    "ackP": ft.parse_ack_packet(pkts["ackP"]),
    "ackD": ft.parse_ack_packet(pkts["ackD"]),
    "fin": ft.parse_fin_packet(pkts["fin"]),
    "bye": ft.parse_bye_packet(pkts["bye"]),
    "byeAck": ft.parse_bye_ack_packet(pkts["byeAck"]),
}
print(json.dumps({"pyPackets": py_packets, "parsed": parsed}))
    `,
    { jsPackets, pubKeyB64u: kp.publicKeyB64u }
  );

  // Bit-exact wire parity for every control packet
  assert.deepEqual(pyRes.pyPackets, jsPackets);
  assert.equal(pyRes.parsed.pingEcdh.peer_id, 'peerA1');
  assert.equal(pyRes.parsed.pingEcdh.seen_peer_id, 'peerB2');
  assert.equal(pyRes.parsed.pingEcdh.public_key, kp.publicKeyB64u);
  assert.deepEqual(pyRes.parsed.ackP.missing, [2, 5, 9]);
  assert.equal(pyRes.parsed.ackD.status, 'D');
  assert.equal(pyRes.parsed.ackD.data_crc32, 'deadbeef');
  assert.equal(pyRes.parsed.fin.session_id, 'sid99');
  assert.equal(pyRes.parsed.bye.peer_id, 'peerA1');
  assert.equal(pyRes.parsed.byeAck.target_peer_id, 'peerA1');

  // Verify JS parses all Python-built packets cleanly
  assert.equal(Fountain.parsePingPacket(pyRes.pyPackets.pingEcdh).publicKey, kp.publicKeyB64u);
  assert.deepEqual(Fountain.parseAckPacket(pyRes.pyPackets.ackP).missing, [2, 5, 9]);
  assert.equal(Fountain.parseAckPacket(pyRes.pyPackets.ackD).dataCrc32, 'deadbeef');
  assert.equal(Fountain.parseFinPacket(pyRes.pyPackets.fin).sessionId, 'sid99');
  assert.equal(Fountain.parseByePacket(pyRes.pyPackets.bye).peerId, 'peerA1');
  assert.equal(Fountain.parseByeAckPacket(pyRes.pyPackets.byeAck).targetPeerId, 'peerA1');
});

test('JS <-> Python ECDH transcript safety code & stdlib HKDF-SHA256 are bit-exact', async () => {
  const kpA = await Fountain.generateEcdhKeyPair();
  const kpB = await Fountain.generateEcdhKeyPair();
  const sessA = await Fountain.deriveEcdhSessionKey(kpA, kpB.publicKeyB64u);

  const ikm = crypto.randomBytes(32);
  const salt = crypto.randomBytes(32);
  const info = Buffer.from('OpticalLink-E2EE-v2', 'utf8');
  const jsHkdfKey = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, 32));

  const pyRes = runPythonJson(
    `
import base64, json, sys
import fountain_transport as ft
req = json.loads(sys.stdin.read())
th1, code1 = ft.compute_ecdh_transcript(req["pubA"], req["pubB"])
th2, code2 = ft.compute_ecdh_transcript(req["pubB"], req["pubA"])
assert th1 == th2 and code1 == code2
okm = ft.hkdf_sha256(
    base64.b64decode(req["ikm_b64"]),
    base64.b64decode(req["salt_b64"]),
    b"OpticalLink-E2EE-v2",
    32
)
print(json.dumps({
    "safetyCode": code1,
    "okm_b64": base64.b64encode(okm).decode("ascii")
}))
    `,
    {
      pubA: kpA.publicKeyB64u,
      pubB: kpB.publicKeyB64u,
      ikm_b64: ikm.toString('base64'),
      salt_b64: salt.toString('base64')
    }
  );

  assert.equal(pyRes.safetyCode, sessA.safetyCode);
  assert.deepEqual(Buffer.from(pyRes.okm_b64, 'base64'), jsHkdfKey);
});

test('JS <-> Python full Optical ECDH P-256 + AES-256-GCM E2EE interop (when Python cryptography is available)', async () => {
  const pyCheck = runPythonJson(
    `
import json
import fountain_transport as ft
print(json.dumps({"supported": ft.is_ecdh_supported()}))
    `,
    {}
  );
  if (!pyCheck.supported || !Fountain.isCryptoSupported()) {
    return; // Gracefully skip when optional Python cryptography is not installed
  }

  const jsKp = await Fountain.generateEcdhKeyPair();
  const payload = Buffer.from('Optical Duplex ECDH P-256 JS <-> Python 相互暗号化検証 2026', 'utf8');

  // 1. Python generates keypair, derives shared key from JS pubkey, encrypts payload
  const pyStep = runPythonJson(
    `
import base64, json, sys
import fountain_transport as ft
req = json.loads(sys.stdin.read())
py_kp = ft.generate_ecdh_key_pair()
sess = ft.derive_ecdh_session_key(py_kp, req["jsPub"])
packed = ft.pack_envelope(
    base64.b64decode(req["data_b64"]),
    name="ecdh_py_to_js.txt",
    mime="text/plain;charset=utf-8",
    compress=False,
    aes_key=sess["aes_key"],
    safety_code=sess["safety_code"]
)
print(json.dumps({
    "pyPub": py_kp["public_key_b64u"],
    "safetyCode": sess["safety_code"],
    "env_b64": base64.b64encode(packed["envelope"]).decode("ascii"),
    "aes_b64": base64.b64encode(sess["aes_key"]).decode("ascii")
}))
    `,
    { jsPub: jsKp.publicKeyB64u, data_b64: payload.toString('base64') }
  );

  // 2. JS derives shared key from Python pubkey, checks safety code, decrypts Python envelope
  const jsSess = await Fountain.deriveEcdhSessionKey(jsKp, pyStep.pyPub);
  assert.equal(jsSess.safetyCode, pyStep.safetyCode);

  const jsDec = await Fountain.unpackEnvelope(
    new Uint8Array(Buffer.from(pyStep.env_b64, 'base64')),
    { aesKey: jsSess.aesKey }
  );
  assert.equal(jsDec.encrypted, true);
  assert.equal(jsDec.encryptionMode, 'ecdh');
  assert.equal(jsDec.safetyCode, jsSess.safetyCode);
  assert.deepEqual(Buffer.from(jsDec.data), payload);

  // 3. JS encrypts with ECDH key -> Python decrypts with derived key
  const jsPacked = await Fountain.packEnvelope(new Uint8Array(payload), {
    name: 'ecdh_js_to_py.txt',
    mime: 'text/plain;charset=utf-8',
    compress: false,
    encryption: { mode: 'ecdh', aesKey: jsSess.aesKey, safetyCode: jsSess.safetyCode }
  });
  const pyDec = runPythonJson(
    `
import base64, json, sys
import fountain_transport as ft
req = json.loads(sys.stdin.read())
res = ft.unpack_envelope(
    base64.b64decode(req["env_b64"]),
    aes_key=base64.b64decode(req["aes_b64"])
)
print(json.dumps({
    "encrypted": res["encrypted"],
    "mode": res["encryption_mode"],
    "safetyCode": res["safety_code"],
    "name": res["meta"]["name"],
    "data_b64": base64.b64encode(res["data"]).decode("ascii")
}))
    `,
    {
      env_b64: Buffer.from(jsPacked.envelope).toString('base64'),
      aes_b64: pyStep.aes_b64
    }
  );
  assert.equal(pyDec.encrypted, true);
  assert.equal(pyDec.mode, 'ecdh');
  assert.equal(pyDec.safetyCode, jsSess.safetyCode);
  assert.equal(pyDec.name, 'ecdh_js_to_py.txt');
  assert.deepEqual(Buffer.from(pyDec.data_b64, 'base64'), payload);
});

test('Python DuplexArqSender + FountainDecoder confirmed-missing & AIMD match Web behavior', async () => {
  const payload = Buffer.concat([
    Buffer.from('Duplex ARQ JS <-> Python Interactive Test\n', 'utf8'),
    crypto.randomBytes(1400)
  ]);

  // Verify Python FountainDecoder.get_confirmed_missing_indices does NOT flag unsent future blocks
  const jsPacked = await Fountain.packEnvelope(new Uint8Array(payload), {
    name: 'arq_test.bin',
    mime: 'application/octet-stream',
    compress: false
  });
  const jsEnc = new Fountain.FountainEncoder(jsPacked.envelope, { blockSize: 100, sessionId: 'arq101' });
  const d0 = jsEnc.encodeDroplet(0).packet;
  const d2 = jsEnc.encodeDroplet(2).packet;
  const d5 = jsEnc.encodeDroplet(5).packet;

  const pyArqCheck = runPythonJson(
    `
import base64, json, sys
import fountain_transport as ft
req = json.loads(sys.stdin.read())

# 1. Confirmed missing check (seq 0, 2, 5 received -> only 1, 3, 4 are confirmed missing, NOT 6..K-1)
dec = ft.FountainDecoder()
for pkt in req["samplePackets"]:
    dec.add_packet(pkt)
confirmed = dec.get_confirmed_missing_indices(10)
ack_p = dec.build_progress_ack_packet(10)

# 2. AIMD rate controller parity check
rc = ft.OpticalRateController(initial_fps=5, min_fps=2, max_fps=16, ssthresh=9, min_window_frames=3)
for i in range(3):
    rc.on_frame_sent(1000 + i * 200)
dup = rc.on_ack(0, 1500)
inc = rc.on_ack(3, 1800)
for i in range(3):
    rc.on_frame_sent(2000 + i * 200)
backoff = rc.on_ack(3, 4000)

# 3. Full Python DuplexArqSender -> Python FountainDecoder with ACK-P/ACK-D
raw = base64.b64decode(req["data_b64"])
packed = ft.pack_envelope(raw, name="py_arq.bin", mime="application/octet-stream", compress=True)
enc = ft.FountainEncoder(packed["envelope"], block_size=100, session_id="pyarq1")
arq = ft.DuplexArqSender(enc, expected_data_crc32=packed["meta"]["crc32"], retry_cooldown_frames=3)
emitted_initial = []
for _ in range(enc.K):
    emitted_initial.append(arq.next_droplet().packet)

print(json.dumps({
    "confirmedMissing": confirmed,
    "ackP": ack_p,
    "aimdDup": dup["duplicate_ack"],
    "aimdIncFps": inc["current_fps"],
    "aimdIncPhase": inc["phase"],
    "aimdBackoffFps": backoff["current_fps"],
    "aimdBackoffPhase": backoff["phase"],
    "pyArqPackets": emitted_initial,
    "pyArqCrc32": packed["meta"]["crc32"]
}))
    `,
    { samplePackets: [d0, d2, d5], data_b64: payload.toString('base64') }
  );

  assert.deepEqual(pyArqCheck.confirmedMissing, [1, 3, 4]);
  const parsedAckP = Fountain.parseAckPacket(pyArqCheck.ackP);
  assert.equal(parsedAckP.sessionId, 'arq101');
  assert.deepEqual(parsedAckP.missing, [1, 3, 4]);

  assert.equal(pyArqCheck.aimdDup, true);
  assert.equal(pyArqCheck.aimdIncFps, 7);
  assert.equal(pyArqCheck.aimdIncPhase, 'slow_start');
  assert.equal(pyArqCheck.aimdBackoffFps, 4);
  assert.equal(pyArqCheck.aimdBackoffPhase, 'backoff');

  // Feed Python DuplexArqSender's packets into JS FountainDecoder, dropping block #2 and #7,
  // send JS FT1ACK(P) back to Python, and verify Python retransmits exact missing blocks!
  const jsDec = new Fountain.FountainDecoder();
  for (let i = 0; i < pyArqCheck.pyArqPackets.length; i++) {
    if (i === 2 || i === 7) continue;
    jsDec.addPacket(pyArqCheck.pyArqPackets[i]);
  }
  const jsAckP = jsDec.buildProgressAckPacket(10);
  const parsedJsAckP = Fountain.parseAckPacket(jsAckP);
  assert.deepEqual(parsedJsAckP.missing, [2, 7]);

  // Ask Python DuplexArqSender to handle JS FT1ACK(P) and emit 2 selective retry droplets
  const pyRetries = runPythonJson(
    `
import base64, json, sys
import fountain_transport as ft
req = json.loads(sys.stdin.read())
raw = base64.b64decode(req["data_b64"])
packed = ft.pack_envelope(raw, name="py_arq.bin", mime="application/octet-stream", compress=True)
enc = ft.FountainEncoder(packed["envelope"], block_size=100, session_id="pyarq1")
arq = ft.DuplexArqSender(enc, expected_data_crc32=packed["meta"]["crc32"], retry_cooldown_frames=3)
for _ in range(enc.K):
    arq.next_droplet()
evt = arq.handle_ack(req["ackP"])
r1 = arq.next_droplet()
r2 = arq.next_droplet()
print(json.dumps({
    "event": evt["event"],
    "r1": {"seq": r1.seq, "retry": r1.is_selective_retry, "packet": r1.packet},
    "r2": {"seq": r2.seq, "retry": r2.is_selective_retry, "packet": r2.packet}
}))
    `,
    { data_b64: payload.toString('base64'), ackP: jsAckP }
  );

  assert.equal(pyRetries.event, 'progress');
  assert.equal(pyRetries.r1.retry, true);
  assert.equal(pyRetries.r1.seq, 2);
  assert.equal(pyRetries.r2.retry, true);
  assert.equal(pyRetries.r2.seq, 7);

  jsDec.addPacket(pyRetries.r1.packet);
  jsDec.addPacket(pyRetries.r2.packet);
  assert.equal(jsDec.isComplete(), true);
  const restored = await Fountain.unpackEnvelope(jsDec.assembledEnvelope);
  assert.deepEqual(Buffer.from(restored.data), payload);
});

test('Python Duplex_QRCode.py --loopback-demo runs end-to-end headless self-test', () => {
  const stdout = execFileSync('python3', ['Duplex_QRCode.py', '--loopback-demo'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 2 * 1024 * 1024
  });
  assert.match(stdout, /\[Duplex Loopback\] PASS/);
  assert.match(stdout, /BYE\/BYEACK OK/);
});
