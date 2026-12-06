from __future__ import annotations

import argparse
import importlib
import math
import mimetypes
import os
import sys

import fountain_transport as ft

cv2 = None
np = None
qrcode = None


def require_sender_deps():
    global cv2, np, qrcode
    missing = []
    try:
        cv2 = importlib.import_module("cv2")
    except ImportError:
        missing.append("opencv-python")
    try:
        np = importlib.import_module("numpy")
    except ImportError:
        missing.append("numpy")
    try:
        qrcode = importlib.import_module("qrcode")
    except ImportError:
        missing.append("qrcode[pil]")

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

# デフォルト設定
DEFAULT_TEXT = "Hello Optical Stream via QR Code! Testing Sender_QRCode.py"
DEFAULT_BLOCK_SIZE = 120
DEFAULT_CHUNK_SIZE = 100
DEFAULT_FPS = 5
DEFAULT_SIZE = 512


def generate_qr_code(text_data: str, size: int = DEFAULT_SIZE, dark_mode: bool = False):
    """テキストデータから高コントラストなQRコード画像を生成（ライト／ダーク両対応）"""
    qr = qrcode.QRCode(
        version=None,
        error_correction=qrcode.constants.ERROR_CORRECT_L,
        box_size=10,
        border=4,
    )
    qr.add_data(text_data)
    qr.make(fit=True)
    if dark_mode:
        # Web版と統一したダーク配色（白飛びブルームを抑えた #e8e8ec on #09090b）
        fill_color = (232, 232, 236)
        back_color = (9, 9, 11)
    else:
        fill_color = "black"
        back_color = "white"
    img = qr.make_image(fill_color=fill_color, back_color=back_color).convert("RGB")
    img_np = np.array(img)
    img_bgr = cv2.cvtColor(img_np, cv2.COLOR_RGB2BGR)
    return cv2.resize(img_bgr, (size, size), interpolation=cv2.INTER_NEAREST)


def parse_args():
    parser = argparse.ArgumentParser(
        description="Optical Link QR Sender (Fountain FT1 / Classic compatible with Web UI)"
    )
    parser.add_argument(
        "--mode",
        choices=("fountain", "classic"),
        default="fountain",
        help="送信プロトコル (fountain: 任意バイナリ・FT1噴水符号 / classic: 従来の固定テキスト分割)",
    )
    parser.add_argument("--text", default=DEFAULT_TEXT, help="送信するテキスト")
    parser.add_argument("--file", default=None, help="送信するファイルのパス (fountain時は画像・音声・任意バイナリ対応)")
    parser.add_argument("--block-size", type=int, default=DEFAULT_BLOCK_SIZE, help="Fountain 1 QRあたりのバイト数 (16-512)")
    parser.add_argument("--chunk-size", type=int, default=DEFAULT_CHUNK_SIZE, help="Classic 1コマあたりの文字数")
    parser.add_argument("--compress", action="store_true", help="Gzip自動圧縮を有効にする (小さくなる場合のみ適用)")
    parser.add_argument("--passphrase", default=None, help="パスフレーズ暗号化 (PBKDF2 + AES-256-GCM, 要 cryptography)")
    parser.add_argument("--session-id", default=None, help="Fountain セッションIDを明示指定 (省略時は自動生成)")
    parser.add_argument("--fps", type=int, default=DEFAULT_FPS, help="送信FPS (1-30)")
    parser.add_argument("--size", type=int, default=DEFAULT_SIZE, help="QR表示ウィンドウサイズ px (デフォルト: 512)")
    parser.add_argument("--dark", action="store_true", help="ダークモード配色 (黒地・白モジュール) で表示")
    return parser.parse_args()


def run_fountain_sender(args, fps: int, size: int):
    if args.file:
        try:
            with open(args.file, "rb") as f:
                raw_bytes = f.read()
        except OSError as exc:
            print(f"[ERROR] ファイルを読み込めませんでした: {exc}", file=sys.stderr)
            sys.exit(1)
        name = os.path.basename(args.file) or "file.bin"
        guessed_mime, _ = mimetypes.guess_type(name)
        mime = guessed_mime or "application/octet-stream"
    else:
        raw_bytes = args.text.encode("utf-8")
        name = "message.txt"
        mime = "text/plain;charset=utf-8"

    if not raw_bytes:
        print("[ERROR] 送信データが空です。", file=sys.stderr)
        sys.exit(1)

    block_size = max(16, min(512, args.block_size))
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

    comp_tag = f"gzip -{round(packed['saved_ratio'] * 100)}%" if packed["compressed"] else "raw"
    enc_tag = " / E2EE AES-256-GCM" if packed["encrypted"] else ""
    theme_tag = "Dark" if args.dark else "Light"
    print(
        f"[FT1 Sender] {name} ({packed['original_size']} B -> {packed['wire_size']} B / {comp_tag}{enc_tag}) "
        f"| session={encoder.session_id} | K={encoder.K} blocks ({block_size}B/QR) | {fps} FPS | {theme_tag} (qキーで終了)"
    )

    window_name = "Optical Link — FT1 Sender"
    cv2.namedWindow(window_name, cv2.WINDOW_NORMAL)
    wait_ms = max(1, int(1000 / fps))

    try:
        while True:
            droplet = encoder.next_droplet()
            qr_img = generate_qr_code(droplet.packet, size=size, dark_mode=args.dark)
            cv2.imshow(window_name, qr_img)

            phase = "sys" if droplet.is_systematic else f"LT deg={droplet.degree}"
            if droplet.seq < encoder.K or droplet.seq % max(1, fps) == 0:
                print(
                    f"\r[TX] seq=#{droplet.seq} ({phase}) / K={encoder.K}   ",
                    end="",
                    flush=True,
                )

            if cv2.waitKey(wait_ms) & 0xFF == ord("q"):
                break
    finally:
        print()
        cv2.destroyAllWindows()


def run_classic_sender(args, fps: int, size: int):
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
    # UTF-8バイト列ではなく文字単位で分割することで、日本語などのマルチバイト文字破損を防ぐ
    total_chunks = math.ceil(len(data_text) / chunk_size)

    print(f"[QR Sender Classic] 文字数: {len(data_text)} chars / 全 {total_chunks} コマ / {fps} FPS (qキーで終了)")
    window_name = "QR Code Sender"
    cv2.namedWindow(window_name, cv2.WINDOW_NORMAL)
    wait_ms = max(1, int(1000 / fps))

    chunk_idx = 0
    try:
        while True:
            start_idx = chunk_idx * chunk_size
            end_idx = min(start_idx + chunk_size, len(data_text))
            payload_text = data_text[start_idx:end_idx]

            # ヘッダー情報作成: "現在のコマ/全コマ|データ"
            full_payload = f"{chunk_idx + 1}/{total_chunks}|{payload_text}"
            qr_img = generate_qr_code(full_payload, size=size, dark_mode=args.dark)

            cv2.imshow(window_name, qr_img)

            if cv2.waitKey(wait_ms) & 0xFF == ord("q"):
                break

            chunk_idx = (chunk_idx + 1) % total_chunks
    finally:
        cv2.destroyAllWindows()


def main():
    args = parse_args()
    require_sender_deps()
    fps = max(1, min(30, args.fps))
    size = max(200, min(1200, args.size))

    if args.mode == "classic":
        run_classic_sender(args, fps=fps, size=size)
    else:
        run_fountain_sender(args, fps=fps, size=size)


if __name__ == "__main__":
    main()
