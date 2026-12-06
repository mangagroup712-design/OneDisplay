# 実装上の前提と確認事項

- 作業ブランチは依頼どおり `feature/extended-display` としました。
- シグナリングAPIの既存契約は維持し、新しい制御・入力メッセージはDataChannel上だけで扱います。
- 静的配信のHTMLはルート直下に限定し、CSS/JavaScriptはそれぞれの公開ディレクトリ配下に限定します。
- 実コードを優先して確認し、依頼文の記載と食い違うベースライン上の差異は見つかりませんでした。
- WindowsネイティブエージェントはNode/Koffiで実装しました。Cargo/.NET SDKを使わない代替として、実行時にWindows APIを呼び出します。
- 署名済みIndirect Display Driverの公式情報は [`AGENT.md`](./AGENT.md) に調査日と公式リンク付きで記録しました。導入は人間が手動で行う前提です。
