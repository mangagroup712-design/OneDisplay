// OneDisplay native agent: portable single-executable build.
//
// Double-click to run; no installation and no runtime dependencies.
// It listens on 127.0.0.1:17655 only (the host page probes 17655-17659
// as connection candidates for compatibility), pairs with the host page
// using a 6-digit code, and injects input only while the local user has
// explicitly allowed remote control (pairing dialog checkbox, tray
// menu, or --allow-control).
package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime/debug"
	"strings"
	"sync"
	"time"
)

const version = "1.4.1"

var ports = []int{17655, 17656, 17657, 17658, 17659}

type display struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	X       int    `json:"x"`
	Y       int    `json:"y"`
	W       int    `json:"w"`
	H       int    `json:"h"`
	DPI     int    `json:"dpi"`
	Virtual bool   `json:"virtual"`
	Primary bool   `json:"primary"`
}

// grantScopes は閲覧者ごとの入力権限（H4分離）。
// mouse: 移動/ボタン/ホイール、keyboard: キー/テキスト、
// system: OSキー（Meta/ContextMenu）とAlt+Tab等のシステムショートカット。
type grantScopes struct {
	mouse    bool
	keyboard bool
	system   bool
	expires  time.Time
}

type agent struct {
	mu             sync.Mutex
	controlEnabled bool
	controlExpires time.Time
	controlTimeout time.Duration
	pairingCode    string
	pairExpires    time.Time
	pairFailures   int
	pairLockUntil  time.Time
	pairLockStep   int
	lastDialogAt   time.Time
	pairedToken    string
	pairedOrigin   string
	tokenExpires   time.Time
	targetDisplay  *display
	grantedViewers map[string]grantScopes
	// キー/ボタンごとの保持閲覧者集合。最後の保持者のupでのみ物理解放する。
	activeKeys      map[string]map[string]bool
	activeButtons   map[int]map[string]bool
	wheelRemainderX float64
	wheelRemainderY float64
	clients         map[*wsConn]bool
	pendingClients  int
}

var ag = &agent{
	grantedViewers: map[string]grantScopes{},
	activeKeys:     map[string]map[string]bool{},
	activeButtons:  map[int]map[string]bool{},
	clients:        map[*wsConn]bool{},
}

func newPairingCode() (string, bool) {
	n, err := rand.Int(rand.Reader, big.NewInt(1000000))
	if err != nil {
		return "", false
	}
	return fmt.Sprintf("%06d", n.Int64()), true
}

// rotatePairingCode issues a fresh single-use code. Caller holds a.mu.
// Returns false when randomness is unavailable (fail closed).
func (a *agent) rotatePairingCodeLocked() bool {
	code, ok := newPairingCode()
	if !ok {
		a.pairingCode = ""
		return false
	}
	a.pairingCode = code
	a.pairExpires = time.Now().Add(10 * time.Minute)
	return true
}

func originAllowed(origin string) bool {
	if origin == "" || origin == "null" {
		return false
	}
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	if u.Scheme == "https" && u.Host == "1display.max7.work" {
		return true
	}
	if (u.Scheme == "https" || u.Scheme == "http") &&
		(u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1" || u.Hostname() == "::1") {
		return true
	}
	return false
}

var hostPattern = regexp.MustCompile(`^(127\.0\.0\.1|localhost):\d+$`)

func (a *agent) statusMessage() map[string]any {
	state := "control-disabled"
	detail := "エージェント側の操作許可がOFFです"
	if a.controlEnabled {
		state = "connected"
		detail = "エージェント接続済み・操作許可中"
	}
	if !platformInputAvailable() {
		state = "error"
		detail = "Windows APIを利用できません"
	}
	return map[string]any{"t": "status", "state": state, "detail": detail}
}

func sendJSON(c *wsConn, message map[string]any) {
	data, err := json.Marshal(message)
	if err == nil {
		c.sendText(string(data))
	}
}

func (a *agent) broadcastMessage(message map[string]any) {
	a.mu.Lock()
	clients := make([]*wsConn, 0, len(a.clients))
	for c := range a.clients {
		if c.authenticated {
			clients = append(clients, c)
		}
	}
	a.mu.Unlock()
	for _, c := range clients {
		sendJSON(c, message)
	}
}

func (a *agent) broadcastStatus() {
	a.mu.Lock()
	message := a.statusMessage()
	a.mu.Unlock()
	a.broadcastMessage(message)
}

