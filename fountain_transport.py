"""
fountain_transport.py
Bit-exact Python implementation of Optical Link's Fountain Transport (FT1) protocol,
100% wire-compatible with FountainTransport.js (Web <-> Python <-> Python).

Features:
- Standard library only for core transport (zero external dependencies)
- OPTL binary envelope (metadata + optional gzip compression + end-to-end CRC32)
- Optional PBKDF2-SHA256 + AES-256-GCM passphrase E2EE (v2) when `cryptography` is installed
- Deterministic Mulberry32 PRNG + Robust Soliton degree sampling (bit-exact with JS)
- Systematic Luby Transform (LT) Fountain Encoder
- Belief-propagation Peeling Decoder + GF(2) Gauss-Jordan elimination rescue

Packet wire format (QR-safe ASCII):
  FT1|<sid>|<seq>|<K>|<totalBytes>|<blockSize>|<base64url>|<crc32hex>
"""

from __future__ import annotations

import base64
import gzip
import hashlib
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
MAX_BLOCKS = 250000

_BASE64URL_RE = re.compile(r"^[A-Za-z0-9\-_]*$")
_HEX8_RE = re.compile(r"^[0-9a-fA-F]{8}$")
_SOLITON_CACHE: Dict[int, List[float]] = {}

try:
    _AESGCM = importlib.import_module("cryptography.hazmat.primitives.ciphers.aead").AESGCM
except Exception:  # pragma: no cover - optional dependency
    _AESGCM = None


class FountainCryptoError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def is_crypto_supported() -> bool:
    return _AESGCM is not None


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


def pack_envelope(
    raw_bytes: bytes,
    *,
    name: str = "message.txt",
    mime: Optional[str] = None,
    compress: bool = True,
    passphrase: Optional[str] = None,
    iterations: int = 120000,
) -> dict:
    """Pack raw bytes + metadata into an OPTL envelope (optionally gzipped and/or passphrase-encrypted)."""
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
    }


def unpack_envelope(envelope_bytes: bytes, *, passphrase: Optional[str] = None) -> dict:
    """Unpack OPTL envelope, optionally decrypt v2 passphrase E2EE, decompress gzip, and verify CRC32."""
    inspected = inspect_envelope_header(envelope_bytes)
    meta = inspected["meta"]
    raw_payload = inspected["payload"]

    if inspected["encrypted"]:
        expected_crc = str(meta.get("crc32") or "").lower()
        if expected_crc and crc32_hex(raw_payload) != expected_crc:
            raise FountainCryptoError("DECRYPT_FAILED", "暗号文の CRC32 チェックサムが一致しません。")

        kdf = meta.get("kdf")
        if kdf != "pbkdf2-sha256":
            raise FountainCryptoError("DECRYPT_FAILED", f"Python CLI で未対応の暗号方式です: {kdf}")

        if not passphrase:
            raise FountainCryptoError(
                "PASSPHRASE_REQUIRED",
                "このデータはパスフレーズで暗号化されています。--passphrase を指定して受信してください。",
            )
        if _AESGCM is None:
            raise FountainCryptoError(
                "CRYPTO_UNAVAILABLE",
                "暗号化データの復号には Python パッケージ 'cryptography' が必要です (pip install cryptography)。",
            )

        iv = base64url_to_bytes(str(meta.get("iv") or ""))
        salt = base64url_to_bytes(str(meta.get("salt") or ""))
        if not iv or len(iv) != 12 or not salt or len(salt) < 8:
            raise FountainCryptoError("DECRYPT_FAILED", "暗号化ヘッダの IV または salt が不正です。")

        key = _derive_passphrase_key(passphrase, salt, int(meta.get("iter") or 120000))
        aad = b"OPTL-E2EE-v2|pbkdf2-sha256"
        try:
            plain_inner = _AESGCM(key).decrypt(iv, raw_payload, aad)
        except Exception as exc:
            raise FountainCryptoError("DECRYPT_FAILED", "復号に失敗しました。パスフレーズが一致しません。") from exc

        inner = unpack_envelope(plain_inner)
        return {
            "data": inner["data"],
            "meta": inner["meta"],
            "verified": True,
            "encrypted": True,
            "encryption_mode": "passphrase",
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

    def is_complete(self) -> bool:
        return self.K > 0 and len(self.solved) == self.K

    def get_stats(self) -> dict:
        now = time.monotonic()
        elapsed_s = ((self.completed_at or now) - self.started_at) if self.started_at else 0.0
        solved_bytes = min(self.total_bytes, len(self.solved) * self.block_size)
        bps = int(solved_bytes / elapsed_s) if elapsed_s > 0 else 0
        return {
            "session_id": self.session_id,
            "K": self.K,
            "total_bytes": self.total_bytes,
            "block_size": self.block_size,
            "solved_count": len(self.solved),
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
                newly_solved.append(blk_idx)
        self.pending = []
        return True

    def _assemble_envelope(self) -> bytes:
        chunks = [bytes(self.solved[i]) for i in range(self.K)]
        return b"".join(chunks)[: self.total_bytes]
