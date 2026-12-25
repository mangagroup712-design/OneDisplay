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
  {t:"control-grant", scopes:["mouse"|"keyboard"|"system", ...]}
  {t:"control-deny", reason} | {t:"control-revoke", reason?}
  {t:"agent-status", state:"none"|"connected"|"error",
   agentState:"ready"|"tray-off"|"unpaired"|"none",
   reason:"ready"|"control-off"|"agent-off"|"agent-unpaired"|"agent-none", detail}

input-reliable:
  {t:"down"|"up", btn:0|1|2, x, y}
  {t:"key", code, down}
  {t:"keysync", codes:[code, ...]}
  {t:"wheel", dx, dy, x, y}
  {t:"text", s}

input-fast:
  {t:"move", x, y, seq}
```

`keysync` は閲覧者の押下中キー集合を正としてエージェント側の保持状態と照合する同期メッセージです（keyup取りこぼし時の解放用）。空配列の `keysync` は解放系として、grant失効・取消後も通します。追加分は他閲覧者の保持キーとの和集合でシステムショートカット判定を再評価し、成立する場合は追加だけ見送ります。

拒否理由は `disabled`、`no-pin`、`not-monitor`、`user-denied`、`limit`、`agent-outdated` です。`control-grant` の `scopes` は許可範囲で、`system` は `keyboard` を内包します。`scopes` 未指定は旧ホスト互換として mouse+keyboard とみなし、空配列・未知scopeのみは拒否扱いにします。`control-revoke` の `reason:"expired"` は30分期限切れを示します。PINの有無、マスタースイッチ、共有対象の画面種別は共有側で判定し、閲覧側の申告を認可根拠にしません。入力は操作許可中かつエージェント接続中にだけ転送します。

## ページとローカルエージェント

Phase B の WebSocket で、エージェント（Node版・exe版とも）は `127.0.0.1:17655` のみで待ち受け、単一起動のみとします（2つ目が別ポートで待ち受けると、ページの接続先と表示コードが食い違いペアリングできません）。共有ページ側は互換のため接続候補として `17655`〜`17659` を順に試しますが、現行エージェントが応答するのは `17655` だけです。pairコード（6桁、10分有効、単回使用、失敗時は段階的ロック）はネイティブUIに表示し、ペアリング後は12時間有効（エージェント再起動でも失効）なトークンを各メッセージに付けます。Origin/Host検証とOS側の明示的同意は、ブラウザー側の操作許可とは独立して必須です。

```text
agent -> page: {t:"hello", kind, version, caps:{scopes, grantTtl}}
page -> agent: {t:"pair", code}
agent -> page: {t:"paired", token} | {t:"pair-failed", reason}
page -> agent: {t:"grant", viewer, scopes?, ttlMs?, gen?, token}
agent -> page: {t:"grant-result", viewer, ok, reason, gen}
page -> agent: {t:"revoke", viewer, token}
page -> agent: {t:"input", viewer, m:<input-reliable|input-fast message>, token}
page -> agent: {t:"list-displays", token}
agent -> page: {t:"displays", list:[{id,name,x,y,w,h,dpi,virtual,primary}]}
page -> agent: {t:"set-target"|"resize", id, ...dimensions, token}
agent -> page: {t:"resized", w, h, exact}
agent -> page: {t:"status", state, detail?} | {t:"consent-off"} | {t:"panic"}
page -> agent: {t:"panic", token}
```

このWebSocket契約はNode版（`agent/agent.mjs`）とexe版（`agent-exe/`）の両方に実装済みで、検証ロジックの自動テストは `tests/agent.test.mjs`（`npm run test:agent`）にあります。pair codeはネイティブUIからだけ取得し、Originに紐づくトークンは12時間またはプロセス再起動で失効します。未知の型、過大メッセージ、範囲外の値、頻度超過はエージェント側でも破棄します。解放系（`up`、key up、空の `keysync`）はgrant失効・取消後も通し、保持者本人の分だけ解放します。