// setControl toggles the local user's consent. Input is only ever injected
// while this is on, regardless of what the web page asks for.
func (a *agent) setControl(enabled bool) {
	a.mu.Lock()
	was := a.controlEnabled
	a.controlEnabled = enabled
	if enabled {
		a.controlExpires = time.Now().Add(a.controlTimeout)
	} else {
		a.controlExpires = time.Time{}
		// 同意OFFで既存grantも失効させる（後からONで復活させない）。
		// 解放も同一区間で行い、新世代の押下を巻き込まない。
		a.grantedViewers = map[string]grantScopes{}
		a.releaseInputsLocked()
	}
	a.mu.Unlock()
	if was != enabled {
		log.Printf("リモート操作の許可: %v", enabled)
		if was && !enabled {
			// 同意OFF遷移を明示通知し、ページ側grantも全取消させる
			// （再ONで再承認なしに復活させない）。
			a.broadcastMessage(map[string]any{"t": "consent-off"})
		}
		a.broadcastStatus()
		updateTray()
	}
}

func (a *agent) panicStop() {
	a.mu.Lock()
	a.releaseInputsLocked()
	a.grantedViewers = map[string]grantScopes{}
	a.mu.Unlock()
	a.setControl(false)
	a.mu.Lock()
	clients := make([]*wsConn, 0, len(a.clients))
	for c := range a.clients {
		clients = append(clients, c)
	}
	a.mu.Unlock()
	for _, c := range clients {
		sendJSON(c, map[string]any{"t": "panic"})
	}
	log.Print("緊急停止しました")
}

func (a *agent) releaseInputs() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.releaseInputsLocked()
}

// releaseInputsLocked は a.mu 保持下で押下中キー/ボタンを解放する。
// 世代切替（再ペアリング）と同一区間で行い、新世代の押下を巻き込まない。
func (a *agent) releaseInputsLocked() {
	keys := make([]string, 0, len(a.activeKeys))
	for key := range a.activeKeys {
		keys = append(keys, key)
	}
	buttons := make([]int, 0, len(a.activeButtons))
	for button := range a.activeButtons {
		buttons = append(buttons, button)
	}
	a.activeKeys = map[string]map[string]bool{}
	a.activeButtons = map[int]map[string]bool{}
	a.wheelRemainderX = 0
	a.wheelRemainderY = 0
	for _, key := range keys {
		if scan, ok := scanCodeForCode(key); ok {
			platformSendKey(scan, false)
		}
	}
	for _, button := range buttons {
		platformMouseButton(button, false)
	}
}

// releaseViewerKeysLocked は指定閲覧者が保持するキーだけ解放する。
// 他閲覧者が同じキーを保持していれば物理解放しない。a.mu保持下。
func (a *agent) releaseViewerKeysLocked(viewer string) {
	for code, holders := range a.activeKeys {
		if !holders[viewer] {
			continue
		}
		delete(holders, viewer)
		if len(holders) == 0 {
			delete(a.activeKeys, code)
			if scan, ok := scanCodeForCode(code); ok {
				platformSendKey(scan, false)
			}
		}
	}
}

// releaseViewerButtonsLocked は指定閲覧者が保持するボタンだけ解放する。
func (a *agent) releaseViewerButtonsLocked(viewer string) {
	for button, holders := range a.activeButtons {
		if !holders[viewer] {
			continue
		}
		delete(holders, viewer)
		if len(holders) == 0 {
			delete(a.activeButtons, button)
			platformMouseButton(button, false)
		}
	}
}

// releaseViewerInputsLocked は指定閲覧者が保持する分だけ解放する。a.mu保持下。
func (a *agent) releaseViewerInputsLocked(viewer string) {
	a.releaseViewerKeysLocked(viewer)
	a.releaseViewerButtonsLocked(viewer)
}

// scopeLossRelease は再grantでscopeが縮小したとき、解放すべき保持入力を
// 返す。mouse喪失→ボタン、keyboard/system喪失→キー（Meta等の残留と、
// 他閲覧者のchord遮断DoSを防ぐ）。
func scopeLossRelease(old, next grantScopes) (keys, buttons bool) {
	buttons = old.mouse && !next.mouse
	keys = (old.keyboard && !next.keyboard) || (old.system && !next.system)
	return keys, buttons
}

// heldKeyUnionLocked は保持中キーの和集合。exceptViewer の保持分は除く
// （keysyncで解放される自分のキーとの合成を誤検知しないため）。
func (a *agent) heldKeyUnionLocked(exceptViewer string) map[string]bool {
	union := map[string]bool{}
	for code, holders := range a.activeKeys {
		for viewer := range holders {
			if viewer != exceptViewer {
				union[code] = true
				break
			}
		}
	}
	return union
}

// sweepExpiredGrants は失効grantを掃除し、入力が来なくても失効時点で
// 当該閲覧者の押下を解放する。
func (a *agent) sweepExpiredGrants() {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now()
	for viewer, grant := range a.grantedViewers {
		if !grant.expires.IsZero() && now.After(grant.expires) {
			delete(a.grantedViewers, viewer)
			a.releaseViewerInputsLocked(viewer)
		}
	}
}

