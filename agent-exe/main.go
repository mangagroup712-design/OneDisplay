// OneDisplay native agent: portable single-executable build.
//
// Double-click to run; no installation and no runtime dependencies.
// It listens on 127.0.0.1:17655-17659, pairs with the OneDisplay host page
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
	"io"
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

const version = "1.3.1"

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
	mu              sync.Mutex
	controlEnabled  bool
	controlExpires  time.Time
	controlTimeout  time.Duration
	pairingCode     string
	pairExpires     time.Time
	pairFailures    int
	pairLockUntil   time.Time
	pairLockStep    int
	lastDialogAt    time.Time
	pairedToken     string
	pairedOrigin    string
	tokenExpires    time.Time
	targetDisplay   *display
	grantedViewers  map[string]grantScopes
	activeKeys      map[string]bool
	activeButtons   map[int]bool
	wheelRemainderX float64
	wheelRemainderY float64
	clients         map[*wsConn]bool
	pendingClients  int
}

var ag = &agent{
	grantedViewers: map[string]grantScopes{},
	activeKeys:     map[string]bool{},
	activeButtons:  map[int]bool{},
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

func (a *agent) broadcastStatus() {
	a.mu.Lock()
	message := a.statusMessage()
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
		a.grantedViewers = map[string]grantScopes{}
	}
	a.mu.Unlock()
	if was && !enabled {
		a.releaseInputs()
	}
	if was != enabled {
		log.Printf("リモート操作の許可: %v", enabled)
		a.broadcastStatus()
		updateTray()
	}
}

