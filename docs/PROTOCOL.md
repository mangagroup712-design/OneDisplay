# リモート操作プロトコル

## ブラウザー間 DataChannel

共有側が offer を作る前に、閲覧者ごとに次の3チャネルを作成します。

- `ctrl`: ordered/reliable。hello、viewport、操作要求、ping/pong。
- `input-reliable`: ordered/reliable。ボタン、キー、ホイール、確定文字列。
- `input-fast`: unordered、`maxRetransmits: 0`。ポインター移動専用。

JSONは1 KiB以下です。`x`/`y` は `object-fit: contain` の映像領域を基準とする0〜1の座標です。操作メッセージは共有側ページとネイティブエージェントの両方で型・範囲・頻度を検査します。`input-fast` は毎秒250件、`input-reliable` は毎秒200件を上限とします。

### メッセージ

```text
ctrl: viewer -> host
  {t:"hello", v:1, viewport:{w,h,dpr}, caps:{touch:boolean, ime:boolean}}
  {t:"viewport", w, h, dpr}
  {t:"control-request"}
  {t:"ping"|"pong", ts}

ctrl: host -> viewer
  {t:"control-grant"} | {t:"control-deny", reason} | {t:"control-revoke"}
  {t:"agent-status", state:"none"|"connected"|"error", detail?}

input-reliable:
  {t:"down"|"up", btn:0|1|2, x, y}
  {t:"key", code, down}
  {t:"wheel", dx, dy, x, y}
  {t:"text", s}

input-fast:
  {t:"move", x, y, seq}
```

拒否理由は `disabled`、`no-pin`、`not-monitor`、`user-denied`、`limit` です。PINの有無、マスタースイッチ、共有対象の画面種別は共有側で判定し、閲覧側の申告を認可根拠にしません。入力は操作許可中かつエージェント接続中にだけ転送します。

## ページとローカルエージェント

Phase B の WebSocket は `127.0.0.1:17655` に限定し、エージェントは単一起動のみとします（2つ目が別ポートで待ち受けると、ページの接続先と表示コードが食い違いペアリングできません）。pairコードはネイティブUIに表示し、ペアリング後はエージェント再起動まで有効なトークンを各メッセージに付けます。Origin/Host検証とOS側の明示的同意は、ブラウザー側の操作許可とは独立して必須です。

```text
page -> agent: {t:"pair", code}
agent -> page: {t:"paired", token}
page -> agent: {t:"grant"|"revoke", viewer, token}
page -> agent: {t:"input", viewer, m:<input-reliable|input-fast message>, token}
page -> agent: {t:"list-displays", token}
agent -> page: {t:"displays", list:[{id,name,x,y,w,h,dpi,virtual,primary}], token}
page -> agent: {t:"set-target"|"resize", id, ...dimensions, token}
agent -> page: {t:"resized", w, h, exact, token}
agent -> page: {t:"status", state, detail?, token} | {t:"panic", token}
```

このWebSocket契約の実装・自動テストは未完了です。pair codeはネイティブUIからだけ取得し、Originに紐づくトークンはプロセス再起動で失効させます。未知の型、過大メッセージ、範囲外の値、頻度超過はエージェント側でも破棄します。
