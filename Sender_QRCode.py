"""
Sender_QRCode.py
Web-compatible Optical Link QR Sender CLI (Fountain FT1 / Classic).

Features (aligned with Web UI):
- Arbitrary binary files (images, audio, text, etc.) with optional Gzip & PBKDF2+AES-256-GCM E2EE
- Web-matching image optimization presets (--image-preset micro-128 .. hq-1600)
- Single QR (1x1) and Multi-QR Grid (2x2 / 3x3 / 4x4 via --grid)
- Integer-snapped crisp QR rendering with LRU cache & anti-bloom Dark Mode (--dark)
- Drift-free deadline FPS pacing with live hotkeys: [d] Dark, [Space] Pause, [+/-] FPS, [q] Quit
"""

from __future__ import annotations

import argparse
import math
import sys
import time
from typing import List, Set

import fountain_transport as ft
import qr_cli_common as common

DEFAULT_TEXT = "Hello Optical Stream via QR Code! Testing Sender_QRCode.py"
DEFAULT_BLOCK_SIZE = 120
DEFAULT_CHUNK_SIZE = 100
DEFAULT_FPS = 5
DEFAULT_SIZE = 560


def parse_args():
    parser = argparse.ArgumentParser(
        description="Optical Link QR Sender (Fountain FT1 / Classic, 100% Web UI compatible)"
    )
    parser.add_argument(
        "--mode",
        choices=("fountain", "classic"),
        default="fountain",
        help="送信プロトコル (fountain: 任意バイナリ・FT1噴水符号 / classic: 固定テキスト分割)",
    )
    parser.add_argument("--text", default=DEFAULT_TEXT, help="送信するテキスト")
    parser.add_argument("--file", default=None, help="送信するファイルのパス (画像・音声・任意バイナリ対応)")
    parser.add_argument(
        "--image-preset",
        choices=tuple(common.IMAGE_PRESETS.keys()),
        default="original",
        help="画像ファイルの自動軽量化プリセット (デフォルト: original)",
    )
    parser.add_argument("--block-size", type=int, default=DEFAULT_BLOCK_SIZE, help="Fountain 1 QRあたりのバイト数 (16-512)")
    parser.add_argument("--chunk-size", type=int, default=DEFAULT_CHUNK_SIZE, help="Classic 1コマあたりの文字数")
    parser.add_argument("--grid", type=int, default=1, choices=(1, 2, 3, 4), help="多重QRグリッド数 NxN (1=単一, 2=2x2, 3=3x3, 4=4x4)")
    parser.add_argument("--compress", action="store_true", help="Gzip自動圧縮を有効にする (小さくなる場合のみ適用)")
    parser.add_argument("--passphrase", default=None, help="パスフレーズ暗号化 (PBKDF2 + AES-256-GCM, 要 cryptography)")
    parser.add_argument("--session-id", default=None, help="Fountain セッションIDを明示指定 (省略時は自動生成)")
    parser.add_argument("--fps", type=int, default=DEFAULT_FPS, help="送信FPS (1-30)")
    parser.add_argument("--size", type=int, default=DEFAULT_SIZE, help="QR表示キャンバスサイズ px (デフォルト: 560)")
    parser.add_argument("--dark", action="store_true", help="ダークモード配色 (#e8e8ec on #09090b) で表示")
    parser.add_argument("--no-hud", action="store_true", help="下部HUDステータスバーを非表示にしてQRのみ表示")
    return parser.parse_args()


def _compose_frame(cv2, np, qr_img, hud_img):
    if hud_img is None:
        return qr_img
    return np.vstack([qr_img, hud_img])


