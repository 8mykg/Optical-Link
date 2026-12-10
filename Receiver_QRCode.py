"""
Receiver_QRCode.py
Web-compatible Optical Link QR Receiver CLI (Fountain FT1 / Classic auto-detect).

Features (aligned with Web UI):
- Multi-QR grid decoding (pyzbar fast path + OpenCV detectAndDecodeMulti)
- Gamma-2.0 De-Bloom Dark-Mode QR decoding + CLAHE local glare/contrast rescue
- Smoothed Auto-ROI tracking lock (--roi auto|center|full) with green polygon overlays
- Live colored block map (green=solved, orange=confirmed missing), throughput & ETA HUD
- Passphrase E2EE decryption (--passphrase or interactive prompt) & CRC32 verification
- Hotkeys: [r] Cycle ROI mode, [p] Toggle camera preview, [q] Quit
"""

from __future__ import annotations

import argparse
import re
import sys
import time
from typing import Dict, Optional, Set
from urllib.parse import unquote

import fountain_transport as ft
import qr_cli_common as common

DEFAULT_CAMERA_INDEX = 0
DEFAULT_OUTPUT_DIR = "received"


def fnv1a_32_hex(payload: str) -> str:
    """Calculation.js compatible FNV-1a 32-bit checksum."""
    h = 2166136261
    for ch in payload:
        h ^= ord(ch)
        h = (h * 16777619) & 0xFFFFFFFF
    return f"{h:08x}"


def parse_qr_packet(raw_text: str):
    """
    Parse both legacy ("1/3|payload") and Web Calculation.js ("QR|1x1|1/3|encodedPayload|checksum") packets.
    """
    if not raw_text or raw_text.startswith("FT1"):
        return None

    parts = raw_text.split("|")
    if len(parts) >= 5 and re.match(r"^\d+/\d+$", parts[2]):
        checksum = parts[-1]
        if not re.match(r"^[0-9a-fA-F]{8}$", checksum):
            return None
        encoded_payload = "|".join(parts[3:-1])
        if fnv1a_32_hex(encoded_payload) != checksum.lower():
            return None
        idx_str, total_str = parts[2].split("/")
        current_idx, total_chunks = int(idx_str), int(total_str)
        if total_chunks < 1 or current_idx < 1 or current_idx > total_chunks:
            return None
        return current_idx, total_chunks, unquote(encoded_payload)

    match = re.match(r"^(\d+)/(\d+)\|(.*)$", raw_text, re.DOTALL)
    if match:
        current_idx = int(match.group(1))
        total_chunks = int(match.group(2))
        payload = match.group(3)
        if total_chunks < 1 or current_idx < 1 or current_idx > total_chunks:
            return None
        return current_idx, total_chunks, payload

    return None


def parse_args():
    parser = argparse.ArgumentParser(
        description="Optical Link QR Receiver (Fountain FT1 / Classic, 100% Web UI compatible)"
    )
    parser.add_argument("--camera", type=int, default=DEFAULT_CAMERA_INDEX, help="カメラ番号 (デフォルト: 0)")
    parser.add_argument(
        "--protocol",
        choices=("auto", "fountain", "classic"),
        default="auto",
        help="受信プロトコル (デフォルト: auto = FT1/Classic 自動判定)",
    )
    parser.add_argument(
        "--roi",
        choices=common.ROI_MODES,
        default="auto",
        help="スキャン領域 (auto: 自動追尾ロック / center: 中央クロップ / full: 全画面)",
    )
    parser.add_argument("--width", type=int, default=1280, help="カメラ要求幅 (デフォルト: 1280)")
    parser.add_argument("--height", type=int, default=720, help="カメラ要求高さ (デフォルト: 720)")
    parser.add_argument("--camera-fps", type=int, default=30, help="カメラ要求FPS (デフォルト: 30)")
    parser.add_argument(
        "--output-dir",
        default=DEFAULT_OUTPUT_DIR,
        help=f"Fountain 受信ファイルの保存先ディレクトリ (デフォルト: {DEFAULT_OUTPUT_DIR})",
    )
    parser.add_argument("--passphrase", default=None, help="暗号化データの復号パスフレーズ (任意)")
    parser.add_argument("--no-preview", action="store_true", help="カメラ映像を非表示にしてステータスのみ表示 (pキーで切替可)")
    parser.add_argument("--continuous", action="store_true", help="1ファイル復元完了後も次のセッションを連続待機する")
    return parser.parse_args()


