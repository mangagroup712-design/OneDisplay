//go:build windows

package main

// Pairing dialog: a real Win32 window (not a MessageBox) so it can carry
// the "allow remote control" checkbox and a copy button for the code.
// The tray menu still offers the same toggle for after the dialog closes.

import (
	"log"
	"runtime"
	"sync"
	"syscall"
	"unsafe"
)

var (
	procSendMessageW     = user32.NewProc("SendMessageW")
	procPostMessageW     = user32.NewProc("PostMessageW")
	procDestroyWindow    = user32.NewProc("DestroyWindow")
	procSetWindowTextW   = user32.NewProc("SetWindowTextW")
	procLoadCursorW      = user32.NewProc("LoadCursorW")
	procAdjustWindowRect = user32.NewProc("AdjustWindowRect")
	procCreateFontW      = syscall.NewLazyDLL("gdi32.dll").NewProc("CreateFontW")
	procGetStockObject   = syscall.NewLazyDLL("gdi32.dll").NewProc("GetStockObject")
	procOpenClipboard    = user32.NewProc("OpenClipboard")
	procCloseClipboard   = user32.NewProc("CloseClipboard")
	procEmptyClipboard   = user32.NewProc("EmptyClipboard")
	procSetClipboardData = user32.NewProc("SetClipboardData")
	procGlobalAlloc      = kernel32.NewProc("GlobalAlloc")
	procGlobalLock       = kernel32.NewProc("GlobalLock")
	procGlobalUnlock     = kernel32.NewProc("GlobalUnlock")
	procGlobalFree       = kernel32.NewProc("GlobalFree")
	procRtlMoveMemory    = kernel32.NewProc("RtlMoveMemory")
)

const (
	wsChild      = 0x40000000
	wsVisible    = 0x10000000
	wsCaption    = 0x00C00000
	wsSysMenu    = 0x00080000
	wsTabStop    = 0x00010000
	bsPushButton = 0x00000000
	bsDefPush    = 0x00000001
	bsAutoCheck  = 0x00000003
	ssLeft       = 0x00000000

	wmDestroy  = 0x0002
	wmUser     = 0x0400
	wmClose    = 0x0010
	wmCommand  = 0x0111
	wmSetFont  = 0x0030
	bmGetCheck = 0x00F0
	bmSetCheck = 0x00F1
	bstChecked = 1

	idCopy  = 2001
	idCheck = 2002
	idOK    = 2003

	cfUnicodeText = 13
	gmemMoveable  = 0x0002
)

var (
	pairDialogMu   sync.Mutex
	pairDialogHwnd uintptr
	pairDialogCode string
	pairClassOnce  sync.Once
	// フォントはプロセス寿命でキャッシュする（ダイアログ毎に
	// CreateFontWして解放しないとGDIオブジェクトが漏れる）。
	// 生成・参照は pairDialogMu 下で行い、ダイアログgoroutine間の
	// データレースも避ける。
	pairCodeFont  uintptr
	pairCheckFont uintptr
)

func utf16Ptr(s string) *uint16 {
	p, _ := syscall.UTF16PtrFromString(s)
	return p
}

func createControl(class, text string, style uintptr, x, y, w, h int32, parent uintptr, id uintptr, hInstance uintptr) uintptr {
	hwnd, _, _ := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(utf16Ptr(class))),
		uintptr(unsafe.Pointer(utf16Ptr(text))),
		wsChild|wsVisible|style,
		uintptr(x), uintptr(y), uintptr(w), uintptr(h),
		parent, id, hInstance, 0)
	if hwnd != 0 {
		font, _, _ := procGetStockObject.Call(17) // DEFAULT_GUI_FONT
		procSendMessageW.Call(hwnd, wmSetFont, font, 1)
	}
	return hwnd
}

func copyTextToClipboard(owner uintptr, text string) bool {
	units := syscall.StringToUTF16(text) // includes trailing NUL
	size := uintptr(len(units) * 2)
	if ret, _, _ := procOpenClipboard.Call(owner); ret == 0 {
		return false
	}
	defer procCloseClipboard.Call()
	procEmptyClipboard.Call()
	mem, _, _ := procGlobalAlloc.Call(gmemMoveable, size)
	if mem == 0 {
		return false
	}
	ptr, _, _ := procGlobalLock.Call(mem)
	if ptr == 0 {
		procGlobalFree.Call(mem)
		return false
	}
	procRtlMoveMemory.Call(ptr, uintptr(unsafe.Pointer(&units[0])), size)
	procGlobalUnlock.Call(mem)
	if ret, _, _ := procSetClipboardData.Call(cfUnicodeText, mem); ret == 0 {
		procGlobalFree.Call(mem)
		return false
	}
	return true
}

func pairDialogWndProc(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
	switch msg {
	case wmCommand:
		switch wParam & 0xffff {
		case idCheck:
			ret, _, _ := procSendMessageW.Call(lParam, bmGetCheck, 0, 0)
			ag.setControl(ret == bstChecked)
			return 0
		case idCopy:
			pairDialogMu.Lock()
			code := pairDialogCode
			pairDialogMu.Unlock()
			if copyTextToClipboard(hwnd, code) {
				procSetWindowTextW.Call(lParam, uintptr(unsafe.Pointer(utf16Ptr("コピーしました"))))
			}
			return 0
		case idOK:
			procPostMessageW.Call(hwnd, wmUser+1, 0, 0)
			procDestroyWindow.Call(hwnd)
			return 0
		}
	case wmClose:
		procPostMessageW.Call(hwnd, wmUser+1, 0, 0)
		procDestroyWindow.Call(hwnd)
		return 0
	case wmDestroy:
		pairDialogMu.Lock()
		if pairDialogHwnd == hwnd {
			pairDialogHwnd = 0
		}
		pairDialogMu.Unlock()
		return 0
	}
	ret, _, _ := procDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
	return ret
}