// authorizedLocked は接続が現行世代として認可されているかを同一ロック
// 区間で再確認する（スナップショット確認後に再ペアリングが割り込む
// 競合で旧世代がgrant等を書き込めないようにする）。
func (a *agent) authorizedLocked(c *wsConn, token string) bool {
	return c.authenticated && a.pairedToken != "" && c.token == a.pairedToken &&
		subtle.ConstantTimeCompare([]byte(token), []byte(a.pairedToken)) == 1 &&
		c.origin == a.pairedOrigin && time.Now().Before(a.tokenExpires)
}

func validateRate(window *[]int64, limit int, now int64) bool {
	recent := *window
	cutoff := now - 1000
	i := 0
	for i < len(recent) && recent[i] <= cutoff {
		i++
	}
	recent = recent[i:]
	if len(recent) >= limit {
		*window = recent
		return false
	}
	*window = append(recent, now)
	return true
}

type inputMessage struct {
	T     string   `json:"t"`
	X     *float64 `json:"x"`
	Y     *float64 `json:"y"`
	Seq   *int64   `json:"seq"`
	Btn   *int     `json:"btn"`
	Code  string   `json:"code"`
	Down  *bool    `json:"down"`
	Codes []string `json:"codes"`
	DX    *float64 `json:"dx"`
	DY    *float64 `json:"dy"`
	S     *string  `json:"s"`
}

func unit(v *float64) bool { return v != nil && *v >= 0 && *v <= 1 }

func validateInput(m *inputMessage, rawLen int) bool {
	if rawLen > 1024 {
		return false
	}
	switch m.T {
	case "move":
		return unit(m.X) && unit(m.Y) && m.Seq != nil && *m.Seq >= 0
	case "down", "up":
		return m.Btn != nil && *m.Btn >= 0 && *m.Btn <= 2 && unit(m.X) && unit(m.Y)
	case "key":
		return len(m.Code) > 0 && len(m.Code) <= 32 && m.Down != nil
	case "wheel":
		return m.DX != nil && m.DY != nil && *m.DX >= -12000 && *m.DX <= 12000 &&
			*m.DY >= -12000 && *m.DY <= 12000 && unit(m.X) && unit(m.Y)
	case "keysync":
		if len(m.Codes) > 32 {
			return false
		}
		seen := map[string]bool{}
		for _, code := range m.Codes {
			if len(code) == 0 || len(code) > 32 || seen[code] {
				return false
			}
			seen[code] = true
		}
		return true
	case "text":
		return m.S != nil && len([]rune(*m.S)) <= 200
	}
	return false
}

func (a *agent) mapPoint(x, y float64) (int, int, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.mapPointLocked(x, y)
}

func (a *agent) mapPointLocked(x, y float64) (int, int, bool) {
	target := a.targetDisplay
	var mon display
	if target != nil {
		mon = *target
	} else {
		mon = platformPrimaryDisplay()
	}
	left, top, width, height := platformVirtualDesktop()
	if width <= 0 || height <= 0 || mon.W <= 0 || mon.H <= 0 {
		return 0, 0, false
	}
	px := float64(mon.X) + x*float64(mon.W)
	py := float64(mon.Y) + y*float64(mon.H)
	x65535 := int((px - float64(left)) * 65535 / float64(width))
	y65535 := int((py - float64(top)) * 65535 / float64(height))
	if x65535 < 0 {
		x65535 = 0
	}
	if x65535 > 65535 {
		x65535 = 65535
	}
	if y65535 < 0 {
		y65535 = 0
	}
	if y65535 > 65535 {
		y65535 = 65535
	}
	return x65535, y65535, true
}

// parseScopes は grant の scopes 配列を検証する。未指定（nil、旧ページ）
// のみ互換のため mouse+keyboard とし、空配列・未知scopeのみは
// fail-closed（全て無効）。system は明示許可時のみ有効化する。
func parseScopes(list []string) grantScopes {
	if list == nil {
		return grantScopes{mouse: true, keyboard: true}
	}
	var g grantScopes
	for _, name := range list {
		switch name {
		case "mouse":
			g.mouse = true
		case "keyboard":
			g.keyboard = true
		case "system":
			g.system = true
			g.keyboard = true
		}
	}
	return g
}

