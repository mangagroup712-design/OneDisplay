# OneDisplayAgent.exe（ポータブル版エージェント）

インストール不要の単体実行ファイルです。ダウンロードしてダブルクリックするだけで起動します。
Node.js も管理者権限も不要です。

## 使い方

1. `OneDisplayAgent.exe` をダブルクリックする
2. 表示された6桁のペアリングコードを、共有側ページに入力する
3. 通知領域（タスクトレイ）のOneDisplayアイコンを右クリックし、「リモート操作を許可」を選ぶ
4. 閲覧側から操作リクエストを送り、共有側で承認する

終了はトレイメニューの「終了」から。緊急停止もトレイメニューにあります。
操作許可は60分で自動的に切れます（環境変数 `ONEDISPLAY_CONTROL_MINUTES` で変更可）。
起動時から許可状態にする場合は `OneDisplayAgent.exe --allow-control` で起動してください。

## 安全性

- 待受は `127.0.0.1:17655`〜`17659` のみ。外部ネットワークには公開されません
- 接続できるのは `https://1display.max7.work` と localhost のページだけです（Origin検証）
- ペアリングコードは5回間違えると再発行されます
- 入力注入は、トレイで許可し、かつ共有側で閲覧者を承認した場合のみ行われます
- 依存ライブラリなし（Go標準ライブラリのみ）。WebSocket実装もこのリポジトリ内の `ws.go` です

未署名のため、初回起動時にSmartScreenの警告が出る場合があります。
「詳細情報」→「実行」で起動できます。配布時はハッシュ値の併記を推奨します。

## ビルド方法

Go 1.24 以降で、Windows / Linux / macOS のいずれからでもクロスコンパイルできます。

```powershell
cd agent-exe
$env:GOOS = "windows"; $env:GOARCH = "amd64"
go build -trimpath -ldflags "-s -w" -o OneDisplayAgent.exe .
```

Node.js版エージェント（`agent/`）とプロトコル互換で、どちらを使っても構いません。
