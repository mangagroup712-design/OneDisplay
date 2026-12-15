import koffi from "koffi";
import { spawnSync } from "node:child_process";

const user32 = koffi.load("user32.dll");
const kernel32 = koffi.load("kernel32.dll");
const shcore = koffi.load("shcore.dll");

const POINT = koffi.struct("POINT", { x: "int32", y: "int32" });
const RECT = koffi.struct("RECT", { left: "int32", top: "int32", right: "int32", bottom: "int32" });
const MONITORINFOEXW = koffi.struct("MONITORINFOEXW", {
  cbSize: "uint32",
  rcMonitor: RECT,
  rcWork: RECT,
  dwFlags: "uint32",
  szDevice: koffi.array("char16", 32),
});

const MOUSEINPUT = koffi.struct("MOUSEINPUT", {
  dx: "int32", dy: "int32", mouseData: "uint32", dwFlags: "uint32", time: "uint32", dwExtraInfo: "uintptr",
});
const KEYBDINPUT = koffi.struct("KEYBDINPUT", {
  wVk: "uint16", wScan: "uint16", dwFlags: "uint32", time: "uint32", dwExtraInfo: "uintptr",
});
const HARDWAREINPUT = koffi.struct("HARDWAREINPUT", { uMsg: "uint32", wParamL: "uint16", wParamH: "uint16" });
const INPUTUNION = koffi.union("INPUTUNION", { mi: MOUSEINPUT, ki: KEYBDINPUT, hi: HARDWAREINPUT });
const INPUT = koffi.struct("INPUT", { type: "uint32", data: INPUTUNION });
const POINTL = koffi.struct("POINTL", { x: "int32", y: "int32" });
const DEVMODEW = koffi.struct("DEVMODEW", {
  dmDeviceName: koffi.array("char16", 32),
  dmSpecVersion: "uint16",
  dmDriverVersion: "uint16",
  dmSize: "uint16",
  dmDriverExtra: "uint16",
  dmFields: "uint32",
  dmPosition: POINTL,
  dmDisplayOrientation: "uint32",
  dmDisplayFixedOutput: "uint32",
  dmColor: "int16",
  dmDuplex: "int16",
  dmYResolution: "int16",
  dmTTOption: "int16",
  dmCollate: "int16",
  dmFormName: koffi.array("char16", 32),
  dmLogPixels: "uint16",
  dmBitsPerPel: "uint32",
  dmPelsWidth: "uint32",
  dmPelsHeight: "uint32",
  dmDisplayFlags: "uint32",
  dmDisplayFrequency: "uint32",
  dmICMMethod: "uint32",
  dmICMIntent: "uint32",
  dmMediaType: "uint32",
  dmDitherType: "uint32",
  dmReserved1: "uint32",
  dmReserved2: "uint32",
  dmPanningWidth: "uint32",
  dmPanningHeight: "uint32",
});