def run_fountain_sender(args, initial_fps: int, size: int):
    mods = common.require_modules([("cv2", "opencv-python"), ("numpy", "numpy"), ("qrcode", "qrcode[pil]")])
    cv2 = mods["cv2"]
    np = mods["numpy"]
    renderer = common.QrGridRenderer(cache_size=256)

    if args.file:
        try:
            prepared = common.prepare_file_payload(args.file, image_preset=args.image_preset)
        except OSError as exc:
            print(f"[ERROR] ファイルを読み込めませんでした: {exc}", file=sys.stderr)
            sys.exit(1)
        raw_bytes = prepared["data"]
        name = prepared["name"]
        mime = prepared["mime"]
        opt_note = prepared["note"]
    else:
        raw_bytes = args.text.encode("utf-8")
        name = "message.txt"
        mime = "text/plain;charset=utf-8"
        opt_note = "text"

    if not raw_bytes:
        print("[ERROR] 送信データが空です。", file=sys.stderr)
        sys.exit(1)

    block_size = max(16, min(512, args.block_size))
    grid_n = max(1, min(4, int(args.grid)))
    qrs_per_frame = grid_n * grid_n

    try:
        packed = ft.pack_envelope(
            raw_bytes,
            name=name,
            mime=mime,
            compress=bool(args.compress),
            passphrase=args.passphrase,
        )
    except Exception as exc:
        print(f"[ERROR] エンベロープ生成に失敗しました: {exc}", file=sys.stderr)
        sys.exit(1)

    encoder = ft.FountainEncoder(
        packed["envelope"],
        block_size=block_size,
        session_id=args.session_id,
    )

    fps = max(1, min(30, initial_fps))
    dark_mode = bool(args.dark)
    paused = False

    comp_tag = f"gzip -{round(packed['saved_ratio'] * 100)}%" if packed["compressed"] else "raw"
    enc_tag = " / E2EE-PASS" if packed["encrypted"] else ""
    theme_tag = "Dark" if dark_mode else "Light"
    est_sec = math.ceil(encoder.K / float(max(1, fps * qrs_per_frame)))
    print(
        f"[FT1 Sender] {name} ({common.format_bytes(packed['original_size'])} -> {common.format_bytes(packed['wire_size'])} "
        f"/ {comp_tag}{enc_tag} / {opt_note}) | sid={encoder.session_id} | K={encoder.K} ({block_size}B/QR) "
        f"| grid={grid_n}x{grid_n} | {fps} FPS (est ~{common.format_eta(est_sec)}) | {theme_tag}"
    )
    print("  Hotkeys: [d] Dark/Light  [Space] Pause/Resume  [+/-] FPS  [q] Quit")

    window_name = "Optical Link - FT1 Sender"
    cv2.namedWindow(window_name, cv2.WINDOW_NORMAL)

    sent_blocks: Set[int] = set()
    active_blocks: Set[int] = set()
    current_droplets: List[ft.Droplet] = []
    started_at = time.perf_counter()
    next_deadline = started_at

    try:
        while True:
            now = time.perf_counter()
            if not current_droplets or (not paused and now >= next_deadline):
                batch = [encoder.next_droplet() for _ in range(qrs_per_frame)]
                current_droplets = batch
                active_blocks = set()
                for d in batch:
                    for idx in d.indices:
                        active_blocks.add(idx + 1)
                        sent_blocks.add(idx + 1)
                next_deadline = now + (1.0 / float(fps))

                first_d = batch[0]
                if first_d.seq < encoder.K or (first_d.seq % max(1, fps * qrs_per_frame) < qrs_per_frame):
                    phase = "sys" if first_d.is_systematic else f"LT deg={first_d.degree}"
                    print(
                        f"\r[TX] seq=#{first_d.seq} ({phase}) | sent={len(sent_blocks)}/{encoder.K} | {fps} FPS   ",
                        end="",
                        flush=True,
                    )

            packets = [d.packet for d in current_droplets]
            qr_img = renderer.render_grid(packets, canvas_size=size, grid_n=grid_n, dark_mode=dark_mode, ecc="L")

            hud = None
            if not args.no_hud:
                last_d = current_droplets[-1]
                phase_tag = "SYSTEMATIC" if last_d.is_systematic else f"LT-CODED (deg={last_d.degree})"
                if paused:
                    phase_tag = "PAUSED"
                rem_blocks = max(0, encoder.K - len(sent_blocks))
                eta = (rem_blocks / float(max(1, fps * qrs_per_frame))) if rem_blocks > 0 else 0.0
                prog = min(1.0, len(sent_blocks) / float(max(1, encoder.K)))
                hud = common.render_hud_strip(
                    qr_img.shape[1],
                    title=f"FT1 TX [{name}]  sid:{encoder.session_id}  {phase_tag}",
                    subtitle=(
                        f"K={encoder.K} ({block_size}B)  grid={grid_n}x{grid_n}  "
                        f"seq=#{last_d.seq}  {fps} FPS  sweep ETA:{common.format_eta(eta)}  "
                        f"{'DARK' if dark_mode else 'LIGHT'}"
                    ),
                    badge="E2EE PASS" if packed["encrypted"] else f"{comp_tag.upper()}",
                    badge_color=common.COLOR_GREEN if packed["encrypted"] else common.COLOR_MUTED,
                    progress=prog,
                    total_blocks=encoder.K,
                    active_blocks=active_blocks,
                    sent_blocks=sent_blocks,
                    hints="[d] Dark/Light   [Space] Pause   [+/-] FPS   [q] Quit",
                )

            cv2.imshow(window_name, _compose_frame(cv2, np, qr_img, hud))

            sleep_ms = 20 if paused else max(1, min(30, int((next_deadline - time.perf_counter()) * 1000)))
            key = cv2.waitKey(sleep_ms) & 0xFF
            if key == ord("q") or key == 27:
                break
            elif key == ord("d"):
                dark_mode = not dark_mode
            elif key == ord(" "):
                paused = not paused
                if not paused:
                    next_deadline = time.perf_counter()
            elif key in (ord("+"), ord("=")):
                fps = min(30, fps + 1)
                next_deadline = time.perf_counter()
            elif key in (ord("-"), ord("_")):
                fps = max(1, fps - 1)
                next_deadline = time.perf_counter()
    finally:
        print()
        cv2.destroyAllWindows()


