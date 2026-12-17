# Optical Link — QR Data Communication System

QRコードとカメラだけを使って、ネットワーク（Wi-Fi / Bluetooth / モバイル回線）を一切介さずにデバイス間でテキスト・画像・音声・任意バイナリファイルを送受信する光学データ通信プロジェクトです。

ブラウザのみで完結する Web アプリ（送信 / 受信 / 双方向 ARQ）と、Python による検証用スクリプトを含みます。

## 主な機能

### 1. Fountain Transport（任意バイナリ・自動圧縮・噴水符号）
- **任意ファイル転送対応**: テキストだけでなく PNG / JPEG などの画像、MP3 / WAV などの音声、ZIP や任意バイナリをそのまま送受信し、受信側で即プレビュー・再生・ダウンロード可能。
- **自動 Gzip 圧縮 (`CompressionStream`)**: 圧縮後サイズが小さくなる場合だけ自動適用し、すでに圧縮済みの画像・音声・アーカイブはオーバーヘッドを避けてそのまま送信。
- **Systematic LT 噴水符号 + Peeling / GF(2) ガウス消去デコーダ**:
  - 先頭 `K` フレームは系統符号（ロスなし時はオーバーヘッド 0%）、`K` 以降は Robust Soliton 分布に基づく LT 符号化ドロップレットを連続生成。
  - どのフレームを取りこぼしても必要枚数だけ拾えばメタデータ（ファイル名・MIME・サイズ・CRC32）ごと自動復元。
- **2段階 CRC32 検証**: パケット単位の CRC32 とファイル全体の CRC32 で破損データを確実に排除。

### 2. 双方向 (ARQ) モード（画面＋カメラが双方にある端末向け）
- **相互認識ハンドシェイク & 光だけの E2EE 鍵交換 (`FT1PING` + ECDH P-256)**:
  - 相手カメラが自分の QR を見つけた瞬間に「相手が見えている (`seenPeerId`)」応答 QR へ自動切替し、`SEARCHING` → `ONE-WAY` → `MUTUAL LOCKED` と遷移します。
  - E2EE 有効時（デフォルト ON）は `FT1PING` ビーコン内にセッション限りのエフェメラル **ECDH (P-256)** 公開鍵を載せて光だけで鍵交換を行い、`HKDF-SHA256` で導出した **AES-256-GCM** 鍵でファイル名・MIME・中身すべてを自動暗号化します。双方の画面に一致する 8 桁照合コード（例: `E2EE A4F9-2C81`）を表示し、リンク終了時に秘密鍵を即座に破棄します（Forward Secrecy）。
- **片方向パスフレーズ暗号化 (PBKDF2-SHA256 + AES-256-GCM)**:
  - 片方向 Fountain モードでもパスフレーズ暗号化が可能。受信側で事前にパスフレーズを入れ忘れた場合でも受信データは破棄されず、復元パネル上のインライン復号ボックスから後からパスフレーズを入力して即復号できます。
- **選択再送 ARQ (`FT1ACK` / `FT1FIN`)**:
  - 受信側が現在の進捗と欠損ブロック番号をコンパクトな `FT1ACK` QR（Version 2〜4・誤り訂正レベル M）で画面表示。
  - 送信側カメラがそれを読み取り、欠損ブロックだけをピンポイントで選択再送。
  - 受信完了＋CRC32 一致で `DONE ACK` → `FIN` ハンドシェイクを行い、送信側が自動で配送完了を確認して停止。
- **同期切断 vs 強制切断 (`FT1BYE` / `FT1BYEACK`) & 完了時自動終了**:
  - `同期切断 (相手と終了)` を押すと `FT1BYE` を送信し、相手端末が `FT1BYEACK` を返して双方合意のうえで同時にリンク終了します。応答がない場合でも 5 秒で安全終了でき、即座に切りたいときは `強制切断` を使えます。
  - `送受信完了後に自動でリンクを切断する` を有効にすると、`DELIVERED` / `FIN` 完了後にカメラとリンクを自動終了します（復元データと履歴は保持）。
