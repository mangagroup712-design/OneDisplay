//go:build windows

package main

import (
	"log"
	"os"
	"runtime"
	"syscall"
	"unsafe"
)

var (
	shell32 = syscall.NewLazyDLL("shell32.dll")

	procRegisterClassExW    = user32.NewProc("RegisterClassExW")
	procCreateWindowExW     = user32.NewProc("CreateWindowExW")
	procDefWindowProcW      = user32.NewProc("DefWindowProcW")
	procGetMessageW         = user32.NewProc("GetMessageW")
	procTranslateMessage    = user32.NewProc("TranslateMessage")
	procDispatchMessageW    = user32.NewProc("DispatchMessageW")
	procPostQuitMessage     = user32.NewProc("PostQuitMessage")
	procLoadIconW           = user32.NewProc("LoadIconW")
	procCreatePopupMenu     = user32.NewProc("CreatePopupMenu")
	procAppendMenuW         = user32.NewProc("AppendMenuW")
	procTrackPopupMenu      = user32.NewProc("TrackPopupMenu")
	procDestroyMenu         = user32.NewProc("DestroyMenu")
	procGetCursorPos        = user32.NewProc("GetCursorPos")
	procSetForegroundWindow = user32.NewProc("SetForegroundWindow")
	procShellNotifyIconW    = shell32.NewProc("Shell_NotifyIconW")
	procGetModuleHandleW    = kernel32.NewProc("GetModuleHandleW")
)

const (
	wmAppTray   = 0x8001
	wmLButtonUp = 0x0202
	wmRButtonUp = 0x0205

	nimAdd     = 0x00000000
	nimModify  = 0x00000001
	nimDelete  = 0x00000002
	nifMessage = 0x00000001
	nifIcon    = 0x00000002
	nifTip     = 0x00000004

	menuEnable  = 1001
	menuDisable = 1002
	menuPanic   = 1003
	menuExit    = 1004
	menuPair    = 1005
)

type wndClassEx struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     uintptr
	hIcon         uintptr
	hCursor       uintptr
	hbrBackground uintptr
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       uintptr
}

type notifyIconData struct {
	cbSize           uint32
	hWnd             uintptr
	uID              uint32
	uFlags           uint32
	uCallbackMessage uint32
	hIcon            uintptr
	szTip            [128]uint16
	dwState          uint32
	dwStateMask      uint32
	szInfo           [256]uint16
	uVersion         uint32
	szInfoTitle      [64]uint16
	dwInfoFlags      uint32
	guidItem         [16]byte
	hBalloonIcon     uintptr
}

type winMsg struct {
	hWnd    uintptr
	message uint32
	wParam  uintptr
	lParam  uintptr
	time    uint32
	pt      struct{ x, y int32 }
}

var (
	trayHwnd uintptr
	trayIcon notifyIconData
)

func setTip(text string) {
	for i := range trayIcon.szTip {
		trayIcon.szTip[i] = 0
	}
	units := syscall.StringToUTF16(text)
	copy(trayIcon.szTip[:], units)
}

func updateTray() {
	if trayHwnd == 0 {
		return
	}
	ag.mu.Lock()
	enabled := ag.controlEnabled
	ag.mu.Unlock()
	if enabled {
		setTip("OneDisplay: 操作許可中")
	} else {
		setTip("OneDisplay: 操作停止中")
	}
	procShellNotifyIconW.Call(nimModify, uintptr(unsafe.Pointer(&trayIcon)))
}

func showTrayMenu() {
	menu, _, _ := procCreatePopupMenu.Call()
	if menu == 0 {
		return
	}
	defer procDestroyMenu.Call(menu)
	add := func(id uintptr, label string) {
		text, _ := syscall.UTF16PtrFromString(label)
		procAppendMenuW.Call(menu, 0, id, uintptr(unsafe.Pointer(text)))
	}
	ag.mu.Lock()
	enabled := ag.controlEnabled
	ag.mu.Unlock()
	if enabled {
		add(menuDisable, "リモート操作を停止")
	} else {
		add(menuEnable, "リモート操作を許可")
	}
	add(menuPair, "ペアリングコードを表示")
	add(menuPanic, "緊急停止")
	add(menuExit, "終了")

	var pt struct{ x, y int32 }
	procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	procSetForegroundWindow.Call(trayHwnd)
	// TPM_RETURNCMD | TPM_RIGHTBUTTON
	cmd, _, _ := procTrackPopupMenu.Call(
		menu, 0x0100|0x0002, uintptr(pt.x), uintptr(pt.y), 0, trayHwnd, 0)
	switch cmd {
	case menuEnable:
		ag.setControl(true)
	case menuDisable:
		ag.setControl(false)
	case menuPair:
		ag.mu.Lock()
		ag.rotatePairingCodeLocked()
		code := ag.pairingCode
		ag.mu.Unlock()
		if code != "" {
			showPairDialog(code)
		}
	case menuPanic:
		ag.panicStop()
	case menuExit:
		ag.panicStop()
		procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&trayIcon)))
		procPostQuitMessage.Call(0)
	}
}

func trayWndProc(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
	if msg == wmAppTray && (lParam == wmRButtonUp || lParam == wmLButtonUp) {
		showTrayMenu()
		return 0
	}
	ret, _, _ := procDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
	return ret
}

func runTray() {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	hInstance, _, _ := procGetModuleHandleW.Call(0)
	className, _ := syscall.UTF16PtrFromString("OneDisplayAgentTray")
	wc := wndClassEx{
		lpfnWndProc:   syscall.NewCallback(trayWndProc),
		hInstance:     hInstance,
		lpszClassName: className,
	}
	wc.cbSize = uint32(unsafe.Sizeof(wc))
	if ret, _, err := procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc))); ret == 0 {
		log.Printf("トレイ用ウィンドウクラスを登録できませんでした: %v", err)
		select {}
	}
	hwnd, _, err := procCreateWindowExW.Call(
		0, uintptr(unsafe.Pointer(className)), 0, 0,
		0, 0, 0, 0, 0, 0, hInstance, 0)
	if hwnd == 0 {
		log.Printf("トレイ用ウィンドウを作成できませんでした: %v", err)
		select {}
	}
	trayHwnd = hwnd
	icon, _, _ := procLoadIconW.Call(0, 32512) // IDI_APPLICATION
	trayIcon = notifyIconData{
		hWnd:             hwnd,
		uID:              1,
		uFlags:           nifMessage | nifIcon | nifTip,
		uCallbackMessage: wmAppTray,
		hIcon:            icon,
	}
	trayIcon.cbSize = uint32(unsafe.Sizeof(trayIcon))
	setTip("OneDisplay: 操作停止中")
	if ret, _, _ := procShellNotifyIconW.Call(nimAdd, uintptr(unsafe.Pointer(&trayIcon))); ret == 0 {
		log.Print("通知領域アイコンを追加できませんでした")
	}
	updateTray()

	log.Print("通知領域アイコンを表示し、待機中です")
	var msg winMsg
	for {
		ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(ret) <= 0 {
			log.Printf("トレイのメッセージループ終了: ret=%d msg=%d", int32(ret), msg.message)
			break
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
	}
	os.Exit(0)
}