// isSystemChord は押下集合全体がシステムショートカットを構成するか
// 判定する。「入ってきたキー＋既押下修飾キー」だけを見ると Tab→Alt の
// ようにトリガーを後に押す順序で Alt+Tab が成立してしまうため、押下後の
// 集合（全閲覧者の保持キーの和集合）で評価する。
func isSystemChord(keys map[string]bool) bool {
	if keys["MetaLeft"] || keys["MetaRight"] || keys["ContextMenu"] {
		return true
	}
	alt := keys["AltLeft"] || keys["AltRight"]
	ctrl := keys["ControlLeft"] || keys["ControlRight"]
	shift := keys["ShiftLeft"] || keys["ShiftRight"]
	if alt && (keys["Tab"] || keys["F4"] || keys["Escape"] || keys["Space"]) {
		return true
	}
	if ctrl && keys["Escape"] { // Ctrl+Esc / Ctrl+Shift+Esc
		return true
	}
	if shift && keys["F10"] {
		return true
	}
	return ctrl && alt && keys["Delete"]
}

// isToggleKey はdownリピートを再注入すると状態が反転するキー。
// 最初のdownだけ注入しリピートは捨てる。
func isToggleKey(code string) bool {
	return code == "CapsLock" || code == "NumLock" || code == "ScrollLock"
}

// hasChordModifier はtext注入が Alt+F / Win+文字 等のショートカットに
// 化け得る修飾キー保持状態か。Shiftは大文字化のみで対象外。
func hasChordModifier(keys map[string]bool) bool {
	return keys["AltLeft"] || keys["AltRight"] ||
		keys["ControlLeft"] || keys["ControlRight"] ||
		keys["MetaLeft"] || keys["MetaRight"]
}

// wheelUnitsLocked は wheel delta（ピクセル相当、100=1ノッチ）を
// Windows の整数単位（120=1ノッチ）へ変換し、端数を次回へ持ち越す。
// 細かい delta を毎回切り捨てると、ゆっくりしたスクロールが消えたり
// 跳ねたりして不安定になる。a.mu 保持下で呼ぶこと。
func (a *agent) wheelUnitsLocked(dx, dy float64) (vertical, horizontal int32) {
	convert := func(value float64, remainder *float64) int32 {
		total := *remainder + value*1.2
		if value > 0 {
			total += 1e-9
		} else if value < 0 {
			total -= 1e-9
		}
		units := int32(total)
		*remainder = total - float64(units)
		if units > 120*30 {
			units = 120 * 30
		}
		if units < -120*30 {
			units = -120 * 30
		}
		return units
	}
	horizontal = convert(dx, &a.wheelRemainderX)
	vertical = convert(-dy, &a.wheelRemainderY)
	return vertical, horizontal
}

