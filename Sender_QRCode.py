import argparse
import math
import sys
import cv2
import numpy as np
import qrcode

# デフォルト設定
DEFAULT_TEXT = "Hello Optical Stream via QR Code! Testing Sender_QRCode.py"
DEFAULT_CHUNK_SIZE = 100
DEFAULT_FPS = 5


def generate_qr_code(text_data, size=400):
    """テキストデータからQRコード画像を生成"""
    qr = qrcode.QRCode(
        version=None,
        error_correction=qrcode.constants.ERROR_CORRECT_L,
        box_size=10,
        border=4,
    )
    qr.add_data(text_data)
    qr.make(fit=True)
    img = qr.make_image(fill_color="black", back_color="white").convert("RGB")
    img_np = np.array(img)
    img_bgr = cv2.cvtColor(img_np, cv2.COLOR_RGB2BGR)
    return cv2.resize(img_bgr, (size, size), interpolation=cv2.INTER_NEAREST)


def parse_args():
    parser = argparse.ArgumentParser(description="QR Code Optical Sender")
    parser.add_argument("--text", default=DEFAULT_TEXT, help="送信するテキスト")
    parser.add_argument("--file", default=None, help="送信するテキストファイルのパス")
    parser.add_argument("--chunk-size", type=int, default=DEFAULT_CHUNK_SIZE, help="1コマあたりの文字数")
    parser.add_argument("--fps", type=int, default=DEFAULT_FPS, help="送信FPS (1-30)")
    return parser.parse_args()


def main():
    args = parse_args()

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
    fps = max(1, min(30, args.fps))

    # UTF-8バイト列ではなく文字単位で分割することで、日本語などのマルチバイト文字破損を防ぐ
    total_chunks = math.ceil(len(data_text) / chunk_size)

    print(f"[QR Sender] 文字数: {len(data_text)} chars / 全 {total_chunks} コマ / {fps} FPS (qキーで終了)")
    cv2.namedWindow("QR Code Sender", cv2.WINDOW_NORMAL)

    chunk_idx = 0
    try:
        while True:
            start_idx = chunk_idx * chunk_size
            end_idx = min(start_idx + chunk_size, len(data_text))
            payload_text = data_text[start_idx:end_idx]

            # ヘッダー情報作成: "現在のコマ/全コマ|データ"
            full_payload = f"{chunk_idx + 1}/{total_chunks}|{payload_text}"
            qr_img = generate_qr_code(full_payload)

            cv2.imshow("QR Code Sender", qr_img)

            if cv2.waitKey(max(1, int(1000 / fps))) & 0xFF == ord("q"):
                break

            chunk_idx = (chunk_idx + 1) % total_chunks
    finally:
        cv2.destroyAllWindows()


if __name__ == "__main__":
    main()
