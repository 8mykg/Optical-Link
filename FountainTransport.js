/**
 * FountainTransport.js
 * Binary-safe optical transport using:
 * - Compact binary envelope (metadata + optional gzip compression + CRC32)
 * - Systematic Luby Transform (LT) Fountain Codes (Robust Soliton distribution)
 * - Belief-propagation peeling decoder + GF(2) Gaussian elimination rescue
 *
 * Packet wire format (QR-safe ASCII):
 *   FT1|<sid>|<seq>|<K>|<totalBytes>|<blockSize>|<base64url>|<crc32hex>
 */
(function (globalScope) {
    'use strict';

    const MAGIC = [0x4f, 0x50, 0x54, 0x4c]; // "OPTL"
    const PROTOCOL_PREFIX = 'FT1';
    const PING_PREFIX = 'FT1PING';
    const ACK_PREFIX = 'FT1ACK';
    const FIN_PREFIX = 'FT1FIN';
    const BYE_PREFIX = 'FT1BYE';
    const BYEACK_PREFIX = 'FT1BYEACK';
    const MAX_BLOCKS = 250000; // Up to ~16 MB at 64B blocks or ~110 MB at 440B blocks

    // Precompute standard IEEE 802.3 CRC32 table
    const CRC32_TABLE = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let j = 0; j < 8; j++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        CRC32_TABLE[i] = c >>> 0;
    }

    function crc32Bytes(bytes) {
        let crc = 0xffffffff;
        for (let i = 0; i < bytes.length; i++) {
            crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
        }
        return (crc ^ 0xffffffff) >>> 0;
    }

    function crc32Hex(bytes) {
        return crc32Bytes(bytes).toString(16).padStart(8, '0');
    }

    function crc32StringHex(str) {
        return crc32Hex(utf8Encode(str));
    }

    function utf8Encode(str) {
        if (typeof TextEncoder !== 'undefined') {
            return new TextEncoder().encode(String(str));
        }
        return Uint8Array.from(Buffer.from(String(str), 'utf8'));
    }

    function utf8Decode(bytes) {
        if (typeof TextDecoder !== 'undefined') {
            return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        }
        return Buffer.from(bytes).toString('utf8');
    }

    function bytesToBase64Url(bytes) {
        let base64;
        if (typeof Buffer !== 'undefined' && typeof btoa === 'undefined') {
            base64 = Buffer.from(bytes).toString('base64');
        } else {
            let binary = '';
            const chunkSize = 0x8000;
            for (let i = 0; i < bytes.length; i += chunkSize) {
                binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
            }
            base64 = btoa(binary);
        }
        return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    }

    function base64UrlToBytes(str) {
        if (typeof str !== 'string' || !/^[A-Za-z0-9\-_]*$/.test(str)) {
            return null;
        }
        let base64 = str.replace(/-/g, '+').replace(/_/g, '/');
        while (base64.length % 4 !== 0) {
            base64 += '=';
        }
        try {
            if (typeof Buffer !== 'undefined' && typeof atob === 'undefined') {
                return new Uint8Array(Buffer.from(base64, 'base64'));
            }
            const binary = atob(base64);
            const out = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) {
                out[i] = binary.charCodeAt(i);
            }
            return out;
        } catch (_) {
            return null;
        }
    }

    // Deterministic 32-bit PRNG (Mulberry32)
    function mulberry32(seed) {
        let a = seed >>> 0;
        return function () {
            a = (a + 0x6d2b79f5) >>> 0;
            let t = Math.imul(a ^ (a >>> 15), 1 | a);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    function hashSeed(sessionId, seq) {
        const key = `${sessionId}:${seq}`;
        let h = 2166136261;
        for (let i = 0; i < key.length; i++) {
            h ^= key.charCodeAt(i);
            h = Math.imul(h, 16777619);
        }
        return (h ^ Math.imul(seq + 1, 2654435761)) >>> 0;
    }

    /**
     * Build Robust Soliton CDF for degree sampling (1..K).
     * Cached per K for zero per-frame allocation overhead.
     */
    const solitonCache = new Map();

    function getRobustSolitonCdf(K) {
        if (solitonCache.has(K)) {
            return solitonCache.get(K);
        }

        if (K <= 1) {
            const single = new Float64Array([1.0]);
            solitonCache.set(K, single);
            return single;
        }

        const c = 0.1;
        const delta = 0.05;
        const R = c * Math.log(K / delta) * Math.sqrt(K);
        const pivot = Math.max(1, Math.min(K, Math.round(K / Math.max(1e-9, R))));

        const rho = new Float64Array(K + 1);
        rho[1] = 1 / K;
        for (let d = 2; d <= K; d++) {
            rho[d] = 1 / (d * (d - 1));
        }

        const tau = new Float64Array(K + 1);
        for (let d = 1; d <= K; d++) {
            if (d < pivot) {
                tau[d] = R / (d * K);
            } else if (d === pivot) {
                tau[d] = (R * Math.log(R / delta)) / K;
            } else {
                tau[d] = 0;
            }
        }

        let norm = 0;
        const cdf = new Float64Array(K);
        for (let d = 1; d <= K; d++) {
            norm += rho[d] + tau[d];
            cdf[d - 1] = norm;
        }
        for (let d = 0; d < K; d++) {
            cdf[d] /= norm;
        }
        cdf[K - 1] = 1.0;

        if (solitonCache.size > 16) {
            solitonCache.clear();
        }
        solitonCache.set(K, cdf);
        return cdf;
    }

    function sampleDegree(K, rng) {
        if (K <= 1) return 1;
        const cdf = getRobustSolitonCdf(K);
        const u = rng();
        let lo = 0;
        let hi = K - 1;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (cdf[mid] < u) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        return lo + 1;
    }

    /**
     * Deterministically derive block indices for a given (sessionId, seq, K).
     * - seq < K: Systematic pass (degree 1, exact block seq) for 0% overhead when lossless
     * - seq >= K: LT coded droplet sampled via Robust Soliton distribution
     */
    function getDropletIndices(sessionId, seq, K) {
        if (K <= 1) return [0];
        if (seq < K) return [seq];

        const rng = mulberry32(hashSeed(sessionId, seq));
        let degree = sampleDegree(K, rng);
        // Slightly bias away from degree 1 during coded phase for small K so XOR combinations cover gaps fast
        if (K >= 3 && degree === 1 && rng() < 0.5) {
            degree = 2;
        }
        degree = Math.max(1, Math.min(K, degree));

        if (degree === K) {
            const all = new Array(K);
            for (let i = 0; i < K; i++) all[i] = i;
            return all;
        }

        const picked = new Set();
        while (picked.size < degree) {
            picked.add(Math.floor(rng() * K));
        }
        return Array.from(picked).sort((a, b) => a - b);
    }

    function xorInto(target, source) {
        const len = target.length;
        for (let i = 0; i < len; i++) {
            target[i] ^= source[i];
        }
    }

    // --- Gzip compression helpers (Web CompressionStream + Node zlib fallback) ---
    async function gzipCompress(bytes) {
        if (typeof CompressionStream !== 'undefined') {
            const cs = new CompressionStream('gzip');
            const writer = cs.writable.getWriter();
            writer.write(bytes);
            writer.close();
            const chunks = [];
            const reader = cs.readable.getReader();
            let total = 0;
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                chunks.push(value);
                total += value.byteLength;
            }
            const merged = new Uint8Array(total);
            let offset = 0;
            for (const c of chunks) {
                merged.set(c, offset);
                offset += c.byteLength;
            }
            return merged;
        }
        if (typeof require === 'function') {
            const zlib = require('zlib');
            return new Uint8Array(zlib.gzipSync(Buffer.from(bytes)));
        }
        return null;
    }

    async function gzipDecompress(bytes) {
        if (typeof DecompressionStream !== 'undefined') {
            const ds = new DecompressionStream('gzip');
            const writer = ds.writable.getWriter();
            writer.write(bytes);
            writer.close();
            const chunks = [];
            const reader = ds.readable.getReader();
            let total = 0;
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                chunks.push(value);
                total += value.byteLength;
            }
            const merged = new Uint8Array(total);
            let offset = 0;
            for (const c of chunks) {
                merged.set(c, offset);
                offset += c.byteLength;
            }
            return merged;
        }
        if (typeof require === 'function') {
            const zlib = require('zlib');
            return new Uint8Array(zlib.gunzipSync(Buffer.from(bytes)));
        }
        throw new Error('Gzip decompression is not supported in this runtime.');
    }

    // --- Web Crypto E2EE (ECDH P-256 + HKDF-SHA256 / PBKDF2-SHA256 + AES-256-GCM) ---
    function getCrypto() {
        const c = globalScope.crypto;
        if (c && c.subtle && typeof c.getRandomValues === 'function') {
            return c;
        }
        return null;
    }

    function isCryptoSupported() {
        return getCrypto() !== null;
    }

    function createCryptoError(code, message) {
        const err = new Error(message);
        err.code = code;
        return err;
    }

    async function generateEcdhKeyPair() {
        const c = getCrypto();
        if (!c) {
            throw createCryptoError('CRYPTO_UNAVAILABLE', 'Web Crypto API は HTTPS または localhost 環境でのみ利用できます。');
        }
        const keyPair = await c.subtle.generateKey(
            { name: 'ECDH', namedCurve: 'P-256' },
            false,
            ['deriveBits']
        );
        const rawPub = new Uint8Array(await c.subtle.exportKey('raw', keyPair.publicKey));
        return {
            publicKey: keyPair.publicKey,
            privateKey: keyPair.privateKey,
            publicKeyBytes: rawPub,
            publicKeyB64u: bytesToBase64Url(rawPub)
        };
    }

    async function deriveEcdhSessionKey(localKeyPair, peerPublicKeyB64u) {
        const c = getCrypto();
        if (!c) {
            throw createCryptoError('CRYPTO_UNAVAILABLE', 'Web Crypto API は HTTPS または localhost 環境でのみ利用できます。');
        }
        if (!localKeyPair || !localKeyPair.privateKey || !localKeyPair.publicKeyB64u) {
            throw createCryptoError('ECDH_KEY_REQUIRED', 'ローカルの ECDH 鍵ペアが生成されていません。');
        }
        const peerPubBytes = base64UrlToBytes(peerPublicKeyB64u);
        if (!peerPubBytes || peerPubBytes.length !== 65 || peerPubBytes[0] !== 0x04) {
            throw createCryptoError('ECDH_INVALID_KEY', '相手の ECDH P-256 公開鍵形式が不正です。');
        }

        const peerPublicKey = await c.subtle.importKey(
            'raw',
            peerPubBytes,
            { name: 'ECDH', namedCurve: 'P-256' },
            false,
            []
        );

        const sharedBits = await c.subtle.deriveBits(
            { name: 'ECDH', public: peerPublicKey },
            localKeyPair.privateKey,
            256
        );

        // Order-independent canonical transcript of both public keys for safety code & HKDF salt
        const sortedPubs = [localKeyPair.publicKeyB64u, peerPublicKeyB64u].sort();
        const transcriptBytes = utf8Encode(`${sortedPubs[0]}|${sortedPubs[1]}`);
        const transcriptHash = new Uint8Array(await c.subtle.digest('SHA-256', transcriptBytes));

        const hex4 = Array.from(transcriptHash.subarray(0, 4))
            .map(b => b.toString(16).padStart(2, '0'))
            .join('')
            .toUpperCase();
        const safetyCode = `${hex4.slice(0, 4)}-${hex4.slice(4, 8)}`;

        const hkdfBase = await c.subtle.importKey(
            'raw',
            sharedBits,
            { name: 'HKDF' },
            false,
            ['deriveKey']
        );

        const aesKey = await c.subtle.deriveKey(
            {
                name: 'HKDF',
                hash: 'SHA-256',
                salt: transcriptHash,
                info: utf8Encode('OpticalLink-E2EE-v2')
            },
            hkdfBase,
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt', 'decrypt']
        );

        return {
            aesKey: aesKey,
            safetyCode: safetyCode,
            peerPublicKeyB64u: peerPublicKeyB64u
        };
    }

    async function derivePassphraseKey(passphrase, saltBytes, iterations = 120000) {
        const c = getCrypto();
        if (!c) {
            throw createCryptoError('CRYPTO_UNAVAILABLE', 'Web Crypto API は HTTPS または localhost 環境でのみ利用できます。');
        }
        const safeIter = Math.max(10000, Math.min(600000, Math.floor(Number(iterations) || 120000)));
        const baseKey = await c.subtle.importKey(
            'raw',
            utf8Encode(String(passphrase)),
            { name: 'PBKDF2' },
            false,
            ['deriveKey']
        );
        return await c.subtle.deriveKey(
            {
                name: 'PBKDF2',
                hash: 'SHA-256',
                salt: saltBytes,
                iterations: safeIter
            },
            baseKey,
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt', 'decrypt']
        );
    }

    function buildOptlFrame(metaObj, payloadBytes) {
        const metaBytes = utf8Encode(JSON.stringify(metaObj));
        const envelope = new Uint8Array(8 + metaBytes.length + payloadBytes.length);
        envelope[0] = MAGIC[0];
        envelope[1] = MAGIC[1];
        envelope[2] = MAGIC[2];
        envelope[3] = MAGIC[3];
        envelope[4] = (metaBytes.length >>> 24) & 0xff;
        envelope[5] = (metaBytes.length >>> 16) & 0xff;
        envelope[6] = (metaBytes.length >>> 8) & 0xff;
        envelope[7] = metaBytes.length & 0xff;
        envelope.set(metaBytes, 8);
        envelope.set(payloadBytes, 8 + metaBytes.length);
        return envelope;
    }

    function inspectEnvelopeHeader(envelopeBytes) {
        const bytes = envelopeBytes instanceof Uint8Array ? envelopeBytes : new Uint8Array(envelopeBytes);
        if (bytes.length < 8) {
            throw new Error('Envelope is too short.');
        }
        for (let i = 0; i < 4; i++) {
            if (bytes[i] !== MAGIC[i]) {
                throw new Error('Invalid envelope magic header.');
            }
        }
        const metaLen = ((bytes[4] << 24) | (bytes[5] << 16) | (bytes[6] << 8) | bytes[7]) >>> 0;
        if (8 + metaLen > bytes.length) {
            throw new Error('Corrupted envelope metadata length.');
        }
        const meta = JSON.parse(utf8Decode(bytes.subarray(8, 8 + metaLen)));
        return {
            meta: meta,
            payload: bytes.subarray(8 + metaLen),
            encrypted: Boolean(meta && meta.v === 2 && meta.enc === 'aes-256-gcm')
        };
    }

    /**
     * Pack raw data + metadata into an OPTL envelope, applying gzip only when it shrinks size,
     * and optionally wrapping the entire inner envelope (including filename & MIME) in AES-256-GCM.
     */
    async function packEnvelope(rawBytes, options = {}) {
        const input = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
        const name = String(options.name || 'message.txt');
        const mime = String(options.mime || 'text/plain;charset=utf-8');
        const allowCompression = options.compress !== false;

        let payload = input;
        let compressed = false;

        if (allowCompression && input.length >= 32) {
            try {
                const gz = await gzipCompress(input);
                if (gz && gz.length < input.length) {
                    payload = gz;
                    compressed = true;
                }
            } catch (_) {
                // Fall back to uncompressed if gzip fails
            }
        }

        const innerMeta = {
            v: 1,
            name: name,
            mime: mime,
            size: input.length,
            compressed: compressed,
            crc32: crc32Hex(input)
        };
        const innerEnvelope = buildOptlFrame(innerMeta, payload);
        const savedRatio = input.length > 0 ? Math.max(0, 1 - (payload.length / input.length)) : 0;

        // Determine optional E2EE settings
        let encOpt = options.encryption || null;
        if (!encOpt && options.aesKey) {
            encOpt = { mode: 'ecdh', aesKey: options.aesKey, safetyCode: options.safetyCode || '' };
        } else if (!encOpt && typeof options.passphrase === 'string' && options.passphrase.length > 0) {
            encOpt = { mode: 'passphrase', passphrase: options.passphrase };
        }

        if (encOpt && (encOpt.mode === 'ecdh' || encOpt.mode === 'passphrase')) {
            const c = getCrypto();
            if (!c) {
                throw createCryptoError('CRYPTO_UNAVAILABLE', 'Web Crypto API は HTTPS または localhost 環境でのみ利用できます。');
            }
            const iv = new Uint8Array(12);
            c.getRandomValues(iv);

            let aesKey;
            let outerMeta;
            let aadStr;

            if (encOpt.mode === 'passphrase') {
                if (!encOpt.passphrase || String(encOpt.passphrase).length === 0) {
                    throw createCryptoError('PASSPHRASE_REQUIRED', '暗号化パスフレーズを入力してください。');
                }
                const salt = new Uint8Array(16);
                c.getRandomValues(salt);
                const iter = Math.max(10000, Math.min(600000, Math.floor(Number(encOpt.iterations) || 120000)));
                aesKey = await derivePassphraseKey(encOpt.passphrase, salt, iter);
                aadStr = 'OPTL-E2EE-v2|pbkdf2-sha256';
                const cipherBuf = await c.subtle.encrypt(
                    { name: 'AES-GCM', iv: iv, additionalData: utf8Encode(aadStr) },
                    aesKey,
                    innerEnvelope
                );
                const ciphertext = new Uint8Array(cipherBuf);
                outerMeta = {
                    v: 2,
                    enc: 'aes-256-gcm',
                    kdf: 'pbkdf2-sha256',
                    iter: iter,
                    salt: bytesToBase64Url(salt),
                    iv: bytesToBase64Url(iv),
                    crc32: crc32Hex(ciphertext)
                };
                const outerEnvelope = buildOptlFrame(outerMeta, ciphertext);
                return {
                    envelope: outerEnvelope,
                    meta: outerMeta,
                    innerMeta: innerMeta,
                    originalSize: input.length,
                    wireSize: outerEnvelope.length,
                    compressed: compressed,
                    savedRatio: savedRatio,
                    encrypted: true,
                    encryptionMode: 'passphrase',
                    safetyCode: null
                };
            } else {
                if (!encOpt.aesKey) {
                    throw createCryptoError('ECDH_KEY_REQUIRED', '双方向 ECDH セッション鍵が確立されていません。');
                }
                aesKey = encOpt.aesKey;
                aadStr = 'OPTL-E2EE-v2|ecdh-p256-hkdf';
                const cipherBuf = await c.subtle.encrypt(
                    { name: 'AES-GCM', iv: iv, additionalData: utf8Encode(aadStr) },
                    aesKey,
                    innerEnvelope
                );
                const ciphertext = new Uint8Array(cipherBuf);
                outerMeta = {
                    v: 2,
                    enc: 'aes-256-gcm',
                    kdf: 'ecdh-p256-hkdf',
                    iv: bytesToBase64Url(iv),
                    fp: String(encOpt.safetyCode || ''),
                    crc32: crc32Hex(ciphertext)
                };
                const outerEnvelope = buildOptlFrame(outerMeta, ciphertext);
                return {
                    envelope: outerEnvelope,
                    meta: outerMeta,
                    innerMeta: innerMeta,
                    originalSize: input.length,
                    wireSize: outerEnvelope.length,
                    compressed: compressed,
                    savedRatio: savedRatio,
                    encrypted: true,
                    encryptionMode: 'ecdh',
                    safetyCode: encOpt.safetyCode || null
                };
            }
        }

        return {
            envelope: innerEnvelope,
            meta: innerMeta,
            originalSize: input.length,
            wireSize: innerEnvelope.length,
            compressed: compressed,
            savedRatio: savedRatio,
            encrypted: false,
            encryptionMode: null,
            safetyCode: null
        };
    }

    /**
     * Unpack OPTL envelope, decrypt AES-256-GCM if v2 encrypted, decompress if needed, and verify CRC32.
     */
    async function unpackEnvelope(envelopeBytes, options = {}) {
        const inspected = inspectEnvelopeHeader(envelopeBytes);
        const meta = inspected.meta;
        const rawPayload = inspected.payload;

        if (meta && meta.v === 2 && meta.enc === 'aes-256-gcm') {
            const c = getCrypto();
            if (!c) {
                throw createCryptoError('CRYPTO_UNAVAILABLE', 'Web Crypto API は HTTPS または localhost 環境でのみ利用できます。');
            }
            if (meta.crc32 && crc32Hex(rawPayload) !== String(meta.crc32).toLowerCase()) {
                throw createCryptoError('DECRYPT_FAILED', '暗号文の CRC32 チェックサムが一致しません。');
            }

            const iv = base64UrlToBytes(meta.iv);
            if (!iv || iv.length !== 12) {
                throw createCryptoError('DECRYPT_FAILED', '暗号化ヘッダの IV が不正です。');
            }

            let aesKey = null;
            let aadStr = '';
            let encryptionMode = null;

            if (meta.kdf === 'pbkdf2-sha256') {
                encryptionMode = 'passphrase';
                const passphrase = options.passphrase !== undefined
                    ? options.passphrase
                    : (options.encryption ? options.encryption.passphrase : '');
                if (!passphrase || String(passphrase).length === 0) {
                    throw createCryptoError('PASSPHRASE_REQUIRED', 'このデータはパスフレーズで暗号化されています。復号キーを入力してください。');
                }
                const salt = base64UrlToBytes(meta.salt);
                if (!salt || salt.length < 8) {
                    throw createCryptoError('DECRYPT_FAILED', '暗号化ヘッダの salt が不正です。');
                }
                aesKey = await derivePassphraseKey(passphrase, salt, meta.iter);
                aadStr = 'OPTL-E2EE-v2|pbkdf2-sha256';
            } else if (meta.kdf === 'ecdh-p256-hkdf') {
                encryptionMode = 'ecdh';
                aesKey = options.aesKey || (options.encryption ? options.encryption.aesKey : null);
                if (!aesKey) {
                    throw createCryptoError('ECDH_KEY_REQUIRED', 'このデータは双方向 ECDH セッション鍵で暗号化されています。');
                }
                aadStr = 'OPTL-E2EE-v2|ecdh-p256-hkdf';
            } else {
                throw createCryptoError('DECRYPT_FAILED', `未対応の鍵導出方式です: ${meta.kdf}`);
            }

            let plainBuf;
            try {
                plainBuf = await c.subtle.decrypt(
                    { name: 'AES-GCM', iv: iv, additionalData: utf8Encode(aadStr) },
                    aesKey,
                    rawPayload
                );
            } catch (_) {
                throw createCryptoError('DECRYPT_FAILED', '復号に失敗しました。パスフレーズまたはセッション鍵が一致しません。');
            }

            const inner = await unpackEnvelope(new Uint8Array(plainBuf));
            return {
                data: inner.data,
                meta: inner.meta,
                verified: true,
                encrypted: true,
                encryptionMode: encryptionMode,
                safetyCode: meta.fp || null,
                outerCrc32: meta.crc32 || null
            };
        }

        let data;
        if (meta.compressed) {
            data = await gzipDecompress(rawPayload);
        } else {
            data = rawPayload.slice();
        }

        if (typeof meta.size === 'number' && data.length !== meta.size) {
            throw new Error(`Decoded size mismatch: expected ${meta.size}, got ${data.length}`);
        }

        const actualCrc = crc32Hex(data);
        if (meta.crc32 && actualCrc !== String(meta.crc32).toLowerCase()) {
            throw new Error(`End-to-end CRC32 mismatch: expected ${meta.crc32}, got ${actualCrc}`);
        }

        return {
            data: data,
            meta: meta,
            verified: true,
            encrypted: false,
            encryptionMode: null,
            safetyCode: null,
            outerCrc32: meta.crc32 || null
        };
    }

    // --- Fountain Encoder ---
    function createSessionId() {
        return Math.random().toString(36).slice(2, 8);
    }

    class FountainEncoder {
        constructor(envelopeBytes, options = {}) {
            this.envelope = envelopeBytes instanceof Uint8Array ? envelopeBytes : new Uint8Array(envelopeBytes);
            this.totalBytes = this.envelope.length;
            this.blockSize = Math.max(16, Math.min(512, Math.floor(Number(options.blockSize) || 120)));
            this.sessionId = String(options.sessionId || createSessionId()).replace(/[^A-Za-z0-9_-]/g, '') || 'ft';
            this.K = Math.max(1, Math.ceil(this.totalBytes / this.blockSize));
            if (this.K > MAX_BLOCKS) {
                throw new Error(`Block count K=${this.K} exceeds maximum supported limit (${MAX_BLOCKS}). Increase blockSize or reduce file size.`);
            }
            this.seq = 0;

            // Pre-slice padded source blocks for O(1) droplet construction
            this.blocks = new Array(this.K);
            for (let i = 0; i < this.K; i++) {
                const block = new Uint8Array(this.blockSize);
                const start = i * this.blockSize;
                const end = Math.min(start + this.blockSize, this.totalBytes);
                if (start < this.totalBytes) {
                    block.set(this.envelope.subarray(start, end), 0);
                }
                this.blocks[i] = block;
            }
        }

        encodeDroplet(seq) {
            const indices = getDropletIndices(this.sessionId, seq, this.K);
            const payload = new Uint8Array(this.blockSize);
            for (let i = 0; i < indices.length; i++) {
                xorInto(payload, this.blocks[indices[i]]);
            }

            const b64 = bytesToBase64Url(payload);
            const body = `${PROTOCOL_PREFIX}|${this.sessionId}|${seq}|${this.K}|${this.totalBytes}|${this.blockSize}|${b64}`;
            const checksum = crc32StringHex(body);
            const packet = `${body}|${checksum}`;

            return {
                seq: seq,
                K: this.K,
                totalBytes: this.totalBytes,
                blockSize: this.blockSize,
                sessionId: this.sessionId,
                indices: indices,
                degree: indices.length,
                isSystematic: seq < this.K,
                packet: packet
            };
        }

        nextDroplet() {
            const droplet = this.encodeDroplet(this.seq);
            this.seq += 1;
            return droplet;
        }
    }

    // --- Packet Parser ---
    function parseDropletPacket(rawText) {
        if (typeof rawText !== 'string') return null;
        const clean = rawText.trim();
        if (!clean.startsWith(`${PROTOCOL_PREFIX}|`)) return null;

        const parts = clean.split('|');
        if (parts.length !== 8 || parts[0] !== PROTOCOL_PREFIX) return null;

        const [prefix, sessionId, seqStr, kStr, totalStr, blockSizeStr, b64, checksum] = parts;
        if (!sessionId || !/^[0-9a-fA-F]{8}$/.test(checksum)) return null;

        const body = `${prefix}|${sessionId}|${seqStr}|${kStr}|${totalStr}|${blockSizeStr}|${b64}`;
        if (crc32StringHex(body) !== checksum.toLowerCase()) {
            return null;
        }

        const seq = Number(seqStr);
        const K = Number(kStr);
        const totalBytes = Number(totalStr);
        const blockSize = Number(blockSizeStr);

        if (
            !Number.isInteger(seq) || seq < 0 ||
            !Number.isInteger(K) || K < 1 || K > MAX_BLOCKS ||
            !Number.isInteger(totalBytes) || totalBytes < 1 ||
            !Number.isInteger(blockSize) || blockSize < 16 || blockSize > 512
        ) {
            return null;
        }

        const expectedK = Math.max(1, Math.ceil(totalBytes / blockSize));
        if (K !== expectedK) return null;

        const payload = base64UrlToBytes(b64);
        if (!payload || payload.length !== blockSize) return null;

        return {
            sessionId: sessionId,
            seq: seq,
            K: K,
            totalBytes: totalBytes,
            blockSize: blockSize,
            payload: payload,
            indices: getDropletIndices(sessionId, seq, K)
        };
    }

    // --- Fountain Decoder (Peeling + GF(2) Gaussian Elimination Rescue) ---
    class FountainDecoder {
        constructor() {
            this.reset();
        }

        reset() {
            this.sessionId = null;
            this.K = 0;
            this.totalBytes = 0;
            this.blockSize = 0;
            this.solved = new Map();       // blockIndex -> Uint8Array
            this.pending = [];             // Array<{ indices: Set<number>, data: Uint8Array }>
            this.seenSeqs = new Set();     // duplicate droplet guard
            this.receivedDroplets = 0;
            this.usefulDroplets = 0;
            this.startedAt = null;
            this.completedAt = null;
            this.assembledEnvelope = null;
            this._firstUnsolved = 0;
            this._highestSolved = -1;
            this._highestSeqSeen = -1;
        }

        isComplete() {
            return this.K > 0 && this.solved.size === this.K;
        }

        getSolvedIndices() {
            return Array.from(this.solved.keys());
        }

        _advanceFirstUnsolved() {
            while (this._firstUnsolved < this.K && this.solved.has(this._firstUnsolved)) {
                this._firstUnsolved += 1;
            }
            return this._firstUnsolved;
        }

        getMissingIndices(limit = 10) {
            if (this.K <= 0) return [];
            const missing = [];
            const maxItems = Math.max(1, Math.floor(Number(limit) || 10));
            const start = this._advanceFirstUnsolved();
            for (let i = start; i < this.K && missing.length < maxItems; i++) {
                if (!this.solved.has(i)) {
                    missing.push(i);
                }
            }
            return missing;
        }

        /**
         * Return only genuinely missing blocks up to the highest seq observed so far,
         * avoiding falsely flagging unsent future blocks as missing during systematic streaming.
         * Once seq >= K - 1 has been observed, all remaining unsolved blocks up to K are included.
         */
        getConfirmedMissingIndices(limit = 10) {
            if (this.K <= 0 || this._highestSeqSeen < 0) return [];
            const missing = [];
            const maxItems = Math.max(1, Math.floor(Number(limit) || 10));
            const start = this._advanceFirstUnsolved();
            const upperBound = this._highestSeqSeen >= this.K - 1
                ? this.K
                : Math.min(this.K, this._highestSeqSeen + 1);
            for (let i = start; i < upperBound && missing.length < maxItems; i++) {
                if (!this.solved.has(i)) {
                    missing.push(i);
                }
            }
            return missing;
        }

        buildProgressAckPacket(limit = 10) {
            if (!this.sessionId || this.K <= 0) return null;
            return buildAckPacket(this.sessionId, 'P', this.solved.size, this.K, {
                missing: this.getConfirmedMissingIndices(limit)
            });
        }

        getStats() {
            const elapsedMs = this.startedAt
                ? ((this.completedAt || Date.now()) - this.startedAt)
                : 0;
            const solvedBytes = Math.min(this.totalBytes, this.solved.size * this.blockSize);
            const bytesPerSec = elapsedMs > 0 ? Math.round((solvedBytes * 1000) / elapsedMs) : 0;

            return {
                sessionId: this.sessionId,
                K: this.K,
                totalBytes: this.totalBytes,
                blockSize: this.blockSize,
                solvedCount: this.solved.size,
                highestSolved: this._highestSolved >= 0 ? this._highestSolved + 1 : 0,
                firstUnsolved: this._advanceFirstUnsolved() < this.K ? this._firstUnsolved + 1 : null,
                pendingCount: this.pending.length,
                receivedDroplets: this.receivedDroplets,
                usefulDroplets: this.usefulDroplets,
                isComplete: this.isComplete(),
                elapsedMs: elapsedMs,
                bytesPerSec: bytesPerSec
            };
        }

        addPacket(rawText) {
            const droplet = typeof rawText === 'string' ? parseDropletPacket(rawText) : rawText;
            if (!droplet) return null;

            // Auto-switch session if a brand-new session starts before completion
            if (this.sessionId === null || (this.sessionId !== droplet.sessionId && !this.isComplete())) {
                this.reset();
                this.sessionId = droplet.sessionId;
                this.K = droplet.K;
                this.totalBytes = droplet.totalBytes;
                this.blockSize = droplet.blockSize;
                this.startedAt = Date.now();
            } else if (this.sessionId !== droplet.sessionId) {
                return { accepted: false, reason: 'different_session', stats: this.getStats() };
            }

            if (this.isComplete()) {
                return { accepted: false, reason: 'already_complete', stats: this.getStats() };
            }

            if (this.seenSeqs.has(droplet.seq)) {
                return { accepted: false, reason: 'duplicate', seq: droplet.seq, stats: this.getStats() };
            }
            this.seenSeqs.add(droplet.seq);
            if (droplet.seq > this._highestSeqSeen) {
                this._highestSeqSeen = droplet.seq;
            }
            this.receivedDroplets += 1;

            const indices = new Set(droplet.indices);
            const data = droplet.payload.slice();

            // Substitute already-solved blocks
            for (const idx of Array.from(indices)) {
                const known = this.solved.get(idx);
                if (known) {
                    xorInto(data, known);
                    indices.delete(idx);
                }
            }

            if (indices.size === 0) {
                return { accepted: false, reason: 'redundant', seq: droplet.seq, stats: this.getStats() };
            }

            this.usefulDroplets += 1;
            const newlySolved = [];

            if (indices.size === 1) {
                const onlyIdx = indices.values().next().value;
                this._resolveBlock(onlyIdx, data, newlySolved);
            } else {
                this.pending.push({ indices: indices, data: data });
                // When we have enough equations for remaining unknowns, try GF(2) elimination
                const remaining = this.K - this.solved.size;
                if (remaining > 0 && remaining <= 512 && this.pending.length >= remaining) {
                    this._tryGaussianElimination(newlySolved);
                }
            }

            if (this.isComplete() && !this.assembledEnvelope) {
                this.completedAt = Date.now();
                this.assembledEnvelope = this._assembleEnvelope();
            }

            return {
                accepted: true,
                seq: droplet.seq,
                degree: droplet.indices.length,
                newlySolved: newlySolved,
                isComplete: this.isComplete(),
                envelope: this.assembledEnvelope,
                stats: this.getStats()
            };
        }

        _resolveBlock(startIdx, startData, newlySolved) {
            const queue = [[startIdx, startData]];

            while (queue.length > 0) {
                const [idx, blockData] = queue.shift();
                if (this.solved.has(idx)) continue;

                this.solved.set(idx, blockData);
                if (idx > this._highestSolved) this._highestSolved = idx;
                newlySolved.push(idx);

                // Peel this solved block out of all pending equations
                const nextPending = [];
                for (let i = 0; i < this.pending.length; i++) {
                    const eq = this.pending[i];
                    if (eq.indices.has(idx)) {
                        xorInto(eq.data, blockData);
                        eq.indices.delete(idx);
                    }
                    if (eq.indices.size === 1) {
                        const solvedIdx = eq.indices.values().next().value;
                        queue.push([solvedIdx, eq.data]);
                    } else if (eq.indices.size > 1) {
                        nextPending.push(eq);
                    }
                }
                this.pending = nextPending;
            }
        }

        /**
         * Solve remaining unsolved variables using Gauss-Jordan elimination over GF(2).
         * Uses Uint32Array bitsets for speed and zero BigInt allocation overhead.
         */
        _tryGaussianElimination(newlySolved) {
            const unsolved = [];
            const colMap = new Map();
            for (let i = 0; i < this.K; i++) {
                if (!this.solved.has(i)) {
                    colMap.set(i, unsolved.length);
                    unsolved.push(i);
                }
            }
            const numVars = unsolved.length;
            if (numVars === 0 || this.pending.length < numVars) return false;

            const words = Math.ceil(numVars / 32);
            const rows = [];

            for (let r = 0; r < this.pending.length; r++) {
                const eq = this.pending[r];
                const mask = new Uint32Array(words);
                let hasBit = false;
                for (const idx of eq.indices) {
                    const col = colMap.get(idx);
                    if (col !== undefined) {
                        mask[col >>> 5] |= (1 << (col & 31));
                        hasBit = true;
                    }
                }
                if (hasBit) {
                    rows.push({ mask: mask, data: eq.data.slice() });
                }
            }

            if (rows.length < numVars) return false;

            // Forward elimination to Reduced Row Echelon Form (RREF)
            let pivotRow = 0;
            for (let col = 0; col < numVars && pivotRow < rows.length; col++) {
                const wordIdx = col >>> 5;
                const bitMask = 1 << (col & 31);

                let found = -1;
                for (let r = pivotRow; r < rows.length; r++) {
                    if ((rows[r].mask[wordIdx] & bitMask) !== 0) {
                        found = r;
                        break;
                    }
                }
                if (found === -1) {
                    // System is still rank-deficient; wait for 1 more droplet
                    return false;
                }

                if (found !== pivotRow) {
                    const tmp = rows[pivotRow];
                    rows[pivotRow] = rows[found];
                    rows[found] = tmp;
                }

                const pMask = rows[pivotRow].mask;
                const pData = rows[pivotRow].data;

                for (let r = 0; r < rows.length; r++) {
                    if (r !== pivotRow && (rows[r].mask[wordIdx] & bitMask) !== 0) {
                        const rMask = rows[r].mask;
                        for (let w = 0; w < words; w++) {
                            rMask[w] ^= pMask[w];
                        }
                        xorInto(rows[r].data, pData);
                    }
                }

                pivotRow += 1;
            }

            if (pivotRow < numVars) return false;

            // Full rank achieved! Every unsolved variable is now isolated in rows[0..numVars-1]
            for (let col = 0; col < numVars; col++) {
                const blockIdx = unsolved[col];
                this.solved.set(blockIdx, rows[col].data);
                if (blockIdx > this._highestSolved) this._highestSolved = blockIdx;
                newlySolved.push(blockIdx);
            }
            this.pending = [];
            return true;
        }

        _assembleEnvelope() {
            const out = new Uint8Array(this.totalBytes);
            let offset = 0;
            for (let i = 0; i < this.K; i++) {
                const block = this.solved.get(i);
                const copyLen = Math.min(this.blockSize, this.totalBytes - offset);
                out.set(block.subarray(0, copyLen), offset);
                offset += copyLen;
            }
            return out;
        }
    }

    // --- Duplex ARQ Control Packets (Tiny QR Version 2-4 for fast front-cam reading) ---
    function sanitizeToken(str, fallback) {
        const cleaned = String(str || '').replace(/[^A-Za-z0-9_-]/g, '');
        return cleaned || fallback;
    }

    /**
     * Build compact Duplex readiness / mutual-visibility beacon (optionally carrying ECDH P-256 public key):
     *   Plaintext: FT1PING|<peerId>|<seenPeerIdOrDash>|<crc32>
     *   E2EE:      FT1PING|<peerId>|<seenPeerIdOrDash>|<pubKeyB64u>|<crc32>
     * When Device B sees Device A, Device B sets seenPeerId = A so Device A knows
     * BOTH cameras can see BOTH screens (MUTUAL LOCKED) and both derive the same AES-256-GCM key.
     */
    function buildPingPacket(peerId, seenPeerId = null, publicKeyB64u = null) {
        const safePeer = sanitizeToken(peerId, createSessionId());
        const safeSeen = seenPeerId ? sanitizeToken(seenPeerId, '-') : '-';
        if (publicKeyB64u && /^[A-Za-z0-9\-_]{80,100}$/.test(String(publicKeyB64u))) {
            const body = `${PING_PREFIX}|${safePeer}|${safeSeen}|${publicKeyB64u}`;
            return `${body}|${crc32StringHex(body)}`;
        }
        const body = `${PING_PREFIX}|${safePeer}|${safeSeen}`;
        return `${body}|${crc32StringHex(body)}`;
    }

    function parsePingPacket(rawText) {
        if (typeof rawText !== 'string') return null;
        const clean = rawText.trim();
        if (!clean.startsWith(`${PING_PREFIX}|`)) return null;
        const parts = clean.split('|');

        // 5-part E2EE format: FT1PING|<peerId>|<seenPeerId>|<pubKeyB64u>|<crc32>
        if (parts.length === 5 && parts[0] === PING_PREFIX) {
            const [prefix, peerId, seenRaw, pubKeyB64u, checksum] = parts;
            if (!peerId || !/^[A-Za-z0-9\-_]{80,100}$/.test(pubKeyB64u) || !/^[0-9a-fA-F]{8}$/.test(checksum)) {
                return null;
            }
            const body = `${prefix}|${peerId}|${seenRaw}|${pubKeyB64u}`;
            if (crc32StringHex(body) !== checksum.toLowerCase()) return null;
            return {
                type: 'PING',
                peerId: peerId,
                seenPeerId: (seenRaw && seenRaw !== '-') ? seenRaw : null,
                publicKey: pubKeyB64u
            };
        }

        // 4-part format: FT1PING|<peerId>|<seenPeerId>|<crc32>
        if (parts.length === 4 && parts[0] === PING_PREFIX) {
            const [prefix, peerId, seenRaw, checksum] = parts;
            if (!peerId || !/^[0-9a-fA-F]{8}$/.test(checksum)) return null;
            const body = `${prefix}|${peerId}|${seenRaw}`;
            if (crc32StringHex(body) !== checksum.toLowerCase()) return null;
            return {
                type: 'PING',
                peerId: peerId,
                seenPeerId: (seenRaw && seenRaw !== '-') ? seenRaw : null
            };
        }

        // Legacy 3-part format compatibility: FT1PING|<peerId>|<crc32>
        if (parts.length === 3 && parts[0] === PING_PREFIX) {
            const [prefix, peerId, checksum] = parts;
            if (!peerId || !/^[0-9a-fA-F]{8}$/.test(checksum)) return null;
            const body = `${prefix}|${peerId}`;
            if (crc32StringHex(body) !== checksum.toLowerCase()) return null;
            return { type: 'PING', peerId: peerId, seenPeerId: null };
        }

        return null;
    }

    /**
     * Build compact Duplex feedback QR:
     * - Progress: FT1ACK|<sid>|P|<solved>/<K>|<missingCsv>|<crc32>
     * - Done:     FT1ACK|<sid>|D|<K>/<K>|<dataCrc32>|<crc32>
     */
    function buildAckPacket(sessionId, status, solved, K, options = {}) {
        const sid = sanitizeToken(sessionId, 'ft');
        const mode = String(status).toUpperCase() === 'D' ? 'D' : 'P';
        const safeK = Math.max(1, Math.floor(Number(K) || 1));
        const safeSolved = Math.max(0, Math.min(safeK, Math.floor(Number(solved) || 0)));

        let detail = '-';
        if (mode === 'D') {
            const crc = String(options.dataCrc32 || '').toLowerCase();
            detail = /^[0-9a-f]{8}$/.test(crc) ? crc : '-';
        } else if (Array.isArray(options.missing) && options.missing.length > 0) {
            const cleaned = [];
            for (const idx of options.missing) {
                const n = Number(idx);
                if (Number.isInteger(n) && n >= 0 && n < safeK && !cleaned.includes(n)) {
                    cleaned.push(n);
                    if (cleaned.length >= 10) break;
                }
            }
            detail = cleaned.length > 0 ? cleaned.join(',') : '-';
        }

        const body = `${ACK_PREFIX}|${sid}|${mode}|${safeSolved}/${safeK}|${detail}`;
        return `${body}|${crc32StringHex(body)}`;
    }

    function parseAckPacket(rawText) {
        if (typeof rawText !== 'string') return null;
        const clean = rawText.trim();
        if (!clean.startsWith(`${ACK_PREFIX}|`)) return null;
        const parts = clean.split('|');
        if (parts.length !== 6 || parts[0] !== ACK_PREFIX) return null;

        const [prefix, sessionId, mode, progressStr, detail, checksum] = parts;
        if (!sessionId || (mode !== 'P' && mode !== 'D') || !/^[0-9a-fA-F]{8}$/.test(checksum)) {
            return null;
        }
        const body = `${prefix}|${sessionId}|${mode}|${progressStr}|${detail}`;
        if (crc32StringHex(body) !== checksum.toLowerCase()) return null;

        const progMatch = progressStr.match(/^(\d+)\/(\d+)$/);
        if (!progMatch) return null;
        const solved = parseInt(progMatch[1], 10);
        const K = parseInt(progMatch[2], 10);
        if (K < 1 || solved < 0 || solved > K) return null;

        if (mode === 'D') {
            const dataCrc32 = /^[0-9a-fA-F]{8}$/.test(detail) ? detail.toLowerCase() : null;
            return {
                type: 'ACK',
                status: 'D',
                sessionId: sessionId,
                solved: solved,
                K: K,
                missing: [],
                dataCrc32: dataCrc32
            };
        }

        const missing = [];
        if (detail && detail !== '-') {
            for (const token of detail.split(',')) {
                if (!/^\d+$/.test(token)) return null;
                const idx = parseInt(token, 10);
                if (idx >= 0 && idx < K && !missing.includes(idx)) {
                    missing.push(idx);
                }
            }
        }

        return {
            type: 'ACK',
            status: 'P',
            sessionId: sessionId,
            solved: solved,
            K: K,
            missing: missing,
            dataCrc32: null
        };
    }

    function buildFinPacket(sessionId) {
        const sid = sanitizeToken(sessionId, 'ft');
        const body = `${FIN_PREFIX}|${sid}`;
        return `${body}|${crc32StringHex(body)}`;
    }

    function parseFinPacket(rawText) {
        if (typeof rawText !== 'string') return null;
        const clean = rawText.trim();
        if (!clean.startsWith(`${FIN_PREFIX}|`)) return null;
        const parts = clean.split('|');
        if (parts.length !== 3 || parts[0] !== FIN_PREFIX) return null;
        const [prefix, sessionId, checksum] = parts;
        if (!sessionId || !/^[0-9a-fA-F]{8}$/.test(checksum)) return null;
        const body = `${prefix}|${sessionId}`;
        if (crc32StringHex(body) !== checksum.toLowerCase()) return null;
        return { type: 'FIN', sessionId: sessionId };
    }

    /**
     * Graceful Duplex link teardown packets:
     * - FT1BYE|<peerId>|<crc32>
     * - FT1BYEACK|<peerId>|<targetPeerId>|<crc32>
     */
    function buildByePacket(peerId) {
        const safePeer = sanitizeToken(peerId, createSessionId());
        const body = `${BYE_PREFIX}|${safePeer}`;
        return `${body}|${crc32StringHex(body)}`;
    }

    function parseByePacket(rawText) {
        if (typeof rawText !== 'string') return null;
        const clean = rawText.trim();
        if (!clean.startsWith(`${BYE_PREFIX}|`)) return null;
        const parts = clean.split('|');
        if (parts.length !== 3 || parts[0] !== BYE_PREFIX) return null;
        const [prefix, peerId, checksum] = parts;
        if (!peerId || !/^[0-9a-fA-F]{8}$/.test(checksum)) return null;
        const body = `${prefix}|${peerId}`;
        if (crc32StringHex(body) !== checksum.toLowerCase()) return null;
        return { type: 'BYE', peerId: peerId };
    }

    function buildByeAckPacket(peerId, targetPeerId) {
        const safePeer = sanitizeToken(peerId, createSessionId());
        const safeTarget = sanitizeToken(targetPeerId, '-');
        const body = `${BYEACK_PREFIX}|${safePeer}|${safeTarget}`;
        return `${body}|${crc32StringHex(body)}`;
    }

    function parseByeAckPacket(rawText) {
        if (typeof rawText !== 'string') return null;
        const clean = rawText.trim();
        if (!clean.startsWith(`${BYEACK_PREFIX}|`)) return null;
        const parts = clean.split('|');
        if (parts.length !== 4 || parts[0] !== BYEACK_PREFIX) return null;
        const [prefix, peerId, targetPeerId, checksum] = parts;
        if (!peerId || !targetPeerId || !/^[0-9a-fA-F]{8}$/.test(checksum)) return null;
        const body = `${prefix}|${peerId}|${targetPeerId}`;
        if (crc32StringHex(body) !== checksum.toLowerCase()) return null;
        return { type: 'BYEACK', peerId: peerId, targetPeerId: targetPeerId };
    }

    /**
     * DuplexArqSender:
     * Combines Systematic Fountain streaming with Selective Repeat ARQ driven by FT1ACK feedback.
     * - Prioritizes exact missing blocks reported by the peer (round-robin to tolerate ACK lag).
     * - Interleaves Fountain LT coded droplets as fallback so progress never stalls if ACK blurs.
     * - Stops automatically with CRC32-verified delivery confirmation on FT1ACK(D).
     */
    class DuplexArqSender {
        constructor(encoder, expectedDataCrc32 = null, options = {}) {
            this.encoder = encoder;
            this.expectedDataCrc32 = expectedDataCrc32 ? String(expectedDataCrc32).toLowerCase() : null;
            this.retryCooldownFrames = Math.max(1, Math.floor(Number(options.retryCooldownFrames) || 4));
            this.peerSolvedCount = 0;
            this.peerMissing = [];
            this.retryCursor = 0;
            this.sentCount = 0;
            this.selectiveRetryCount = 0;
            this.ackCount = 0;
            this.lastAckAt = null;
            this.delivered = false;
            this.deliveredAt = null;
            this.deliveredCrc32 = null;
            this._injectCodedNext = false;
            this._lastRetrySentAt = new Map(); // blockIndex -> sentCount when last selectively retransmitted
        }

        handleAck(rawOrParsed) {
            const ack = typeof rawOrParsed === 'string' ? parseAckPacket(rawOrParsed) : rawOrParsed;
            if (!ack || ack.type !== 'ACK') return null;
            if (ack.sessionId !== this.encoder.sessionId) {
                return { event: 'ignored', reason: 'session_mismatch', ack: ack };
            }
            if (this.delivered) {
                return { event: 'already_delivered', ack: ack };
            }

            this.ackCount += 1;
            this.lastAckAt = Date.now();
            this.peerSolvedCount = Math.max(this.peerSolvedCount, ack.solved);

            if (ack.status === 'D') {
                if (this.expectedDataCrc32 && ack.dataCrc32 && ack.dataCrc32 !== this.expectedDataCrc32) {
                    return { event: 'crc_mismatch', ack: ack };
                }
                this.peerSolvedCount = this.encoder.K;
                this.peerMissing = [];
                this.delivered = true;
                this.deliveredAt = Date.now();
                this.deliveredCrc32 = ack.dataCrc32 || this.expectedDataCrc32;
                return { event: 'delivered', ack: ack };
            }

            // Update missing list only if it changed (preserves round-robin cursor across repeated stale ACKs)
            const prevKey = this.peerMissing.join(',');
            const nextKey = ack.missing.join(',');
            if (prevKey !== nextKey) {
                this.peerMissing = ack.missing.slice();
                if (this.retryCursor >= this.peerMissing.length) {
                    this.retryCursor = 0;
                }
            }

            return { event: 'progress', ack: ack, missingCount: this.peerMissing.length };
        }

        nextDroplet() {
            if (this.delivered) return null;

            const enc = this.encoder;
            const pastSystematic = enc.seq >= enc.K;

            // Eligible confirmed-missing blocks (already transmitted at least once, respecting RTT cooldown during systematic pass)
            const eligibleMissing = pastSystematic
                ? this.peerMissing
                : this.peerMissing.filter(idx => {
                    if (idx >= enc.seq) return false;
                    const lastSent = this._lastRetrySentAt.get(idx);
                    return lastSent === undefined || (this.sentCount - lastSent) >= this.retryCooldownFrames;
                });

            if (eligibleMissing.length > 0 && !this._injectCodedNext) {
                const pickPos = this.retryCursor % eligibleMissing.length;
                const targetIdx = eligibleMissing[pickPos];
                this.retryCursor = (pickPos + 1) % eligibleMissing.length;

                // After finishing one full sweep of missing blocks in coded phase, emit 1 LT coded droplet as insurance
                if (pastSystematic && this.retryCursor === 0) {
                    this._injectCodedNext = true;
                }

                const droplet = enc.encodeDroplet(targetIdx);
                droplet.isSelectiveRetry = true;
                this._lastRetrySentAt.set(targetIdx, this.sentCount);
                this.sentCount += 1;
                this.selectiveRetryCount += 1;
                return droplet;
            }

            this._injectCodedNext = false;
            const droplet = enc.nextDroplet();
            droplet.isSelectiveRetry = false;
            this.sentCount += 1;
            return droplet;
        }

        getStats() {
            const sentSeq = this.encoder.seq;
            const confirmedMissing = sentSeq >= this.encoder.K
                ? this.peerMissing.slice()
                : this.peerMissing.filter(idx => idx < sentSeq);
            return {
                sessionId: this.encoder.sessionId,
                K: this.encoder.K,
                sentSeq: sentSeq,
                sentCount: this.sentCount,
                selectiveRetryCount: this.selectiveRetryCount,
                ackCount: this.ackCount,
                peerSolvedCount: this.peerSolvedCount,
                peerMissing: confirmedMissing,
                delivered: this.delivered,
                deliveredCrc32: this.deliveredCrc32,
                lastAckAt: this.lastAckAt
            };
        }
    }

    /**
     * OpticalRateController (AIMD Congestion Control for Optical Duplex ARQ)
     * Dynamically adjusts sender FPS based on peer ACK capture ratio and ACK stalls:
     * - Slow Start (+2 FPS) when captureRatio >= 0.80 and fps < ssthresh
     * - Additive Increase (+1 FPS) when captureRatio >= 0.80 and fps >= ssthresh
     * - Cruise (hold) when 0.55 <= captureRatio < 0.80
     * - Multiplicative Decrease (x0.7) when captureRatio < 0.55 or ACK stalls
     */
    class OpticalRateController {
        constructor(options = {}) {
            this.minFps = Math.max(1, Math.floor(Number(options.minFps) || 2));
            this.maxFps = Math.max(this.minFps, Math.min(30, Math.floor(Number(options.maxFps) || 18)));
            const init = Math.floor(Number(options.initialFps) || 5);
            this.currentFps = Math.max(this.minFps, Math.min(this.maxFps, init));
            this.ssthresh = Math.max(this.minFps + 1, Math.min(this.maxFps, Math.floor(Number(options.ssthresh) || 10)));
            this.stallTimeoutMs = Math.max(500, Math.floor(Number(options.stallTimeoutMs) || 1800));
            this.duplicateAckGraceMs = Math.max(300, Math.floor(Number(options.duplicateAckGraceMs) || 1100));
            this.minWindowFrames = Math.max(2, Math.floor(Number(options.minWindowFrames) || 3));

            this.phase = 'slow_start';
            this.captureRatio = 1.0;
            this.ewmaRatio = 1.0;
            this.framesSinceEval = 0;
            this.lastSolvedCount = 0;
            this.lastAckAt = null;
            this.lastProgressAt = null;
            this.lastStallBackoffAt = 0;
            this.adjustments = 0;
        }

        onFrameSent(now = Date.now()) {
            this.framesSinceEval += 1;
            if (this.lastAckAt === null) {
                this.lastAckAt = now;
            }
            if (this.lastProgressAt === null) {
                this.lastProgressAt = now;
            }
        }

        onAck(peerSolvedCount, now = Date.now()) {
            const solved = Math.max(this.lastSolvedCount, Math.floor(Number(peerSolvedCount) || 0));
            const deltaSolved = solved - this.lastSolvedCount;
            if (this.lastProgressAt === null) {
                this.lastProgressAt = now;
            }

            // Ignore repeated camera scans of an unchanged FT1ACK QR during normal optical RTT
            if (deltaSolved === 0 && (now - this.lastProgressAt) < this.duplicateAckGraceMs) {
                return {
                    changed: false,
                    prevFps: this.currentFps,
                    currentFps: this.currentFps,
                    captureRatio: this.captureRatio,
                    phase: this.phase,
                    duplicateAck: true
                };
            }

            this.lastAckAt = now;
            if (deltaSolved > 0) {
                this.lastProgressAt = now;
            }

            if (this.framesSinceEval < this.minWindowFrames && deltaSolved < this.minWindowFrames) {
                return {
                    changed: false,
                    prevFps: this.currentFps,
                    currentFps: this.currentFps,
                    captureRatio: this.captureRatio,
                    phase: this.phase
                };
            }

            const windowFrames = Math.max(1, this.framesSinceEval);
            const ratio = Math.min(1, deltaSolved / windowFrames);
            this.captureRatio = ratio;
            this.ewmaRatio = (0.6 * ratio) + (0.4 * this.ewmaRatio);
            this.lastSolvedCount = solved;
            this.framesSinceEval = 0;

            const prevFps = this.currentFps;
            let nextFps = prevFps;

            if (ratio >= 0.80) {
                if (prevFps < this.ssthresh) {
                    nextFps = Math.min(this.maxFps, prevFps + 2);
                    this.phase = 'slow_start';
                } else {
                    nextFps = Math.min(this.maxFps, prevFps + 1);
                    this.phase = 'additive_inc';
                }
            } else if (ratio < 0.55) {
                this.ssthresh = Math.max(this.minFps + 1, Math.floor(prevFps * 0.75));
                nextFps = Math.max(this.minFps, Math.floor(prevFps * 0.7));
                this.phase = 'backoff';
            } else {
                this.phase = 'cruise';
            }

            this.currentFps = nextFps;
            const changed = nextFps !== prevFps;
            if (changed) {
                this.adjustments += 1;
            }

            return {
                changed: changed,
                prevFps: prevFps,
                currentFps: this.currentFps,
                captureRatio: ratio,
                phase: this.phase
            };
        }

        onTick(now = Date.now()) {
            if (
                this.lastAckAt !== null &&
                this.framesSinceEval >= this.minWindowFrames &&
                (now - this.lastAckAt) >= this.stallTimeoutMs &&
                (now - this.lastStallBackoffAt) >= this.stallTimeoutMs
            ) {
                this.lastStallBackoffAt = now;
                this.framesSinceEval = 0;
                const prevFps = this.currentFps;
                this.ssthresh = Math.max(this.minFps + 1, Math.floor(prevFps * 0.75));
                this.currentFps = Math.max(this.minFps, Math.floor(prevFps * 0.7));
                this.captureRatio = 0;
                this.ewmaRatio *= 0.4;
                this.phase = 'stall_backoff';
                const changed = this.currentFps !== prevFps;
                if (changed) {
                    this.adjustments += 1;
                }
                return {
                    changed: changed,
                    prevFps: prevFps,
                    currentFps: this.currentFps,
                    captureRatio: 0,
                    phase: 'stall_backoff'
                };
            }
            return {
                changed: false,
                prevFps: this.currentFps,
                currentFps: this.currentFps,
                captureRatio: this.captureRatio,
                phase: this.phase
            };
        }

        getIntervalMs() {
            return Math.max(33, Math.round(1000 / this.currentFps));
        }

        getState() {
            return {
                currentFps: this.currentFps,
                minFps: this.minFps,
                maxFps: this.maxFps,
                ssthresh: this.ssthresh,
                phase: this.phase,
                captureRatio: this.captureRatio,
                ewmaRatio: this.ewmaRatio,
                adjustments: this.adjustments
            };
        }
    }

    const FountainTransport = {
        PROTOCOL_PREFIX: PROTOCOL_PREFIX,
        PING_PREFIX: PING_PREFIX,
        ACK_PREFIX: ACK_PREFIX,
        FIN_PREFIX: FIN_PREFIX,
        BYE_PREFIX: BYE_PREFIX,
        BYEACK_PREFIX: BYEACK_PREFIX,
        MAX_BLOCKS: MAX_BLOCKS,
        crc32Bytes: crc32Bytes,
        crc32Hex: crc32Hex,
        utf8Encode: utf8Encode,
        utf8Decode: utf8Decode,
        bytesToBase64Url: bytesToBase64Url,
        base64UrlToBytes: base64UrlToBytes,
        getDropletIndices: getDropletIndices,
        isCryptoSupported: isCryptoSupported,
        generateEcdhKeyPair: generateEcdhKeyPair,
        deriveEcdhSessionKey: deriveEcdhSessionKey,
        inspectEnvelopeHeader: inspectEnvelopeHeader,
        packEnvelope: packEnvelope,
        unpackEnvelope: unpackEnvelope,
        parseDropletPacket: parseDropletPacket,
        buildPingPacket: buildPingPacket,
        parsePingPacket: parsePingPacket,
        buildAckPacket: buildAckPacket,
        parseAckPacket: parseAckPacket,
        buildFinPacket: buildFinPacket,
        parseFinPacket: parseFinPacket,
        buildByePacket: buildByePacket,
        parseByePacket: parseByePacket,
        buildByeAckPacket: buildByeAckPacket,
        parseByeAckPacket: parseByeAckPacket,
        FountainEncoder: FountainEncoder,
        FountainDecoder: FountainDecoder,
        DuplexArqSender: DuplexArqSender,
        OpticalRateController: OpticalRateController
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = FountainTransport;
    } else {
        globalScope.FountainTransport = FountainTransport;
    }
})(typeof globalThis !== 'undefined' ? globalThis : window);