func (a *agent) handleInput(c *wsConn, token, viewer string, raw json.RawMessage) {
	// 認可確認と注入を同じ排他区間で行い、同意OFF/panic/再ペアリングとの
	// 競合で解放後にdownが残る経路を潰す。
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.authorizedLocked(c, token) {
		return
	}
	var m inputMessage
	if err := json.Unmarshal(raw, &m); err != nil || !validateInput(&m, len(raw)) {
		return
	}
	// 解放系はgrant失効・取消後も通す（保持者本人の分だけ解放される
	// ため悪用できず、押下残留を防げる）。レート制限でも落とさない。
	releaseOnly := m.T == "up" || (m.T == "key" && m.Down != nil && !*m.Down) ||
		(m.T == "keysync" && len(m.Codes) == 0)
	grant, granted := a.grantedViewers[viewer]
	if granted && !grant.expires.IsZero() && time.Now().After(grant.expires) {
		delete(a.grantedViewers, viewer)
		a.releaseViewerInputsLocked(viewer)
		granted = false
	}
	if !releaseOnly {
		if !a.controlEnabled || !granted {
			return
		}
		now := time.Now().UnixMilli()
		if m.T == "move" {
			if !validateRate(&c.rateMove, 250, now) {
				return
			}
		} else if !validateRate(&c.rateInput, 200, now) {
			return
		}
		// 権限分離（H4）。chord判定は押下後の和集合で行う。
		switch m.T {
		case "move", "down", "wheel":
			if !grant.mouse {
				return
			}
		case "text":
			if !grant.keyboard {
				return
			}
			// 修飾キー保持中のtextはショートカットに化け得るため、
			// system権限がない限り通さない。
			if !grant.system && hasChordModifier(a.heldKeyUnionLocked("")) {
				return
			}
		case "keysync":
			if !grant.keyboard {
				return
			}
			if !grant.system {
				union := a.heldKeyUnionLocked(viewer)
				for _, code := range m.Codes {
					union[code] = true
				}
				if isSystemChord(union) {
					// 追加は見送るが、同期による解放は下で処理する。
					m.Codes = nil
				}
			}
		case "key":
			if !grant.keyboard {
				return
			}
			if !grant.system {
				union := a.heldKeyUnionLocked("")
				union[m.Code] = true
				if isSystemChord(union) {
					return
				}
			}
		}
	}
	switch m.T {
	case "move":
		if prev, ok := c.seqByViewer[viewer]; ok && *m.Seq <= prev {
			return
		}
		c.seqByViewer[viewer] = *m.Seq
		if x, y, ok := a.mapPointLocked(*m.X, *m.Y); ok {
			platformMoveMouse(x, y)
		}
	case "down", "up":
		down := m.T == "down"
		holders := a.activeButtons[*m.Btn]
		if holders == nil {
			holders = map[string]bool{}
		}
		if down {
			x, y, ok := a.mapPointLocked(*m.X, *m.Y)
			if !ok {
				// 写像失敗時のdownは現在カーソル位置で押さない。
				return
			}
			first := len(holders) == 0
			holders[viewer] = true
			a.activeButtons[*m.Btn] = holders
			if first {
				platformMouseButtonAt(x, y, *m.Btn, true)
			} else {
				platformMoveMouse(x, y)
			}
		} else if holders[viewer] {
			// 自分が保持していた分だけ解放。最後の保持者のupでのみ物理
			// 解放し、保持していない閲覧者のupでは移動もしない
			// （ホスト本人の物理ドラッグ保護も兼ねる）。
			delete(holders, viewer)
			if len(holders) == 0 {
				delete(a.activeButtons, *m.Btn)
				if x, y, ok := a.mapPointLocked(*m.X, *m.Y); ok {
					platformMouseButtonAt(x, y, *m.Btn, false)
				} else {
					platformMouseButton(*m.Btn, false)
				}
			}
		}
	case "wheel":
		if x, y, ok := a.mapPointLocked(*m.X, *m.Y); ok {
			platformMoveMouse(x, y)
			vertical, horizontal := a.wheelUnitsLocked(*m.DX, *m.DY)
			platformMouseWheelUnits(vertical, horizontal)
		}
	case "key":
		scan, ok := scanCodeForCode(m.Code)
		if !ok {
			return
		}
		holders := a.activeKeys[m.Code]
		if holders == nil {
			holders = map[string]bool{}
		}
		if *m.Down {
			repeat := holders[viewer]
			first := len(holders) == 0
			holders[viewer] = true
			a.activeKeys[m.Code] = holders
			// 本人のリピートは通し、他閲覧者の保持への相乗りでは重ねない。
			// ただしトグルキーのリピート再注入は状態を反転させるため捨てる。
			if first || (repeat && !isToggleKey(m.Code)) {
				platformSendKey(scan, true)
			}
		} else if holders[viewer] {
			delete(holders, viewer)
			if len(holders) == 0 {
				delete(a.activeKeys, m.Code)
				platformSendKey(scan, false)
			}
		}
	case "keysync":
		// 当該閲覧者の押下集合を正として照合する（他閲覧者の保持は
		// 触らない）。keyupを取りこぼしても次の同期で解放される。
		desired := map[string]bool{}
		for _, code := range m.Codes {
			if _, ok := scanCodeForCode(code); ok {
				desired[code] = true
			}
		}
		for code, holders := range a.activeKeys {
			if desired[code] || !holders[viewer] {
				continue
			}
			delete(holders, viewer)
			if len(holders) == 0 {
				delete(a.activeKeys, code)
				if scan, ok := scanCodeForCode(code); ok {
					platformSendKey(scan, false)
				}
			}
		}
		// 追加分は解放後の和集合でchord再評価する。
		if len(desired) > 0 && granted && !grant.system {
			union := a.heldKeyUnionLocked("")
			for code := range desired {
				union[code] = true
			}
			if isSystemChord(union) {
				return
			}
		}
		for code := range desired {
			holders := a.activeKeys[code]
			if holders == nil {
				holders = map[string]bool{}
			}
			first := len(holders) == 0
			holders[viewer] = true
			a.activeKeys[code] = holders
			if first {
				if scan, ok := scanCodeForCode(code); ok {
					platformSendKey(scan, true)
				}
			}
		}
	case "text":
		platformSendUnicode(*m.S)
	}
}

type envelope struct {
	T      string          `json:"t"`
	Code   string          `json:"code"`
	Token  string          `json:"token"`
	Viewer string          `json:"viewer"`
	Scopes []string        `json:"scopes"`
	TTLms  *int64          `json:"ttlMs"`
	Gen    *int64          `json:"gen"`
	ID     string          `json:"id"`
	W      int             `json:"w"`
	H      int             `json:"h"`
	M      json.RawMessage `json:"m"`
}