def _make_blank_preview(cv2, np, width: int, height: int, message: str):
    canvas = np.empty((height, width, 3), dtype=np.uint8)
    canvas[:, :] = common.COLOR_PANEL
    cv2.putText(
        canvas,
        message,
        (24, height // 2),
        cv2.FONT_HERSHEY_SIMPLEX,
        0.65,
        common.COLOR_MUTED,
        1,
        cv2.LINE_AA,
    )
    return canvas


def main():
    args = parse_args()
    mods = common.require_modules([("cv2", "opencv-python"), ("numpy", "numpy")])
    cv2 = mods["cv2"]
    np = mods["numpy"]

    cap = common.open_camera_optimized(
        args.camera,
        width=args.width,
        height=args.height,
        fps=args.camera_fps,
    )
    if not cap.isOpened():
        print(f"[ERROR] カメラ {args.camera} を開けませんでした。", file=sys.stderr)
        sys.exit(1)

    scanner = common.OpticalQrScanner(roi_mode=args.roi, multi=True)
    fountain_decoder = ft.FountainDecoder()
    received_chunks: Dict[int, str] = {}
    total_chunks: Optional[int] = None
    active_proto: Optional[str] = None
    show_preview = not bool(args.no_preview)
    last_method = "idle"
    completed_sessions: Set[str] = set()

    actual_w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or args.width)
    actual_h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or args.height)
    print(
        f"[QR Receiver] 起動中 (camera={args.camera} {actual_w}x{actual_h} / "
        f"scanner={scanner.backend_label} / roi={scanner.roi_mode} / protocol={args.protocol})"
    )
    print("  Hotkeys: [r] Cycle ROI  [p] Toggle Preview  [q] Quit")

    window_name = "Optical Link - QR Receiver"
    cv2.namedWindow(window_name, cv2.WINDOW_NORMAL)

    try:
        while True:
            ret, frame = cap.read()
            if not ret:
                break

            scan_res = scanner.scan(frame)
            if scan_res.packets:
                last_method = scan_res.method

            for decoded_info in scan_res.packets:
                handled = False

                if args.protocol in ("auto", "fountain") and decoded_info.startswith("FT1|"):
                    # In continuous mode, ignore packets from already-finished sessions
                    parsed_hdr = ft.parse_droplet_packet(decoded_info)
                    if parsed_hdr and parsed_hdr["session_id"] in completed_sessions:
                        handled = True
                    else:
                        res = fountain_decoder.add_packet(parsed_hdr if parsed_hdr else decoded_info)
                        if res is not None:
                            active_proto = "fountain"
                            handled = True
                            if res["accepted"]:
                                st = res["stats"]
                                rem_bytes = max(0, st["total_bytes"] - st["solved_count"] * st["block_size"])
                                eta_s = (rem_bytes / float(st["bytes_per_sec"])) if st["bytes_per_sec"] > 0 else None
                                print(
                                    f"[FT1 RECV] [{st['solved_count']}/{st['K']}] "
                                    f"seq=#{res['seq']} deg={res['degree']} "
                                    f"(eq={st['pending_count']}, {st['bytes_per_sec']} B/s, "
                                    f"ETA {common.format_eta(eta_s)}, {scan_res.method})"
                                )

                if not handled and args.protocol in ("auto", "classic"):
                    parsed = parse_qr_packet(decoded_info)
                    if parsed is not None:
                        active_proto = "classic"
                        current_idx, packet_total, payload = parsed
                        if total_chunks is None:
                            total_chunks = packet_total
                        if packet_total == total_chunks and current_idx not in received_chunks:
                            received_chunks[current_idx] = payload
                            print(f"[CLASSIC RECV] [{len(received_chunks)}/{total_chunks}] chunk={current_idx}")

            # Render preview + HUD
            if show_preview:
                display = frame.copy()
                common.draw_scan_overlays(display, scan_res)
                # Cap display width to 960px for crisp desktop viewing
                dh, dw = display.shape[:2]
                if dw > 960:
                    scale = 960.0 / float(dw)
                    display = cv2.resize(display, (960, int(round(dh * scale))), interpolation=cv2.INTER_AREA)
            else:
                display = _make_blank_preview(cv2, np, 720, 200, "Camera Preview Hidden (Scanning Active - Press [p] to Show)")

            solved_one_based: Set[int] = set()
            missing_one_based: Set[int] = set()
            total_blocks = 0
            prog = 0.0
            badge = f"ROI:{scanner.roi_mode.upper()}"
            badge_color = common.COLOR_GREEN if scan_res.roi_locked else common.COLOR_MUTED

            if active_proto == "fountain":
                st = fountain_decoder.get_stats()
                total_blocks = st["K"]
                solved_one_based = {i + 1 for i in fountain_decoder.solved.keys()}
                missing_one_based = (
                    set()
                    if st["is_complete"]
                    else {i + 1 for i in fountain_decoder.get_confirmed_missing_indices(64)}
                )
                prog = st["solved_count"] / float(max(1, st["K"]))
                rem_bytes = max(0, st["total_bytes"] - st["solved_count"] * st["block_size"])
                eta_s = (rem_bytes / float(st["bytes_per_sec"])) if st["bytes_per_sec"] > 0 else None
                title = f"FT1 RX  sid:{st['session_id'] or '-'}  [{st['solved_count']}/{st['K']}] ({int(prog * 100)}%)"
                subtitle = (
                    f"{st['bytes_per_sec']} B/s  ETA:{common.format_eta(eta_s)}  "
                    f"eq={st['pending_count']}  miss={len(missing_one_based)}  "
                    f"scan={last_method}  {'DARK' if scanner.prefer_inverted else 'LIGHT'}"
                )
            elif active_proto == "classic":
                total_blocks = total_chunks or 0
                solved_one_based = set(received_chunks.keys())
                prog = len(received_chunks) / float(max(1, total_blocks))
                title = f"CLASSIC RX  [{len(received_chunks)}/{total_blocks or '?'}] ({int(prog * 100)}%)"
                subtitle = f"scan={last_method}  {'DARK' if scanner.prefer_inverted else 'LIGHT'}"
            else:
                title = f"WAITING QR ({args.protocol.upper()})"
                subtitle = f"scanner={scanner.backend_label}  roi={scanner.roi_mode}  auto-dark & CLAHE enabled"

            hud = common.render_hud_strip(
                display.shape[1],
                title=title,
                subtitle=subtitle,
                badge=badge,
                badge_color=badge_color,
                progress=prog,
                total_blocks=total_blocks,
                solved_blocks=solved_one_based,
                missing_blocks=missing_one_based,
                hints="[r] Cycle ROI (auto/center/full)   [p] Toggle Preview   [q] Quit",
            )
            cv2.imshow(window_name, np.vstack([display, hud]))

            fountain_done = fountain_decoder.is_complete()
            classic_done = bool(total_chunks and len(received_chunks) == total_chunks)

            if fountain_done and fountain_decoder.assembled_envelope is not None:
                sid_done = fountain_decoder.session_id
                common.finalize_fountain_envelope(
                    fountain_decoder.assembled_envelope,
                    output_dir=args.output_dir,
                    passphrase=args.passphrase,
                )
                if args.continuous:
                    if sid_done:
                        completed_sessions.add(sid_done)
                    fountain_decoder.reset()
                    active_proto = None
                    print("[QR Receiver] 次のセッションを待機中... (qキーで終了)")
                else:
                    break
            elif classic_done:
                full_text = "".join(received_chunks[i] for i in range(1, (total_chunks or 0) + 1))
                print("\n[DONE] Classic QRコードデータ全件復元成功")
                print("--- 復元結果 ---")
                print(full_text)
                if args.continuous:
                    received_chunks.clear()
                    total_chunks = None
                    active_proto = None
                    print("[QR Receiver] 次のセッションを待機中... (qキーで終了)")
                else:
                    break

            key = cv2.waitKey(1) & 0xFF
            if key == ord("q") or key == 27:
                break
            elif key == ord("r"):
                new_mode = scanner.cycle_roi_mode()
                print(f"[ROI] 切替: {new_mode}")
            elif key == ord("p"):
                show_preview = not show_preview
    finally:
        cap.release()
        cv2.destroyAllWindows()

    if not fountain_decoder.is_complete() and fountain_decoder.session_id:
        st = fountain_decoder.get_stats()
        print(f"\n[WARN] FT1 途中終了しました ({st['solved_count']}/{st['K']} blocks 復元済)")
    elif total_chunks and len(received_chunks) < total_chunks and received_chunks:
        print(f"\n[WARN] Classic 途中終了しました ({len(received_chunks)}/{total_chunks} コマ受信)")


if __name__ == "__main__":
    main()
