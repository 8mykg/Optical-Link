"""
Duplex_QRCode.py
Web-compatible Optical Link Duplex ARQ + ECDH P-256 E2EE + AIMD Auto-FPS CLI.

100% wire-compatible with Optical Link Web UI (QR Code + Duplex Mode ON):
- Mutual visibility handshake via FT1PING (SEARCHING -> ONE-WAY -> MUTUAL LOCKED)
- Automatic ephemeral NIST P-256 ECDH + HKDF-SHA256 + AES-256-GCM E2EE with 8-digit Safety Code
  (auto-enabled when `cryptography` is installed unless --no-e2ee is passed; gracefully interoperates
   with plaintext peers as well)
- Selective Repeat ARQ via FT1ACK (progress + confirmed missing blocks + CRC32 delivery confirmation)
- AIMD Auto-FPS congestion control (OpticalRateController) dynamically matching camera capture rate
- Graceful link teardown via FT1FIN + FT1BYE / FT1BYEACK (auto-disconnect on completion by default)
- Built-in headless --loopback-demo self-test (no camera / OpenCV required)
"""

from __future__ import annotations

import argparse
import os
import sys
import time
from typing import Dict, List, Optional, Set

import fountain_transport as ft
import qr_cli_common as common

DEFAULT_TEXT = "Hello Optical Duplex ARQ + ECDH E2EE from Python CLI!"
DEFAULT_BLOCK_SIZE = 120
DEFAULT_FPS = 5
DEFAULT_CAMERA_INDEX = 0
DEFAULT_OUTPUT_DIR = "received"


def parse_args():
    parser = argparse.ArgumentParser(
        description="Optical Link Duplex QR CLI (Selective Repeat ARQ + ECDH P-256 E2EE + AIMD Auto-FPS)"
    )
    parser.add_argument(
        "--role",
        choices=("sender", "receiver"),
        default="sender",
        help="役割 (sender: 送信側 / receiver: 受信側)",
    )
    parser.add_argument("--text", default=DEFAULT_TEXT, help="[sender] 送信するテキスト")
    parser.add_argument("--file", default=None, help="[sender] 送信するファイルのパス")
    parser.add_argument(
        "--image-preset",
        choices=tuple(common.IMAGE_PRESETS.keys()),
        default="original",
        help="[sender] 画像ファイルの自動軽量化プリセット (デフォルト: original)",
    )
    parser.add_argument("--block-size", type=int, default=DEFAULT_BLOCK_SIZE, help="[sender] 1 QRあたりのバイト数 (16-512)")
    parser.add_argument("--grid", type=int, default=1, choices=(1, 2, 3, 4), help="[sender] 多重QRグリッド数 NxN (デフォルト: 1)")
    parser.add_argument("--compress", action="store_true", help="[sender] Gzip自動圧縮を有効にする")
    parser.add_argument("--fps", type=int, default=DEFAULT_FPS, help="[sender] 初期FPS (1-30, デフォルト: 5)")
    parser.add_argument("--min-fps", type=int, default=2, help="[sender] AIMD 最小FPS (デフォルト: 2)")
    parser.add_argument("--max-fps", type=int, default=18, help="[sender] AIMD 最大FPS (デフォルト: 18)")
    parser.add_argument("--no-auto-fps", action="store_true", help="[sender] AIMD Auto-FPS を無効化し固定FPSで送信する")
    parser.add_argument("--no-e2ee", action="store_true", help="ECDH P-256 E2EE を無効化し平文で双方向通信する")
    parser.add_argument("--passphrase", default=None, help="[receiver] パスフレーズ暗号化データ受信時の復号キー (任意)")
    parser.add_argument("--camera", type=int, default=DEFAULT_CAMERA_INDEX, help="カメラ番号 (デフォルト: 0)")
    parser.add_argument("--width", type=int, default=1280, help="カメラ要求幅 (デフォルト: 1280)")
    parser.add_argument("--height", type=int, default=720, help="カメラ要求高さ (デフォルト: 720)")
    parser.add_argument("--camera-fps", type=int, default=30, help="カメラ要求FPS (デフォルト: 30)")
    parser.add_argument(
        "--roi",
        choices=common.ROI_MODES,
        default="auto",
        help="スキャン領域 (auto: 自動追尾ロック / center: 中央クロップ / full: 全画面)",
    )
    parser.add_argument("--qr-size", type=int, default=480, help="左側QR表示パネルのサイズ px (デフォルト: 480)")
    parser.add_argument("--dark", action="store_true", help="ダークモード配色 (#e8e8ec on #09090b) でQR表示")
    parser.add_argument("--no-preview", action="store_true", help="カメラ映像を非表示にする (pキーで切替可)")
    parser.add_argument("--output-dir", default=DEFAULT_OUTPUT_DIR, help=f"[receiver] 保存先ディレクトリ (デフォルト: {DEFAULT_OUTPUT_DIR})")
    parser.add_argument("--no-auto-disconnect", action="store_true", help="送受信完了後の自動BYE切断を無効化する")
    parser.add_argument(
        "--loopback-demo",
        action="store_true",
        help="カメラ不要のヘッドレス双方向 ARQ (+ ECDH E2EE) 自己診断デモを実行する",
    )
    return parser.parse_args()