func (a *agent) handleMessage(c *wsConn, raw string) {
	if len(raw) > 4096 {
		return
	}
	var msg envelope
	if err := json.Unmarshal([]byte(raw), &msg); err != nil {
		return
	}
	if msg.T == "pair" {
		now := time.Now()
		a.mu.Lock()
		if now.Before(a.pairLockUntil) || a.pairingCode == "" || now.After(a.pairExpires) {
			expired := a.pairingCode != "" && now.After(a.pairExpires)
			if expired {
				a.rotatePairingCodeLocked()
			}
			code := a.pairingCode
			showDialog := expired && now.Sub(a.lastDialogAt) > time.Minute
			if showDialog {
				a.lastDialogAt = now
			}
			a.mu.Unlock()
			if showDialog && code != "" {
				showPairDialog(code)
			}
			sendJSON(c, map[string]any{"t": "pair-failed", "reason": "locked"})
			return
		}
		if subtle.ConstantTimeCompare([]byte(msg.Code), []byte(a.pairingCode)) != 1 {
			a.pairFailures++
			failures := a.pairFailures
			rotated := false
			if failures >= 5 {
				a.pairFailures = 0
				a.pairLockStep++
				lock := time.Duration(30<<min(a.pairLockStep-1, 4)) * time.Second
				a.pairLockUntil = now.Add(lock)
				a.rotatePairingCodeLocked()
				rotated = true
			}
			code := a.pairingCode
			showDialog := rotated && now.Sub(a.lastDialogAt) > time.Minute
			if showDialog {
				a.lastDialogAt = now
			}
			a.mu.Unlock()
			if showDialog && code != "" {
				showPairDialog(code)
			}
			reason := "mismatch"
			if rotated {
				reason = "locked"
			}
			sendJSON(c, map[string]any{"t": "pair-failed", "reason": reason})
			return
		}
		a.pairFailures = 0
		a.pairLockStep = 0
		tokenBytes := make([]byte, 32)
		if _, err := rand.Read(tokenBytes); err != nil {
			a.mu.Unlock()
			sendJSON(c, map[string]any{"t": "pair-failed", "reason": "locked"})
			return
		}
		// コードは単回使用。成功直後に失効させ、新コードへ差し替える。
		a.rotatePairingCodeLocked()
		// 世代切替の瞬間に押下中キー/ボタンを解放する。旧接続の
		// close処理は現行世代でないため解放をスキップする（high残留対策）。
		a.releaseInputsLocked()
		a.pairedToken = hex.EncodeToString(tokenBytes)
		a.pairedOrigin = c.origin
		a.tokenExpires = now.Add(12 * time.Hour)
		a.grantedViewers = map[string]grantScopes{}
		a.targetDisplay = nil
		token := a.pairedToken
		// 認証状態も世代切替と同一区間で確定する。
		c.authenticated = true
		c.token = token
		var others []*wsConn
		for other := range a.clients {
			if other != c && other.authenticated {
				others = append(others, other)
			}
		}
		a.mu.Unlock()
		for _, other := range others {
			other.close()
		}
		sendJSON(c, map[string]any{"t": "paired", "token": token})
		a.mu.Lock()
		status := a.statusMessage()
		a.mu.Unlock()
		sendJSON(c, status)
		log.Print("共有ページとペアリングしました")
		return
	}

	a.mu.Lock()
	authorized := c.authenticated && a.pairedToken != "" &&
		subtle.ConstantTimeCompare([]byte(msg.Token), []byte(a.pairedToken)) == 1 &&
		c.origin == a.pairedOrigin && time.Now().Before(a.tokenExpires)
	a.mu.Unlock()
	if !authorized {
		return
	}

	switch msg.T {
	case "grant":
		// 同意OFF中は記録しない（後からONで旧grantが復活しない）。
		// 結果は grant-result で必ず応答し、無言失敗をなくす。
		// ttlMsはホスト承認からの残り時間。再送で30分へ延長しない。
		a.mu.Lock()
		if !a.authorizedLocked(c, msg.Token) {
			a.mu.Unlock()
			return
		}
		now := time.Now()
		for viewer, grant := range a.grantedViewers {
			if !grant.expires.IsZero() && now.After(grant.expires) {
				delete(a.grantedViewers, viewer)
				a.releaseViewerInputsLocked(viewer)
			}
		}
		enabled := a.controlEnabled
		ok := false
		reason := ""
		scopes := parseScopes(msg.Scopes)
		ttl := 30 * time.Minute
		if msg.TTLms != nil {
			ttl = time.Duration(*msg.TTLms) * time.Millisecond
			if ttl > 30*time.Minute {
				ttl = 30 * time.Minute
			}
		}
		if msg.Viewer == "" {
			reason = "invalid-viewer"
		} else if !scopes.mouse && !scopes.keyboard && !scopes.system {
			reason = "no-scope"
		} else if ttl <= 0 {
			reason = "expired"
		} else if !enabled {
			reason = "control-disabled"
		} else if old, exists := a.grantedViewers[msg.Viewer]; exists || len(a.grantedViewers) < 4 {
			// scope縮小時は失われる権限の保持入力を同一ロックで解放する
			// （Meta/ボタン保持中の縮小で物理押下が残留しないように）。
			if exists {
				if keys, buttons := scopeLossRelease(old, scopes); keys || buttons {
					if keys {
						a.releaseViewerKeysLocked(msg.Viewer)
					}
					if buttons {
						a.releaseViewerButtonsLocked(msg.Viewer)
					}
				}
			}
			scopes.expires = now.Add(ttl)
			a.grantedViewers[msg.Viewer] = scopes
			ok = true
		} else {
			reason = "limit"
		}
		a.mu.Unlock()
		if ok {
			delete(c.seqByViewer, msg.Viewer)
		}
		result := map[string]any{"t": "grant-result", "viewer": msg.Viewer, "ok": ok, "reason": reason}
		if msg.Gen != nil {
			result["gen"] = *msg.Gen
		}
		sendJSON(c, result)
		if !enabled {
			sendJSON(c, map[string]any{"t": "status", "state": "control-disabled", "detail": "エージェント側の操作許可がOFFです"})
		}
	case "revoke":
		a.mu.Lock()
		if a.authorizedLocked(c, msg.Token) {
			delete(a.grantedViewers, msg.Viewer)
			// 解放も世代確認と同一区間（新世代の押下を巻き込まない）。
			a.releaseViewerInputsLocked(msg.Viewer)
		}
		a.mu.Unlock()
		delete(c.seqByViewer, msg.Viewer)
	case "input":
		a.handleInput(c, msg.Token, msg.Viewer, msg.M)
	case "list-displays":
		sendJSON(c, map[string]any{"t": "displays", "list": platformListDisplays()})
	case "set-target":
		for _, d := range platformListDisplays() {
			if d.ID == msg.ID {
				found := d
				a.mu.Lock()
				if !a.authorizedLocked(c, msg.Token) {
					a.mu.Unlock()
					return
				}
				a.targetDisplay = &found
				enabled := a.controlEnabled
				a.mu.Unlock()
				state := "control-disabled"
				detail := fmt.Sprintf("操作対象: %s（エージェント側の操作許可がOFFです）", d.Name)
				if enabled {
					state = "connected"
					detail = "操作対象: " + d.Name
				}
				sendJSON(c, map[string]any{"t": "status", "state": state, "detail": detail})
				break
			}
		}
	case "resize":
		// Resolution changes are out of scope; report not-exact like the Node agent.
		sendJSON(c, map[string]any{"t": "resized", "w": msg.W, "h": msg.H, "exact": false})
	case "panic":
		a.mu.Lock()
		authorized := a.authorizedLocked(c, msg.Token)
		a.mu.Unlock()
		if authorized {
			a.panicStop()
		}
	}
}