const MonitorEnumProc = koffi.proto("__stdcall", "MonitorEnumProc", "int", ["void *", "void *", "RECT *", "intptr"]);
const EnumDisplayMonitors = user32.func("int EnumDisplayMonitors(void *hdc, void *rcClip, MonitorEnumProc *callback, intptr lParam)");
const GetMonitorInfoW = user32.func("int GetMonitorInfoW(void *hMonitor, MONITORINFOEXW *lpmi)");
const GetSystemMetrics = user32.func("int GetSystemMetrics(int nIndex)");
const SendInput = user32.func("uint32 SendInput(uint32 cInputs, INPUT *pInputs, int cbSize)");
const SetProcessDpiAwareness = shcore.func("long SetProcessDpiAwareness(int value)");
const ChangeDisplaySettingsExW = user32.func("long ChangeDisplaySettingsExW(char16 *lpszDeviceName, void *lpDevMode, void *hwnd, uint32 dwFlags, void *lParam)");
const EnumDisplaySettingsExW = user32.func("int EnumDisplaySettingsExW(char16 *lpszDeviceName, uint32 iModeNum, DEVMODEW *lpDevMode, uint32 dwFlags)");
const MapVirtualKeyW = user32.func("uint32 MapVirtualKeyW(uint32 uCode, uint32 uMapType)");
const MOUSEEVENTF_ABSOLUTE = 0x8000;
const MOUSEEVENTF_VIRTUALDESK = 0x4000;
const MOUSEEVENTF_MOVE = 0x0001;
const MOUSEEVENTF_LEFTDOWN = 0x0002;
const MOUSEEVENTF_LEFTUP = 0x0004;
const MOUSEEVENTF_RIGHTDOWN = 0x0008;
const MOUSEEVENTF_RIGHTUP = 0x0010;
const MOUSEEVENTF_MIDDLEDOWN = 0x0020;
const MOUSEEVENTF_MIDDLEUP = 0x0040;
const MOUSEEVENTF_WHEEL = 0x0800;
const MOUSEEVENTF_HWHEEL = 0x1000;
const KEYEVENTF_EXTENDEDKEY = 0x0001;
const KEYEVENTF_KEYUP = 0x0002;
const KEYEVENTF_UNICODE = 0x0004;
const KEYEVENTF_SCANCODE = 0x0008;

try { SetProcessDpiAwareness(2); } catch {}

export function virtualDesktopBounds() {
  const left = GetSystemMetrics(76);
  const top = GetSystemMetrics(77);
  const width = GetSystemMetrics(78);
  const height = GetSystemMetrics(79);
  return { left, top, width, height };
}

// ── 入力の注入 ──────────────────────────────────────────────
// koffi は INPUT 構造体の「JSオブジェクトの配列」をそのまま SendInput に渡せる。
// (koffi.decode() は読み出し専用なので、構造体を作る用途には使えない)
let lastInjectWarning = 0;
function inject(inputs) {
  if (!inputs.length) return 0;
  const sent = SendInput(inputs.length, inputs, koffi.sizeof(INPUT));
  if (sent !== inputs.length && Date.now() - lastInjectWarning > 5000) {
    lastInjectWarning = Date.now();
    console.warn(`SendInput が ${sent}/${inputs.length} 件しか受理されませんでした。管理者権限のウィンドウやUAC画面には入力できません。`);
  }
  return sent;
}

const mouseInput = (dx, dy, mouseData, dwFlags) => ({
  type: 0,
  data: { mi: { dx, dy, mouseData, dwFlags, time: 0, dwExtraInfo: 0 } },
});
const keyInput = (wVk, wScan, dwFlags) => ({
  type: 1,
  data: { ki: { wVk, wScan, dwFlags, time: 0, dwExtraInfo: 0 } },
});

export function moveMouse(point) {
  return inject([mouseInput(point.x65535, point.y65535, 0,
    MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK)]);
}

export function mouseButtonAt(point, button, down) {
  const flags = {
    0: [MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP],
    1: [MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP],
    2: [MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP],
  }[button];
  if (!flags || !point) return 0;
  return inject([
    mouseInput(point.x65535, point.y65535, 0,
      MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK),
    mouseInput(0, 0, 0, down ? flags[0] : flags[1]),
  ]);
}

export function mouseButton(button, down) {
  const flags = {
    0: [MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP],
    1: [MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP],
    2: [MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP],
  }[button];
  if (!flags) return 0;
  return inject([mouseInput(0, 0, 0, down ? flags[0] : flags[1])]);
}

// ブラウザの deltaY は「下へスクロール」が正、Windows のホイールは「奥へ回す(上スクロール)」が正。
// そのため縦方向は符号を反転する。横方向は、どちらも「右」が正なので反転しない。
// ブラウザの1ノッチ(約100px)を Windows の1ノッチ(120)へ換算し、1回あたり±30ノッチに制限する。
const WHEEL_LIMIT = 120 * 30;
const wheelUnits = (value) => Math.max(-WHEEL_LIMIT, Math.min(WHEEL_LIMIT, Math.round(value * 1.2)));

