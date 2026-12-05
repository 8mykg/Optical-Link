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
