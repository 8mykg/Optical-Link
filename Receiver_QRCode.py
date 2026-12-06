from __future__ import annotations

import argparse
import getpass
import importlib
import os
import re
import sys
from typing import Optional
from urllib.parse import unquote

import fountain_transport as ft

cv2 = None


def require_receiver_deps():
    global cv2
    try:
        cv2 = importlib.import_module("cv2")
    except ImportError:
        print(
            "[ERROR] 必要な Python パッケージ (opencv-python) がインストールされていません。\n"
            "以下のコマンドで仮想環境を作成してインストールしてください:\n"
            "  python3 -m venv .venv\n"
            "  source .venv/bin/activate\n"
            "  pip install -r requirements.txt",
            file=sys.stderr,
        )
        sys.exit(1)

DEFAULT_CAMERA_INDEX = 0
DEFAULT_OUTPUT_DIR = "received"


def fnv1a_32_hex(payload: str) -> str:
    """Calculation.js と互換の FNV-1a 32bit チェックサムを計算"""
    h = 2166136261
    for ch in payload:
        h ^= ord(ch)
        h = (h * 16777619) & 0xFFFFFFFF
    return f"{h:08x}"


def parse_qr_packet(raw_text: str):
    """
    レガシー形式 ("1/3|payload") および
    Web版 Calculation.js 形式 ("QR|1x1|1/3|encodedPayload|checksum") の両方を解析
    """
    if not raw_text:
        return None

    # FT1 パケットは専用パーサに任せる
    if raw_text.startswith("FT1"):
        return None

    # Web版 Calculation.js 形式 (5フィールド以上)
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

    # レガシー Python 形式 ("1/3|payload")
    match = re.match(r"^(\d+)/(\d+)\|(.*)$", raw_text, re.DOTALL)
    if match:
        current_idx = int(match.group(1))
        total_chunks = int(match.group(2))
        payload = match.group(3)
        if total_chunks < 1 or current_idx < 1 or current_idx > total_chunks:
            return None
        return current_idx, total_chunks, payload

    return None


def safe_output_path(output_dir: str, filename: str) -> str:
    """受信ファイル名をサニタイズし、既存ファイルと衝突しない保存パスを生成"""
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


def open_camera(camera_index: int):
    if sys.platform == "win32":
        return cv2.VideoCapture(camera_index, cv2.CAP_DSHOW)
    return cv2.VideoCapture(camera_index)


def detect_qr_auto_invert(detector, frame, prefer_inverted: bool, frame_idx: int):
    """通常QRとダークモード反転QR（黒地・白モジュール）の両方を自動認識"""
    primary = cv2.bitwise_not(frame) if prefer_inverted else frame
    decoded, points, _ = detector.detectAndDecode(primary)
    if decoded:
        return decoded, points, prefer_inverted

    # 未検出時は交互フレームで逆極性を探索（フレームレート低下を抑えつつダークQRを自動捕捉）
    if prefer_inverted or (frame_idx % 2 == 1):
        alt_invert = not prefer_inverted
        alt_frame = cv2.bitwise_not(frame) if alt_invert else frame
        alt_decoded, alt_points, _ = detector.detectAndDecode(alt_frame)
        if alt_decoded:
            return alt_decoded, alt_points, alt_invert

    return "", None, prefer_inverted


def parse_args():
    parser = argparse.ArgumentParser(
        description="Optical Link QR Receiver (Fountain FT1 / Classic auto-detect, Web UI compatible)"
    )
    parser.add_argument("--camera", type=int, default=DEFAULT_CAMERA_INDEX, help="カメラ番号 (デフォルト: 0)")
    parser.add_argument(
        "--protocol",
        choices=("auto", "fountain", "classic"),
        default="auto",
        help="受信プロトコル (デフォルト: auto = FT1/Classic 自動判定)",
    )
    parser.add_argument(
        "--output-dir",
        default=DEFAULT_OUTPUT_DIR,
        help=f"Fountain 受信ファイルの保存先ディレクトリ (デフォルト: {DEFAULT_OUTPUT_DIR})",
    )
    parser.add_argument("--passphrase", default=None, help="暗号化データの復号パスフレーズ (任意)")
    return parser.parse_args()


