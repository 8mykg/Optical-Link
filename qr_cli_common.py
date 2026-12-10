"""
qr_cli_common.py
Shared Web-grade optical QR rendering, multi-QR scanning, de-bloom dark QR decoding,
Auto-ROI tracking, image preset optimization, and HUD helpers for Optical Link Python CLIs.

All optional/native packages (cv2, numpy, qrcode, PIL, pyzbar) are imported dynamically
so pure-Python workflows (such as --loopback-demo and protocol tests) run cleanly
without OpenCV installed and static analyzers report zero missing-import warnings.
"""

from __future__ import annotations

import getpass
import importlib
import io
import math
import mimetypes
import os
import re
import sys
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple

import fountain_transport as ft

# Matches Web UI IMAGE_PRESETS in index.html
IMAGE_PRESETS: Dict[str, Optional[Dict[str, Any]]] = {
    "original": None,
    "micro-128": {"max_dim": 128, "webp_q": 64, "jpeg_q": 68, "tag": "128px"},
    "fast-256": {"max_dim": 256, "webp_q": 70, "jpeg_q": 72, "tag": "256px"},
    "compact-384": {"max_dim": 384, "webp_q": 74, "jpeg_q": 76, "tag": "384px"},
    "auto-512": {"max_dim": 512, "webp_q": 76, "jpeg_q": 78, "tag": "512px"},
    "medium-800": {"max_dim": 800, "webp_q": 82, "jpeg_q": 84, "tag": "800px"},
    "hd-1280": {"max_dim": 1280, "webp_q": 85, "jpeg_q": 86, "tag": "1280px"},
    "hq-1600": {"max_dim": 1600, "webp_q": 88, "jpeg_q": 88, "tag": "1600px"},
}

ROI_MODES = ("auto", "center", "full")

# BGR palette for OpenCV HUD (monochrome + emerald/amber accents, zero emojis)
COLOR_BG = (15, 15, 18)
COLOR_PANEL = (24, 24, 28)
COLOR_BORDER = (52, 52, 60)
COLOR_TEXT = (238, 238, 242)
COLOR_MUTED = (148, 148, 158)
COLOR_GREEN = (110, 198, 52)
COLOR_AMBER = (32, 154, 248)
COLOR_WHITE = (246, 246, 250)
COLOR_SENT = (118, 118, 128)
COLOR_PENDING = (46, 46, 54)
COLOR_RED = (68, 72, 232)


def load_optional_module(module_name: str):
    try:
        return importlib.import_module(module_name)
    except Exception:
        return None


def require_modules(specs: Sequence[Tuple[str, str]]) -> Dict[str, Any]:
    """Import required runtime modules dynamically, exiting with a clear install guide if missing."""
    loaded: Dict[str, Any] = {}
    missing: List[str] = []
    for mod_name, pip_name in specs:
        mod = load_optional_module(mod_name)
        if mod is None:
            missing.append(pip_name)
        else:
            loaded[mod_name] = mod

    if missing:
        print(
            "[ERROR] 必要な Python パッケージがインストールされていません: "
            + ", ".join(missing)
            + "\n以下のコマンドで仮想環境を作成してインストールしてください:\n"
            + "  python3 -m venv .venv\n"
            + "  source .venv/bin/activate\n"
            + "  pip install -r requirements.txt",
            file=sys.stderr,
        )
        sys.exit(1)
    return loaded


def format_bytes(num_bytes: int) -> str:
    n = max(0, int(num_bytes))
    if n < 1024:
        return f"{n} B"
    if n < 1024 * 1024:
        return f"{n / 1024:.1f} KB"
    return f"{n / (1024 * 1024):.2f} MB"


def format_eta(seconds: Optional[float]) -> str:
    if seconds is None or not math.isfinite(seconds) or seconds < 0:
        return "--"
    sec = int(round(seconds))
    if sec < 60:
        return f"{sec}s"
    mins, rem = divmod(sec, 60)
    if mins < 60:
        return f"{mins}m{rem:02d}s"
    hrs, mins = divmod(mins, 60)
    return f"{hrs}h{mins:02d}m"