def run_loopback_demo(args) -> int:
    """Headless end-to-end Duplex ARQ + AIMD (+ ECDH P-256 E2EE) self-test without camera/OpenCV."""
    use_e2ee = (not args.no_e2ee) and ft.is_ecdh_supported()
    peer_a = ft.create_session_id(6)
    peer_b = ft.create_session_id(6)

    print(f"[Duplex Loopback] Start | peerA={peer_a} peerB={peer_b} | E2EE={'ECDH-P256' if use_e2ee else 'PLAINTEXT'}")
    if not args.no_e2ee and not ft.is_ecdh_supported():
        print("[Duplex Loopback] Note: 'cryptography' 未導入のため平文モードで実行します (pip install cryptography で ECDH E2EE 有効)")

    # 1. Mutual FT1PING + optional ECDH P-256 key exchange
    kp_a = ft.generate_ecdh_key_pair() if use_e2ee else None
    kp_b = ft.generate_ecdh_key_pair() if use_e2ee else None

    ping_a1 = ft.build_ping_packet(peer_a, None, kp_a["public_key_b64u"] if kp_a else None)
    parsed_a1 = ft.parse_ping_packet(ping_a1)
    assert parsed_a1 and parsed_a1["peer_id"] == peer_a

    ping_b1 = ft.build_ping_packet(peer_b, parsed_a1["peer_id"], kp_b["public_key_b64u"] if kp_b else None)
    parsed_b1 = ft.parse_ping_packet(ping_b1)
    assert parsed_b1 and parsed_b1["peer_id"] == peer_b and parsed_b1["seen_peer_id"] == peer_a

    ping_a2 = ft.build_ping_packet(peer_a, parsed_b1["peer_id"], kp_a["public_key_b64u"] if kp_a else None)
    parsed_a2 = ft.parse_ping_packet(ping_a2)
    assert parsed_a2 and parsed_a2["seen_peer_id"] == peer_b

    sess_a = ft.derive_ecdh_session_key(kp_a, parsed_b1["public_key"]) if (use_e2ee and kp_a and parsed_b1["public_key"]) else None
    sess_b = ft.derive_ecdh_session_key(kp_b, parsed_a1["public_key"]) if (use_e2ee and kp_b and parsed_a1["public_key"]) else None
    if sess_a and sess_b:
        assert sess_a["safety_code"] == sess_b["safety_code"], "ECDH safety code mismatch"
        assert sess_a["aes_key"] == sess_b["aes_key"], "ECDH derived AES key mismatch"
        print(f"[Duplex Loopback] MUTUAL LOCKED | E2EE Safety Code: {sess_a['safety_code']}")
    else:
        print("[Duplex Loopback] MUTUAL LOCKED | Plaintext link")

    # 2. Pack payload + initialize Encoder, DuplexArqSender, OpticalRateController, Decoder
    # Mix readable UTF-8 text + incompressible deterministic bytes so K >= 14 even with gzip enabled
    rng = ft.mulberry32(0x20261210)
    incompressible = bytes(int(rng() * 256) & 0xFF for _ in range(1100))
    header_bytes = (
        "Optical Link Python Duplex ARQ Self-Test Payload (日本語テスト)\n"
        "End-to-end CRC32, Selective Repeat ARQ & AIMD verification.\n"
    ).encode("utf-8")
    raw_bytes = header_bytes + incompressible
    packed = ft.pack_envelope(
        raw_bytes,
        name="duplex_demo.bin",
        mime="application/octet-stream",
        compress=True,
        aes_key=sess_a["aes_key"] if sess_a else None,
        safety_code=sess_a["safety_code"] if sess_a else None,
    )
    encoder = ft.FountainEncoder(packed["envelope"], block_size=max(32, min(80, args.block_size)), session_id="dpxpy1")
    arq = ft.DuplexArqSender(encoder, expected_data_crc32=packed["meta"]["crc32"], retry_cooldown_frames=3)
    rate_ctrl = ft.OpticalRateController(initial_fps=5, min_fps=2, max_fps=16, ssthresh=9, min_window_frames=2)
    decoder = ft.FountainDecoder()

    sim_now_ms = 1000.0
    dropped = 0
    delivered_result = None

    for step in range(encoder.K * 8 + 30):
        droplet = arq.next_droplet()
        if droplet is None:
            break
        sim_now_ms += rate_ctrl.get_interval_ms()
        rate_ctrl.on_frame_sent(sim_now_ms)

        # Deterministic ~30% optical drop during first sweep to exercise Selective Repeat & AIMD
        is_dropped = (step % 10 in (1, 4, 7)) and (not droplet.is_selective_retry or step % 4 == 1)
        if is_dropped:
            dropped += 1
            continue

        rx_res = decoder.add_packet(droplet.packet)
        if rx_res is None:
            continue

        if decoder.is_complete() and decoder.assembled_envelope is not None:
            restored = ft.unpack_envelope(
                decoder.assembled_envelope,
                aes_key=sess_b["aes_key"] if sess_b else None,
            )
            done_ack = ft.build_ack_packet(
                encoder.session_id,
                "D",
                encoder.K,
                encoder.K,
                data_crc32=restored.get("outer_crc32") or restored["meta"].get("crc32"),
            )
            ack_evt = arq.handle_ack(done_ack)
            assert ack_evt and ack_evt["event"] == "delivered", f"Unexpected ACK-D event: {ack_evt}"
            fin_pkt = ft.build_fin_packet(encoder.session_id)
            parsed_fin = ft.parse_fin_packet(fin_pkt)
            assert parsed_fin and parsed_fin["session_id"] == encoder.session_id
            delivered_result = restored
            break

        # Periodic FT1ACK(P) feedback every 2 received packets
        if decoder.received_droplets % 2 == 0:
            ack_p = decoder.build_progress_ack_packet(limit=10)
            if ack_p:
                arq.handle_ack(ack_p)
                rate_ctrl.on_ack(arq.peer_solved_count, sim_now_ms)

    assert delivered_result is not None, "Duplex loopback failed to complete delivery"
    assert delivered_result["data"] == raw_bytes, "Restored bytes mismatch"
    assert delivered_result["verified"] is True

    # 3. Graceful FT1BYE / FT1BYEACK teardown
    bye_pkt = ft.build_bye_packet(peer_a)
    parsed_bye = ft.parse_bye_packet(bye_pkt)
    assert parsed_bye and parsed_bye["peer_id"] == peer_a
    bye_ack = ft.build_bye_ack_packet(peer_b, parsed_bye["peer_id"])
    parsed_bye_ack = ft.parse_bye_ack_packet(bye_ack)
    assert parsed_bye_ack and parsed_bye_ack["target_peer_id"] == peer_a

    stats = arq.get_stats()
    rate_state = rate_ctrl.get_state()
    print(
        f"[Duplex Loopback] PASS | K={encoder.K} | sent={stats['sent_count']} "
        f"| retries={stats['selective_retry_count']} | dropped={dropped} "
        f"| AIMD={rate_state['current_fps']}fps ({rate_state['phase']}, adj={rate_state['adjustments']}) "
        f"| CRC32={delivered_result['meta']['crc32']} | BYE/BYEACK OK"
    )
    return 0