func (a *agent) panicStop() {
	a.releaseInputs()
	a.mu.Lock()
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
	a.activeKeys = map[string]bool{}
	a.activeButtons = map[int]bool{}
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

// parseScopes は grant の scopes 配列を検証する。未指定（旧ページ）は
// 互換のため mouse+keyboard とし、system は明示許可時のみ有効化する。
func parseScopes(list []string) grantScopes {
	if len(list) == 0 {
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

// isSystemKey はOSレベルのキー/ショートカットかどうかを判定する。
// activeKeys は現在の押下集合（Alt併用判定用）。
func isSystemKey(code string, activeKeys map[string]bool) bool {
	switch code {
	case "MetaLeft", "MetaRight", "ContextMenu":
		return true
	case "Tab", "F4", "Escape":
		return activeKeys["AltLeft"] || activeKeys["AltRight"]
	case "Delete":
		return (activeKeys["ControlLeft"] || activeKeys["ControlRight"]) &&
			(activeKeys["AltLeft"] || activeKeys["AltRight"])
	}
	return false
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

func (a *agent) handleInput(c *wsConn, viewer string, raw json.RawMessage) {
	// 認可確認と注入を同じ排他区間で行い、同意OFF/panicとの競合で
	// 解放後にdownが残る経路を潰す。
	a.mu.Lock()
	defer a.mu.Unlock()
	grant, granted := a.grantedViewers[viewer]
	if !a.controlEnabled || !granted {
		return
	}
	if !grant.expires.IsZero() && time.Now().After(grant.expires) {
		delete(a.grantedViewers, viewer)
		return
	}
	var m inputMessage
	if err := json.Unmarshal(raw, &m); err != nil || !validateInput(&m, len(raw)) {
		return
	}
	now := time.Now().UnixMilli()
	// 解放系はレート制限で落とさない。wheel等の洪水でkeyupが消えると
	// 共有PC側にキーが残留する。
	releaseOnly := m.T == "up" || (m.T == "key" && m.Down != nil && !*m.Down) ||
		(m.T == "keysync" && len(m.Codes) == 0)
	if m.T == "move" {
		if !validateRate(&c.rateMove, 250, now) {
			return
		}
	} else if !releaseOnly && !validateRate(&c.rateInput, 200, now) {
		return
	}
	// 権限分離（H4）: 解放系（up / key up）は権限取消後も通し残留を防ぐ。
	if !releaseOnly {
		switch m.T {
		case "move", "down", "wheel":
			if !grant.mouse {
				return
			}
		case "text", "keysync":
			if !grant.keyboard {
				return
			}
			if m.T == "keysync" && !grant.system {
				desired := map[string]bool{}
				for _, code := range m.Codes {
					desired[code] = true
				}
				for _, code := range m.Codes {
					if isSystemKey(code, desired) {
						return
					}
				}
			}
		case "key":
			if !grant.keyboard {
				return
			}
			if isSystemKey(m.Code, a.activeKeys) && !grant.system {
				return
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
		if x, y, ok := a.mapPointLocked(*m.X, *m.Y); ok {
			if down {
				a.activeButtons[*m.Btn] = true
				platformMouseButtonAt(x, y, *m.Btn, true)
			} else if a.activeButtons[*m.Btn] {
				// 自分が押したボタンだけ解放する（ホスト本人の物理
				// ドラッグを閲覧者のupで解放しない）。
				delete(a.activeButtons, *m.Btn)
				platformMouseButtonAt(x, y, *m.Btn, false)
			}
		} else if !down && a.activeButtons[*m.Btn] {
			// 写像失敗時のdownは現在カーソル位置で押さない。
			// upだけは押下残留防止のため解放する。
			delete(a.activeButtons, *m.Btn)
			platformMouseButton(*m.Btn, false)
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
		if *m.Down {
			a.activeKeys[m.Code] = true
			platformSendKey(scan, true)
		} else if a.activeKeys[m.Code] {
			delete(a.activeKeys, m.Code)
			platformSendKey(scan, false)
		}
	case "keysync":
		// 閲覧側の押下集合を正として照合する。keyupを取りこぼしても
		// 次の同期（1秒周期）で残留キーが解放される。
		desired := map[string]bool{}
		for _, code := range m.Codes {
			if _, ok := scanCodeForCode(code); ok {
				desired[code] = true
			}
		}
		for code := range a.activeKeys {
			if !desired[code] {
				delete(a.activeKeys, code)
				if scan, ok := scanCodeForCode(code); ok {
					platformSendKey(scan, false)
				}
			}
		}
		for code := range desired {
			if !a.activeKeys[code] {
				a.activeKeys[code] = true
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
		a.mu.Lock()
		c.authenticated = true
		c.token = token
		a.mu.Unlock()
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
		a.mu.Lock()
		enabled := a.controlEnabled
		ok := false
		reason := ""
		if msg.Viewer == "" {
			reason = "invalid-viewer"
		} else if !enabled {
			reason = "control-disabled"
		} else if _, exists := a.grantedViewers[msg.Viewer]; exists || len(a.grantedViewers) < 4 {
			scopes := parseScopes(msg.Scopes)
			scopes.expires = time.Now().Add(30 * time.Minute)
			a.grantedViewers[msg.Viewer] = scopes
			ok = true
		} else {
			reason = "limit"
		}
		a.mu.Unlock()
		if ok {
			delete(c.seqByViewer, msg.Viewer)
		}
		sendJSON(c, map[string]any{"t": "grant-result", "viewer": msg.Viewer, "ok": ok, "reason": reason})
		if !enabled {
			sendJSON(c, map[string]any{"t": "status", "state": "control-disabled", "detail": "エージェント側の操作許可がOFFです"})
		}
	case "revoke":
		a.mu.Lock()
		_, existed := a.grantedViewers[msg.Viewer]
		delete(a.grantedViewers, msg.Viewer)
		a.mu.Unlock()
		delete(c.seqByViewer, msg.Viewer)
		if existed {
			a.releaseInputs()
		}
	case "input":
		a.handleInput(c, msg.Viewer, msg.M)
	case "list-displays":
		sendJSON(c, map[string]any{"t": "displays", "list": platformListDisplays()})
	case "set-target":
		for _, d := range platformListDisplays() {
			if d.ID == msg.ID {
				found := d
				a.mu.Lock()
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
		a.panicStop()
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
	sendJSON(c, map[string]any{"t": "hello", "kind": "exe", "version": version})
	defer func() {
		a.mu.Lock()
		wasAuthenticated := c.authenticated
		delete(a.clients, c)
		// 自分の世代が現行の場合のみ失効させる。再ペアリング直後に
		// 旧接続の切断処理が新しいtoken/grantを消さないようにする。
		isCurrent := wasAuthenticated && c.token != "" && a.pairedToken == c.token
		if isCurrent {
			a.grantedViewers = map[string]grantScopes{}
			a.pairedToken = ""
			a.pairedOrigin = ""
			a.targetDisplay = nil
		}
		a.mu.Unlock()
		if isCurrent {
			a.releaseInputs()
		}
		c.close()
	}()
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
	if exe, err := os.Executable(); err == nil {
		if f, err := os.OpenFile(filepath.Join(filepath.Dir(exe), "onedisplay-agent.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
			defer f.Close()
			log.SetOutput(io.MultiWriter(os.Stderr, f))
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
		log.Fatal("乱数を生成できないため起動を中止します")
	}
	if *allowControl || os.Getenv("ONEDISPLAY_ALLOW_CONTROL") == "1" {
		ag.controlEnabled = true
		ag.controlExpires = time.Now().Add(ag.controlTimeout)
		log.Print("起動時オプションによりリモート操作を許可状態で開始します。")
	}

	// Consent expiry watcher.
	go func() {
		for range time.Tick(time.Second) {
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