def safe_output_path(output_dir: str, filename: str) -> str:
    """Sanitize received filename and pick a non-colliding path inside output_dir."""
    os.makedirs(output_dir, exist_ok=True)
    clean_name = os.path.basename(filename or "restored.bin").strip()
    clean_name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", clean_name)
    if not clean_name or clean_name in (".", ".."):
        clean_name = "restored.bin"

    candidate = os.path.join(output_dir, clean_name)
    if not os.path.exists(candidate):
        return candidate

    stem, ext = os.path.splitext(clean_name)
    for n in range(1, 10000):
        numbered = os.path.join(output_dir, f"{stem}_{n}{ext}")
        if not os.path.exists(numbered):
            return numbered
    return candidate


def prepare_file_payload(file_path: str, image_preset: str = "original") -> dict:
    """Load file bytes and optionally optimize images using Web-matching presets when Pillow is installed."""
    with open(file_path, "rb") as f:
        raw_bytes = f.read()

    name = os.path.basename(file_path) or "file.bin"
    guessed_mime, _ = mimetypes.guess_type(name)
    mime = guessed_mime or "application/octet-stream"
    orig_size = len(raw_bytes)

    preset = IMAGE_PRESETS.get(image_preset)
    if not preset or not mime.startswith("image/"):
        return {
            "data": raw_bytes,
            "name": name,
            "mime": mime,
            "original_size": orig_size,
            "optimized_size": orig_size,
            "note": "original",
        }

    pil_image = load_optional_module("PIL.Image")
    pil_ops = load_optional_module("PIL.ImageOps")
    if pil_image is None:
        return {
            "data": raw_bytes,
            "name": name,
            "mime": mime,
            "original_size": orig_size,
            "optimized_size": orig_size,
            "note": "original (Pillow未導入のためリサイズ省略)",
        }

    try:
        img = pil_image.open(io.BytesIO(raw_bytes))
        if pil_ops is not None:
            img = pil_ops.exif_transpose(img)
        src_w, src_h = img.size
        max_dim = int(preset["max_dim"])
        scale = min(1.0, max_dim / float(max(src_w, src_h)))
        dst_w = max(1, int(round(src_w * scale)))
        dst_h = max(1, int(round(src_h * scale)))

        if dst_w != src_w or dst_h != src_h:
            resample = getattr(getattr(pil_image, "Resampling", pil_image), "LANCZOS")
            img = img.resize((dst_w, dst_h), resample)

        candidates: List[Tuple[bytes, str, str, str]] = []
        stem = os.path.splitext(name)[0] or "image"

        # WebP candidate
        try:
            buf_webp = io.BytesIO()
            img_webp = img if img.mode in ("RGB", "RGBA") else img.convert("RGB")
            img_webp.save(buf_webp, format="WEBP", quality=int(preset["webp_q"]), method=4)
            candidates.append((buf_webp.getvalue(), f"{stem}.webp", "image/webp", "WebP"))
        except Exception:
            pass

        # JPEG candidate (flatten alpha on white)
        try:
            buf_jpg = io.BytesIO()
            if img.mode in ("RGBA", "LA") or ("transparency" in img.info):
                bg = pil_image.new("RGB", img.size, (255, 255, 255))
                rgba = img.convert("RGBA")
                bg.paste(rgba, mask=rgba.split()[3])
                img_jpg = bg
            else:
                img_jpg = img.convert("RGB")
            img_jpg.save(buf_jpg, format="JPEG", quality=int(preset["jpeg_q"]), optimize=True)
            candidates.append((buf_jpg.getvalue(), f"{stem}.jpg", "image/jpeg", "JPEG"))
        except Exception:
            pass

        if candidates:
            best_bytes, best_name, best_mime, fmt_label = min(candidates, key=lambda c: len(c[0]))
            if len(best_bytes) < orig_size:
                saved_pct = round((1.0 - (len(best_bytes) / float(orig_size))) * 100.0)
                return {
                    "data": best_bytes,
                    "name": best_name,
                    "mime": best_mime,
                    "original_size": orig_size,
                    "optimized_size": len(best_bytes),
                    "note": f"{dst_w}x{dst_h} {fmt_label} (-{saved_pct}%)",
                }
    except Exception:
        pass

    return {
        "data": raw_bytes,
        "name": name,
        "mime": mime,
        "original_size": orig_size,
        "optimized_size": orig_size,
        "note": "original (元画像の方が軽量)",
    }