def _render_side_by_side(cv2, np, left_img, right_img, target_h: int):
    lh, lw = left_img.shape[:2]
    rh, rw = right_img.shape[:2]
    if lh != target_h:
        left_resized = cv2.resize(left_img, (int(round(lw * (target_h / float(lh)))), target_h), interpolation=cv2.INTER_NEAREST)
    else:
        left_resized = left_img

    right_w = max(320, int(round(rw * (target_h / float(max(1, rh))))))
    right_resized = cv2.resize(right_img, (right_w, target_h), interpolation=cv2.INTER_AREA)

    divider = np.empty((target_h, 2, 3), dtype=np.uint8)
    divider[:, :] = common.COLOR_BORDER
    return np.hstack([left_resized, divider, right_resized])


def _make_hidden_cam_panel(cv2, np, width: int, height: int, link_label: str):
    panel = np.empty((height, width, 3), dtype=np.uint8)
    panel[:, :] = common.COLOR_PANEL
    cv2.putText(panel, "CAMERA PREVIEW HIDDEN", (28, height // 2 - 14), cv2.FONT_HERSHEY_SIMPLEX, 0.65, common.COLOR_TEXT, 1, cv2.LINE_AA)
    cv2.putText(panel, f"Scanning Active ({link_label}) - Press [p] to show", (28, height // 2 + 16), cv2.FONT_HERSHEY_SIMPLEX, 0.48, common.COLOR_MUTED, 1, cv2.LINE_AA)
    return panel


def run_live_duplex(args) -> int:
    mods = common.require_modules([
        ("cv2", "opencv-python"),
        ("numpy", "numpy"),
        ("qrcode", "qrcode[pil]"),
    ])
    cv2 = mods["cv2"]
    np = mods["numpy"]

    role = args.role
    use_e2ee = (not args.no_e2ee) and ft.is_ecdh_supported()
    if not args.no_e2ee and not ft.is_ecdh_supported():
        print("[WARN] 'cryptography' 未導入のため ECDH E2EE は無効化されます (pip install cryptography で有効化)。")

    # Prepare sender payload upfront (actual OPTL envelope is packed after ECDH handshake so session key is used)
    raw_bytes = b""
    payload_name = "message.txt"
    payload_mime = "text/plain;charset=utf-8"
    opt_note = "text"
    if role == "sender":
        if args.file:
            try:
                prepared = common.prepare_file_payload(args.file, image_preset=args.image_preset)
            except OSError as exc:
                print(f"[ERROR] ファイルを読み込めませんでした: {exc}", file=sys.stderr)
                return 1
            raw_bytes = prepared["data"]
            payload_name = prepared["name"]
            payload_mime = prepared["mime"]
            opt_note = prepared["note"]
        else:
            raw_bytes = args.text.encode("utf-8")
        if not raw_bytes:
            print("[ERROR] 送信データが空です。", file=sys.stderr)
            return 1

    cap = common.open_camera_optimized(args.camera, width=args.width, height=args.height, fps=args.camera_fps)
    if not cap.isOpened():
        print(f"[ERROR] カメラ {args.camera} を開けませんでした。", file=sys.stderr)
        return 1

    renderer = common.QrGridRenderer(cache_size=256)
    scanner = common.OpticalQrScanner(roi_mode=args.roi, multi=True)

    my_peer_id = ft.create_session_id(6)
    ecdh_key_pair = ft.generate_ecdh_key_pair() if use_e2ee else None
    ecdh_session: Optional[dict] = None
    peer_id: Optional[str] = None
    peer_pub_b64u: Optional[str] = None
    peer_sees_me = False

    phase = "handshake"  # handshake | active | fin_hold | bye_wait | bye_ack_hold | done
    dark_mode = bool(args.dark)
    show_preview = not bool(args.no_preview)
    auto_disconnect = not bool(args.no_auto_disconnect)
    auto_fps = not bool(args.no_auto_fps)
    grid_n = max(1, min(4, int(args.grid)))
    qrs_per_frame = grid_n * grid_n
    qr_size = max(280, min(720, int(args.qr_size)))

    # Sender state
    packed: Optional[dict] = None
    encoder: Optional[ft.FountainEncoder] = None
    arq_sender: Optional[ft.DuplexArqSender] = None
    rate_ctrl: Optional[ft.OpticalRateController] = None
    current_droplets: List[ft.Droplet] = []
    sent_blocks: Set[int] = set()
    active_blocks: Set[int] = set()
    tx_started_at: Optional[float] = None
    next_tx_deadline: float = 0.0

    # Receiver state
    decoder = ft.FountainDecoder()
    rx_done_ack: Optional[str] = None
    rx_saved_info: Optional[dict] = None
    rx_fin_received = False

    # Teardown timers
    phase_deadline: float = 0.0
    bye_target_peer: Optional[str] = None

    def current_link_label() -> str:
        if peer_id and peer_sees_me:
            return "MUTUAL LOCKED"
        if peer_id:
            return "ONE-WAY"
        return "SEARCHING"

    def maybe_derive_ecdh() -> None:
        nonlocal ecdh_session
        if ecdh_session is not None or ecdh_key_pair is None or not peer_pub_b64u:
            return
        try:
            ecdh_session = ft.derive_ecdh_session_key(ecdh_key_pair, peer_pub_b64u)
            print(f"[E2EE] ECDH P-256 鍵確立完了 | Safety Code: {ecdh_session['safety_code']} (相手画面と一致確認)")
        except Exception as exc:
            print(f"[WARN] ECDH 鍵導出に失敗しました: {exc}", file=sys.stderr)

    def start_sender_stream() -> None:
        nonlocal packed, encoder, arq_sender, rate_ctrl, phase, tx_started_at, next_tx_deadline
        packed = ft.pack_envelope(
            raw_bytes,
            name=payload_name,
            mime=payload_mime,
            compress=bool(args.compress),
            aes_key=ecdh_session["aes_key"] if ecdh_session else None,
            safety_code=ecdh_session["safety_code"] if ecdh_session else None,
        )
        encoder = ft.FountainEncoder(packed["envelope"], block_size=max(16, min(512, args.block_size)))
        arq_sender = ft.DuplexArqSender(encoder, expected_data_crc32=packed["meta"]["crc32"], retry_cooldown_frames=4)
        init_fps = max(1, min(30, int(args.fps)))
        rate_ctrl = ft.OpticalRateController(
            min_fps=max(1, min(init_fps, int(args.min_fps))),
            max_fps=max(init_fps, min(30, int(args.max_fps))),
            initial_fps=init_fps,
            ssthresh=max(init_fps + 1, min(14, int(args.max_fps))),
        )
        phase = "active"
        tx_started_at = time.monotonic()
        next_tx_deadline = time.perf_counter()
        enc_label = f"E2EE {ecdh_session['safety_code']}" if ecdh_session else "PLAINTEXT"
        print(
            f"[DUPLEX TX] Start | {payload_name} ({common.format_bytes(packed['original_size'])} -> "
            f"{common.format_bytes(packed['wire_size'])} / {opt_note}) | sid={encoder.session_id} "
            f"| K={encoder.K} | grid={grid_n}x{grid_n} | {enc_label} | AIMD={'ON' if auto_fps else 'OFF'}"
        )

    print(
        f"[Duplex QR] role={role} | me={my_peer_id} | scanner={scanner.backend_label} "
        f"| roi={scanner.roi_mode} | E2EE={'ON' if use_e2ee else 'OFF'}"
    )
    print("  Hotkeys: [p] Toggle Preview  [d] Dark/Light  [r] Cycle ROI  [b] Graceful BYE  [q] Quit")

    window_name = f"Optical Link - Duplex QR ({role.upper()})"
    cv2.namedWindow(window_name, cv2.WINDOW_NORMAL)

    try:
        while True:
            ret, frame = cap.read()
            if not ret:
                break

            now_mono = time.monotonic()
            now_perf = time.perf_counter()
            scan_res = scanner.scan(frame)

            # Process every decoded QR packet in frame
            for pkt in scan_res.packets:
                # 1. Graceful teardown control packets
                bye = ft.parse_bye_packet(pkt)
                if bye and bye["peer_id"] != my_peer_id:
                    bye_target_peer = bye["peer_id"]
                    if phase not in ("bye_ack_hold", "done"):
                        print(f"[BYE] 相手 ({bye_target_peer}) から切断要求を受信 -> FT1BYEACK 送信中")
                        phase = "bye_ack_hold"
                        phase_deadline = now_mono + 1.2
                    continue

                bye_ack = ft.parse_bye_ack_packet(pkt)
                if bye_ack and bye_ack["peer_id"] != my_peer_id and bye_ack["target_peer_id"] == my_peer_id:
                    if phase == "bye_wait":
                        print(f"[BYEACK] 相手 ({bye_ack['peer_id']}) が切断を確認 -> 終了します")
                        phase = "done"
                        break
                    continue

                # 2. Mutual visibility + ECDH handshake packet
                ping = ft.parse_ping_packet(pkt)
                if ping and ping["peer_id"] != my_peer_id:
                    if peer_id != ping["peer_id"]:
                        peer_id = ping["peer_id"]
                        print(f"[LINK] 相手を検知: peer={peer_id}")
                    if ping.get("public_key") and peer_pub_b64u != ping["public_key"]:
                        peer_pub_b64u = ping["public_key"]
                        maybe_derive_ecdh()
                    if ping.get("seen_peer_id") == my_peer_id:
                        if not peer_sees_me:
                            peer_sees_me = True
                            print(f"[LINK] MUTUAL LOCKED (me={my_peer_id} <-> peer={peer_id})")
                    if phase == "handshake" and peer_sees_me:
                        # Start transfer once mutual lock is established (and ECDH derived if peer sent key)
                        if (not peer_pub_b64u) or (not use_e2ee) or (ecdh_session is not None):
                            if role == "sender":
                                start_sender_stream()
                            else:
                                phase = "active"
                                print("[DUPLEX RX] MUTUAL LOCKED -> FT1 データパケット待機中...")
                    continue

                # 3. Sender receives FT1ACK(P/D)
                if role == "sender" and arq_sender is not None:
                    ack = ft.parse_ack_packet(pkt)
                    if ack:
                        evt = arq_sender.handle_ack(ack)
                        if evt and evt["event"] == "progress":
                            if auto_fps and rate_ctrl is not None:
                                r_res = rate_ctrl.on_ack(arq_sender.peer_solved_count)
                                if r_res["changed"]:
                                    print(
                                        f"\n[AIMD] FPS {r_res['prev_fps']} -> {r_res['current_fps']} "
                                        f"(capture={round(r_res['capture_ratio'] * 100)}%, {r_res['phase']})"
                                    )
                        elif evt and evt["event"] == "delivered":
                            print(
                                f"\n[DELIVERED] 相手が全 {encoder.K} ブロック復元・CRC32検証を完了 "
                                f"(crc32={arq_sender.delivered_crc32}) -> FT1FIN 送信"
                            )
                            phase = "fin_hold"
                            phase_deadline = now_mono + 1.5
                        elif evt and evt["event"] == "crc_mismatch":
                            print("\n[WARN] FT1ACK(D) の CRC32 が一致しませんでした。", file=sys.stderr)
                        continue

                # 4. Receiver receives FT1FIN and FT1 droplets
                if role == "receiver":
                    fin = ft.parse_fin_packet(pkt)
                    if fin and decoder.session_id and fin["session_id"] == decoder.session_id:
                        if not rx_fin_received:
                            rx_fin_received = True
                            print(f"[FIN] 送信側から完了確認 (sid={fin['session_id']}) を受信")
                            if auto_disconnect and phase == "active" and rx_done_ack:
                                phase = "bye_wait"
                                phase_deadline = now_mono + 2.2
                        continue

                    if pkt.startswith("FT1|") and phase in ("handshake", "active"):
                        if phase == "handshake":
                            phase = "active"
                        res = decoder.add_packet(pkt)
                        if res and res["accepted"]:
                            st = res["stats"]
                            print(
                                f"\r[DUPLEX RX] [{st['solved_count']}/{st['K']}] seq=#{res['seq']} "
                                f"miss={len(decoder.get_confirmed_missing_indices(10))} {st['bytes_per_sec']} B/s   ",
                                end="",
                                flush=True,
                            )
                            if decoder.is_complete() and decoder.assembled_envelope is not None and rx_done_ack is None:
                                print()
                                restored = common.finalize_fountain_envelope(
                                    decoder.assembled_envelope,
                                    output_dir=args.output_dir,
                                    passphrase=args.passphrase,
                                    aes_key=ecdh_session["aes_key"] if ecdh_session else None,
                                )
                                rx_saved_info = restored
                                crc_out = (
                                    (restored.get("outer_crc32") or restored["meta"].get("crc32"))
                                    if restored
                                    else None
                                )
                                rx_done_ack = ft.build_ack_packet(
                                    decoder.session_id or "ft",
                                    "D",
                                    decoder.K,
                                    decoder.K,
                                    data_crc32=crc_out,
                                )
                                print(f"[ACK-D] 復元完了通知を表示中: {rx_done_ack}")

            if phase == "done":
                break

            # Advance timed teardown phases
            if phase == "fin_hold" and now_mono >= phase_deadline:
                if auto_disconnect:
                    print("[BYE] 自動切断 (FT1BYE) を送信中...")
                    phase = "bye_wait"
                    phase_deadline = now_mono + 2.4
                else:
                    phase = "done"
                    break
            elif phase == "bye_wait" and now_mono >= phase_deadline:
                print("[BYE] 切断タイムアウト完了 -> 終了します")
                phase = "done"
                break
            elif phase == "bye_ack_hold" and now_mono >= phase_deadline:
                phase = "done"
                break

            # Sender AIMD stall check & droplet stepping
            if role == "sender" and phase == "active" and arq_sender is not None and rate_ctrl is not None:
                if auto_fps:
                    t_res = rate_ctrl.on_tick()
                    if t_res["changed"]:
                        print(f"\n[AIMD] ACK停滞により減速: {t_res['prev_fps']} -> {t_res['current_fps']} FPS")
                if not current_droplets or now_perf >= next_tx_deadline:
                    batch: List[ft.Droplet] = []
                    for _ in range(qrs_per_frame):
                        d = arq_sender.next_droplet()
                        if d is None:
                            break
                        batch.append(d)
                    if batch:
                        current_droplets = batch
                        active_blocks = set()
                        for d in batch:
                            for idx in d.indices:
                                active_blocks.add(idx + 1)
                                sent_blocks.add(idx + 1)
                        rate_ctrl.on_frame_sent()
                        cur_fps = max(1, rate_ctrl.current_fps)
                        next_tx_deadline = now_perf + (1.0 / float(cur_fps))

            # Select TX QR payload(s) for left panel
            tx_packets: List[str]
            tx_grid = 1
            tx_ecc = "M"
            if phase == "bye_wait":
                tx_packets = [ft.build_bye_packet(my_peer_id)]
            elif phase == "bye_ack_hold":
                tx_packets = [ft.build_bye_ack_packet(my_peer_id, bye_target_peer or "-")]
            elif phase == "fin_hold" and encoder is not None:
                tx_packets = [ft.build_fin_packet(encoder.session_id)]
            elif phase == "handshake":
                tx_packets = [
                    ft.build_ping_packet(
                        my_peer_id,
                        peer_id,
                        ecdh_key_pair["public_key_b64u"] if ecdh_key_pair else None,
                    )
                ]
            elif role == "sender" and current_droplets:
                tx_packets = [d.packet for d in current_droplets]
                tx_grid = grid_n
                tx_ecc = "L"
            elif role == "receiver":
                if rx_done_ack:
                    tx_packets = [rx_done_ack]
                else:
                    ack_p = decoder.build_progress_ack_packet(limit=10)
                    tx_packets = [
                        ack_p
                        if ack_p
                        else ft.build_ping_packet(
                            my_peer_id,
                            peer_id,
                            ecdh_key_pair["public_key_b64u"] if ecdh_key_pair else None,
                        )
                    ]
            else:
                tx_packets = [
                    ft.build_ping_packet(
                        my_peer_id,
                        peer_id,
                        ecdh_key_pair["public_key_b64u"] if ecdh_key_pair else None,
                    )
                ]

            qr_img = renderer.render_grid(
                tx_packets,
                canvas_size=qr_size,
                grid_n=tx_grid,
                dark_mode=dark_mode,
                ecc=tx_ecc,
            )

            if show_preview:
                cam_panel = frame.copy()
                common.draw_scan_overlays(cam_panel, scan_res)
            else:
                cam_panel = _make_hidden_cam_panel(cv2, np, int(qr_size * 1.33), qr_size, current_link_label())

            body_img = _render_side_by_side(cv2, np, qr_img, cam_panel, target_h=qr_size)

            # Build HUD telemetry & colored block map
            link_lbl = current_link_label()
            badge = f"E2EE {ecdh_session['safety_code']}" if ecdh_session else link_lbl
            badge_col = common.COLOR_GREEN if (ecdh_session or peer_sees_me) else common.COLOR_AMBER

            total_blocks = 0
            solved_set: Set[int] = set()
            missing_set: Set[int] = set()
            active_set: Set[int] = set()
            sent_set: Set[int] = set()
            prog = 0.0

            if role == "sender" and arq_sender is not None and encoder is not None:
                st = arq_sender.get_stats()
                total_blocks = encoder.K
                missing_set = {i + 1 for i in st["peer_missing"]}
                if st["delivered"]:
                    solved_set = set(range(1, total_blocks + 1))
                    missing_set = set()
                else:
                    limit = min(total_blocks, st["peer_solved_count"] + len(missing_set))
                    solved_set = {i for i in range(1, limit + 1) if i not in missing_set}
                active_set = active_blocks if phase == "active" else set()
                sent_set = sent_blocks
                prog = st["peer_solved_count"] / float(max(1, total_blocks))
                elapsed = max(0.001, now_mono - (tx_started_at or now_mono))
                est_bps = int((st["peer_solved_count"] * encoder.block_size) / elapsed) if st["peer_solved_count"] > 0 else 0
                rem_b = max(0, (total_blocks - st["peer_solved_count"]) * encoder.block_size)
                eta_s = (rem_b / float(est_bps)) if est_bps > 0 else None
                fps_now = rate_ctrl.current_fps if rate_ctrl else args.fps
                aimd_ph = rate_ctrl.phase if rate_ctrl else "fixed"
                title = (
                    f"DUPLEX TX [{payload_name}]  {link_lbl}  "
                    f"ACK:{st['peer_solved_count']}/{total_blocks} ({int(prog * 100)}%)"
                )
                subtitle = (
                    f"FPS:{fps_now} ({aimd_ph})  retry:{st['selective_retry_count']}  "
                    f"miss:{len(missing_set)}  {est_bps} B/s  ETA:{common.format_eta(eta_s)}  "
                    f"me:{my_peer_id} peer:{peer_id or '-'}"
                )
            elif role == "receiver" and decoder.session_id:
                st = decoder.get_stats()
                total_blocks = st["K"]
                solved_set = {i + 1 for i in decoder.solved.keys()}
                missing_set = (
                    set()
                    if st["is_complete"]
                    else {i + 1 for i in decoder.get_confirmed_missing_indices(64)}
                )
                prog = st["solved_count"] / float(max(1, total_blocks))
                rem_b = max(0, st["total_bytes"] - st["solved_count"] * st["block_size"])
                eta_s = (rem_b / float(st["bytes_per_sec"])) if st["bytes_per_sec"] > 0 else None
                title = f"DUPLEX RX  {link_lbl}  [{st['solved_count']}/{total_blocks}] ({int(prog * 100)}%)"
                subtitle = (
                    f"{st['bytes_per_sec']} B/s  ETA:{common.format_eta(eta_s)}  "
                    f"eq={st['pending_count']}  miss={len(missing_set)}  "
                    f"me:{my_peer_id} peer:{peer_id or '-'}"
                )
            else:
                title = f"DUPLEX {role.upper()}  {link_lbl}  (phase: {phase.upper()})"
                subtitle = (
                    f"me:{my_peer_id}  peer:{peer_id or 'waiting...'}  "
                    f"scanner:{scanner.backend_label}  roi:{scanner.roi_mode}  "
                    f"E2EE:{'ready' if use_e2ee else 'off'}"
                )

            hud = common.render_hud_strip(
                body_img.shape[1],
                title=title,
                subtitle=subtitle,
                badge=badge,
                badge_color=badge_col,
                progress=prog,
                total_blocks=total_blocks,
                solved_blocks=solved_set,
                missing_blocks=missing_set,
                active_blocks=active_set,
                sent_blocks=sent_set,
                hints="[p] Preview   [d] Dark/Light   [r] ROI   [b] Graceful BYE   [q] Quit",
            )
            cv2.imshow(window_name, np.vstack([body_img, hud]))

            key = cv2.waitKey(1) & 0xFF
            if key == ord("q") or key == 27:
                break
            elif key == ord("p"):
                show_preview = not show_preview
            elif key == ord("d"):
                dark_mode = not dark_mode
            elif key == ord("r"):
                new_roi = scanner.cycle_roi_mode()
                print(f"\n[ROI] 切替: {new_roi}")
            elif key == ord("b"):
                if phase not in ("bye_wait", "bye_ack_hold", "done"):
                    print("\n[BYE] 手動切断 (FT1BYE) を送信中...")
                    phase = "bye_wait"
                    phase_deadline = time.monotonic() + 2.5
    finally:
        # Forward Secrecy: wipe ephemeral ECDH keys from memory
        ecdh_key_pair = None
        ecdh_session = None
        cap.release()
        cv2.destroyAllWindows()

    if role == "sender" and arq_sender is not None:
        st = arq_sender.get_stats()
        if st["delivered"]:
            print(
                f"\n[SUMMARY] Duplex TX 完了 | K={st['K']} sent={st['sent_count']} "
                f"retries={st['selective_retry_count']} crc32={st['delivered_crc32']}"
            )
            return 0
        print(f"\n[WARN] Duplex TX 途中終了 (相手確認済 {st['peer_solved_count']}/{st['K']})")
        return 0

    if role == "receiver" and rx_saved_info is not None:
        print(f"\n[SUMMARY] Duplex RX 完了 | 保存先: {rx_saved_info.get('saved_path')}")
    return 0


def main():
    args = parse_args()
    if args.loopback_demo:
        sys.exit(run_loopback_demo(args))
    sys.exit(run_live_duplex(args))


if __name__ == "__main__":
    main()
