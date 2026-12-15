//go:build windows

package main

import (
	"encoding/binary"
	"strings"
	"syscall"
	"unsafe"
)

var (
	user32   = syscall.NewLazyDLL("user32.dll")
	shcore   = syscall.NewLazyDLL("shcore.dll")
	kernel32 = syscall.NewLazyDLL("kernel32.dll")

	procSendInput              = user32.NewProc("SendInput")
	procGetSystemMetrics       = user32.NewProc("GetSystemMetrics")
	procEnumDisplayMonitors    = user32.NewProc("EnumDisplayMonitors")
	procGetMonitorInfoW        = user32.NewProc("GetMonitorInfoW")
	procMessageBoxW            = user32.NewProc("MessageBoxW")
	procSetProcessDpiAwareness = shcore.NewProc("SetProcessDpiAwareness")
)

func init() {
	// Per-monitor DPI awareness so coordinates match the physical pixels.
	procSetProcessDpiAwareness.Call(2)
}

func platformInputAvailable() bool { return true }

// INPUT is 40 bytes on 64-bit Windows: type + padding + 32-byte union.
type winInput struct {
	typ  uint32
	_    uint32
	data [32]byte
}

func mouseInput(dx, dy int32, mouseData, flags uint32) winInput {
	var in winInput
	in.typ = 0
	binary.LittleEndian.PutUint32(in.data[0:], uint32(dx))
	binary.LittleEndian.PutUint32(in.data[4:], uint32(dy))
	binary.LittleEndian.PutUint32(in.data[8:], mouseData)
	binary.LittleEndian.PutUint32(in.data[12:], flags)
	return in
}

func keyInput(wVk, wScan uint16, flags uint32) winInput {
	var in winInput
	in.typ = 1
	binary.LittleEndian.PutUint16(in.data[0:], wVk)
	binary.LittleEndian.PutUint16(in.data[2:], wScan)
	binary.LittleEndian.PutUint32(in.data[4:], flags)
	return in
}

func inject(inputs []winInput) {
	if len(inputs) == 0 {
		return
	}
	procSendInput.Call(
		uintptr(len(inputs)),
		uintptr(unsafe.Pointer(&inputs[0])),
		unsafe.Sizeof(winInput{}),
	)
}

const (
	mouseMove      = 0x0001
	mouseLeftDown  = 0x0002
	mouseLeftUp    = 0x0004
	mouseRightDown = 0x0008
	mouseRightUp   = 0x0010
	mouseMidDown   = 0x0020
	mouseMidUp     = 0x0040
	mouseWheelFlag = 0x0800
	mouseHWheel    = 0x1000
	mouseAbsolute  = 0x8000
	mouseVirtual   = 0x4000

	keyExtended = 0x0001
	keyUp       = 0x0002
	keyUnicode  = 0x0004
	keyScancode = 0x0008
)

func platformMoveMouse(x65535, y65535 int) {
	inject([]winInput{mouseInput(int32(x65535), int32(y65535), 0, mouseMove|mouseAbsolute|mouseVirtual)})
}

func platformMouseButton(button int, down bool) {
	flags := map[int][2]uint32{
		0: {mouseLeftDown, mouseLeftUp},
		1: {mouseMidDown, mouseMidUp},
		2: {mouseRightDown, mouseRightUp},
	}[button]
	if flags == [2]uint32{} {
		return
	}
	flag := flags[1]
	if down {
		flag = flags[0]
	}
	inject([]winInput{mouseInput(0, 0, 0, flag)})
}

func wheelUnits(value float64) int32 {
	units := int32(value * 1.2)
	limit := int32(120 * 30)
	if units > limit {
		units = limit
	}
	if units < -limit {
		units = -limit
	}
	return units
}

func platformMouseWheel(dx, dy float64) {
	var inputs []winInput
	if vertical := wheelUnits(-dy); vertical != 0 {
		inputs = append(inputs, mouseInput(0, 0, uint32(vertical), mouseWheelFlag))
	}
	if horizontal := wheelUnits(dx); horizontal != 0 {
		inputs = append(inputs, mouseInput(0, 0, uint32(horizontal), mouseHWheel))
	}
	inject(inputs)
}

func platformSendKey(scanCode int, down bool) {
	flags := uint32(keyScancode)
	if scanCode > 0xFF {
		flags |= keyExtended
	}
	if !down {
		flags |= keyUp
	}
	inject([]winInput{keyInput(0, uint16(scanCode&0xFF), flags)})
}