def finalize_fountain_envelope(
    envelope: bytes,
    output_dir: str,
    *,
    passphrase: Optional[str] = None,
    aes_key: Optional[bytes] = None,
) -> Optional[dict]:
    """Decrypt (if needed), verify CRC32, save restored file, and print a clean summary."""
    inspected = ft.inspect_envelope_header(envelope)
    active_pass = passphrase
    kdf = inspected["meta"].get("kdf") if inspected["encrypted"] else None
    if inspected["encrypted"] and kdf == "pbkdf2-sha256" and not active_pass and sys.stdin.isatty():
        print("\n[E2EE] パスフレーズ暗号化データを受信しました。復号パスフレーズを入力してください:")
        active_pass = getpass.getpass("Passphrase: ")

    try:
        restored = ft.unpack_envelope(envelope, passphrase=active_pass, aes_key=aes_key)
    except ft.FountainCryptoError as exc:
        print(f"\n[ERROR] 復号できませんでした ({exc.code}): {exc}", file=sys.stderr)
        return None
    except Exception as exc:
        print(f"\n[ERROR] エンベロープ復元エラー: {exc}", file=sys.stderr)
        return None

    meta = restored["meta"]
    data = restored["data"]
    name = meta.get("name") or "restored.bin"
    mime = meta.get("mime") or "application/octet-stream"
    comp_tag = "gzip" if meta.get("compressed") else "raw"
    if restored["encrypted"]:
        mode_tag = restored.get("encryption_mode") or "e2ee"
        fp_tag = f" {restored['safety_code']}" if restored.get("safety_code") else ""
        enc_tag = f" / E2EE {mode_tag.upper()}{fp_tag}"
    else:
        enc_tag = ""

    saved_path = safe_output_path(output_dir, name)
    with open(saved_path, "wb") as f:
        f.write(data)

    print(
        f"\n[DONE] FT1 復元成功 (CRC32 verified{enc_tag} / {comp_tag})"
        f"\n  File : {saved_path} ({format_bytes(len(data))}, {mime})"
        f"\n  CRC32: {meta.get('crc32', '-')}"
    )

    if mime.startswith("text/") and len(data) <= 8192:
        print("--- 復元テキスト ---")
        print(data.decode("utf-8", errors="replace"))

    restored["saved_path"] = saved_path
    return restored


def open_camera_optimized(
    camera_index: int,
    *,
    width: int = 1280,
    height: int = 720,
    fps: int = 30,
):
    """Open webcam with low-latency buffer and 720p/30fps preference matching Web getUserMedia."""
    mods = require_modules([("cv2", "opencv-python")])
    cv2 = mods["cv2"]

    cap = None
    if sys.platform == "darwin":
        cap = cv2.VideoCapture(camera_index, cv2.CAP_AVFOUNDATION)
        if not cap.isOpened():
            cap.release()
            cap = cv2.VideoCapture(camera_index)
    elif sys.platform == "win32":
        cap = cv2.VideoCapture(camera_index, cv2.CAP_DSHOW)
        if not cap.isOpened():
            cap.release()
            cap = cv2.VideoCapture(camera_index)
    else:
        cap = cv2.VideoCapture(camera_index, cv2.CAP_V4L2)
        if not cap.isOpened():
            cap.release()
            cap = cv2.VideoCapture(camera_index)

    if cap and cap.isOpened():
        cap.set(cv2.CAP_PROP_FRAME_WIDTH, int(width))
        cap.set(cv2.CAP_PROP_FRAME_HEIGHT, int(height))
        cap.set(cv2.CAP_PROP_FPS, int(fps))
        try:
            cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
        except Exception:
            pass
        try:
            cap.set(cv2.CAP_PROP_AUTOFOCUS, 1)
        except Exception:
            pass
    return cap


