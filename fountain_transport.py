"""
fountain_transport.py
Bit-exact Python implementation of Optical Link's Fountain Transport (FT1) protocol,
100% wire-compatible with FountainTransport.js (Web <-> Python <-> Python).

Features:
- Standard library only for core transport, Duplex ARQ, and AIMD rate control
- OPTL binary envelope (metadata + optional gzip compression + end-to-end CRC32)
- Optional PBKDF2-SHA256 & Optical ECDH P-256 + HKDF-SHA256 + AES-256-GCM E2EE (v2) when `cryptography` is installed
- Deterministic Mulberry32 PRNG + Robust Soliton degree sampling (bit-exact with JS)
- Systematic Luby Transform (LT) Fountain Encoder
- Belief-propagation Peeling Decoder + GF(2) Gauss-Jordan elimination rescue
- Duplex ARQ control packets (FT1PING / FT1ACK / FT1FIN / FT1BYE / FT1BYEACK) + DuplexArqSender + OpticalRateController (AIMD)

Packet wire format (QR-safe ASCII):
  FT1|<sid>|<seq>|<K>|<totalBytes>|<blockSize>|<base64url>|<crc32hex>
"""

from __future__ import annotations

import base64
import gzip
import hashlib
import hmac
import importlib
import json
import math
import mimetypes
import os
import re
import secrets
import string
import struct
import time
import zlib
from dataclasses import dataclass
from typing import Dict, List, Optional, Sequence, Set, Tuple

MAGIC = b"OPTL"
PROTOCOL_PREFIX = "FT1"
PING_PREFIX = "FT1PING"
ACK_PREFIX = "FT1ACK"
FIN_PREFIX = "FT1FIN"
BYE_PREFIX = "FT1BYE"
BYEACK_PREFIX = "FT1BYEACK"
MAX_BLOCKS = 250000

_BASE64URL_RE = re.compile(r"^[A-Za-z0-9\-_]*$")
_PUBKEY_B64U_RE = re.compile(r"^[A-Za-z0-9\-_]{80,100}$")
_HEX8_RE = re.compile(r"^[0-9a-fA-F]{8}$")
_TOKEN_CLEAN_RE = re.compile(r"[^A-Za-z0-9_-]")
_SOLITON_CACHE: Dict[int, List[float]] = {}

try:
    _AESGCM = importlib.import_module("cryptography.hazmat.primitives.ciphers.aead").AESGCM
except Exception:  # pragma: no cover - optional dependency
    _AESGCM = None

try:
    _EC = importlib.import_module("cryptography.hazmat.primitives.asymmetric.ec")
    _SERIALIZATION = importlib.import_module("cryptography.hazmat.primitives.serialization")
except Exception:  # pragma: no cover - optional dependency
    _EC = None
    _SERIALIZATION = None


class FountainCryptoError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def is_crypto_supported() -> bool:
    return _AESGCM is not None


def is_ecdh_supported() -> bool:
    return _AESGCM is not None and _EC is not None and _SERIALIZATION is not None


def crc32_bytes(data: bytes) -> int:
    return zlib.crc32(data) & 0xFFFFFFFF


def crc32_hex(data: bytes) -> str:
    return f"{crc32_bytes(data):08x}"


def crc32_string_hex(text: str) -> str:
    return crc32_hex(text.encode("utf-8"))


def bytes_to_base64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def base64url_to_bytes(text: str) -> Optional[bytes]:
    if not isinstance(text, str) or not _BASE64URL_RE.match(text):
        return None
    pad = (-len(text)) % 4
    try:
        return base64.urlsafe_b64decode(text + ("=" * pad))
    except Exception:
        return None


def mulberry32(seed: int):
    """Deterministic 32-bit Mulberry32 PRNG matching FountainTransport.js bit-for-bit."""
    a = seed & 0xFFFFFFFF

    def rng() -> float:
        nonlocal a
        a = (a + 0x6D2B79F5) & 0xFFFFFFFF
        t = ((a ^ (a >> 15)) * (1 | a)) & 0xFFFFFFFF
        t = (t + (((t ^ (t >> 7)) * (61 | t)) & 0xFFFFFFFF)) ^ t
        t &= 0xFFFFFFFF
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296.0

    return rng


def hash_seed(session_id: str, seq: int) -> int:
    """FNV-1a 32-bit seed hash matching FountainTransport.js bit-for-bit."""
    key = f"{session_id}:{seq}"
    h = 2166136261
    for ch in key:
        h ^= ord(ch)
        h = (h * 16777619) & 0xFFFFFFFF
    return (h ^ (((seq + 1) * 2654435761) & 0xFFFFFFFF)) & 0xFFFFFFFF


def get_robust_soliton_cdf(K: int) -> List[float]:
    """Build Robust Soliton CDF (1..K) matching FountainTransport.js."""
    cached = _SOLITON_CACHE.get(K)
    if cached is not None:
        return cached

    if K <= 1:
        single = [1.0]
        _SOLITON_CACHE[K] = single
        return single

    c = 0.1
    delta = 0.05
    R = c * math.log(K / delta) * math.sqrt(K)
    # Match JS Math.round(x) == floor(x + 0.5) for positive numbers
    pivot = max(1, min(K, int(math.floor(K / max(1e-9, R) + 0.5))))

    rho = [0.0] * (K + 1)
    rho[1] = 1.0 / K
    for d in range(2, K + 1):
        rho[d] = 1.0 / (d * (d - 1))

    tau = [0.0] * (K + 1)
    for d in range(1, K + 1):
        if d < pivot:
            tau[d] = R / (d * K)
        elif d == pivot:
            tau[d] = (R * math.log(R / delta)) / K
        else:
            tau[d] = 0.0

    norm = 0.0
    cdf = [0.0] * K
    for d in range(1, K + 1):
        norm += rho[d] + tau[d]
        cdf[d - 1] = norm
    for d in range(K):
        cdf[d] /= norm
    cdf[K - 1] = 1.0

    if len(_SOLITON_CACHE) > 16:
        _SOLITON_CACHE.clear()
    _SOLITON_CACHE[K] = cdf
    return cdf


def sample_degree(K: int, rng) -> int:
    if K <= 1:
        return 1
    cdf = get_robust_soliton_cdf(K)
    u = rng()
    lo = 0
    hi = K - 1
    while lo < hi:
        mid = (lo + hi) >> 1
        if cdf[mid] < u:
            lo = mid + 1
        else:
            hi = mid
    return lo + 1


