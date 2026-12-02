import argparse
import re
import sys
from urllib.parse import unquote
import cv2

DEFAULT_CAMERA_INDEX = 0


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


def open_camera(camera_index: int):
    if sys.platform == "win32":
        return cv2.VideoCapture(camera_index, cv2.CAP_DSHOW)
    return cv2.VideoCapture(camera_index)


def parse_args():
    parser = argparse.ArgumentParser(description="QR Code Optical Receiver")
    parser.add_argument("--camera", type=int, default=DEFAULT_CAMERA_INDEX, help="カメラ番号 (デフォルト: 0)")
    return parser.parse_args()


def main():
    args = parse_args()
    cap = open_camera(args.camera)
    if not cap.isOpened():
        print(f"[ERROR] カメラ {args.camera} を開けませんでした。", file=sys.stderr)
        sys.exit(1)

    detector = cv2.QRCodeDetector()
    received_chunks = {}
    total_chunks = None

    print(f"[QR Receiver] 起動中 (camera={args.camera})... (qキーで終了)")

    try:
        while True:
            ret, frame = cap.read()
            if not ret:
                break

            decoded_info, points, _ = detector.detectAndDecode(frame)

            if decoded_info:
                parsed = parse_qr_packet(decoded_info)
                if parsed is not None:
                    current_idx, packet_total, payload = parsed
                    if total_chunks is None:
                        total_chunks = packet_total

                    if packet_total == total_chunks and current_idx not in received_chunks:
                        received_chunks[current_idx] = payload
                        print(f"[RECV] [{len(received_chunks)}/{total_chunks}] chunk={current_idx}")

            if points is not None:
                cv2.polylines(frame, [points.astype(int)], True, (0, 255, 0), 2)

            status_text = f"Collected: {len(received_chunks)}/{total_chunks if total_chunks else '?'}"
            cv2.putText(frame, status_text, (20, 50), cv2.FONT_HERSHEY_SIMPLEX, 1, (0, 255, 0), 2)

            cv2.imshow("QR Code Receiver", frame)

            if (total_chunks and len(received_chunks) == total_chunks) or (cv2.waitKey(1) & 0xFF == ord("q")):
                break
    finally:
        cap.release()
        cv2.destroyAllWindows()

    if total_chunks and len(received_chunks) == total_chunks:
        full_text = "".join(received_chunks[i] for i in range(1, total_chunks + 1))
        print("\n[DONE] QRコードデータ全件復元成功")
        print("--- 復元結果 ---")
        print(full_text)
    elif received_chunks:
        print(f"\n[WARN] 途中終了しました ({len(received_chunks)}/{total_chunks or '?'} コマ受信)")


if __name__ == "__main__":
    main()
