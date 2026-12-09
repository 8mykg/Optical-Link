(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.WebRtcTransport = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PROTOCOL_PREFIX_OFFER = 'WR1O|';
  const PROTOCOL_PREFIX_ANSWER = 'WR1A|';
  const DEFAULT_MAX_CANDIDATES = 6;
  const CHUNK_SIZE = 16384; // 16 KB safe universal SCTP message size
  const MAX_BUFFERED_AMOUNT = 262144; // 256 KB backpressure cap
  const BUFFERED_LOW_THRESHOLD = 65536; // 64 KB resume threshold

  const SETUP_TO_CODE = { actpass: 'a', active: 'c', passive: 'p' };
  const CODE_TO_SETUP = { a: 'actpass', c: 'active', p: 'passive' };

  const TYP_TO_CODE = { host: 'h', srflx: 's', prflx: 'p', relay: 'r' };
  const CODE_TO_TYP = { h: 'host', s: 'srflx', p: 'prflx', r: 'relay' };

  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      table[i] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function crc32Hex(bytes) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    return crc32(view).toString(16).padStart(8, '0');
  }

  function utf8Encode(str) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(String(str));
    }
    return Uint8Array.from(Buffer.from(String(str), 'utf8'));
  }

  function utf8Decode(bytes) {
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder().decode(bytes);
    }
    return Buffer.from(bytes).toString('utf8');
  }

  function bytesToBase64Url(bytes) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let b64;
    if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
      b64 = Buffer.from(view).toString('base64');
    } else {
      let bin = '';
      for (let i = 0; i < view.length; i++) {
        bin += String.fromCharCode(view[i]);
      }
      b64 = btoa(bin);
    }
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function base64UrlToBytes(str) {
    const normalized = String(str || '').trim().replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + '='.repeat(padLen);
    if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
      return new Uint8Array(Buffer.from(padded, 'base64'));
    }
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }

  function packFingerprintHex(colonHex) {
    const clean = String(colonHex || '').replace(/[^0-9a-fA-F]/g, '');
    if (clean.length !== 64) {
      throw new Error('Invalid SHA-256 DTLS fingerprint length');
    }
    const bytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    }
    return bytesToBase64Url(bytes);
  }

  function unpackFingerprintHex(b64url) {
    const bytes = base64UrlToBytes(b64url);
    if (bytes.length !== 32) {
      throw new Error('Decoded DTLS fingerprint must be 32 bytes');
    }
    const parts = [];
    for (let i = 0; i < 32; i++) {
      parts.push(bytes[i].toString(16).toUpperCase().padStart(2, '0'));
    }
    return parts.join(':');
  }

  function isPrivateIpv4(ip) {
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false;
    const p = ip.split('.').map(Number);
    if (p.some((n) => n < 0 || n > 255)) return false;
    if (p[0] === 10) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    return false;
  }

  function isIpv4(ip) {
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(ip);
  }

  function isLoopbackIp(ip) {
    return ip === '127.0.0.1' || ip === '::1' || ip.startsWith('127.');
  }

  function isMdnsHost(ip) {
    return /\.local$/i.test(ip);
  }

  function isIpv6(ip) {
    return ip.includes(':');
  }

  function parseCandidateLine(rawLine) {
    const trimmed = String(rawLine || '').trim();
    const cleaned = trimmed.startsWith('a=') ? trimmed.slice(2) : trimmed;
    const match = cleaned.match(
      /^candidate:(\S+)\s+(\d+)\s+(udp|tcp)\s+(\d+)\s+(\S+)\s+(\d+)\s+typ\s+(host|srflx|prflx|relay)(?:\s+(.*))?$/i
    );
    if (!match) return null;
    return {
      foundation: match[1],
      component: parseInt(match[2], 10),
      proto: match[3].toLowerCase(),
      priority: parseInt(match[4], 10),
      ip: match[5],
      port: parseInt(match[6], 10),
      typ: match[7].toLowerCase(),
      rest: match[8] || ''
    };
  }

  function scoreCandidate(cand) {
    if (cand.proto !== 'udp') return 5;
    if (cand.typ === 'host') {
      if (isPrivateIpv4(cand.ip)) return 100;
      if (isIpv4(cand.ip) && !isLoopbackIp(cand.ip)) return 95;
      if (isMdnsHost(cand.ip)) return 80;
      if (isIpv6(cand.ip) && !isLoopbackIp(cand.ip)) {
        return /^fe80:/i.test(cand.ip) ? 35 : 65;
      }
      if (isLoopbackIp(cand.ip)) return 20;
    }
    if (cand.typ === 'srflx') return isIpv4(cand.ip) ? 90 : 70;
    if (cand.typ === 'prflx') return 75;
    if (cand.typ === 'relay') return 60;
    return 10;
  }

  function parseSdpToCompact(sdp, type, options) {
    const opts = options || {};
    const maxCandidates = Math.max(1, Number(opts.maxCandidates) || DEFAULT_MAX_CANDIDATES);
    const roleType = String(type || '').toLowerCase();
    if (roleType !== 'offer' && roleType !== 'answer') {
      throw new Error('SDP type must be "offer" or "answer"');
    }

    const lines = String(sdp || '').split(/\r?\n/);
    let ufrag = '';
    let pwd = '';
    let fpHex = '';
    let setup = roleType === 'offer' ? 'actpass' : 'active';
    let mid = '0';
    let sctpPort = 5000;
    const rawCandidates = [];

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('a=ice-ufrag:')) {
        ufrag = line.slice('a=ice-ufrag:'.length).trim();
      } else if (line.startsWith('a=ice-pwd:')) {
        pwd = line.slice('a=ice-pwd:'.length).trim();
      } else if (line.startsWith('a=fingerprint:sha-256 ')) {
        fpHex = line.slice('a=fingerprint:sha-256 '.length).trim();
      } else if (line.startsWith('a=setup:')) {
        const val = line.slice('a=setup:'.length).trim().toLowerCase();
        if (SETUP_TO_CODE[val]) setup = val;
      } else if (line.startsWith('a=mid:')) {
        mid = line.slice('a=mid:'.length).trim() || '0';
      } else if (line.startsWith('a=sctp-port:')) {
        const parsedPort = parseInt(line.slice('a=sctp-port:'.length).trim(), 10);
        if (Number.isFinite(parsedPort) && parsedPort > 0) sctpPort = parsedPort;
      } else if (line.startsWith('a=candidate:')) {
        const parsed = parseCandidateLine(line);
        if (parsed && parsed.component === 1 && parsed.port > 0) {
          rawCandidates.push(parsed);
        }
      }
    }

    if (!ufrag || !pwd || !fpHex) {
      throw new Error('SDP is missing required ICE or DTLS fingerprint attributes');
    }

    const udpCandidates = rawCandidates.filter((c) => c.proto === 'udp');
    const pool = udpCandidates.length > 0 ? udpCandidates : rawCandidates;

    const dedup = new Map();
    for (const cand of pool) {
      const key = `${cand.ip}|${cand.port}|${cand.typ}`;
      const existing = dedup.get(key);
      if (!existing || cand.priority > existing.priority) {
        dedup.set(key, cand);
      }
    }

    const sorted = Array.from(dedup.values()).sort((a, b) => {
      const scoreDiff = scoreCandidate(b) - scoreCandidate(a);
      if (scoreDiff !== 0) return scoreDiff;
      return b.priority - a.priority;
    });

    const compactCandidates = sorted.slice(0, maxCandidates).map((c) => [
      c.ip,
      c.port,
      TYP_TO_CODE[c.typ] || 'h'
    ]);

    const compact = {
      t: roleType === 'offer' ? 'O' : 'A',
      u: ufrag,
      p: pwd,
      f: packFingerprintHex(fpHex),
      s: SETUP_TO_CODE[setup] || 'a',
      c: compactCandidates
    };
    if (mid !== '0') compact.m = mid;
    if (sctpPort !== 5000) compact.o = sctpPort;
    return compact;
  }

  function expandCompactToSdp(compact) {
    if (!compact || typeof compact !== 'object') {
      throw new Error('Invalid compact SDP object');
    }
    const roleType = compact.t === 'O' ? 'offer' : (compact.t === 'A' ? 'answer' : '');
    if (!roleType) {
      throw new Error('Invalid compact SDP type');
    }
    const ufrag = String(compact.u || '');
    const pwd = String(compact.p || '');
    if (!ufrag || !pwd || !compact.f) {
      throw new Error('Compact SDP missing ufrag, pwd, or fingerprint');
    }
    const fpHex = unpackFingerprintHex(compact.f);
    const setup = CODE_TO_SETUP[compact.s] || (roleType === 'offer' ? 'actpass' : 'active');
    const mid = compact.m ? String(compact.m) : '0';
    const sctpPort = Number.isFinite(Number(compact.o)) && Number(compact.o) > 0
      ? Math.floor(Number(compact.o))
      : 5000;

    // Deterministic numeric session ID derived from ufrag+pwd CRC32
    const sidSeed = crc32(utf8Encode(`${ufrag}:${pwd}`));
    const sessionId = `42${String(sidSeed).padStart(10, '0')}123456`;

    const lines = [
      'v=0',
      `o=- ${sessionId} 2 IN IP4 127.0.0.1`,
      's=-',
      't=0 0',
      `a=group:BUNDLE ${mid}`,
      'a=extmap-allow-mixed',
      'a=msid-semantic: WMS',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'c=IN IP4 0.0.0.0',
      `a=ice-ufrag:${ufrag}`,
      `a=ice-pwd:${pwd}`,
      'a=ice-options:trickle',
      `a=fingerprint:sha-256 ${fpHex}`,
      `a=setup:${setup}`,
      `a=mid:${mid}`,
      `a=sctp-port:${sctpPort}`,
      'a=max-message-size:262144'
    ];

    const candidates = Array.isArray(compact.c) ? compact.c : [];
    for (let i = 0; i < candidates.length; i++) {
      const tuple = candidates[i];
      if (!Array.isArray(tuple) || tuple.length < 2) continue;
      const ip = String(tuple[0] || '').trim();
      const port = parseInt(tuple[1], 10);
      const typ = CODE_TO_TYP[tuple[2]] || 'host';
      if (!ip || !Number.isFinite(port) || port <= 0 || port > 65535) continue;

      const basePrio = typ === 'host'
        ? 2122260223
        : (typ === 'srflx' ? 1686052607 : (typ === 'prflx' ? 1853824767 : 41885439));
      const prio = Math.max(1, basePrio - i * 256);
      const foundation = `${i + 1}`;
      const raddrPart = typ === 'host' ? '' : ' raddr 0.0.0.0 rport 0';
      lines.push(`a=candidate:${foundation} 1 udp ${prio} ${ip} ${port} typ ${typ}${raddrPart} generation 0`);
    }

    lines.push('a=end-of-candidates');
    return `${lines.join('\r\n')}\r\n`;
  }

  function encodeSignalPacket(sdp, type, options) {
    const compact = parseSdpToCompact(sdp, type, options);
    const jsonBytes = utf8Encode(JSON.stringify(compact));
    const body = bytesToBase64Url(jsonBytes);
    const prefix = compact.t === 'O' ? PROTOCOL_PREFIX_OFFER : PROTOCOL_PREFIX_ANSWER;
    const core = `${prefix}${body}`;
    const checksum = crc32Hex(utf8Encode(core));
    return `${core}|${checksum}`;
  }

  function decodeSignalPacket(rawText) {
    const text = String(rawText || '').trim().replace(/\s+/g, '');
    if (!text.startsWith(PROTOCOL_PREFIX_OFFER) && !text.startsWith(PROTOCOL_PREFIX_ANSWER)) {
      return { ok: false, error: 'WR1O または WR1A シグナリング形式ではありません' };
    }
    const parts = text.split('|');
    if (parts.length !== 3) {
      return { ok: false, error: 'シグナリングパケット構造が不正です' };
    }
    const [head, body, gotCrc] = parts;
    const expectedCrc = crc32Hex(utf8Encode(`${head}|${body}`));
    if (gotCrc.toLowerCase() !== expectedCrc) {
      return { ok: false, error: 'CRC32 チェックサム不一致（QR読取破損の可能性）' };
    }

    try {
      const jsonStr = utf8Decode(base64UrlToBytes(body));
      const compact = JSON.parse(jsonStr);
      const expectedTag = head === 'WR1O' ? 'O' : 'A';
      if (compact.t !== expectedTag) {
        return { ok: false, error: 'Offer/Answer 種別がヘッダと一致しません' };
      }
      const sdp = expandCompactToSdp(compact);
      return {
        ok: true,
        type: expectedTag === 'O' ? 'offer' : 'answer',
        compact,
        sdp,
        candidateCount: Array.isArray(compact.c) ? compact.c.length : 0,
        rawLength: text.length
      };
    } catch (err) {
      return { ok: false, error: `SDP 復元失敗: ${err.message}` };
    }
  }

  function analyzeIceCandidates(candidateLines) {
    const list = Array.isArray(candidateLines) ? candidateLines : [];
    const ipv4Host = [];
    const ipv6Host = [];
    const mdnsHost = [];
    const srflx = [];
    const relay = [];
    const loopback = [];
    let tcpCount = 0;
    let udpCount = 0;

    const seen = new Set();
    for (const raw of list) {
      const line = typeof raw === 'string' ? raw : (raw && raw.candidate ? raw.candidate : '');
      const parsed = parseCandidateLine(line);
      if (!parsed) continue;
      if (parsed.proto === 'tcp') {
        tcpCount++;
        continue;
      }
      udpCount++;
      const dedupKey = `${parsed.ip}:${parsed.port}:${parsed.typ}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      if (parsed.typ === 'srflx') {
        srflx.push(parsed.ip);
      } else if (parsed.typ === 'relay') {
        relay.push(parsed.ip);
      } else if (isLoopbackIp(parsed.ip)) {
        loopback.push(parsed.ip);
      } else if (isMdnsHost(parsed.ip)) {
        mdnsHost.push(parsed.ip);
      } else if (isIpv4(parsed.ip)) {
        ipv4Host.push(parsed.ip);
      } else if (isIpv6(parsed.ip)) {
        ipv6Host.push(parsed.ip);
      }
    }

    let status = 'no_candidates';
    let lanReady = false;
    let summary = '';
    let advice = '';

    if (ipv4Host.length > 0) {
      status = 'lan_ready';
      lanReady = true;
      summary = `LAN Direct 接続準備OK（IPv4 候補 ${ipv4Host.length} 件 / 合計 UDP ${udpCount} 件）`;
      advice = '同一 Wi-Fi またはテザリング LAN 内の端末と、サーバーレスで直接 P2P 接続できます。';
    } else if (mdnsHost.length > 0) {
      status = 'mdns_ready';
      lanReady = true;
      summary = `mDNS 保護モードで LAN 候補検出（.local 候補 ${mdnsHost.length} 件）`;
      advice = '同一 LAN で接続可能です。カメラ権限を許可すると実 IPv4 候補も取得でき、iOS/Android 間での接続率がさらに上がります。';
    } else if (ipv6Host.length > 0 || srflx.length > 0) {
      status = 'ipv6_ready';
      lanReady = true;
      summary = `IPv6 / SRFLX 候補を検出（IPv6 ${ipv6Host.length} 件 / SRFLX ${srflx.length} 件）`;
      advice = '接続候補は取得できています。同一 Wi-Fi 環境であれば接続を試行できます。';
    } else if (loopback.length > 0) {
      status = 'loopback_only';
      lanReady = false;
      summary = 'ループバック候補のみ検出（外部 LAN アドレスなし）';
      advice = '同一端末内ループバックデモは動作しますが、他端末と接続するには Wi-Fi またはテザリングに接続してください。';
    } else {
      status = 'no_candidates';
      lanReady = false;
      summary = '有効な UDP ICE 候補が取得できませんでした';
      advice = 'Wi-Fi / LAN 接続、ブラウザの WebRTC 制限、または VPN / ファイアウォール設定を確認してください。';
    }

    return {
      status,
      lanReady,
      totalUdp: udpCount,
      totalTcp: tcpCount,
      ipv4HostCount: ipv4Host.length,
      ipv6HostCount: ipv6Host.length,
      mdnsCount: mdnsHost.length,
      srflxCount: srflx.length,
      relayCount: relay.length,
      loopbackCount: loopback.length,
      sampleIps: ipv4Host.slice(0, 3).concat(mdnsHost.slice(0, 2)),
      summary,
      advice
    };
  }

  function createTransferMeta(payloadBytes, options) {
    const opts = options || {};
    const bytes = payloadBytes instanceof Uint8Array ? payloadBytes : new Uint8Array(payloadBytes);
    const id = opts.id || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const checksum = crc32Hex(bytes);
    return {
      t: 'meta',
      id,
      kind: opts.kind === 'file' ? 'file' : 'text',
      name: opts.name || (opts.kind === 'file' ? 'file.bin' : 'message.txt'),
      mime: opts.mime || (opts.kind === 'file' ? 'application/octet-stream' : 'text/plain;charset=utf-8'),
      size: bytes.length,
      crc32: checksum
    };
  }

  class WebRtcFileReceiver {
    constructor() {
      this.reset();
    }

    reset() {
      this.meta = null;
      this.chunks = [];
      this.receivedBytes = 0;
      this.startedAt = 0;
    }

    handleMessage(data, nowMs) {
      const now = typeof nowMs === 'number' ? nowMs : Date.now();
      if (typeof data === 'string') {
        let msg;
        try {
          msg = JSON.parse(data);
        } catch (_) {
          return { event: 'ignored' };
        }
        if (msg.t === 'meta') {
          this.meta = {
            id: String(msg.id || ''),
            kind: msg.kind === 'file' ? 'file' : 'text',
            name: String(msg.name || 'received.bin'),
            mime: String(msg.mime || 'application/octet-stream'),
            size: Math.max(0, Number(msg.size) || 0),
            crc32: String(msg.crc32 || '').toLowerCase()
          };
          this.chunks = [];
          this.receivedBytes = 0;
          this.startedAt = now;
          return { event: 'meta', meta: this.meta };
        }
        if (msg.t === 'done') {
          if (!this.meta) {
            return { event: 'error', error: 'メタデータ受信前に完了通知が届きました' };
          }
          const combined = new Uint8Array(this.receivedBytes);
          let offset = 0;
          for (const chunk of this.chunks) {
            combined.set(chunk, offset);
            offset += chunk.length;
          }
          const actualCrc = crc32Hex(combined);
          const expectedCrc = (msg.crc32 || this.meta.crc32 || '').toLowerCase();
          const sizeOk = this.meta.size === 0 || combined.length === this.meta.size;
          const crcOk = Boolean(expectedCrc) && actualCrc === expectedCrc && sizeOk;
          const elapsedSec = Math.max(0.001, (now - this.startedAt) / 1000);
          const speedBps = combined.length / elapsedSec;
          const result = {
            event: 'complete',
            id: this.meta.id,
            kind: this.meta.kind,
            name: this.meta.name,
            mime: this.meta.mime,
            size: combined.length,
            crc32: actualCrc,
            expectedCrc,
            crcOk,
            elapsedSec,
            speedBps,
            bytes: combined,
            text: this.meta.kind === 'text' ? utf8Decode(combined) : null,
            ackPacket: JSON.stringify({
              t: 'ack',
              id: this.meta.id,
              ok: crcOk,
              crc32: actualCrc,
              size: combined.length
            })
          };
          this.reset();
          return result;
        }
        if (msg.t === 'ack') {
          return {
            event: 'ack',
            id: msg.id,
            ok: Boolean(msg.ok),
            crc32: msg.crc32,
            size: Number(msg.size) || 0
          };
        }
        if (msg.t === 'ping') {
          return { event: 'ping', ts: msg.ts, pongPacket: JSON.stringify({ t: 'pong', ts: msg.ts }) };
        }
        if (msg.t === 'pong') {
          return { event: 'pong', ts: msg.ts, rttMs: typeof msg.ts === 'number' ? Math.max(0, now - msg.ts) : null };
        }
        return { event: 'ignored' };
      }

      // Binary chunk (ArrayBuffer or Uint8Array)
      if (!this.meta) {
        return { event: 'ignored' };
      }
      const view = data instanceof Uint8Array
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
      const copy = new Uint8Array(view.length);
      copy.set(view);
      this.chunks.push(copy);
      this.receivedBytes += copy.length;
      const elapsedSec = Math.max(0.001, (now - this.startedAt) / 1000);
      const ratio = this.meta.size > 0 ? Math.min(1, this.receivedBytes / this.meta.size) : 1;
      return {
        event: 'progress',
        id: this.meta.id,
        receivedBytes: this.receivedBytes,
        totalBytes: this.meta.size,
        ratio,
        speedBps: this.receivedBytes / elapsedSec
      };
    }
  }

  return {
    PROTOCOL_PREFIX_OFFER,
    PROTOCOL_PREFIX_ANSWER,
    DEFAULT_MAX_CANDIDATES,
    CHUNK_SIZE,
    MAX_BUFFERED_AMOUNT,
    BUFFERED_LOW_THRESHOLD,
    crc32,
    crc32Hex,
    bytesToBase64Url,
    base64UrlToBytes,
    packFingerprintHex,
    unpackFingerprintHex,
    parseCandidateLine,
    parseSdpToCompact,
    expandCompactToSdp,
    encodeSignalPacket,
    decodeSignalPacket,
    analyzeIceCandidates,
    createTransferMeta,
    WebRtcFileReceiver
  };
});
