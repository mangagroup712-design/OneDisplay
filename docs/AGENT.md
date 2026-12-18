# Windowsネイティブエージェント

## 実装状況

**実装済みですが、Windows実機での最終確認が必要です。** `agent/agent.mjs` が127.0.0.1:17655で待ち受け（単一起動のみ。既にエージェントが起動している場合は別ポートへ逃げず、警告を出して終了します）、WebSocketペアリング、Windows `SendInput`、モニター列挙、エージェント側の操作許可、緊急停止、トレイ連携を行います。ドライバー未導入でもエージェントは起動します。詳細は [`PROTOCOL.md`](./PROTOCOL.md) を参照してください。

## 仮想ディスプレイドライバーの調査

2026-12-05に公式プロジェクト資料を確認しました。

- 候補: [Virtual Display Driver](https://github.com/VirtualDrivers/Virtual-Display-Driver)。Windows Indirect Display Driver (IddCx) 系で、公式リポジトリはMITライセンスです。
- 公式READMEの最新版表示は26.12.2です。x64とARM64の署名済みドライバー専用パッケージが案内されています。リリース内容・署名は導入時に公式の[最新リリース](https://github.com/VirtualDrivers/Virtual-Display-Driver/releases/latest)で再確認してください。
- 解像度はControlアプリからカスタム設定できます。固定の対応解像度一覧は公式READMEで保証されていないため、利用可能なモードはドライバー、EDID、GPU、Windowsの組み合わせで確認が必要です。要求されたサイズが利用可能とは限りません。
- 公式[クイックスタート](https://github.com/VirtualDrivers/Virtual-Display-Driver#quick-start)では、ControlアプリからドライバーをインストールしてWindowsの確認に同意する手順が案内されています。手動のDevice Manager手順も公式[インストールガイド](https://github.com/VirtualDrivers/Virtual-Display-Driver/wiki/Installation#manual-installation)にあります。いずれも管理者権限が必要です。
- OneDisplayはドライバーやバイナリをダウンロード、実行、インストールしません。ユーザーが公式配布元を確認し、署名と対象アーキテクチャを確かめたうえで手動導入してください。VDD Control自体は別プロジェクトのソフトウェアであり、必要な場合だけ公式リンクから入手します。
- 公式の[MITライセンス](https://github.com/VirtualDrivers/Virtual-Display-Driver/blob/master/LICENSE)は当該ドライバーに適用されます。OneDisplayのライセンスや配布条件とは別です。

## 導入前提

エージェントは次を満たします。

- loopbackのみで待ち受け、OriginとHostを検証し、画面に表示した一時ペアリングコードで認証する。
- OSへの入力は、エージェント側の明示同意が有効で、共有ページ側で承認された閲覧者に限る。
- 緊急停止、同意期限切れ、切断、権限剥奪では押下状態を解放する。
- ドライバーがなくても入力専用モードで起動し、ドライバー操作は公式手順を使って人間が行う。
- 実装・ビルド・署名が完了するまでは、この文書をインストール手順として扱わないでください。

## 起動

```powershell
npm ci
npm run agent
```

エージェントは起動時にペアリングコードをネイティブダイアログに表示し、トレイメニューを開きます。共有ページの「エージェントとペアリング」へコードを入力してください。エージェント側の操作許可は既定OFFで、トレイの「リモート操作を許可」からONにします。既定で60分後に自動OFFし、設定は `ONEDISPLAY_CONTROL_MINUTES` で変更できます。ローカル利用者が明示する場合に限り、`npm run agent -- --allow-control`（または環境変数 `ONEDISPLAY_ALLOW_CONTROL=1`）で許可状態から開始できます。ペアリングコードは単回使用で有効期限は10分です。5回失敗するとコードが再発行され、試行は一定時間ロックされます。

## 実機での最終確認

実装したWindows API呼び出しは、ドライバー導入済みの実Windowsで確認が必要です。モニターのデバイス名、仮想モニター判定、解像度変更、UAC画面への制限、トレイ連携は実機で検証します。
