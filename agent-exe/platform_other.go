//go:build !windows

package main

// Non-Windows stub so the protocol logic can be built and integration-tested
// anywhere. The shipped executable is the Windows build.

import "log"

var stubInputCount int

func platformInputAvailable() bool { return false }

func platformMoveMouse(x65535, y65535 int) {
	stubInputCount++
	log.Printf("[stub] move %d %d", x65535, y65535)
}
func platformMouseButton(button int, down bool) {
	stubInputCount++
	log.Printf("[stub] button %d down=%v", button, down)
}
func platformMouseWheelUnits(vertical, horizontal int32) {
	stubInputCount++
	log.Printf("[stub] wheel units v=%d h=%d", vertical, horizontal)
}
func platformSendKey(scanCode int, down bool) {
	stubInputCount++
	log.Printf("[stub] key scan=%#x down=%v", scanCode, down)
}
func platformSendUnicode(text string) {
	stubInputCount++
	log.Printf("[stub] text %q", text)
}
func platformVirtualDesktop() (int, int, int, int) { return 0, 0, 1920, 1080 }
func platformPrimaryDisplay() display {
	return display{ID: "PRIMARY", Name: "主モニター", W: 1920, H: 1080, DPI: 96, Primary: true}
}
func platformListDisplays() []display { return []display{platformPrimaryDisplay()} }
func showPairDialog(code string)      { log.Printf("[stub] pair dialog: %s", code) }
func updateTray()                     {}
func runTray()                        { select {} }

func showAlertDialog(title, text string) { log.Printf("[stub] alert %s: %s", title, text) }

func platformMouseButtonAt(x65535, y65535, button int, down bool) {
	stubInputCount++
	log.Printf("[stub] button-at %d %d btn=%d down=%v", x65535, y65535, button, down)
}