func platformSendUnicode(text string) {
	units := syscall.StringToUTF16(text)
	var inputs []winInput
	for _, unit := range units {
		if unit == 0 {
			continue
		}
		inputs = append(inputs, keyInput(0, unit, keyUnicode))
		inputs = append(inputs, keyInput(0, unit, keyUnicode|keyUp))
		if len(inputs) >= 400 {
			break
		}
	}
	inject(inputs)
}

func systemMetric(index int) int {
	value, _, _ := procGetSystemMetrics.Call(uintptr(index))
	return int(int32(value))
}

func platformVirtualDesktop() (left, top, width, height int) {
	return systemMetric(76), systemMetric(77), systemMetric(78), systemMetric(79)
}

func platformPrimaryDisplay() display {
	return display{
		ID: "PRIMARY", Name: "主モニター", X: 0, Y: 0,
		W: systemMetric(0), H: systemMetric(1), DPI: 96, Primary: true,
	}
}

type rect struct{ Left, Top, Right, Bottom int32 }

type monitorInfoEx struct {
	cbSize    uint32
	rcMonitor rect
	rcWork    rect
	dwFlags   uint32
	szDevice  [32]uint16
}

func platformListDisplays() []display {
	var displays []display
	callback := syscall.NewCallback(func(hMonitor, hdc, lprc, lParam uintptr) uintptr {
		info := monitorInfoEx{}
		info.cbSize = uint32(unsafe.Sizeof(info))
		ret, _, _ := procGetMonitorInfoW.Call(hMonitor, uintptr(unsafe.Pointer(&info)))
		if ret != 0 {
			name := syscall.UTF16ToString(info.szDevice[:])
			lower := strings.ToLower(name)
			displays = append(displays, display{
				ID:      name,
				Name:    name,
				X:       int(info.rcMonitor.Left),
				Y:       int(info.rcMonitor.Top),
				W:       int(info.rcMonitor.Right - info.rcMonitor.Left),
				H:       int(info.rcMonitor.Bottom - info.rcMonitor.Top),
				DPI:     96,
				Virtual: strings.Contains(lower, "virtual") || strings.Contains(lower, "idd"),
				Primary: info.dwFlags&1 != 0,
			})
		}
		return 1
	})
	procEnumDisplayMonitors.Call(0, 0, callback, 0)
	if len(displays) == 0 {
		return []display{platformPrimaryDisplay()}
	}
	return displays
}

func showPairDialog(code string) {
	go func() {
		title, _ := syscall.UTF16PtrFromString("OneDisplay ペアリング")
		text, _ := syscall.UTF16PtrFromString(
			"共有側ページに次の6桁コードを入力してください:\n\n" + code +
				"\n\n通知領域のOneDisplayアイコンから「リモート操作を許可」も選んでください。")
		// MB_OK | MB_TOPMOST | MB_SETFOREGROUND
		procMessageBoxW.Call(0, uintptr(unsafe.Pointer(text)), uintptr(unsafe.Pointer(title)), 0x00040000|0x00010000)
	}()
}

func showAlertDialog(title, text string) {
	titlePtr, _ := syscall.UTF16PtrFromString(title)
	textPtr, _ := syscall.UTF16PtrFromString(text)
	// MB_OK | MB_ICONWARNING | MB_TOPMOST | MB_SETFOREGROUND
	procMessageBoxW.Call(0, uintptr(unsafe.Pointer(textPtr)), uintptr(unsafe.Pointer(titlePtr)), 0x00000030|0x00040000|0x00010000)
}

// Move and button in one SendInput batch so the click lands exactly at the
// requested point even if a stray move was processed just before.
func platformMouseButtonAt(x65535, y65535, button int, down bool) {
	flags := map[int][2]uint32{
		0: {mouseLeftDown, mouseLeftUp},
		1: {mouseMidDown, mouseMidUp},
		2: {mouseRightDown, mouseRightUp},
	}[button]
	if flags == [2]uint32{} {
		return
	}
	flag := flags[1]
	if down {
		flag = flags[0]
	}
	inject([]winInput{
		mouseInput(int32(x65535), int32(y65535), 0, mouseMove|mouseAbsolute|mouseVirtual),
		mouseInput(0, 0, 0, flag),
	})
}