- **カメラプレビュー表示／非表示切替**: 受信・双方向モードの上部バーからワンタップでカメラ映像のプレビューを隠せます（映像要素を非表示にしてもバックグラウンドでの QR スキャン自体は継続し、双方向モード時は QR 表示領域が広がります）。
- **光学版 TCP 輻輳制御 (AIMD Auto-FPS)**:
  - 相手からの ACK 捕捉率と停滞検知に基づき、送信速度を `2〜20 FPS` の範囲で自動調整（スロースタート / 輻輳回避 / 乗算バックオフ）。光学 RTT 中の同一 ACK 再読取による誤減速を防止し、選択再送も RTT クールダウン付きでパイプライン化しています。
- **双方向送受信履歴 (Exchange Log)**: やり取りしたファイル・メッセージの履歴と `CRC32 配送確認済` ステータスを一覧表示。
- **光 × 音 ハイブリッド双方向通信（片側カメラ＋音 ACK・エコーゼロ全二重）**:
  - 双方向モード ON 時に応答チャネルを `音 ACK ハイブリッド` へ切り替えると、**送信側はカメラ不要・全画面 QR 表示＋マイク常時聴取**、**受信側は QR 表示不要・スマホ背面カメラで撮影＋スピーカーから 16-FSK 音 `PING / ACK / DONE` 自動返送** で動作します。
  - 2 台の画面とカメラを向かい合わせる必要がなく、下り＝光・上り＝音で完全分離されているため音響エコー干渉ゼロの全二重 ARQ・AIMD・光×音クロス媒体 ECDH P-256 鍵交換（送信側 65B QR ↔ 受信側 33B 圧縮音フレーム）を実現。実 PCM ループバックデモ付き。

