# ロードマップ

- **Phase 0**: Node/Workerシグナリング契約テスト、静的配信の許可リスト、localhost WebSocket用CSP、Service Worker shellの検証。
- **Phase A**: ブラウザー間DataChannel、ビューポート表示、共有側のPIN/モニター/承認ゲート、閲覧側入力UI。
- **Phase B (実装済み・実機確認中)**: Windowsのloopbackエージェント、Origin/Host検証とペアリング、OS側同意・緊急停止、入力注入、ディスプレイ一覧/解像度管理、実機試験。
- **将来検討**: エージェントがWebRTCホストとなるネイティブ配信。現行のブラウザー共有経路とは別の設計として扱う。

TURN中継、クリップボード、ファイル転送、macOS/Linuxのネイティブエージェントは対象外です。接続候補の発見にはGoogle/CloudflareのSTUNを使いますが、別回線からの接続は保証しません（環境によって接続できる場合があります）。