func (a *agent) serveWS(w http.ResponseWriter, r *http.Request) {
	if !hostPattern.MatchString(r.Host) {
		http.Error(w, "host rejected", http.StatusForbidden)
		return
	}
	origin := r.Header.Get("Origin")
	if !originAllowed(origin) {
		http.Error(w, "origin rejected", http.StatusForbidden)
		return
	}
	a.mu.Lock()
	if len(a.clients)+a.pendingClients >= 8 {
		a.mu.Unlock()
		http.Error(w, "too many connections", http.StatusServiceUnavailable)
		return
	}
	a.pendingClients++
	a.mu.Unlock()
	registered := false
	defer func() {
		if !registered {
			a.mu.Lock()
			a.pendingClients--
			a.mu.Unlock()
		}
	}()
	c, err := wsAccept(w, r)
	if err != nil {
		return
	}
	c.origin = origin
	authDeadline := time.Now().Add(30 * time.Second)
	c.onActivity = func() {
		// 未認証接続はpong/メッセージで延命できない（絶対期限30秒）。
		a.mu.Lock()
		authenticated := c.authenticated
		a.mu.Unlock()
		if authenticated {
			c.conn.SetReadDeadline(time.Now().Add(90 * time.Second))
		}
	}
	a.mu.Lock()
	// 予約枠の解放と登録を同一区間で行い、上限8を超える隙間をなくす。
	a.pendingClients--
	a.clients[c] = true
	registered = true
	a.mu.Unlock()
	// hello送信でpanicしてもclientsに残らないよう後始末を先に登録する。
	defer func() {
		a.mu.Lock()
		wasAuthenticated := c.authenticated
		delete(a.clients, c)
		// 自分の世代が現行の場合のみ失効させる。再ペアリング直後に
		// 旧接続の切断処理が新しいtoken/grantを消さないようにする。
		// 解放も同一区間で行い、新世代の押下を巻き込まない。
		if wasAuthenticated && c.token != "" && a.pairedToken == c.token {
			a.grantedViewers = map[string]grantScopes{}
			a.pairedToken = ""
			a.pairedOrigin = ""
			a.targetDisplay = nil
			a.releaseInputsLocked()
		}
		a.mu.Unlock()
		c.close()
	}()
	sendJSON(c, map[string]any{
		"t": "hello", "kind": "exe", "version": version,
		"caps": map[string]any{"scopes": true, "grantTtl": true},
	})
	// 未認証接続は30秒、認証後は90秒無通信で切る（pingで延命）。
	go func() {
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for range ticker.C {
			if c.isClosed() {
				return
			}
			c.writeFrame(0x9, nil)
		}
	}()
	for {
		a.mu.Lock()
		authenticated := c.authenticated
		a.mu.Unlock()
		if authenticated {
			c.conn.SetReadDeadline(time.Now().Add(90 * time.Second))
		} else {
			c.conn.SetReadDeadline(authDeadline)
		}
		raw, err := c.readMessage(4096)
		if err != nil {
			return
		}
		a.handleMessage(c, raw)
	}
}