### 3. 完全オフライン PWA & 高速光学レンダリング & 解析枠自動固定
- **完全オフライン PWA（CDN ゼロ依存）**: `vendor/qrcode.min.js` / `vendor/jsQR.min.js` をローカル同梱し、`manifest.json` + Service Worker (`sw.js`) で事前キャッシュ。一度開けば機内モード（`AIRGAP`）のままホーム画面から起動して送受信できます。
- **高速直接行列 QR レンダラ & 大容量ブロック (`64B〜440B`)**: `qrcode.min.js` の PNG エンコード／DOM 生成オーバーヘッドを迂回し、QR 行列から直接 512px キャンバスへ整数ピクセル整合・水平ランレングス結合で描画。にじみのない高コントラストな高密度 QR（`240B` / `320B` / `440B`）を低負荷で高速表示します。
- **Web Audio 合成チャイム通知（完全オフライン）**: ヘッダーの `Sound` / `Muted` トグルでオン／オフ可能。相互認識 (`MUTUAL LOCKED`)・転送完了 (`DONE` / `DELIVERED`)・同期切断完了時に控えめな合成チャイムで知らせます。
- **送信前の画像軽量化プリセット**: 画像ファイル選択時に `軽量 512px` / `超高速 256px` / `高画質 800px` / `元画像` を1タップ選択可能。WebP と JPEG の小さい方を自動採用し、元画像の方が小さい場合は自動で無劣化送信を維持します。
- **解析枠自動固定 (Auto-ROI) & リアルタイム緑枠トラッキング**: カメラプレビュー上に検出した QR コードの四隅ポリゴンを緑枠でリアルタイム描画します。`自動追従固定` モードでは検出した QR 周囲へ解析領域をスムージング追従ロック（見失うと 1.1 秒で自動解除）し、`全画面` / `中央固定` との 3 モード切替に対応します。
- **リアルタイム ETA & 実測ベースの完了予想時間**: 転送中は進捗バー横に `残り約 Xs` をリアルタイム表示し、完了時は `完了 Xs · 平均 ... B/s` を記録。実測平均速度を `localStorage` に保持して次回ファイル選択時の予想完了時間にも反映します。
- **ネイティブ `BarcodeDetector` 優先対応**: macOS（Apple Vision 経由）や Android Chrome 等で OS ハードウェア高速デコードを使用。非対応環境は 720p 自動最適化＋同一フレームスキップ付きの `jsQR` へ自動フォールバック。
- **非スクロール光学ステージ + 独立スクロールパネル**: デスクトップ表示では左側の QR / カメラ表示領域を画面に固定し、右側の `操作・設定` と `計測・デバッグ` タブだけを独立スクロール可能。テレメトリやログを見ても QR が画面外へ流れません。
- **ライト / ダークモード切替 & ダーク連動 QR 配色**: 純白ベース (`#ffffff`) とダークモード (`#09090b`) を切替可能。QR 配色も `テーマ連動`（ダーク時は黒地・白モジュールの反転 QR）/ `白地・黒` / `黒地・白` から選べ、送信中でも即座に切替可能。受信側も `jsQR` の膨張補正反転＋Native `BarcodeDetector` の自動反転フォールバック (`invert(1)`) により標準／反転どちらの QR も高速認識します。
- **RGB カラー多重 QR（3チャンネル合成・EXPERIMENTAL / 実験的機能）**: `ColorMultiplex.js` により 3 つの独立した `FT1` ドロップレットを R / G / B チャンネルへ重ねて 1 フレームで送信する実験モード（カメラの色解像度 YUV 4:2:0 や照明環境に強く依存するため、実用転送は標準の白黒モード推奨）。送信側には色滲みを抑える太ドット＋高誤り訂正プリセット（`32B × 3ch / ECC-Q`、`48B × 3ch / ECC-M`）と **8 パッチ色キャリブレーション用チャート表示** を備え、受信側にはカメラ中央 ROI 12 フレーム平均による **3×3 色分離行列ロック（R/G/B チャンネル別分離スコア表示付き）**、**積分画像による局所照明ムラ／反射グレア自動補正 (`enhanceChannelForQr`)**、配色極性切替（自動 / 白地 CMY / 黒地 RGB）、および **R / G / B チャンネル別ヒット率付き 3 連リアルタイムプレビュー** を搭載しています。
- **光学チャネル・シミュレーター（ノイズ／ブラー／角度歪み再現＆最適ブロック容量計測）**: `計測・デバッグ` タブ内の `OpticalSimulator.js` ベースシミュレーターにより、実機カメラなしでピンボケ・射影角度歪み・照明反射／ビネット・ISO センサノイズ・手ブレ・YUV 4:2:0 色差ボケをリアルタイム再現。`32B〜440B` 全ブロック容量を実 `jsQR` で自動スイープ計測し、認識率と実効スループットから最適ブロック容量を算出して 1 クリックで送信設定へ適用できます（ダーク QR・RGB 3ch 検証にも対応）。
- **音響 16-FSK モデム（音通信・双方向 ARQ・E2EE・EXPERIMENTAL / 実験的機能）**: `AcousticModem.js` により Web Audio API のみで音（スピーカー ↔ マイク）を使った完全エアギャップ送受信を実現。16-FSK＋交互クロックパイロット同期＋Hann 窓 Goertzel＋軟判定 1–2 シンボル CRC32 誤り訂正＋Base64 不要のコンパクトバイナリ Fountain 噴水符号を採用し、可聴安定帯域 (`1.3–4.6 kHz`)・中高域控えめ帯域 (`5.8–9.7 kHz`)・高域静音帯域 (`13.3–17.2 kHz`) の 3 帯域および `遠距離・残響対策 (44ms)` を切替可能。**半二重音響 ARQ 双方向通信**（スピーカー再生中の自動エコー遮断・バースト送信→`ACK` 選択再送→`FIN` 配送確認）および **音響 E2EE**（NIST P-256 公開鍵を 33B へ圧縮して音 `PING` で自動交換する ECDH + AES-256-GCM＋8 桁照合コード、および片方向パスフレーズ暗号化）、3 帯域テスト音再生と 6 秒マイク SNR & 16 トーン EQ キャリブレーション、リアルタイム FFT スペクトラム表示、マイク不要の実 PCM 双方向＋E2EE ループバックデモを備えています。

## Transfer Progress とブロック状態マップの見方