var pairDialogProc = syscall.NewCallback(pairDialogWndProc)

func showPairDialog(code string) {
	pairDialogMu.Lock()
	pairDialogCode = code
	previous := pairDialogHwnd
	pairDialogMu.Unlock()
	if previous != 0 {
		// Code was rotated: close the stale dialog, show a fresh one.
		procPostMessageW.Call(previous, wmClose, 0, 0)
	}
	go func() {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("ペアリングダイアログでパニック: %v", r)
			}
		}()
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()

		hInstance, _, _ := procGetModuleHandleW.Call(0)
		className := utf16Ptr("OneDisplayPairDialog")
		pairClassOnce.Do(func() {
			cursor, _, _ := procLoadCursorW.Call(0, 32512) // IDC_ARROW
			icon, _, _ := procLoadIconW.Call(0, 32512)     // IDI_APPLICATION
			wc := wndClassEx{
				lpfnWndProc:   pairDialogProc,
				hInstance:     hInstance,
				hIcon:         icon,
				hCursor:       cursor,
				hbrBackground: 16, // COLOR_BTNFACE + 1
				lpszClassName: className,
			}
			wc.cbSize = uint32(unsafe.Sizeof(wc))
			procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))
		})

		style := uintptr(wsCaption | wsSysMenu)
		rc := rect{0, 0, 400, 262}
		procAdjustWindowRect.Call(uintptr(unsafe.Pointer(&rc)), style, 0)
		width := rc.Right - rc.Left
		height := rc.Bottom - rc.Top
		screenW := int32(systemMetric(0))
		screenH := int32(systemMetric(1))
		x := (screenW - width) / 2
		y := (screenH - height) / 2

		hwnd, _, _ := procCreateWindowExW.Call(
			0x00000008|0x00040000, // WS_EX_TOPMOST | WS_EX_APPWINDOW
			uintptr(unsafe.Pointer(className)),
			uintptr(unsafe.Pointer(utf16Ptr("OneDisplay ペアリング"))),
			style|wsVisible,
			uintptr(x), uintptr(y), uintptr(width), uintptr(height),
			0, 0, hInstance, 0)
		if hwnd == 0 {
			log.Print("ペアリングダイアログを作成できませんでした")
			return
		}
		log.Print("ペアリングダイアログを表示しました")
		pairDialogMu.Lock()
		pairDialogHwnd = hwnd
		pairDialogMu.Unlock()

		createControl("STATIC", "共有側ページに次の6桁コードを入力してください:",
			ssLeft, 20, 16, 360, 20, hwnd, 0, hInstance)
		codeLabel := createControl("STATIC", code,
			ssLeft, 20, 42, 220, 48, hwnd, 0, hInstance)
		if codeLabel != 0 {
			pairDialogMu.Lock()
			if pairCodeFont == 0 {
				fontHeight := int32(-36)
				pairCodeFont, _, _ = procCreateFontW.Call(
					uintptr(fontHeight), 0, 0, 0, 700, 0, 0, 0, 1, 0, 0, 0, 0, 0)
			}
			codeFont := pairCodeFont
			pairDialogMu.Unlock()
			if codeFont != 0 {
				procSendMessageW.Call(codeLabel, wmSetFont, codeFont, 1)
			}
		}
		createControl("BUTTON", "コードをコピー",
			bsPushButton|wsTabStop, 252, 48, 128, 36, hwnd, idCopy, hInstance)

		ag.mu.Lock()
		enabled := ag.controlEnabled
		ag.mu.Unlock()
		check := createControl("BUTTON", "リモート操作を許可する",
			bsAutoCheck|wsTabStop, 20, 104, 360, 36, hwnd, idCheck, hInstance)
		if check != 0 {
			pairDialogMu.Lock()
			if pairCheckFont == 0 {
				checkFontHeight := int32(-24)
				pairCheckFont, _, _ = procCreateFontW.Call(
					uintptr(checkFontHeight), 0, 0, 0, 700, 0, 0, 0, 1, 0, 0, 0, 0, 0)
			}
			checkFont := pairCheckFont
			pairDialogMu.Unlock()
			if checkFont != 0 {
				procSendMessageW.Call(check, wmSetFont, checkFont, 1)
			}
		}
		if check != 0 && enabled {
			procSendMessageW.Call(check, bmSetCheck, bstChecked, 0)
		}
		createControl("STATIC",
			"チェックを入れると、ペアリング済みの共有ページからこのPCを操作できます。許可は60分で自動的に切れ、通知領域のアイコンからも停止できます。",
			ssLeft, 20, 140, 360, 44, hwnd, 0, hInstance)
		createControl("BUTTON", "OK",
			bsDefPush|wsTabStop, 280, 206, 100, 36, hwnd, idOK, hInstance)

		procSetForegroundWindow.Call(hwnd)
		var msg winMsg
		for {
			ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
			if int32(ret) <= 0 {
				log.Printf("ペアリングダイアログのメッセージループ終了: ret=%d", int32(ret))
				break
			}
			if msg.message == wmUser+1 {
				log.Print("ペアリングダイアログを閉じました（エージェントは通知領域で待機を続けます）")
				break
			}
			procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
			procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
		}
	}()
}