func main() {
	allowControl := flag.Bool("allow-control", false, "start with remote control allowed")
	showVersion := flag.Bool("version", false, "print version and exit")
	flag.Parse()
	if *showVersion {
		fmt.Println("OneDisplayAgent", version)
		return
	}
	log.SetFlags(log.Ltime)
	// GUIサブシステム（-H=windowsgui）ではコンソールが無いため、
	// ログはexe隣の onedisplay-agent.log へ出す。ファイルを開けない
	// 場合のみ標準エラーへフォールバックする（stderr単独経路を作らない）。
	if exe, err := os.Executable(); err == nil {
		if f, err := os.OpenFile(filepath.Join(filepath.Dir(exe), "onedisplay-agent.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
			defer f.Close()
			log.SetOutput(f)
			debug.SetCrashOutput(f, debug.CrashOptions{})
		}
	}
	log.Printf("OneDisplayAgent %s 起動", version)
	minutes := 60
	if v := os.Getenv("ONEDISPLAY_CONTROL_MINUTES"); v != "" {
		if _, err := fmt.Sscanf(v, "%d", &minutes); err != nil {
			minutes = 60
		}
		if minutes < 1 || minutes > 240 {
			minutes = 60
		}
	}
	ag.controlTimeout = time.Duration(minutes) * time.Minute
	if !ag.rotatePairingCodeLocked() {
		log.Print("乱数を生成できないため起動を中止します")
		showAlertDialog("OneDisplay エージェント", "乱数を生成できないため起動を中止します。")
		os.Exit(1)
	}
	if *allowControl || os.Getenv("ONEDISPLAY_ALLOW_CONTROL") == "1" {
		ag.controlEnabled = true
		ag.controlExpires = time.Now().Add(ag.controlTimeout)
		log.Print("起動時オプションによりリモート操作を許可状態で開始します。")
	}

	// Consent / grant expiry watcher.
	go func() {
		for range time.Tick(time.Second) {
			ag.sweepExpiredGrants()
			ag.mu.Lock()
			expired := ag.controlEnabled && !ag.controlExpires.IsZero() && time.Now().After(ag.controlExpires)
			ag.mu.Unlock()
			if expired {
				log.Print("操作許可の期限が切れました")
				ag.setControl(false)
			}
		}
	}()

	// Single instance only. Silently taking the next port when another agent
	// (e.g. the Node version) is already running splits pairing: the page
	// talks to the old agent while the user types this agent's code.
	listener, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", ports[0]))
	if err != nil {
		message := "既にOneDisplayエージェントが起動しています。\n" +
			"古いエージェント（Node版を含む）を終了してから、もう一度起動してください。\n" +
			"2つ起動すると、共有ページは古い方に接続し、このコードではペアリングできません。"
		log.Print(message)
		showAlertDialog("OneDisplay エージェント", message)
		os.Exit(1)
	}
	boundPort := ports[0]
	log.Printf("OneDisplayエージェント待受: 127.0.0.1:%d", boundPort)
	log.Print("共有ページでダイアログのコードを入力し、「リモート操作を許可する」にチェックを入れてください。")
	showPairDialog(ag.pairingCode)

	mux := http.NewServeMux()
	mux.HandleFunc("/", ag.serveWS)
	go func() {
		server := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
		if err := server.Serve(listener); err != nil {
			log.Fatal(err)
		}
	}()

	// Tray runs the platform message loop on Windows; elsewhere it blocks.
	runTray()
	_ = strings.TrimSpace
}
