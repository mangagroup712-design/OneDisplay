// Windows で「OSへの入力注入」だけを単体で確かめる自己診断。
//   node agent/selftest.mjs
// ペアリングやブラウザは使わない。これが動けば、エージェントの入力注入部分は正常。
import * as win from "./windows.mjs";
import { mapNormalizedPoint } from "./core.mjs";
import { scanCodeForCode } from "./input-map.mjs";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (label, sent, expected) =>
  console.log(`   ${sent === expected ? "OK " : "NG "} ${label}: ${sent}/${expected}件が受理されました`);

const desktop = win.virtualDesktopBounds();
const displays = win.listDisplays({ fresh: true });
const primary = displays.find((display) => display.primary) ?? displays[0];
console.log("仮想デスクトップ:", desktop);
console.log("モニター:", displays);

console.log("\n1) カーソルを主モニターの四隅と中央へ動かします(約3秒)");
for (const [x, y] of [[0.05, 0.05], [0.95, 0.05], [0.95, 0.95], [0.05, 0.95], [0.5, 0.5]]) {
  const point = mapNormalizedPoint({ x, y }, desktop, primary);
  check(`移動 (${x}, ${y})`, win.moveMouse(point), 1);
  await wait(600);
}

console.log("\n2) 5秒後に文字を入力します。今のうちにメモ帳をクリックして、フォーカスを当ててください。");
await wait(5000);
const text = "OneDisplay テスト";
check("文字入力", win.sendUnicode(text), Array.from(text).length * 2);
const scan = scanCodeForCode("KeyA");
check("キー A 押下", win.sendKey(scan, true), 1);
check("キー A 解放", win.sendKey(scan, false), 1);

console.log("\nメモ帳に「OneDisplay テスト」と「a」が入り、カーソルが動いていれば、入力注入は成功です。");
console.log("NG が出る場合は、管理者権限のウィンドウ(タスクマネージャーなど)にフォーカスがないか確認してください。");