進捗バーの下に表示される四角形ブロックは、データ全体の各ソースブロック (`#1 .. #K`) のリアルタイム状態です。常に 1 行固定で改行せず、表示領域の横幅（スマホ・PC・フォーカス表示など）に収まるブロック数を自動計算して表示し、処理が進むと表示ウィンドウが自動的に後ろへスライドします（範囲外に欠損ブロックがある場合は警告表示）。

- **薄い枠（未処理）**: まだ送信または受信されていないブロック
- **グレー塗り（送信済）**: 送信済み（相手 ACK 未確認）のブロック
- **黒／白の反転塗り（送信中）**: 現在画面に表示して送信中のブロック（片方向 Fountain / Classic / 双方向 ARQ 全モードで最優先表示。選択再送中は橙枠付き）
- **緑塗り（受信・復元済）**: 受信完了（または噴水符号の Peeling / GF(2) 連立方程式で復元完了）したブロック。双方向送信時は相手端末が受信済みのブロックをミラー表示
- **橙塗り（欠損・再送待ち）**: 相手から欠損報告を受け、選択再送キューに入っているブロック

## ディレクトリ構成

- `index.html` : Web UI（固定光学ステージ・タブ切替インスペクタ・送受信・双方向 ARQ・Auto-ROI 緑枠・画像軽量化・ETA・スパークライン計測）
- `FountainTransport.js` : バイナリエンベロープ・Gzip・Systematic LT 噴水符号・GF(2) ソルバ・Duplex ARQ (`FT1PING` / `FT1ACK` / `FT1FIN` / `FT1BYE` / `FT1BYEACK`)・AIMD 輻輳制御 (`OpticalRateController`)
- `ColorMultiplex.js` : RGB 3チャンネル QR 合成（CMY 減法混色 / RGB 加法混色）、ブラインド 3x3 光学クロストーク補正＋チャンネル別分離スコア、および積分画像による局所照明ムラ／反射グレア補正 (`enhanceChannelForQr`)
- `OpticalSimulator.js` : 光学チャネル劣化シミュレーター（射影角度歪み・ピンボケ・手ブレ・照明反射・ISO ノイズ・YUV 4:2:0）と最適ブロック容量ランキングエンジン
- `AcousticModem.js` : Web Audio / PCM 16-FSK 音響モデム（交互クロックパイロット同期・Hann 窓 Goertzel・軟判定 CRC32 訂正・コンパクトバイナリ Fountain フレーム・半二重双方向制御フレーム `PING`/`ACK`/`FIN`・33B 圧縮 NIST P-256 ECDH 鍵コーデック・3 帯域 SNR & EQ キャリブレーション）
- `Calculation.js` : Classic テキスト方式のチャンク分割・チェックサム・ACK 状態管理
- `vendor/` : ローカル同梱の `qrcode.min.js` / `jsQR.min.js`（外部 CDN 不要）
- `manifest.json` / `sw.js` / `icons/` : 完全オフライン動作・ホーム画面追加用 PWA アセット
- `tests/` : Node 標準テストランナー (`node --test`) によるユニット・光学シミュレーション・JS ↔ Python 相互検証テスト群
- `fountain_transport.py` : Python 標準ライブラリのみで動作する Fountain `FT1` / Duplex ARQ (`FT1PING`/`FT1ACK`/`FT1FIN`/`FT1BYE`/`FT1BYEACK`) / AIMD (`OpticalRateController`) エンジン（`cryptography` 導入時は PBKDF2 & Optical ECDH P-256 E2EE も `FountainTransport.js` とビット完全互換）
- `qr_cli_common.py` : Python CLI 共通モジュール（整数ピクセル整合・LRU キャッシュ付き NxN QR レンダラ、Multi-QR / Gamma-2.0 De-Bloom ダーク QR / CLAHE グレア補正 / Auto-ROI 緑枠追尾スキャナ、画像軽量化プリセット、色付きブロックマップ付き HUD）
- `Sender_QRCode.py` / `Receiver_QRCode.py` : Web 版同等機能の片方向 Python CLI（`--grid` 多重 QR、`--image-preset`、`--roi auto|center|full`、ライブキー操作、HUD・ETA・色付きブロックマップ対応）
- `Duplex_QRCode.py` : Web 版の双方向 ARQ モードと 100% 相互運用する Python 双方向 CLI（相互認識 `FT1PING`・ECDH P-256 E2EE・選択再送 `FT1ACK`・AIMD Auto-FPS・同期切断 `FT1BYE`・カメラ不要の `--loopback-demo`）
- `Sender_Apriltag.py` / `Receiver_Apriltag.py` : Python 版 AprilTag 5x5 バイナリ送受信スクリプト
- `TODO.md` : 今後の機能ロードマップ・改善メモ
- `LICENSE` : MIT License 条文