def get_droplet_indices(session_id: str, seq: int, K: int) -> List[int]:
    """Derive exact block indices for (session_id, seq, K), matching JS bit-for-bit."""
    if K <= 1:
        return [0]
    if seq < K:
        return [seq]

    rng = mulberry32(hash_seed(session_id, seq))
    degree = sample_degree(K, rng)
    if K >= 3 and degree == 1 and rng() < 0.5:
        degree = 2
    degree = max(1, min(K, degree))

    if degree == K:
        return list(range(K))

    picked: Set[int] = set()
    while len(picked) < degree:
        picked.add(int(math.floor(rng() * K)))
    return sorted(picked)


def xor_into(target: bytearray, source: bytes | bytearray) -> None:
    """Fast in-place bytewise XOR of equal-length byte buffers."""
    n = len(target)
    if n == 0:
        return
    a = int.from_bytes(target, "big")
    b = int.from_bytes(source, "big")
    target[:] = (a ^ b).to_bytes(n, "big")


def build_optl_frame(meta: dict, payload_bytes: bytes) -> bytes:
    meta_bytes = json.dumps(meta, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return MAGIC + struct.pack(">I", len(meta_bytes)) + meta_bytes + payload_bytes


def inspect_envelope_header(envelope_bytes: bytes) -> dict:
    if len(envelope_bytes) < 8 or envelope_bytes[:4] != MAGIC:
        raise ValueError("Invalid Optical Link envelope header.")
    (meta_len,) = struct.unpack(">I", envelope_bytes[4:8])
    if 8 + meta_len > len(envelope_bytes):
        raise ValueError("Corrupted envelope metadata length.")
    meta = json.loads(envelope_bytes[8 : 8 + meta_len].decode("utf-8"))
    payload = envelope_bytes[8 + meta_len :]
    return {
        "meta": meta,
        "payload": payload,
        "encrypted": bool(isinstance(meta, dict) and meta.get("v") == 2 and meta.get("enc") == "aes-256-gcm"),
    }


def _derive_passphrase_key(passphrase: str, salt: bytes, iterations: int) -> bytes:
    iter_clamped = max(10000, min(600000, int(iterations)))
    return hashlib.pbkdf2_hmac("sha256", passphrase.encode("utf-8"), salt, iter_clamped, dklen=32)


def hkdf_sha256(ikm: bytes, salt: bytes, info: bytes, length: int = 32) -> bytes:
    """RFC 5869 HKDF-SHA256 implemented purely with stdlib hmac + hashlib."""
    if length <= 0 or length > 255 * 32:
        raise ValueError("Invalid HKDF output length.")
    actual_salt = salt if salt else (b"\x00" * 32)
    prk = hmac.new(actual_salt, ikm, hashlib.sha256).digest()
    okm = bytearray()
    prev = b""
    counter = 1
    while len(okm) < length:
        prev = hmac.new(prk, prev + info + bytes([counter]), hashlib.sha256).digest()
        okm.extend(prev)
        counter += 1
    return bytes(okm[:length])


def compute_ecdh_transcript(local_pub_b64u: str, peer_pub_b64u: str) -> Tuple[bytes, str]:
    """Order-independent SHA-256 transcript & 8-digit safety code matching FountainTransport.js."""
    sorted_pubs = sorted([str(local_pub_b64u), str(peer_pub_b64u)])
    transcript_bytes = f"{sorted_pubs[0]}|{sorted_pubs[1]}".encode("utf-8")
    transcript_hash = hashlib.sha256(transcript_bytes).digest()
    hex4 = transcript_hash[:4].hex().upper()
    safety_code = f"{hex4[:4]}-{hex4[4:8]}"
    return transcript_hash, safety_code


def generate_ecdh_key_pair() -> dict:
    """Generate an ephemeral NIST P-256 ECDH keypair compatible with WebCrypto raw export."""
    if not is_ecdh_supported():
        raise FountainCryptoError(
            "CRYPTO_UNAVAILABLE",
            "ECDH 鍵交換には Python パッケージ 'cryptography' が必要です (pip install cryptography)。",
        )
    private_key = _EC.generate_private_key(_EC.SECP256R1())
    public_key = private_key.public_key()
    raw_pub = public_key.public_bytes(
        _SERIALIZATION.Encoding.X962,
        _SERIALIZATION.PublicFormat.UncompressedPoint,
    )
    return {
        "private_key": private_key,
        "public_key": public_key,
        "public_key_bytes": raw_pub,
        "public_key_b64u": bytes_to_base64url(raw_pub),
    }


def derive_ecdh_session_key(local_key_pair: dict, peer_public_key_b64u: str) -> dict:
    """Derive AES-256-GCM session key & safety code from peer's 65-byte uncompressed P-256 key."""
    if not is_ecdh_supported():
        raise FountainCryptoError(
            "CRYPTO_UNAVAILABLE",
            "ECDH 鍵交換には Python パッケージ 'cryptography' が必要です (pip install cryptography)。",
        )
    if not local_key_pair or "private_key" not in local_key_pair or "public_key_b64u" not in local_key_pair:
        raise FountainCryptoError("ECDH_KEY_REQUIRED", "ローカルの ECDH 鍵ペアが生成されていません。")

    peer_pub_bytes = base64url_to_bytes(str(peer_public_key_b64u or ""))
    if not peer_pub_bytes or len(peer_pub_bytes) != 65 or peer_pub_bytes[0] != 0x04:
        raise FountainCryptoError("ECDH_INVALID_KEY", "相手の ECDH P-256 公開鍵形式が不正です。")

    try:
        peer_public_key = _EC.EllipticCurvePublicKey.from_encoded_point(_EC.SECP256R1(), peer_pub_bytes)
        shared_bits = local_key_pair["private_key"].exchange(_EC.ECDH(), peer_public_key)
    except Exception as exc:
        raise FountainCryptoError("ECDH_INVALID_KEY", "相手の ECDH 公開鍵から共有鍵を導出できませんでした。") from exc

    transcript_hash, safety_code = compute_ecdh_transcript(
        local_key_pair["public_key_b64u"],
        peer_public_key_b64u,
    )
    aes_key = hkdf_sha256(shared_bits, transcript_hash, b"OpticalLink-E2EE-v2", 32)
    return {
        "aes_key": aes_key,
        "safety_code": safety_code,
        "peer_public_key_b64u": peer_public_key_b64u,
    }


def pack_envelope(
    raw_bytes: bytes,
    *,
    name: str = "message.txt",
    mime: Optional[str] = None,
    compress: bool = True,
    passphrase: Optional[str] = None,
    iterations: int = 120000,
    aes_key: Optional[bytes] = None,
    safety_code: Optional[str] = None,
) -> dict:
    """Pack raw bytes + metadata into an OPTL envelope (optionally gzipped and/or E2EE v2 encrypted)."""
    data = bytes(raw_bytes)
    if not mime:
        guessed, _ = mimetypes.guess_type(name)
        mime = guessed or "application/octet-stream"

    payload = data
    compressed = False
    if compress and len(data) >= 32:
        gz = gzip.compress(data)
        if len(gz) < len(data):
            payload = gz
            compressed = True

    inner_meta = {
        "v": 1,
        "name": str(name),
        "mime": str(mime),
        "size": len(data),
        "compressed": compressed,
        "crc32": crc32_hex(data),
    }
    inner_envelope = build_optl_frame(inner_meta, payload)
    saved_ratio = max(0.0, 1.0 - (len(payload) / len(data))) if len(data) > 0 else 0.0

    if aes_key is not None:
        if _AESGCM is None:
            raise FountainCryptoError(
                "CRYPTO_UNAVAILABLE",
                "ECDH 暗号化には Python パッケージ 'cryptography' が必要です (pip install cryptography)。",
            )
        key_bytes = bytes(aes_key)
        if len(key_bytes) != 32:
            raise FountainCryptoError("ECDH_KEY_REQUIRED", "ECDH AES-256 セッション鍵は 32 バイトである必要があります。")
        iv = os.urandom(12)
        aad = b"OPTL-E2EE-v2|ecdh-p256-hkdf"
        ciphertext = _AESGCM(key_bytes).encrypt(iv, inner_envelope, aad)
        outer_meta = {
            "v": 2,
            "enc": "aes-256-gcm",
            "kdf": "ecdh-p256-hkdf",
            "iv": bytes_to_base64url(iv),
            "fp": str(safety_code or ""),
            "crc32": crc32_hex(ciphertext),
        }
        outer_envelope = build_optl_frame(outer_meta, ciphertext)
        return {
            "envelope": outer_envelope,
            "meta": outer_meta,
            "inner_meta": inner_meta,
            "original_size": len(data),
            "wire_size": len(outer_envelope),
            "compressed": compressed,
            "saved_ratio": saved_ratio,
            "encrypted": True,
            "encryption_mode": "ecdh",
            "safety_code": safety_code or None,
        }

    if passphrase:
        if _AESGCM is None:
            raise FountainCryptoError(
                "CRYPTO_UNAVAILABLE",
                "パスフレーズ暗号化には Python パッケージ 'cryptography' が必要です (pip install cryptography)。",
            )
        salt = os.urandom(16)
        iv = os.urandom(12)
        iter_count = max(10000, min(600000, int(iterations)))
        key = _derive_passphrase_key(passphrase, salt, iter_count)
        aad = b"OPTL-E2EE-v2|pbkdf2-sha256"
        ciphertext = _AESGCM(key).encrypt(iv, inner_envelope, aad)
        outer_meta = {
            "v": 2,
            "enc": "aes-256-gcm",
            "kdf": "pbkdf2-sha256",
            "iter": iter_count,
            "salt": bytes_to_base64url(salt),
            "iv": bytes_to_base64url(iv),
            "crc32": crc32_hex(ciphertext),
        }
        outer_envelope = build_optl_frame(outer_meta, ciphertext)
        return {
            "envelope": outer_envelope,
            "meta": outer_meta,
            "inner_meta": inner_meta,
            "original_size": len(data),
            "wire_size": len(outer_envelope),
            "compressed": compressed,
            "saved_ratio": saved_ratio,
            "encrypted": True,
            "encryption_mode": "passphrase",
            "safety_code": None,
        }

    return {
        "envelope": inner_envelope,
        "meta": inner_meta,
        "original_size": len(data),
        "wire_size": len(inner_envelope),
        "compressed": compressed,
        "saved_ratio": saved_ratio,
        "encrypted": False,
        "encryption_mode": None,
        "safety_code": None,
    }


def unpack_envelope(
    envelope_bytes: bytes,
    *,
    passphrase: Optional[str] = None,
    aes_key: Optional[bytes] = None,
) -> dict:
    """Unpack OPTL envelope, optionally decrypt v2 E2EE (passphrase or ECDH), decompress gzip, and verify CRC32."""
    inspected = inspect_envelope_header(envelope_bytes)
    meta = inspected["meta"]
    raw_payload = inspected["payload"]

    if inspected["encrypted"]:
        expected_crc = str(meta.get("crc32") or "").lower()
        if expected_crc and crc32_hex(raw_payload) != expected_crc:
            raise FountainCryptoError("DECRYPT_FAILED", "暗号文の CRC32 チェックサムが一致しません。")

        if _AESGCM is None:
            raise FountainCryptoError(
                "CRYPTO_UNAVAILABLE",
                "暗号化データの復号には Python パッケージ 'cryptography' が必要です (pip install cryptography)。",
            )

        iv = base64url_to_bytes(str(meta.get("iv") or ""))
        if not iv or len(iv) != 12:
            raise FountainCryptoError("DECRYPT_FAILED", "暗号化ヘッダの IV が不正です。")

        kdf = meta.get("kdf")
        if kdf == "pbkdf2-sha256":
            if not passphrase:
                raise FountainCryptoError(
                    "PASSPHRASE_REQUIRED",
                    "このデータはパスフレーズで暗号化されています。--passphrase を指定して受信してください。",
                )
            salt = base64url_to_bytes(str(meta.get("salt") or ""))
            if not salt or len(salt) < 8:
                raise FountainCryptoError("DECRYPT_FAILED", "暗号化ヘッダの salt が不正です。")
            key = _derive_passphrase_key(passphrase, salt, int(meta.get("iter") or 120000))
            aad = b"OPTL-E2EE-v2|pbkdf2-sha256"
            encryption_mode = "passphrase"
        elif kdf == "ecdh-p256-hkdf":
            if aes_key is None:
                raise FountainCryptoError(
                    "ECDH_KEY_REQUIRED",
                    "このデータは双方向 ECDH セッション鍵で暗号化されています。",
                )
            key = bytes(aes_key)
            if len(key) != 32:
                raise FountainCryptoError("DECRYPT_FAILED", "ECDH セッション鍵の長さが不正です。")
            aad = b"OPTL-E2EE-v2|ecdh-p256-hkdf"
            encryption_mode = "ecdh"
        else:
            raise FountainCryptoError("DECRYPT_FAILED", f"未対応の鍵導出方式です: {kdf}")

        try:
            plain_inner = _AESGCM(key).decrypt(iv, raw_payload, aad)
        except Exception as exc:
            raise FountainCryptoError(
                "DECRYPT_FAILED",
                "復号に失敗しました。パスフレーズまたはセッション鍵が一致しません。",
            ) from exc

        inner = unpack_envelope(plain_inner)
        return {
            "data": inner["data"],
            "meta": inner["meta"],
            "verified": True,
            "encrypted": True,
            "encryption_mode": encryption_mode,
            "safety_code": meta.get("fp") or None,
            "outer_crc32": meta.get("crc32"),
        }

    if meta.get("compressed"):
        data = gzip.decompress(raw_payload)
    else:
        data = bytes(raw_payload)

    expected_size = meta.get("size")
    if isinstance(expected_size, int) and len(data) != expected_size:
        raise ValueError(f"Decoded size mismatch: expected {expected_size}, got {len(data)}")

    expected_crc = str(meta.get("crc32") or "").lower()
    actual_crc = crc32_hex(data)
    if expected_crc and actual_crc != expected_crc:
        raise ValueError(f"End-to-end CRC32 mismatch: expected {expected_crc}, got {actual_crc}")

    return {
        "data": data,
        "meta": meta,
        "verified": True,
        "encrypted": False,
        "encryption_mode": None,
        "safety_code": None,
        "outer_crc32": meta.get("crc32"),
    }


def create_session_id(length: int = 6) -> str:
    alphabet = string.ascii_lowercase + string.digits
    return "".join(secrets.choice(alphabet) for _ in range(length))


@dataclass
class Droplet:
    seq: int
    K: int
    total_bytes: int
    block_size: int
    session_id: str
    indices: List[int]
    degree: int
    is_systematic: bool
    packet: str
    is_selective_retry: bool = False


class FountainEncoder:
    def __init__(
        self,
        envelope_bytes: bytes,
        *,
        block_size: int = 120,
        session_id: Optional[str] = None,
    ):
        self.envelope = bytes(envelope_bytes)
        self.total_bytes = len(self.envelope)
        if self.total_bytes < 1:
            raise ValueError("Envelope cannot be empty.")
        self.block_size = max(16, min(512, int(block_size)))
        raw_sid = session_id if session_id is not None else create_session_id()
        clean_sid = re.sub(r"[^A-Za-z0-9_-]", "", str(raw_sid)) or "ft"
        self.session_id = clean_sid
        self.K = max(1, math.ceil(self.total_bytes / self.block_size))
        if self.K > MAX_BLOCKS:
            raise ValueError(
                f"Block count K={self.K} exceeds maximum supported limit ({MAX_BLOCKS})."
            )
        self.seq = 0

        self.blocks: List[bytes] = []
        for i in range(self.K):
            start = i * self.block_size
            chunk = self.envelope[start : start + self.block_size]
            if len(chunk) < self.block_size:
                chunk = chunk + (b"\x00" * (self.block_size - len(chunk)))
            self.blocks.append(chunk)

    def encode_droplet(self, seq: int) -> Droplet:
        indices = get_droplet_indices(self.session_id, seq, self.K)
        payload = bytearray(self.block_size)
        for idx in indices:
            xor_into(payload, self.blocks[idx])

        b64 = bytes_to_base64url(bytes(payload))
        body = (
            f"{PROTOCOL_PREFIX}|{self.session_id}|{seq}|{self.K}|"
            f"{self.total_bytes}|{self.block_size}|{b64}"
        )
        checksum = crc32_string_hex(body)
        packet = f"{body}|{checksum}"
        return Droplet(
            seq=seq,
            K=self.K,
            total_bytes=self.total_bytes,
            block_size=self.block_size,
            session_id=self.session_id,
            indices=indices,
            degree=len(indices),
            is_systematic=(seq < self.K),
            packet=packet,
        )

    def next_droplet(self) -> Droplet:
        droplet = self.encode_droplet(self.seq)
        self.seq += 1
        return droplet


def parse_droplet_packet(raw_text: str) -> Optional[dict]:
    if not isinstance(raw_text, str):
        return None
    clean = raw_text.strip()
    if not clean.startswith(f"{PROTOCOL_PREFIX}|"):
        return None

    parts = clean.split("|")
    if len(parts) != 8 or parts[0] != PROTOCOL_PREFIX:
        return None

    prefix, session_id, seq_s, k_s, total_s, bs_s, b64, checksum = parts
    if not session_id or not _HEX8_RE.match(checksum):
        return None

    body = f"{prefix}|{session_id}|{seq_s}|{k_s}|{total_s}|{bs_s}|{b64}"
    if crc32_string_hex(body) != checksum.lower():
        return None

    try:
        seq = int(seq_s)
        K = int(k_s)
        total_bytes = int(total_s)
        block_size = int(bs_s)
    except ValueError:
        return None

    if (
        seq < 0
        or K < 1
        or K > MAX_BLOCKS
        or total_bytes < 1
        or block_size < 16
        or block_size > 512
    ):
        return None

    expected_k = max(1, math.ceil(total_bytes / block_size))
    if K != expected_k:
        return None

    payload = base64url_to_bytes(b64)
    if payload is None or len(payload) != block_size:
        return None

    return {
        "session_id": session_id,
        "seq": seq,
        "K": K,
        "total_bytes": total_bytes,
        "block_size": block_size,
        "payload": payload,
        "indices": get_droplet_indices(session_id, seq, K),
    }


class FountainDecoder:
    """Belief-propagation Peeling Decoder + GF(2) Gauss-Jordan elimination rescue."""

    def __init__(self):
        self.reset()

    def reset(self) -> None:
        self.session_id: Optional[str] = None
        self.K: int = 0
        self.total_bytes: int = 0
        self.block_size: int = 0
        self.solved: Dict[int, bytearray] = {}
        self.pending: List[Tuple[Set[int], bytearray]] = []
        self.seen_seqs: Set[int] = set()
        self.received_droplets: int = 0
        self.useful_droplets: int = 0
        self.started_at: Optional[float] = None
        self.completed_at: Optional[float] = None
        self.assembled_envelope: Optional[bytes] = None
        self._first_unsolved: int = 0
        self._highest_solved: int = -1
        self._highest_seq_seen: int = -1

    def is_complete(self) -> bool:
        return self.K > 0 and len(self.solved) == self.K

    def get_solved_indices(self) -> List[int]:
        return list(self.solved.keys())

    def _advance_first_unsolved(self) -> int:
        while self._first_unsolved < self.K and self._first_unsolved in self.solved:
            self._first_unsolved += 1
        return self._first_unsolved

    def get_missing_indices(self, limit: int = 10) -> List[int]:
        if self.K <= 0:
            return []
        max_items = max(1, int(limit))
        start = self._advance_first_unsolved()
        missing: List[int] = []
        for i in range(start, self.K):
            if i not in self.solved:
                missing.append(i)
                if len(missing) >= max_items:
                    break
        return missing

    def get_confirmed_missing_indices(self, limit: int = 10) -> List[int]:
        """Return only genuinely missing blocks up to the highest seq observed so far."""
        if self.K <= 0 or self._highest_seq_seen < 0:
            return []
        max_items = max(1, int(limit))
        start = self._advance_first_unsolved()
        upper_bound = self.K if self._highest_seq_seen >= self.K - 1 else min(self.K, self._highest_seq_seen + 1)
        missing: List[int] = []
        for i in range(start, upper_bound):
            if i not in self.solved:
                missing.append(i)
                if len(missing) >= max_items:
                    break
        return missing

    def build_progress_ack_packet(self, limit: int = 10) -> Optional[str]:
        if not self.session_id or self.K <= 0:
            return None
        return build_ack_packet(
            self.session_id,
            "P",
            len(self.solved),
            self.K,
            missing=self.get_confirmed_missing_indices(limit),
        )

    def get_stats(self) -> dict:
        now = time.monotonic()
        elapsed_s = ((self.completed_at or now) - self.started_at) if self.started_at else 0.0
        solved_bytes = min(self.total_bytes, len(self.solved) * self.block_size)
        bps = int(solved_bytes / elapsed_s) if elapsed_s > 0 else 0
        first_unsolved = self._advance_first_unsolved()
        return {
            "session_id": self.session_id,
            "K": self.K,
            "total_bytes": self.total_bytes,
            "block_size": self.block_size,
            "solved_count": len(self.solved),
            "highest_solved": (self._highest_solved + 1) if self._highest_solved >= 0 else 0,
            "first_unsolved": (first_unsolved + 1) if first_unsolved < self.K else None,
            "pending_count": len(self.pending),
            "received_droplets": self.received_droplets,
            "useful_droplets": self.useful_droplets,
            "is_complete": self.is_complete(),
            "elapsed_sec": elapsed_s,
            "bytes_per_sec": bps,
        }

    def add_packet(self, raw_text_or_droplet) -> Optional[dict]:
        droplet = (
            parse_droplet_packet(raw_text_or_droplet)
            if isinstance(raw_text_or_droplet, str)
            else raw_text_or_droplet
        )
        if not droplet:
            return None

        sid = droplet["session_id"]
        if self.session_id is None or (self.session_id != sid and not self.is_complete()):
            self.reset()
            self.session_id = sid
            self.K = droplet["K"]
            self.total_bytes = droplet["total_bytes"]
            self.block_size = droplet["block_size"]
            self.started_at = time.monotonic()
        elif self.session_id != sid:
            return {"accepted": False, "reason": "different_session", "is_complete": self.is_complete(), "stats": self.get_stats()}

        if self.is_complete():
            return {"accepted": False, "reason": "already_complete", "is_complete": True, "stats": self.get_stats()}

        seq = droplet["seq"]
        if seq in self.seen_seqs:
            return {"accepted": False, "reason": "duplicate", "seq": seq, "is_complete": False, "stats": self.get_stats()}
        self.seen_seqs.add(seq)
        if seq > self._highest_seq_seen:
            self._highest_seq_seen = seq
        self.received_droplets += 1

        indices: Set[int] = set(droplet["indices"])
        data = bytearray(droplet["payload"])

        for idx in list(indices):
            known = self.solved.get(idx)
            if known is not None:
                xor_into(data, known)
                indices.discard(idx)

        if not indices:
            return {"accepted": False, "reason": "redundant", "seq": seq, "is_complete": False, "stats": self.get_stats()}

        self.useful_droplets += 1
        newly_solved: List[int] = []

        if len(indices) == 1:
            only_idx = next(iter(indices))
            self._resolve_block(only_idx, data, newly_solved)
        else:
            self.pending.append((indices, data))
            remaining = self.K - len(self.solved)
            if 0 < remaining <= 512 and len(self.pending) >= remaining:
                self._try_gaussian_elimination(newly_solved)

        if self.is_complete() and self.assembled_envelope is None:
            self.completed_at = time.monotonic()
            self.assembled_envelope = self._assemble_envelope()

        return {
            "accepted": True,
            "seq": seq,
            "degree": len(droplet["indices"]),
            "newly_solved": newly_solved,
            "is_complete": self.is_complete(),
            "envelope": self.assembled_envelope,
            "stats": self.get_stats(),
        }

    def _resolve_block(self, start_idx: int, start_data: bytearray, newly_solved: List[int]) -> None:
        queue: List[Tuple[int, bytearray]] = [(start_idx, start_data)]
        while queue:
            idx, block_data = queue.pop(0)
            if idx in self.solved:
                continue
            self.solved[idx] = block_data
            if idx > self._highest_solved:
                self._highest_solved = idx
            newly_solved.append(idx)

            next_pending: List[Tuple[Set[int], bytearray]] = []
            for eq_indices, eq_data in self.pending:
                if idx in eq_indices:
                    xor_into(eq_data, block_data)
                    eq_indices.discard(idx)
                if len(eq_indices) == 1:
                    solved_idx = next(iter(eq_indices))
                    queue.append((solved_idx, eq_data))
                elif len(eq_indices) > 1:
                    next_pending.append((eq_indices, eq_data))
            self.pending = next_pending

    def _try_gaussian_elimination(self, newly_solved: List[int]) -> bool:
        unsolved = [i for i in range(self.K) if i not in self.solved]
        num_vars = len(unsolved)
        if num_vars == 0 or len(self.pending) < num_vars:
            return False

        col_map = {blk: col for col, blk in enumerate(unsolved)}
        rows: List[Tuple[int, bytearray]] = []
        for eq_indices, eq_data in self.pending:
            mask = 0
            for idx in eq_indices:
                col = col_map.get(idx)
                if col is not None:
                    mask |= 1 << col
            if mask:
                rows.append((mask, bytearray(eq_data)))

        if len(rows) < num_vars:
            return False

        pivot_row = 0
        for col in range(num_vars):
            bit = 1 << col
            found = -1
            for r in range(pivot_row, len(rows)):
                if rows[r][0] & bit:
                    found = r
                    break
            if found == -1:
                return False

            if found != pivot_row:
                rows[pivot_row], rows[found] = rows[found], rows[pivot_row]

            p_mask, p_data = rows[pivot_row]
            for r in range(len(rows)):
                if r != pivot_row and (rows[r][0] & bit):
                    r_mask, r_data = rows[r]
                    xor_into(r_data, p_data)
                    rows[r] = (r_mask ^ p_mask, r_data)

            pivot_row += 1

        # All remaining unknowns uniquely solved!
        for col, blk_idx in enumerate(unsolved):
            _, solved_data = rows[col]
            if blk_idx not in self.solved:
                self.solved[blk_idx] = solved_data
                if blk_idx > self._highest_solved:
                    self._highest_solved = blk_idx
                newly_solved.append(blk_idx)
        self.pending = []
        return True

    def _assemble_envelope(self) -> bytes:
        chunks = [bytes(self.solved[i]) for i in range(self.K)]
        return b"".join(chunks)[: self.total_bytes]


# --- Duplex ARQ Control Packets (100% wire-compatible with FountainTransport.js) ---
def sanitize_token(value: Optional[str], fallback: str) -> str:
    cleaned = _TOKEN_CLEAN_RE.sub("", str(value or ""))
    return cleaned or fallback


def build_ping_packet(
    peer_id: str,
    seen_peer_id: Optional[str] = None,
    public_key_b64u: Optional[str] = None,
) -> str:
    safe_peer = sanitize_token(peer_id, create_session_id())
    safe_seen = sanitize_token(seen_peer_id, "-") if seen_peer_id else "-"
    if public_key_b64u and _PUBKEY_B64U_RE.match(str(public_key_b64u)):
        body = f"{PING_PREFIX}|{safe_peer}|{safe_seen}|{public_key_b64u}"
        return f"{body}|{crc32_string_hex(body)}"
    body = f"{PING_PREFIX}|{safe_peer}|{safe_seen}"
    return f"{body}|{crc32_string_hex(body)}"


def parse_ping_packet(raw_text: str) -> Optional[dict]:
    if not isinstance(raw_text, str):
        return None
    clean = raw_text.strip()
    if not clean.startswith(f"{PING_PREFIX}|"):
        return None
    parts = clean.split("|")

    # 5-part E2EE format: FT1PING|<peerId>|<seenPeerId>|<pubKeyB64u>|<crc32>
    if len(parts) == 5 and parts[0] == PING_PREFIX:
        prefix, peer_id, seen_raw, pub_b64u, checksum = parts
        if not peer_id or not _PUBKEY_B64U_RE.match(pub_b64u) or not _HEX8_RE.match(checksum):
            return None
        body = f"{prefix}|{peer_id}|{seen_raw}|{pub_b64u}"
        if crc32_string_hex(body) != checksum.lower():
            return None
        return {
            "type": "PING",
            "peer_id": peer_id,
            "seen_peer_id": seen_raw if (seen_raw and seen_raw != "-") else None,
            "public_key": pub_b64u,
        }

    # 4-part plaintext format: FT1PING|<peerId>|<seenPeerId>|<crc32>
    if len(parts) == 4 and parts[0] == PING_PREFIX:
        prefix, peer_id, seen_raw, checksum = parts
        if not peer_id or not _HEX8_RE.match(checksum):
            return None
        body = f"{prefix}|{peer_id}|{seen_raw}"
        if crc32_string_hex(body) != checksum.lower():
            return None
        return {
            "type": "PING",
            "peer_id": peer_id,
            "seen_peer_id": seen_raw if (seen_raw and seen_raw != "-") else None,
            "public_key": None,
        }

    # Legacy 3-part format: FT1PING|<peerId>|<crc32>
    if len(parts) == 3 and parts[0] == PING_PREFIX:
        prefix, peer_id, checksum = parts
        if not peer_id or not _HEX8_RE.match(checksum):
            return None
        body = f"{prefix}|{peer_id}"
        if crc32_string_hex(body) != checksum.lower():
            return None
        return {"type": "PING", "peer_id": peer_id, "seen_peer_id": None, "public_key": None}

    return None


def build_ack_packet(
    session_id: str,
    status: str,
    solved: int,
    K: int,
    *,
    missing: Optional[Sequence[int]] = None,
    data_crc32: Optional[str] = None,
) -> str:
    sid = sanitize_token(session_id, "ft")
    mode = "D" if str(status).upper() == "D" else "P"
    safe_k = max(1, int(K))
    safe_solved = max(0, min(safe_k, int(solved)))

    detail = "-"
    if mode == "D":
        crc = str(data_crc32 or "").lower()
        detail = crc if _HEX8_RE.match(crc) else "-"
    elif missing:
        cleaned: List[int] = []
        for idx in missing:
            if isinstance(idx, int) and 0 <= idx < safe_k and idx not in cleaned:
                cleaned.append(idx)
                if len(cleaned) >= 10:
                    break
        detail = ",".join(str(i) for i in cleaned) if cleaned else "-"

    body = f"{ACK_PREFIX}|{sid}|{mode}|{safe_solved}/{safe_k}|{detail}"
    return f"{body}|{crc32_string_hex(body)}"


def parse_ack_packet(raw_text: str) -> Optional[dict]:
    if not isinstance(raw_text, str):
        return None
    clean = raw_text.strip()
    if not clean.startswith(f"{ACK_PREFIX}|"):
        return None
    parts = clean.split("|")
    if len(parts) != 6 or parts[0] != ACK_PREFIX:
        return None

    prefix, session_id, mode, prog_str, detail, checksum = parts
    if not session_id or mode not in ("P", "D") or not _HEX8_RE.match(checksum):
        return None

    body = f"{prefix}|{session_id}|{mode}|{prog_str}|{detail}"
    if crc32_string_hex(body) != checksum.lower():
        return None

    match = re.match(r"^(\d+)/(\d+)$", prog_str)
    if not match:
        return None
    solved = int(match.group(1))
    K = int(match.group(2))
    if K < 1 or solved < 0 or solved > K:
        return None

    if mode == "D":
        data_crc32 = detail.lower() if _HEX8_RE.match(detail) else None
        return {
            "type": "ACK",
            "status": "D",
            "session_id": session_id,
            "solved": solved,
            "K": K,
            "missing": [],
            "data_crc32": data_crc32,
        }

    missing: List[int] = []
    if detail and detail != "-":
        for tok in detail.split(","):
            if not tok.isdigit():
                return None
            idx = int(tok)
            if 0 <= idx < K and idx not in missing:
                missing.append(idx)

    return {
        "type": "ACK",
        "status": "P",
        "session_id": session_id,
        "solved": solved,
        "K": K,
        "missing": missing,
        "data_crc32": None,
    }


def build_fin_packet(session_id: str) -> str:
    sid = sanitize_token(session_id, "ft")
    body = f"{FIN_PREFIX}|{sid}"
    return f"{body}|{crc32_string_hex(body)}"


def parse_fin_packet(raw_text: str) -> Optional[dict]:
    if not isinstance(raw_text, str):
        return None
    clean = raw_text.strip()
    if not clean.startswith(f"{FIN_PREFIX}|"):
        return None
    parts = clean.split("|")
    if len(parts) != 3 or parts[0] != FIN_PREFIX:
        return None
    prefix, session_id, checksum = parts
    if not session_id or not _HEX8_RE.match(checksum):
        return None
    body = f"{prefix}|{session_id}"
    if crc32_string_hex(body) != checksum.lower():
        return None
    return {"type": "FIN", "session_id": session_id}


def build_bye_packet(peer_id: str) -> str:
    safe_peer = sanitize_token(peer_id, create_session_id())
    body = f"{BYE_PREFIX}|{safe_peer}"
    return f"{body}|{crc32_string_hex(body)}"


def parse_bye_packet(raw_text: str) -> Optional[dict]:
    if not isinstance(raw_text, str):
        return None
    clean = raw_text.strip()
    if not clean.startswith(f"{BYE_PREFIX}|"):
        return None
    parts = clean.split("|")
    if len(parts) != 3 or parts[0] != BYE_PREFIX:
        return None
    prefix, peer_id, checksum = parts
    if not peer_id or not _HEX8_RE.match(checksum):
        return None
    body = f"{prefix}|{peer_id}"
    if crc32_string_hex(body) != checksum.lower():
        return None
    return {"type": "BYE", "peer_id": peer_id}


def build_bye_ack_packet(peer_id: str, target_peer_id: str) -> str:
    safe_peer = sanitize_token(peer_id, create_session_id())
    safe_target = sanitize_token(target_peer_id, "-")
    body = f"{BYEACK_PREFIX}|{safe_peer}|{safe_target}"
    return f"{body}|{crc32_string_hex(body)}"


def parse_bye_ack_packet(raw_text: str) -> Optional[dict]:
    if not isinstance(raw_text, str):
        return None
    clean = raw_text.strip()
    if not clean.startswith(f"{BYEACK_PREFIX}|"):
        return None
    parts = clean.split("|")
    if len(parts) != 4 or parts[0] != BYEACK_PREFIX:
        return None
    prefix, peer_id, target_peer_id, checksum = parts
    if not peer_id or not target_peer_id or not _HEX8_RE.match(checksum):
        return None
    body = f"{prefix}|{peer_id}|{target_peer_id}"
    if crc32_string_hex(body) != checksum.lower():
        return None
    return {"type": "BYEACK", "peer_id": peer_id, "target_peer_id": target_peer_id}


class DuplexArqSender:
    """Systematic Fountain streaming + Selective Repeat ARQ driven by FT1ACK feedback."""

    def __init__(
        self,
        encoder: FountainEncoder,
        expected_data_crc32: Optional[str] = None,
        *,
        retry_cooldown_frames: int = 4,
    ):
        self.encoder = encoder
        self.expected_data_crc32 = expected_data_crc32.lower() if expected_data_crc32 else None
        self.retry_cooldown_frames = max(1, int(retry_cooldown_frames))
        self.peer_solved_count: int = 0
        self.peer_missing: List[int] = []
        self.retry_cursor: int = 0
        self.sent_count: int = 0
        self.selective_retry_count: int = 0
        self.ack_count: int = 0
        self.last_ack_at: Optional[float] = None
        self.delivered: bool = False
        self.delivered_at: Optional[float] = None
        self.delivered_crc32: Optional[str] = None
        self._inject_coded_next: bool = False
        self._last_retry_sent_at: Dict[int, int] = {}

    def handle_ack(self, raw_or_parsed) -> Optional[dict]:
        ack = parse_ack_packet(raw_or_parsed) if isinstance(raw_or_parsed, str) else raw_or_parsed
        if not ack or ack.get("type") != "ACK":
            return None
        if ack["session_id"] != self.encoder.session_id:
            return {"event": "ignored", "reason": "session_mismatch", "ack": ack}
        if self.delivered:
            return {"event": "already_delivered", "ack": ack}

        self.ack_count += 1
        self.last_ack_at = time.monotonic()
        self.peer_solved_count = max(self.peer_solved_count, ack["solved"])

        if ack["status"] == "D":
            if self.expected_data_crc32 and ack["data_crc32"] and ack["data_crc32"] != self.expected_data_crc32:
                return {"event": "crc_mismatch", "ack": ack}
            self.peer_solved_count = self.encoder.K
            self.peer_missing = []
            self.delivered = True
            self.delivered_at = time.monotonic()
            self.delivered_crc32 = ack["data_crc32"] or self.expected_data_crc32
            return {"event": "delivered", "ack": ack}

        if list(self.peer_missing) != list(ack["missing"]):
            self.peer_missing = list(ack["missing"])
            if self.retry_cursor >= len(self.peer_missing):
                self.retry_cursor = 0

        return {"event": "progress", "ack": ack, "missing_count": len(self.peer_missing)}

    def next_droplet(self) -> Optional[Droplet]:
        if self.delivered:
            return None

        enc = self.encoder
        past_systematic = enc.seq >= enc.K

        if past_systematic:
            eligible_missing = self.peer_missing
        else:
            eligible_missing = [
                idx
                for idx in self.peer_missing
                if idx < enc.seq
                and (
                    idx not in self._last_retry_sent_at
                    or (self.sent_count - self._last_retry_sent_at[idx]) >= self.retry_cooldown_frames
                )
            ]

        if eligible_missing and not self._inject_coded_next:
            pick_pos = self.retry_cursor % len(eligible_missing)
            target_idx = eligible_missing[pick_pos]
            self.retry_cursor = (pick_pos + 1) % len(eligible_missing)

            if past_systematic and self.retry_cursor == 0:
                self._inject_coded_next = True

            droplet = enc.encode_droplet(target_idx)
            droplet.is_selective_retry = True
            self._last_retry_sent_at[target_idx] = self.sent_count
            self.sent_count += 1
            self.selective_retry_count += 1
            return droplet

        self._inject_coded_next = False
        droplet = enc.next_droplet()
        droplet.is_selective_retry = False
        self.sent_count += 1
        return droplet

    def get_stats(self) -> dict:
        sent_seq = self.encoder.seq
        confirmed_missing = (
            list(self.peer_missing)
            if sent_seq >= self.encoder.K
            else [idx for idx in self.peer_missing if idx < sent_seq]
        )
        return {
            "session_id": self.encoder.session_id,
            "K": self.encoder.K,
            "sent_seq": sent_seq,
            "sent_count": self.sent_count,
            "selective_retry_count": self.selective_retry_count,
            "ack_count": self.ack_count,
            "peer_solved_count": self.peer_solved_count,
            "peer_missing": confirmed_missing,
            "delivered": self.delivered,
            "delivered_crc32": self.delivered_crc32,
            "last_ack_at": self.last_ack_at,
        }


class OpticalRateController:
    """AIMD congestion control matching FountainTransport.js OpticalRateController."""

    def __init__(
        self,
        *,
        min_fps: int = 2,
        max_fps: int = 18,
        initial_fps: int = 5,
        ssthresh: int = 10,
        stall_timeout_ms: int = 1800,
        duplicate_ack_grace_ms: int = 1100,
        min_window_frames: int = 3,
    ):
        self.min_fps = max(1, int(min_fps))
        self.max_fps = max(self.min_fps, min(30, int(max_fps)))
        self.current_fps = max(self.min_fps, min(self.max_fps, int(initial_fps)))
        self.ssthresh = max(self.min_fps + 1, min(self.max_fps, int(ssthresh)))
        self.stall_timeout_ms = max(500, int(stall_timeout_ms))
        self.duplicate_ack_grace_ms = max(300, int(duplicate_ack_grace_ms))
        self.min_window_frames = max(2, int(min_window_frames))

        self.phase: str = "slow_start"
        self.capture_ratio: float = 1.0
        self.ewma_ratio: float = 1.0
        self.frames_since_eval: int = 0
        self.last_solved_count: int = 0
        self.last_ack_at: Optional[float] = None
        self.last_progress_at: Optional[float] = None
        self.last_stall_backoff_at: float = 0.0
        self.adjustments: int = 0

    @staticmethod
    def _now_ms(now_ms: Optional[float]) -> float:
        return (time.monotonic() * 1000.0) if now_ms is None else float(now_ms)

    def on_frame_sent(self, now_ms: Optional[float] = None) -> None:
        now = self._now_ms(now_ms)
        self.frames_since_eval += 1
        if self.last_ack_at is None:
            self.last_ack_at = now
        if self.last_progress_at is None:
            self.last_progress_at = now

    def on_ack(self, peer_solved_count: int, now_ms: Optional[float] = None) -> dict:
        now = self._now_ms(now_ms)
        solved = max(self.last_solved_count, int(peer_solved_count))
        delta_solved = solved - self.last_solved_count
        if self.last_progress_at is None:
            self.last_progress_at = now

        if delta_solved == 0 and (now - self.last_progress_at) < self.duplicate_ack_grace_ms:
            return {
                "changed": False,
                "prev_fps": self.current_fps,
                "current_fps": self.current_fps,
                "capture_ratio": self.capture_ratio,
                "phase": self.phase,
                "duplicate_ack": True,
            }

        self.last_ack_at = now
        if delta_solved > 0:
            self.last_progress_at = now

        if self.frames_since_eval < self.min_window_frames and delta_solved < self.min_window_frames:
            return {
                "changed": False,
                "prev_fps": self.current_fps,
                "current_fps": self.current_fps,
                "capture_ratio": self.capture_ratio,
                "phase": self.phase,
            }

        window_frames = max(1, self.frames_since_eval)
        ratio = min(1.0, delta_solved / window_frames)
        self.capture_ratio = ratio
        self.ewma_ratio = (0.6 * ratio) + (0.4 * self.ewma_ratio)
        self.last_solved_count = solved
        self.frames_since_eval = 0

        prev_fps = self.current_fps
        next_fps = prev_fps

        if ratio >= 0.80:
            if prev_fps < self.ssthresh:
                next_fps = min(self.max_fps, prev_fps + 2)
                self.phase = "slow_start"
            else:
                next_fps = min(self.max_fps, prev_fps + 1)
                self.phase = "additive_inc"
        elif ratio < 0.55:
            self.ssthresh = max(self.min_fps + 1, int(math.floor(prev_fps * 0.75)))
            next_fps = max(self.min_fps, int(math.floor(prev_fps * 0.7)))
            self.phase = "backoff"
        else:
            self.phase = "cruise"

        self.current_fps = next_fps
        changed = next_fps != prev_fps
        if changed:
            self.adjustments += 1

        return {
            "changed": changed,
            "prev_fps": prev_fps,
            "current_fps": self.current_fps,
            "capture_ratio": ratio,
            "phase": self.phase,
        }

    def on_tick(self, now_ms: Optional[float] = None) -> dict:
        now = self._now_ms(now_ms)
        if (
            self.last_ack_at is not None
            and self.frames_since_eval >= self.min_window_frames
            and (now - self.last_ack_at) >= self.stall_timeout_ms
            and (now - self.last_stall_backoff_at) >= self.stall_timeout_ms
        ):
            self.last_stall_backoff_at = now
            self.frames_since_eval = 0
            prev_fps = self.current_fps
            self.ssthresh = max(self.min_fps + 1, int(math.floor(prev_fps * 0.75)))
            self.current_fps = max(self.min_fps, int(math.floor(prev_fps * 0.7)))
            self.capture_ratio = 0.0
            self.ewma_ratio *= 0.4
            self.phase = "stall_backoff"
            changed = self.current_fps != prev_fps
            if changed:
                self.adjustments += 1
            return {
                "changed": changed,
                "prev_fps": prev_fps,
                "current_fps": self.current_fps,
                "capture_ratio": 0.0,
                "phase": "stall_backoff",
            }
        return {
            "changed": False,
            "prev_fps": self.current_fps,
            "current_fps": self.current_fps,
            "capture_ratio": self.capture_ratio,
            "phase": self.phase,
        }

    def get_interval_ms(self) -> int:
        return max(33, int(round(1000.0 / self.current_fps)))

    def get_state(self) -> dict:
        return {
            "current_fps": self.current_fps,
            "min_fps": self.min_fps,
            "max_fps": self.max_fps,
            "ssthresh": self.ssthresh,
            "phase": self.phase,
            "capture_ratio": self.capture_ratio,
            "ewma_ratio": self.ewma_ratio,
            "adjustments": self.adjustments,
        }
