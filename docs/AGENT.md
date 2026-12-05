# Windowsネイティブエージェント

## 実装状況

**未実装です。** このリポジトリにはWindowsエージェント、ペアリング用WebSocket、OS入力注入、仮想ディスプレイ管理コードはありません。後続実装の要求仕様は [`PROTOCOL.md`](./PROTOCOL.md) と依頼にあるPhase Bを参照してください。ここに記載したドライバー手順は、エージェントの完成を意味しません。

## 仮想ディスプレイドライバーの調査

2026-12-05に公式プロジェクト資料を確認しました。

- 候補: [Virtual Display Driver](https://github.com/VirtualDrivers/Virtual-Display-Driver)。Windows Indirect Display Driver (IddCx) 系で、公式リポジトリはMITライセンスです。
- 公式READMEの最新版表示は26.12.2です。x64とARM64の署名済みドライバー専用パッケージが案内されています。リリース内容・署名は導入時に公式の[最新リリース](https://github.com/VirtualDrivers/Virtual-Display-Driver/releases/latest)で再確認してください。
- 解像度はControlアプリからカスタム設定できます。固定の対応解像度一覧は公式READMEで保証されていないため、利用可能なモードはドライバー、EDID、GPU、Windowsの組み合わせで確認が必要です。要求されたサイズが利用可能とは限りません。
- 公式[クイックスタート](https://github.com/VirtualDrivers/Virtual-Display-Driver#quick-start)では、ControlアプリからドライバーをインストールしてWindowsの確認に同意する手順が案内されています。手動のDevice Manager手順も公式[インストールガイド](https://github.com/VirtualDrivers/Virtual-Display-Driver/wiki/Installation#manual-installation)にあります。いずれも管理者権限が必要です。
- OneDisplayはドライバーやバイナリをダウンロード、実行、インストールしません。ユーザーが公式配布元を確認し、署名と対象アーキテクチャを確かめたうえで手動導入してください。VDD Control自体は別プロジェクトのソフトウェアであり、必要な場合だけ公式リンクから入手します。
- 公式の[MITライセンス](https://github.com/VirtualDrivers/Virtual-Display-Driver/blob/master/LICENSE)は当該ドライバーに適用されます。OneDisplayのライセンスや配布条件とは別です。

## 将来の導入前提

将来のエージェントは次を満たす必要があります。

- loopbackのみで待ち受け、OriginとHostを検証し、画面に表示した一時ペアリングコードで認証する。
- OSへの入力は、エージェント側の明示同意が有効で、共有ページ側で承認された閲覧者に限る。
- 緊急停止、同意期限切れ、切断、権限剥奪では押下状態を解放する。
- ドライバーがなくても入力専用モードで起動し、ドライバー操作は公式手順を使って人間が行う。
- 実装・ビルド・署名が完了するまでは、この文書をインストール手順として扱わないでください。

### 現環境での制約

この作業環境にはRust/Cargoと.NET SDKがありません。Windows固有のエージェントをビルド・署名・実機検証できないため、ネイティブエージェントは実装対象から保留しています。