export function mouseWheel(dx, dy) {
  const inputs = [];
  const vertical = wheelUnits(-dy);
  const horizontal = wheelUnits(dx);
  if (vertical !== 0) inputs.push(mouseInput(0, 0, vertical >>> 0, MOUSEEVENTF_WHEEL));
  if (horizontal !== 0) inputs.push(mouseInput(0, 0, horizontal >>> 0, MOUSEEVENTF_HWHEEL));
  return inject(inputs);
}

export function sendKey(scanCode, down) {
  if (!Number.isInteger(scanCode)) return 0;
  const extended = scanCode > 0xFF;
  const scan = scanCode & 0xFF;
  const flags = KEYEVENTF_SCANCODE | (extended ? KEYEVENTF_EXTENDEDKEY : 0) | (down ? 0 : KEYEVENTF_KEYUP);
  return inject([keyInput(0, scan, flags)]);
}

export function sendUnicode(text) {
  if (typeof text !== "string" || !text.length) return 0;
  const units = Array.from(text).flatMap((character) => {
    const code = character.codePointAt(0);
    if (code <= 0xffff) return [code];
    const surrogate = code - 0x10000;
    return [0xd800 + (surrogate >> 10), 0xdc00 + (surrogate & 0x3ff)];
  }).slice(0, 200);
  const inputs = [];
  for (const unit of units) {
    inputs.push(keyInput(0, unit, KEYEVENTF_UNICODE));
    inputs.push(keyInput(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
  }
  return inject(inputs);
}

// ── モニター一覧 ─────────────────────────────────────────────
// PowerShell は既定ではDPI非対応で、表示スケールが100%以外だと Screen.Bounds が縮んだ値になる。
// そのため SetProcessDPIAware を呼んでから取得し、エージェント(DPI対応)と同じ座標系にそろえる。
const DISPLAY_SCRIPT = [
  "Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class OdDpi { [DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware(); }'",
  "[void][OdDpi]::SetProcessDPIAware()",
  "Add-Type -AssemblyName System.Windows.Forms",
  "[System.Windows.Forms.Screen]::AllScreens | ForEach-Object { [PSCustomObject]@{ id=$_.DeviceName; name=$_.DeviceName; x=$_.Bounds.X; y=$_.Bounds.Y; w=$_.Bounds.Width; h=$_.Bounds.Height; dpi=96; primary=$_.Primary } } | ConvertTo-Json -Compress",
].join("; ");

let displayCache = { at: 0, list: [] };

// PowerShell を起動せずに主モニターの矩形を返す。入力処理のたびに
// PowerShell を spawnSync すると数秒間エージェント全体が止まるため、
// 操作対象が未確定のときはこちらを使う。主モニターは常に(0,0)から始まる。
export function primaryDisplay() {
  return {
    id: "PRIMARY", name: "主モニター", x: 0, y: 0,
    w: GetSystemMetrics(0), h: GetSystemMetrics(1), dpi: 96, virtual: false, primary: true,
  };
}

function primaryFallback() {
  return [primaryDisplay()];
}

export function listDisplays({ fresh = false } = {}) {
  if (!fresh && displayCache.list.length && Date.now() - displayCache.at < 30000) return displayCache.list;
  let list = [];
  try {
    const result = spawnSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(DISPLAY_SCRIPT, "utf16le").toString("base64"),
    ], { encoding: "utf8", windowsHide: true, timeout: 15000 });
    if (result.status === 0 && result.stdout) {
      const parsed = JSON.parse(result.stdout);
      list = (Array.isArray(parsed) ? parsed : [parsed]).map((display) => ({
        ...display,
        virtual: /virtual|idd/i.test(`${display.id} ${display.name}`),
      }));
    }
  } catch {}
  if (!list.length) {
    console.warn("モニター一覧をPowerShellから取得できなかったため、主モニターだけを使います。");
    list = primaryFallback();
  }
  displayCache = { at: Date.now(), list };
  return list;
}

// 解像度の変更は今回のスコープ外(未実装)。
export function resizeDisplay(deviceName, width, height) {
  return { exact: false, w: width, h: height };
}