## 起動と使い方

### 1. ローカルサーバー起動

カメラ API (`getUserMedia`) を利用するため、`localhost` または HTTPS で開きます。

```bash
python3 -m http.server 8000
```

ブラウザで `http://localhost:8000/` を開きます。

### 2. 片方向でのファイル / テキスト転送
1. 送信端末で `送信` を選び、テキストまたは任意のファイル（画像・音声・バイナリ等）を選択して `通信開始` を押す。
2. 受信端末で `受信` を選び、`通信開始` を押してカメラを送信画面へ向ける。
3. 全ブロックが揃うと CRC32 検証が走り、画像・音声はそのままプレビュー／再生され、`ダウンロード` ボタンから保存できます。

### 3. 双方向 (ARQ) での確実通信（通信中ノータッチ対応）
1. 2台の端末で両方とも `双方向 (ARQ)` を選択します。
2. 送る側の端末は `送信側 (相互認識で自動送信)` を選んでテキストやファイルを用意し、`双方向リンク開始 (自動送信予約)` を押します。受ける側の端末は `受信側 (自動受信・ACK応答)` を選んで `双方向リンク開始 (受信待機)` を押します。
3. 2台の画面とカメラを向かい合わせます。双方のステータスが `MUTUAL LOCKED` になった瞬間、画面を一切触らずに自動で ARQ 送信・選択再送・AIMD 速度制御・CRC32 配送確認まで完了します。

### 4. 単体 PC での動作確認（ループバックデモ）
カメラがない環境でも、右パネルの `ループバック通信デモ` / `双方向 ARQ デモ` を押すと、フレーム欠損・選択再送・AIMD 速度変動・スパークライン描画・ファイル復元までをブラウザ内でシミュレーションできます。

### 5. Python CLI での送受信（Web 版と FT1 / Duplex ARQ / E2EE 相互互換）
```bash
# 初回のみ依存パッケージをインストール（仮想環境推奨）
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
# E2EE (パスフレーズ / 双方向 ECDH P-256) を使う場合は任意で追加
pip install cryptography

# 1) 片方向送信（画像軽量化 --image-preset、多重QR --grid 2、--dark、--compress 対応）
python3 Sender_QRCode.py --file sample.png --image-preset auto-512 --block-size 120 --fps 5

# 2) 片方向受信（Multi-QR・De-Bloom ダーク QR・CLAHE グレア補正・Auto-ROI 追尾・色付きブロックマップ HUD）
python3 Receiver_QRCode.py --camera 0 --roi auto --output-dir received

# 3) 双方向 ARQ + ECDH P-256 E2EE + AIMD Auto-FPS（Web 版「QRコード + 双方向モード ON」とも直接通信可能）
python3 Duplex_QRCode.py --role sender --file sample.png --compress
python3 Duplex_QRCode.py --role receiver --camera 0 --output-dir received

# 4) カメラ不要の双方向 ARQ ヘッドレス自己診断デモ
python3 Duplex_QRCode.py --loopback-demo
```

## テストの実行

```bash
node --test
python3 -m py_compile fountain_transport.py qr_cli_common.py Sender_QRCode.py Receiver_QRCode.py Duplex_QRCode.py Sender_Apriltag.py Receiver_Apriltag.py
```

## ライセンス

このプロジェクトは **MIT License** の下で公開されています。詳細は [LICENSE](./LICENSE) を参照してください。

### 同梱サードパーティライブラリ (`vendor/`)
- `vendor/qrcode.min.js` (`qrcodejs`) — MIT License
- `vendor/jsQR.min.js` (`jsQR` 1.4.0) — Apache License 2.0