class QrGridRenderer:
    """Fast LRU-cached crisp QR matrix & NxN grid renderer (Light & Web-matched Dark mode)."""

    def __init__(self, cache_size: int = 160):
        mods = require_modules([
            ("cv2", "opencv-python"),
            ("numpy", "numpy"),
            ("qrcode", "qrcode[pil]"),
        ])
        self.cv2 = mods["cv2"]
        self.np = mods["numpy"]
        self.qrcode = mods["qrcode"]
        self.cache_size = max(16, int(cache_size))
        self._cache: OrderedDict[Tuple[str, int, bool, str], Any] = OrderedDict()

    def _ecc_const(self, ecc: str):
        e = str(ecc or "L").upper()
        consts = self.qrcode.constants
        if e == "M":
            return consts.ERROR_CORRECT_M
        if e == "Q":
            return consts.ERROR_CORRECT_Q
        if e == "H":
            return consts.ERROR_CORRECT_H
        return consts.ERROR_CORRECT_L

    def render_single(
        self,
        text: str,
        size: int = 512,
        *,
        dark_mode: bool = False,
        ecc: str = "L",
    ):
        key = (text, int(size), bool(dark_mode), str(ecc).upper())
        cached = self._cache.get(key)
        if cached is not None:
            self._cache.move_to_end(key)
            return cached

        np = self.np
        cv2 = self.cv2
        qr = self.qrcode.QRCode(
            version=None,
            error_correction=self._ecc_const(ecc),
            box_size=1,
            border=4,
        )
        qr.add_data(text)
        qr.make(fit=True)
        matrix = np.asarray(qr.get_matrix(), dtype=np.bool_)
        n = matrix.shape[0]

        if dark_mode:
            # Web-matched anti-bloom dark palette: #e8e8ec on #09090b (BGR)
            fg = np.array([236, 232, 232], dtype=np.uint8)
            bg = np.array([11, 9, 9], dtype=np.uint8)
        else:
            fg = np.array([0, 0, 0], dtype=np.uint8)
            bg = np.array([255, 255, 255], dtype=np.uint8)

        # Integer pixel snapping inside target square canvas (zero fractional module distortion)
        module_px = max(2, int(size) // n)
        qr_px = module_px * n
        img_small = np.empty((n, n, 3), dtype=np.uint8)
        img_small[matrix] = fg
        img_small[~matrix] = bg
        qr_sharp = cv2.resize(img_small, (qr_px, qr_px), interpolation=cv2.INTER_NEAREST)

        canvas = np.empty((size, size, 3), dtype=np.uint8)
        canvas[:, :] = bg
        if qr_px <= size:
            pad = (size - qr_px) // 2
            canvas[pad : pad + qr_px, pad : pad + qr_px] = qr_sharp
        else:
            canvas = cv2.resize(img_small, (size, size), interpolation=cv2.INTER_NEAREST)

        self._cache[key] = canvas
        while len(self._cache) > self.cache_size:
            self._cache.popitem(last=False)
        return canvas

    def render_grid(
        self,
        packets: Sequence[str],
        canvas_size: int = 560,
        *,
        grid_n: int = 1,
        dark_mode: bool = False,
        ecc: str = "L",
    ):
        n = max(1, min(4, int(grid_n)))
        if n == 1:
            pkt = packets[0] if packets else ""
            return self.render_single(pkt, size=canvas_size, dark_mode=dark_mode, ecc=ecc)

        np = self.np
        bg_bgr = (11, 9, 9) if dark_mode else (255, 255, 255)
        gutter = max(8, canvas_size // (n * 18))
        cell_size = max(64, (canvas_size - gutter * (n + 1)) // n)
        total_w = cell_size * n + gutter * (n + 1)

        canvas = np.empty((total_w, total_w, 3), dtype=np.uint8)
        canvas[:, :] = bg_bgr

        idx = 0
        for row in range(n):
            for col in range(n):
                if idx >= len(packets):
                    break
                cell = self.render_single(packets[idx], size=cell_size, dark_mode=dark_mode, ecc=ecc)
                y0 = gutter + row * (cell_size + gutter)
                x0 = gutter + col * (cell_size + gutter)
                canvas[y0 : y0 + cell_size, x0 : x0 + cell_size] = cell
                idx += 1

        if total_w != canvas_size:
            canvas = self.cv2.resize(canvas, (canvas_size, canvas_size), interpolation=self.cv2.INTER_NEAREST)
        return canvas


@dataclass
class ScanResult:
    packets: List[str]
    polygons: List[Any]
    roi_box: Optional[Tuple[int, int, int, int]]
    roi_locked: bool
    dark_detected: bool
    method: str


class OpticalQrScanner:
    """
    Web-grade QR scanner combining:
    - Optional pyzbar fast multi-QR path + OpenCV detectAndDecodeMulti / detectAndDecode
    - Gamma-2.0 De-Bloom + adaptive contrast stretch LUT for Dark-Mode QR codes
    - CLAHE local glare/contrast rescue pass on miss
    - Smoothed Auto-ROI tracking lock (auto / center / full) with 1.1s auto-release
    """

    def __init__(self, *, roi_mode: str = "auto", multi: bool = True):
        mods = require_modules([
            ("cv2", "opencv-python"),
            ("numpy", "numpy"),
        ])
        self.cv2 = mods["cv2"]
        self.np = mods["numpy"]
        self.pyzbar = load_optional_module("pyzbar.pyzbar")

        self.detector = self.cv2.QRCodeDetector()
        self.clahe = self.cv2.createCLAHE(clipLimit=2.2, tileGridSize=(8, 8))

        # Exact match to Web JSQR_DEBLOOM_INV_LUT: round((1 - (i/255)^2) * 255)
        idx = self.np.arange(256, dtype=self.np.float32) / 255.0
        self._debloom_inv_lut = self.np.clip(self.np.round((1.0 - idx * idx) * 255.0), 0, 255).astype(self.np.uint8)

        self.roi_mode: str = roi_mode if roi_mode in ROI_MODES else "auto"
        self.multi: bool = bool(multi)
        self.prefer_inverted: bool = False
        self.frame_idx: int = 0
        self._roi_box: Optional[Tuple[float, float, float, float]] = None
        self._roi_last_hit: float = 0.0
        self._roi_release_sec: float = 1.1

    @property
    def backend_label(self) -> str:
        return "pyzbar+cv2" if self.pyzbar is not None else "cv2-multi"

    def set_roi_mode(self, mode: str) -> str:
        if mode in ROI_MODES:
            self.roi_mode = mode
            self._roi_box = None
        return self.roi_mode

    def cycle_roi_mode(self) -> str:
        pos = ROI_MODES.index(self.roi_mode) if self.roi_mode in ROI_MODES else 0
        self.roi_mode = ROI_MODES[(pos + 1) % len(ROI_MODES)]
        self._roi_box = None
        return self.roi_mode

    def _compute_crop(self, frame_w: int, frame_h: int, now: float) -> Tuple[int, int, int, int, bool]:
        if self.roi_mode == "full":
            return 0, 0, frame_w, frame_h, False

        if self.roi_mode == "center":
            side = int(round(min(frame_w, frame_h) * 0.74))
            x = max(0, (frame_w - side) // 2)
            y = max(0, (frame_h - side) // 2)
            return x, y, side, side, False

        # Auto-ROI tracking lock
        if self._roi_box is not None and (now - self._roi_last_hit) <= self._roi_release_sec:
            rx, ry, rw, rh = self._roi_box
            x = max(0, min(frame_w - 64, int(round(rx))))
            y = max(0, min(frame_h - 64, int(round(ry))))
            w = max(64, min(frame_w - x, int(round(rw))))
            h = max(64, min(frame_h - y, int(round(rh))))
            return x, y, w, h, True

        self._roi_box = None
        return 0, 0, frame_w, frame_h, False

    def _update_auto_roi(self, polygons: Sequence[Any], frame_w: int, frame_h: int, now: float) -> None:
        if self.roi_mode != "auto" or not polygons:
            return
        np = self.np
        xs: List[float] = []
        ys: List[float] = []
        for poly in polygons:
            arr = np.asarray(poly, dtype=np.float32).reshape(-1, 2)
            if arr.size >= 4:
                xs.extend(arr[:, 0].tolist())
                ys.extend(arr[:, 1].tolist())
        if not xs or not ys:
            return

        min_x, max_x = min(xs), max(xs)
        min_y, max_y = min(ys), max(ys)
        bw = max(48.0, max_x - min_x)
        bh = max(48.0, max_y - min_y)
        pad_x = max(36.0, bw * 0.28)
        pad_y = max(36.0, bh * 0.28)

        tx = max(0.0, min_x - pad_x)
        ty = max(0.0, min_y - pad_y)
        tx2 = min(float(frame_w), max_x + pad_x)
        ty2 = min(float(frame_h), max_y + pad_y)
        tw = max(120.0, tx2 - tx)
        th = max(120.0, ty2 - ty)

        # If tracked area covers almost the whole frame, skip ROI cropping overhead
        if tw >= frame_w * 0.90 and th >= frame_h * 0.90:
            self._roi_box = None
            return

        if self._roi_box is None:
            self._roi_box = (tx, ty, tw, th)
        else:
            ox, oy, ow, oh = self._roi_box
            alpha = 0.45
            self._roi_box = (
                ox * (1.0 - alpha) + tx * alpha,
                oy * (1.0 - alpha) + ty * alpha,
                ow * (1.0 - alpha) + tw * alpha,
                oh * (1.0 - alpha) + th * alpha,
            )
        self._roi_last_hit = now

    def _build_debloomed_inverted(self, gray):
        np = self.np
        cv2 = self.cv2
        sample = gray[::4, ::4]
        min_l = int(sample.min()) if sample.size else 0
        max_l = int(sample.max()) if sample.size else 255
        span = max_l - min_l
        if 30 <= span < 235:
            stretched = np.clip((gray.astype(np.float32) - min_l) * (255.0 / span), 0, 255).astype(np.uint8)
        else:
            stretched = gray
        return cv2.LUT(stretched, self._debloom_inv_lut)

    def _decode_image(self, gray_img, ox: int, oy: int) -> Tuple[List[str], List[Any], str]:
        packets: List[str] = []
        polygons: List[Any] = []
        seen: Set[str] = set()
        np = self.np

        # 1. Fast C-level pyzbar multi-QR decoder when available
        if self.pyzbar is not None:
            try:
                symbols = self.pyzbar.decode(gray_img)
                for sym in symbols:
                    raw = sym.data.decode("utf-8", errors="ignore")
                    if raw and raw not in seen:
                        seen.add(raw)
                        packets.append(raw)
                        if getattr(sym, "polygon", None):
                            pts = np.array([[p.x + ox, p.y + oy] for p in sym.polygon], dtype=np.int32)
                            polygons.append(pts)
                if packets:
                    return packets, polygons, "pyzbar"
            except Exception:
                pass

        # 2. OpenCV multi-QR detector (handles 1x1 through 4x4 grids)
        if self.multi:
            try:
                ok, decoded_list, pts_list, _ = self.detector.detectAndDecodeMulti(gray_img)
                if ok and decoded_list is not None:
                    for idx, raw in enumerate(decoded_list):
                        if raw and raw not in seen:
                            seen.add(raw)
                            packets.append(raw)
                            if pts_list is not None and idx < len(pts_list):
                                pts = np.asarray(pts_list[idx], dtype=np.float32).reshape(-1, 2)
                                pts[:, 0] += ox
                                pts[:, 1] += oy
                                polygons.append(pts.astype(np.int32))
                    if packets:
                        return packets, polygons, "cv2-multi"
            except Exception:
                pass

        # 3. Single-QR fallback (often slightly more forgiving on slightly tilted single QRs)
        try:
            raw, pts, _ = self.detector.detectAndDecode(gray_img)
            if raw:
                packets.append(raw)
                if pts is not None:
                    arr = np.asarray(pts, dtype=np.float32).reshape(-1, 2)
                    arr[:, 0] += ox
                    arr[:, 1] += oy
                    polygons.append(arr.astype(np.int32))
                return packets, polygons, "cv2-single"
        except Exception:
            pass

        return [], [], "none"

    def scan(self, frame_bgr) -> ScanResult:
        now = time.monotonic()
        self.frame_idx += 1
        frame_h, frame_w = frame_bgr.shape[:2]

        ox, oy, cw, ch, roi_locked = self._compute_crop(frame_w, frame_h, now)
        crop = frame_bgr[oy : oy + ch, ox : ox + cw] if (cw != frame_w or ch != frame_h) else frame_bgr
        gray = self.cv2.cvtColor(crop, self.cv2.COLOR_BGR2GRAY) if crop.ndim == 3 else crop

        # Primary polarity pass
        primary_img = self._build_debloomed_inverted(gray) if self.prefer_inverted else gray
        packets, polygons, method = self._decode_image(primary_img, ox, oy)
        if packets:
            self._update_auto_roi(polygons, frame_w, frame_h, now)
            return ScanResult(
                packets=packets,
                polygons=polygons,
                roi_box=(ox, oy, cw, ch) if (cw != frame_w or ch != frame_h) else None,
                roi_locked=roi_locked,
                dark_detected=self.prefer_inverted,
                method=f"{method}{'-debloom' if self.prefer_inverted else ''}",
            )

        # Secondary polarity pass (every frame if currently in dark mode, else alternate frames)
        if self.prefer_inverted or (self.frame_idx % 2 == 1):
            alt_invert = not self.prefer_inverted
            alt_img = self._build_debloomed_inverted(gray) if alt_invert else gray
            packets, polygons, method = self._decode_image(alt_img, ox, oy)
            if packets:
                self.prefer_inverted = alt_invert
                self._update_auto_roi(polygons, frame_w, frame_h, now)
                return ScanResult(
                    packets=packets,
                    polygons=polygons,
                    roi_box=(ox, oy, cw, ch) if (cw != frame_w or ch != frame_h) else None,
                    roi_locked=roi_locked,
                    dark_detected=self.prefer_inverted,
                    method=f"{method}{'-debloom' if self.prefer_inverted else ''}",
                )

        # CLAHE glare / low-contrast rescue pass on alternate frames
        if self.frame_idx % 2 == 0:
            clahe_gray = self.clahe.apply(gray)
            rescue_img = self._build_debloomed_inverted(clahe_gray) if self.prefer_inverted else clahe_gray
            packets, polygons, method = self._decode_image(rescue_img, ox, oy)
            if packets:
                self._update_auto_roi(polygons, frame_w, frame_h, now)
                return ScanResult(
                    packets=packets,
                    polygons=polygons,
                    roi_box=(ox, oy, cw, ch) if (cw != frame_w or ch != frame_h) else None,
                    roi_locked=roi_locked,
                    dark_detected=self.prefer_inverted,
                    method=f"{method}-clahe",
                )

        return ScanResult(
            packets=[],
            polygons=[],
            roi_box=(ox, oy, cw, ch) if (cw != frame_w or ch != frame_h) else None,
            roi_locked=roi_locked,
            dark_detected=self.prefer_inverted,
            method="none",
        )


def draw_scan_overlays(frame_bgr, scan_res: ScanResult):
    """Draw green QR polygons and Auto-ROI tracking box on camera frame."""
    mods = require_modules([("cv2", "opencv-python")])
    cv2 = mods["cv2"]

    if scan_res.roi_box is not None:
        rx, ry, rw, rh = scan_res.roi_box
        color = COLOR_GREEN if scan_res.roi_locked else (160, 160, 170)
        cv2.rectangle(frame_bgr, (rx, ry), (rx + rw, ry + rh), color, 1, cv2.LINE_AA)
        label = "AUTO-ROI LOCKED" if scan_res.roi_locked else "ROI CROP"
        cv2.putText(
            frame_bgr,
            label,
            (rx + 6, max(18, ry + 18)),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.48,
            color,
            1,
            cv2.LINE_AA,
        )

    for poly in scan_res.polygons:
        if poly is not None and len(poly) >= 4:
            cv2.polylines(frame_bgr, [poly.reshape((-1, 1, 2))], True, COLOR_GREEN, 2, cv2.LINE_AA)


def render_hud_strip(
    width: int,
    *,
    title: str,
    subtitle: str = "",
    badge: str = "",
    badge_color: Tuple[int, int, int] = COLOR_GREEN,
    progress: float = 0.0,
    total_blocks: int = 0,
    solved_blocks: Optional[Set[int]] = None,
    missing_blocks: Optional[Set[int]] = None,
    active_blocks: Optional[Set[int]] = None,
    sent_blocks: Optional[Set[int]] = None,
    hints: str = "",
    height: int = 104,
):
    """Render a crisp dark bottom HUD strip with progress bar & Web-matched colored block map."""
    mods = require_modules([("cv2", "opencv-python"), ("numpy", "numpy")])
    cv2 = mods["cv2"]
    np = mods["numpy"]

    w = max(320, int(width))
    h = max(84, int(height))
    hud = np.empty((h, w, 3), dtype=np.uint8)
    hud[:, :] = COLOR_BG
    cv2.line(hud, (0, 0), (w, 0), COLOR_BORDER, 1)

    pad_x = 14
    # Row 1: Title + optional badge (e.g. E2EE XXXX-XXXX)
    cv2.putText(hud, title[:72], (pad_x, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.54, COLOR_TEXT, 1, cv2.LINE_AA)
    if badge:
        (tw, _), _ = cv2.getTextSize(badge, cv2.FONT_HERSHEY_SIMPLEX, 0.48, 1)
        bx = max(pad_x, w - pad_x - tw - 12)
        cv2.rectangle(hud, (bx, 6), (w - pad_x, 27), COLOR_PANEL, -1)
        cv2.rectangle(hud, (bx, 6), (w - pad_x, 27), badge_color, 1)
        cv2.putText(hud, badge, (bx + 6, 21), cv2.FONT_HERSHEY_SIMPLEX, 0.48, badge_color, 1, cv2.LINE_AA)

    # Row 2: Subtitle telemetry (speed / ETA / scanner)
    if subtitle:
        cv2.putText(hud, subtitle[:92], (pad_x, 42), cv2.FONT_HERSHEY_SIMPLEX, 0.44, COLOR_MUTED, 1, cv2.LINE_AA)

    # Row 3: Progress bar
    bar_y1, bar_y2 = 50, 58
    bar_w = w - pad_x * 2
    cv2.rectangle(hud, (pad_x, bar_y1), (pad_x + bar_w, bar_y2), COLOR_PENDING, -1)
    clamped = max(0.0, min(1.0, float(progress)))
    fill_w = int(round(bar_w * clamped))
    if fill_w > 0:
        cv2.rectangle(hud, (pad_x, bar_y1), (pad_x + fill_w, bar_y2), COLOR_GREEN, -1)

    # Row 4: Colored Block Map (1-based block indices, matching Web UI #chunk-map colors)
    map_y1, map_y2 = 64, 78
    if total_blocks > 0:
        solved_s = solved_blocks or set()
        missing_s = missing_blocks or set()
        active_s = active_blocks or set()
        sent_s = sent_blocks or set()

        max_cells = min(total_blocks, max(16, bar_w // 6))
        cell_gap = 2
        cell_w = max(3, (bar_w - cell_gap * (max_cells - 1)) // max_cells)
        bucket_size = total_blocks / float(max_cells)

        for c in range(max_cells):
            lo = int(math.floor(c * bucket_size)) + 1
            hi = max(lo, int(math.floor((c + 1) * bucket_size)))
            if c == max_cells - 1:
                hi = total_blocks

            has_active = any(i in active_s for i in range(lo, hi + 1))
            has_missing = any(i in missing_s for i in range(lo, hi + 1))
            all_solved = all(i in solved_s for i in range(lo, hi + 1))
            any_solved = any(i in solved_s for i in range(lo, hi + 1))
            any_sent = any(i in sent_s for i in range(lo, hi + 1))

            if has_active:
                color = COLOR_WHITE
            elif has_missing:
                color = COLOR_AMBER
            elif all_solved:
                color = COLOR_GREEN
            elif any_solved:
                color = (80, 155, 50)
            elif any_sent:
                color = COLOR_SENT
            else:
                color = COLOR_PENDING

            x1 = pad_x + c * (cell_w + cell_gap)
            x2 = min(pad_x + bar_w, x1 + cell_w)
            if x2 > x1:
                cv2.rectangle(hud, (x1, map_y1), (x2, map_y2), color, -1)

    # Row 5: Hotkey hints
    if hints:
        cv2.putText(hud, hints[:105], (pad_x, h - 8), cv2.FONT_HERSHEY_SIMPLEX, 0.40, COLOR_MUTED, 1, cv2.LINE_AA)

    return hud