def finalize_fountain_envelope(envelope: bytes, output_dir: str, passphrase: Optional[str]):
    inspected = ft.inspect_envelope_header(envelope)
    active_pass = passphrase
    if inspected["encrypted"] and not active_pass and sys.stdin.isatty():
        print("\n[E2EE] パスフレーズ暗号化データを受信しました。復号パスフレーズを入力してください:")
        active_pass = getpass.getpass("Passphrase: ")

    try:
        restored = ft.unpack_envelope(envelope, passphrase=active_pass)
    except ft.FountainCryptoError as exc:
        print(f"\n[ERROR] 復号できませんでした ({exc.code}): {exc}", file=sys.stderr)
        return False
    except Exception as exc:
        print(f"\n[ERROR] エンベロープ復元エラー: {exc}", file=sys.stderr)
        return False

    meta = restored["meta"]
    data = restored["data"]
    name = meta.get("name") or "restored.bin"
    mime = meta.get("mime") or "application/octet-stream"
    comp_tag = "gzip" if meta.get("compressed") else "raw"
    enc_tag = " / E2EE AES-256-GCM" if restored["encrypted"] else ""

    saved_path = safe_output_path(output_dir, name)
    with open(saved_path, "wb") as f:
        f.write(data)

    print(
        f"\n[DONE] FT1 復元成功 (CRC32 verified{enc_tag} / {comp_tag})"
        f"\n  File : {saved_path} ({len(data)} B, {mime})"
        f"\n  CRC32: {meta.get('crc32', '-')}"
    )

    if mime.startswith("text/") and len(data) <= 8192:
        print("--- 復元テキスト ---")
        print(data.decode("utf-8", errors="replace"))
    return True


def main():
    args = parse_args()
    require_receiver_deps()
    cap = open_camera(args.camera)
    if not cap.isOpened():
        print(f"[ERROR] カメラ {args.camera} を開けませんでした。", file=sys.stderr)
        sys.exit(1)

    detector = cv2.QRCodeDetector()
    fountain_decoder = ft.FountainDecoder()
    received_chunks = {}
    total_chunks = None
    active_proto = None  # "fountain" | "classic"
    prefer_inverted = False
    frame_idx = 0

    print(f"[QR Receiver] 起動中 (camera={args.camera} / protocol={args.protocol})... (qキーで終了)")

    try:
        while True:
            ret, frame = cap.read()
            if not ret:
                break
            frame_idx += 1

            decoded_info, points, prefer_inverted = detect_qr_auto_invert(
                detector, frame, prefer_inverted, frame_idx
            )

            if decoded_info:
                handled = False

                if args.protocol in ("auto", "fountain") and decoded_info.startswith("FT1|"):
                    res = fountain_decoder.add_packet(decoded_info)
                    if res is not None:
                        active_proto = "fountain"
                        handled = True
                        if res["accepted"]:
                            st = res["stats"]
                            print(
                                f"[FT1 RECV] [{st['solved_count']}/{st['K']}] "
                                f"seq=#{res['seq']} deg={res['degree']} "
                                f"(pending={st['pending_count']}, {st['bytes_per_sec']} B/s)"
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

            if points is not None:
                cv2.polylines(frame, [points.astype(int)], True, (0, 255, 0), 2)

            if active_proto == "fountain":
                st = fountain_decoder.get_stats()
                inv_tag = " [DARK]" if prefer_inverted else ""
                status_text = (
                    f"FT1 [{st['solved_count']}/{st['K']}] "
                    f"eq={st['pending_count']} {st['bytes_per_sec']}B/s{inv_tag}"
                )
            elif active_proto == "classic":
                status_text = f"Classic [{len(received_chunks)}/{total_chunks or '?'}]"
            else:
                status_text = f"Waiting QR ({args.protocol})..."

            cv2.putText(frame, status_text, (20, 44), cv2.FONT_HERSHEY_SIMPLEX, 0.85, (0, 255, 0), 2)
            cv2.imshow("Optical Link — QR Receiver", frame)

            fountain_done = fountain_decoder.is_complete()
            classic_done = bool(total_chunks and len(received_chunks) == total_chunks)
            if fountain_done or classic_done or (cv2.waitKey(1) & 0xFF == ord("q")):
                break
    finally:
        cap.release()
        cv2.destroyAllWindows()

    if fountain_decoder.is_complete() and fountain_decoder.assembled_envelope is not None:
        finalize_fountain_envelope(
            fountain_decoder.assembled_envelope,
            output_dir=args.output_dir,
            passphrase=args.passphrase,
        )
    elif total_chunks and len(received_chunks) == total_chunks:
        full_text = "".join(received_chunks[i] for i in range(1, total_chunks + 1))
        print("\n[DONE] Classic QRコードデータ全件復元成功")
        print("--- 復元結果 ---")
        print(full_text)
    elif fountain_decoder.session_id:
        st = fountain_decoder.get_stats()
        print(f"\n[WARN] FT1 途中終了しました ({st['solved_count']}/{st['K']} blocks 復元済)")
    elif received_chunks:
        print(f"\n[WARN] Classic 途中終了しました ({len(received_chunks)}/{total_chunks or '?'} コマ受信)")


if __name__ == "__main__":
    main()