def run_classic_sender(args, initial_fps: int, size: int):
    mods = common.require_modules([("cv2", "opencv-python"), ("numpy", "numpy"), ("qrcode", "qrcode[pil]")])
    cv2 = mods["cv2"]
    np = mods["numpy"]
    renderer = common.QrGridRenderer(cache_size=256)

    if args.file:
        try:
            with open(args.file, "r", encoding="utf-8") as f:
                data_text = f.read()
        except OSError as exc:
            print(f"[ERROR] ファイルを読み込めませんでした: {exc}", file=sys.stderr)
            sys.exit(1)
    else:
        data_text = args.text

    if not data_text:
        print("[ERROR] 送信データが空です。", file=sys.stderr)
        sys.exit(1)

    chunk_size = max(1, args.chunk_size)
    grid_n = max(1, min(4, int(args.grid)))
    qrs_per_frame = grid_n * grid_n
    total_chunks = math.ceil(len(data_text) / chunk_size)
    fps = max(1, min(30, initial_fps))
    dark_mode = bool(args.dark)
    paused = False

    print(
        f"[Classic Sender] {len(data_text)} chars / {total_chunks} chunks "
        f"| grid={grid_n}x{grid_n} | {fps} FPS (Hotkeys: d / Space / +/- / q)"
    )
    window_name = "Optical Link - Classic QR Sender"
    cv2.namedWindow(window_name, cv2.WINDOW_NORMAL)

    chunk_idx = 0
    sent_blocks: Set[int] = set()
    active_blocks: Set[int] = set()
    current_packets: List[str] = []
    next_deadline = time.perf_counter()

    try:
        while True:
            now = time.perf_counter()
            if not current_packets or (not paused and now >= next_deadline):
                batch: List[str] = []
                active_blocks = set()
                for _ in range(qrs_per_frame):
                    start_idx = chunk_idx * chunk_size
                    end_idx = min(start_idx + chunk_size, len(data_text))
                    payload_text = data_text[start_idx:end_idx]
                    batch.append(f"{chunk_idx + 1}/{total_chunks}|{payload_text}")
                    active_blocks.add(chunk_idx + 1)
                    sent_blocks.add(chunk_idx + 1)
                    chunk_idx = (chunk_idx + 1) % total_chunks
                current_packets = batch
                next_deadline = now + (1.0 / float(fps))

            qr_img = renderer.render_grid(current_packets, canvas_size=size, grid_n=grid_n, dark_mode=dark_mode, ecc="L")
            hud = None
            if not args.no_hud:
                hud = common.render_hud_strip(
                    qr_img.shape[1],
                    title=f"CLASSIC TX  chunks={total_chunks}  {'PAUSED' if paused else 'RUNNING'}",
                    subtitle=f"grid={grid_n}x{grid_n}  {fps} FPS  {'DARK' if dark_mode else 'LIGHT'}",
                    badge="CLASSIC",
                    badge_color=common.COLOR_MUTED,
                    progress=min(1.0, len(sent_blocks) / float(max(1, total_chunks))),
                    total_blocks=total_chunks,
                    active_blocks=active_blocks,
                    sent_blocks=sent_blocks,
                    hints="[d] Dark/Light   [Space] Pause   [+/-] FPS   [q] Quit",
                )
            cv2.imshow(window_name, _compose_frame(cv2, np, qr_img, hud))

            sleep_ms = 20 if paused else max(1, min(30, int((next_deadline - time.perf_counter()) * 1000)))
            key = cv2.waitKey(sleep_ms) & 0xFF
            if key == ord("q") or key == 27:
                break
            elif key == ord("d"):
                dark_mode = not dark_mode
            elif key == ord(" "):
                paused = not paused
                if not paused:
                    next_deadline = time.perf_counter()
            elif key in (ord("+"), ord("=")):
                fps = min(30, fps + 1)
                next_deadline = time.perf_counter()
            elif key in (ord("-"), ord("_")):
                fps = max(1, fps - 1)
                next_deadline = time.perf_counter()
    finally:
        cv2.destroyAllWindows()


def main():
    args = parse_args()
    fps = max(1, min(30, args.fps))
    size = max(240, min(1200, args.size))

    if args.mode == "classic":
        run_classic_sender(args, initial_fps=fps, size=size)
    else:
        run_fountain_sender(args, initial_fps=fps, size=size)


if __name__ == "__main__":
    main()
