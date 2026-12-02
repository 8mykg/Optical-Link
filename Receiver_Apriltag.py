import argparse
import sys
import cv2
import numpy as np

DEFAULT_CAMERA_INDEX = 0
DEFAULT_OUTPUT = "restored_file.bin"
GRID_SIZE = 5
HEADER_CELLS = 5  # [chunk_hi, chunk_lo, total_hi, total_lo, payload_len]
BYTES_PER_FRAME = (GRID_SIZE * GRID_SIZE) - HEADER_CELLS

APRIL_DICT = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_APRILTAG_36h11)
APRIL_PARAMS = cv2.aruco.DetectorParameters()
DETECTOR = cv2.aruco.ArucoDetector(APRIL_DICT, APRIL_PARAMS)


def sort_tags_by_position(corners, ids):
    tags = [
        {"id": int(tag_id), "x": float(np.mean(corner[0][:, 0])), "y": float(np.mean(corner[0][:, 1]))}
        for corner, tag_id in zip(corners, ids.flatten())
    ]
    tags.sort(key=lambda t: t["y"])

    sorted_tags = []
    for r in range(GRID_SIZE):
        row_tags = tags[r * GRID_SIZE : (r + 1) * GRID_SIZE]
        row_tags.sort(key=lambda t: t["x"])
        sorted_tags.extend(row_tags)
    return [t["id"] for t in sorted_tags]


def open_camera(camera_index: int):
    if sys.platform == "win32":
        return cv2.VideoCapture(camera_index, cv2.CAP_DSHOW)
    return cv2.VideoCapture(camera_index)


def parse_args():
    parser = argparse.ArgumentParser(description="AprilTag Optical File Receiver")
    parser.add_argument("--camera", type=int, default=DEFAULT_CAMERA_INDEX, help="カメラ番号 (デフォルト: 0)")
    parser.add_argument("--output", default=DEFAULT_OUTPUT, help="復元ファイルの保存先")
    return parser.parse_args()


def main():
    args = parse_args()
    cap = open_camera(args.camera)
    if not cap.isOpened():
        print(f"[ERROR] カメラ {args.camera} を開けませんでした。", file=sys.stderr)
        sys.exit(1)

    received_chunks = {}
    total_chunks = None

    print(f"[AprilTag Receiver] 起動中 (camera={args.camera})... (sキーで保存 / qキーで終了)")

    try:
        while True:
            ret, frame = cap.read()
            if not ret:
                break

            corners, ids, _ = DETECTOR.detectMarkers(frame)

            # 25個ぴったり検知できた場合のみ処理
            if ids is not None and len(ids) == (GRID_SIZE * GRID_SIZE):
                sorted_ids = sort_tags_by_position(corners, ids)

                if all(0 <= val <= 255 for val in sorted_ids):
                    chunk_hi, chunk_lo, total_hi, total_lo, payload_len = sorted_ids[:HEADER_CELLS]
                    chunk_id = (chunk_hi << 8) | chunk_lo
                    packet_total = (total_hi << 8) | total_lo

                    valid_header = (
                        packet_total >= 1
                        and 0 <= chunk_id < packet_total
                        and 1 <= payload_len <= BYTES_PER_FRAME
                    )

                    if valid_header:
                        if total_chunks is None:
                            total_chunks = packet_total

                        if packet_total == total_chunks and chunk_id not in received_chunks:
                            raw_data = sorted_ids[HEADER_CELLS : HEADER_CELLS + payload_len]
                            received_chunks[chunk_id] = bytes(raw_data)
                            print(f"[RECV] [{len(received_chunks)}/{total_chunks}] chunk={chunk_id} ({payload_len} bytes)")
                            cv2.aruco.drawDetectedMarkers(frame, corners, ids)

            status_text = f"Collected: {len(received_chunks)} / {total_chunks if total_chunks else '?'}"
            cv2.putText(frame, status_text, (20, 50), cv2.FONT_HERSHEY_SIMPLEX, 1.0, (0, 255, 0), 2)

            cv2.imshow("AprilTag Receiver", frame)

            key = cv2.waitKey(1) & 0xFF
            if key == ord("q") or key == ord("s"):
                break
            if total_chunks and len(received_chunks) == total_chunks:
                break
    finally:
        cap.release()
        cv2.destroyAllWindows()

    if not received_chunks:
        print("[WARN] 受信したチャンクがありません。")
        return

    full_bytes = bytearray()
    for k in sorted(received_chunks.keys()):
        full_bytes.extend(received_chunks[k])

    with open(args.output, "wb") as f:
        f.write(full_bytes)

    if total_chunks and len(received_chunks) == total_chunks:
        print(f"\n[DONE] 全件復元成功: '{args.output}' ({len(full_bytes)} bytes)")
    else:
        print(f"\n[WARN] 未受信チャンクがありますが途中保存しました: '{args.output}' ({len(received_chunks)}/{total_chunks or '?'})")


if __name__ == "__main__":
    main()
