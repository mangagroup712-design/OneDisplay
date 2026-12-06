# OneDisplay

同じWi-Fi上のブラウザー間で画面と対応ブラウザーの音声を共有します。WebRTCのP2P接続で映像・音声を端末間に直接送信し、サーバーは部屋番号、PIN確認、接続情報だけを中継します。LAN専用のため、外部STUN/TURNサーバーには接続しません。ローカルサーバーにはNode.js 18以降が必要です。

## 起動

画面共有とWebRTCには信頼済みHTTPSが必要です（`localhost`を除く）。LANのIPアドレスへHTTPでアクセスしてもブラウザーが画面共有を許可しないため、LAN用IPアドレスを含む証明書を用意してください。

1. Node.jsを実行するPCと閲覧端末を同じWi-Fiに接続します。
2. 信頼済みのTLS証明書と秘密鍵を用意します。ローカル利用では、たとえば`mkcert`でLANのIPアドレスと`localhost`を含む証明書を作成し、各端末がその証明書を信頼するよう設定します。CAの秘密鍵は共有しないでください。
3. PowerShellで証明書と鍵のパスを設定し、サーバーを起動します。

```powershell
$env:TLS_CERT_PATH = "C:\certs\onedisplay.pem"
$env:TLS_KEY_PATH = "C:\certs\onedisplay-key.pem"
$env:PORT = "8443"
npm start
```

4. 共有するPCでは`https://localhost:8443/client.html`を開きます。画質・音声・必要ならPINを選び、「画面共有を開始」を押して共有対象を選択します。
5. 閲覧端末では共有画面に表示されたURLを開くか、`https://<共有PCのLAN IP>:8443/join.html`を開き、6桁の部屋番号と設定したPINを入力します。

証明書を設定しない場合は`npm start`でHTTPサーバーを起動できますが、LAN上のブラウザーでは画面共有に使えません。`https://localhost:<ポート>`はサーバーと同じPC上での開発・確認用です。

## Cloudflare Workersへのデプロイ

`worker.js`がWorkers用API、`wrangler.jsonc`がWorker・Durable Objects・静的ファイルの設定です。`.assetsignore`でNode.jsのサーバーコードや設定ファイルを公開アセットから除外します。Cloudflare側で静的ファイルだけを直接アップロードするのではなく、このWorker設定を使ってデプロイしてください。

ローカルNode.jsサーバーはNode.js 18以降で動作します。Wrangler 4.171を使うCloudflareの開発・デプロイ環境にはNode.js 22.12以降が必要です。

```powershell
npm ci
npx wrangler login
npm run cf:dev
```

ローカルWorkerが`http://localhost:8787`で起動したら、`/client.html`・`/join.html`・`/faq.html`が表示されることを確認し、次でデプロイします。

```powershell
npm run cf:deploy
```

`wrangler.jsonc`では`1display.max7.work`をWorkerのCustom Domainとして指定しています。`max7.work`のDNSゾーンをCloudflareで管理しているアカウントからデプロイしてください。CloudflareがDNSレコードと証明書を管理します。Git連携を使う場合も、デプロイ処理に`npm ci`と`npm run cf:deploy`を設定し、デプロイログで静的アセットとWorkerの両方が公開されたことを確認します。

## P2Pと安全性

- P2Pは端末同士が映像・音声を直接交換する方式です。同じWi-Fi内なら通常はLAN上の直接通信になり、メディア中継サーバーは不要です。接続情報を交換するための小さなシグナリングサーバーは引き続き必要です。
- ICEサーバーとして外部STUN/TURNを指定していないため、LAN内の直接接続だけを対象にしています。異なるネットワーク間の接続には対応しません。
- WebRTCのメディア通信は暗号化されます。画面・音声はサーバーへ送信・保存しません。Cloudflareでは部屋情報とシグナリング情報をDurable Objectsに一時保存し、共有終了または切断後のクリーンアップ時に削除します。PINはハッシュ値で保持されます。
- 6〜8桁のPIN設定を推奨します。PINを設定しない場合、部屋番号を知っている人は閲覧できます。誤入力は接続元IPごとに試行回数を制限し、同時閲覧は4台までです。
- HTTPS、信頼できるWi-Fi、画面共有ダイアログで選ぶ共有範囲を確認してください。必要なウィンドウだけを共有し、通知・個人情報を隠して、終了後は共有を停止してください。
- 画面共有は対応するデスクトップブラウザーが必要です。モバイルブラウザーでは画面共有APIを利用できない場合があります。対応状況は`/faq.html`で確認できます。

## ページと設定

- `/` - サービス案内
- `/client.html` - 画面共有の開始、画質・音声・任意PINの設定、部屋番号と閲覧リンクの表示
- `/join.html` - 部屋番号とPINで接続、映像・音声の再生、全画面表示
- `/faq.html` - 対応ブラウザーの確認、P2P・安全な使い方に関するFAQ
- `PORT` - 待受ポート（既定値: `8080`）
- `HOST` - 待受アドレス（既定値: `0.0.0.0`）
- `TLS_CERT_PATH` / `TLS_KEY_PATH` - HTTPSを有効にする証明書・秘密鍵。必ず両方を指定します。

高画質は最大20Mbps、バランスは最大10Mbps、低遅延は最大5Mbpsを目安に配信します。実際の画質・フレームレートは共有端末、ブラウザー、Wi-Fiの状態に合わせてWebRTCが調整します。高画質ほど共有PCとWi-Fiの負荷が上がります。音声共有はブラウザーと共有対象に依存するため、画面共有ダイアログでシステム音声やタブ音声を許可してください。

HTTPSリバースプロキシの背後で動かす場合は、`/api/events`のServer-Sent Eventsをバッファリングせずに中継し、接続タイムアウトを十分長く設定してください。シグナリングサーバーは1つのNode.jsプロセスで動作させます。

## 拡張ディスプレイとリモート操作

共有側ページは、閲覧端末のビューポートを表示し、PIN設定・モニター全体の共有・共有側の承認を操作許可の条件として確認します。操作メッセージは映像と同じWebRTC接続上のDataChannelだけで送ります。閲覧端末はタッチ、ポインター、キーボード、IMEの入力を送信できます。

ブラウザーだけではWindowsに仮想ディスプレイを追加したり、OSへ入力を注入したりできません。Windows共有側では `npm run agent` でネイティブエージェントを起動し、共有ページから6桁のペアリングコードで接続します。エージェント側の操作許可をONにし、共有側の許可スイッチと承認ダイアログを通過した場合だけ、`SendInput`で入力を注入します。ドライバーは自動取得・インストールせず、ユーザーが公式配布元から手動導入します。

テストは `npm test`、Node/Workerのシグナリング契約は `npm run test:contract`、Chromiumのブラウザー接続試験は `npm run test:e2e` で実行します。
