import argparse
import math
import os
import sys
import cv2
import numpy as np

DEFAULT_FILE_PATH = "input.jpg"
GRID_SIZE = 5
HEADER_CELLS = 5  # [chunk_hi, chunk_lo, total_hi, total_lo, payload_len]
BYTES_PER_FRAME = (GRID_SIZE * GRID_SIZE) - HEADER_CELLS  # 20 bytes/frame
MAX_CHUNKS = 65535
APRIL_DICT = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_APRILTAG_36h11)
DEFAULT_FPS = 30


def generate_apriltag(tag_id, size=80, margin=10):
    # DICT_APRILTAG_36h11 は 0..586 の587種類を持つため 0..255 の全バイトを無損失で表現できる
    valid_id = int(tag_id) & 0xFF
    tag_img = cv2.aruco.generateImageMarker(APRIL_DICT, valid_id, size)
    tag_bgr = cv2.cvtColor(tag_img, cv2.COLOR_GRAY2BGR)
    return cv2.copyMakeBorder(tag_bgr, margin, margin, margin, margin, cv2.BORDER_CONSTANT, value=[255, 255, 255])


def parse_args():
    parser = argparse.ArgumentParser(description="AprilTag Optical File Sender")
    parser.add_argument("--file", default=DEFAULT_FILE_PATH, help="送信するファイルパス")
    parser.add_argument("--fps", type=int, default=DEFAULT_FPS, help="送信FPS (1-60)")
    return parser.parse_args()


def main():
    args = parse_args()
    file_path = args.file
    fps = max(1, min(60, args.fps))

    if not os.path.isfile(file_path):
        print(f"[ERROR] ファイルが見つかりません: {file_path}", file=sys.stderr)
        sys.exit(1)

    with open(file_path, "rb") as f:
        file_bytes = f.read()

    total_bytes = len(file_bytes)
    if total_bytes == 0:
        print("[ERROR] 空のファイルは送信できません。", file=sys.stderr)
        sys.exit(1)

    total_chunks = math.ceil(total_bytes / BYTES_PER_FRAME)
    if total_chunks > MAX_CHUNKS:
        print(f"[ERROR] ファイルサイズが大きすぎます (最大 {MAX_CHUNKS * BYTES_PER_FRAME} bytes)。", file=sys.stderr)
        sys.exit(1)

    print(f"[AprilTag Sender] ファイル: {file_path} ({total_bytes} bytes / 全 {total_chunks} コマ / {fps} FPS)")
    cv2.namedWindow("AprilTag Sender", cv2.WINDOW_NORMAL)

    total_hi = (total_chunks >> 8) & 0xFF
    total_lo = total_chunks & 0xFF

    chunk_idx = 0
    try:
        while True:
            start_idx = chunk_idx * BYTES_PER_FRAME
            chunk_data = file_bytes[start_idx : start_idx + BYTES_PER_FRAME]
            payload_len = len(chunk_data)

            chunk_hi = (chunk_idx >> 8) & 0xFF
            chunk_lo = chunk_idx & 0xFF

            # ヘッダー5マス + データ20マス（0..255 無損失エンコード）
            ids = [chunk_hi, chunk_lo, total_hi, total_lo, payload_len]
            ids.extend(int(b) for b in chunk_data)

            while len(ids) < (GRID_SIZE * GRID_SIZE):
                ids.append(0)

            rows = [
                np.hstack([generate_apriltag(ids[r * GRID_SIZE + c]) for c in range(GRID_SIZE)])
                for r in range(GRID_SIZE)
            ]
            combined = np.vstack(rows)

            cv2.imshow("AprilTag Sender", combined)
            if cv2.waitKey(max(1, int(1000 / fps))) & 0xFF == ord("q"):
                break

            chunk_idx = (chunk_idx + 1) % total_chunks
    finally:
        cv2.destroyAllWindows()


if __name__ == "__main__":
    main()
