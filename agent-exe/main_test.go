package main

import (
	"testing"
	"time"
)

func testAgent() *agent {
	return &agent{
		grantedViewers: map[string]grantScopes{},
		activeKeys:     map[string]map[string]bool{},
		activeButtons:  map[int]map[string]bool{},
		clients:        map[*wsConn]bool{},
	}
}

func TestSystemChordOrderIndependent(t *testing.T) {
	cases := []map[string]bool{
		{"Tab": true, "AltLeft": true},    // Tab→Alt
		{"F4": true, "AltRight": true},    // F4→Alt
		{"Escape": true, "AltLeft": true}, // Esc→Alt
		{"Delete": true, "ControlLeft": true, "AltLeft": true},
		{"MetaLeft": true, "KeyR": true},      // Win+R
		{"ControlLeft": true, "Escape": true}, // Ctrl+Esc
		{"ControlLeft": true, "ShiftLeft": true, "Escape": true},
		{"ShiftLeft": true, "F10": true},
		{"AltLeft": true, "Space": true},
		{"ContextMenu": true},
	}
	for _, keys := range cases {
		if !isSystemChord(keys) {
			t.Errorf("expected system chord: %v", keys)
		}
	}
	for _, keys := range []map[string]bool{
		{"Tab": true}, {"AltLeft": true}, {"ControlLeft": true, "KeyC": true},
		{"ShiftLeft": true, "KeyA": true}, {"F10": true}, {"Space": true},
	} {
		if isSystemChord(keys) {
			t.Errorf("expected non-system: %v", keys)
		}
	}
}

func TestParseScopesFailClosed(t *testing.T) {
	if g := parseScopes(nil); !g.mouse || !g.keyboard || g.system {
		t.Errorf("nil scopes should default mouse+keyboard: %+v", g)
	}
	if g := parseScopes([]string{}); g.mouse || g.keyboard || g.system {
		t.Errorf("empty scopes must fail closed: %+v", g)
	}
	if g := parseScopes([]string{"bogus"}); g.mouse || g.keyboard || g.system {
		t.Errorf("unknown scopes must fail closed: %+v", g)
	}
	if g := parseScopes([]string{"system"}); g.mouse || !g.keyboard || !g.system {
		t.Errorf("system implies keyboard: %+v", g)
	}
}

func TestReleaseViewerInputsKeepsOtherHolders(t *testing.T) {
	a := testAgent()
	a.activeKeys["KeyA"] = map[string]bool{"v1": true, "v2": true}
	a.activeKeys["KeyB"] = map[string]bool{"v1": true}
	a.activeButtons[0] = map[string]bool{"v1": true, "v2": true}
	a.releaseViewerInputsLocked("v1")
	if !a.activeKeys["KeyA"]["v2"] {
		t.Error("other viewer's key hold must remain")
	}
	if _, ok := a.activeKeys["KeyB"]; ok {
		t.Error("sole-held key must be released")
	}
	if !a.activeButtons[0]["v2"] {
		t.Error("other viewer's button hold must remain")
	}
}

func TestSweepExpiredGrantsReleases(t *testing.T) {
	a := testAgent()
	a.grantedViewers["v1"] = grantScopes{keyboard: true, expires: time.Now().Add(-time.Second)}
	a.grantedViewers["v2"] = grantScopes{keyboard: true, expires: time.Now().Add(time.Minute)}
	a.activeKeys["KeyA"] = map[string]bool{"v1": true}
	a.sweepExpiredGrants()
	if _, ok := a.grantedViewers["v1"]; ok {
		t.Error("expired grant must be removed")
	}
	if _, ok := a.grantedViewers["v2"]; !ok {
		t.Error("live grant must remain")
	}
	if len(a.activeKeys) != 0 {
		t.Error("expired viewer's held keys must be released")
	}
}

func TestAuthorizedLockedRejectsOldGeneration(t *testing.T) {
	a := testAgent()
	a.pairedToken = "new-token"
	a.pairedOrigin = "https://1display.max7.work"
	a.tokenExpires = time.Now().Add(time.Hour)
	old := &wsConn{authenticated: true, token: "old-token", origin: a.pairedOrigin}
	if a.authorizedLocked(old, "old-token") {
		t.Error("old generation must not be authorized")
	}
	current := &wsConn{authenticated: true, token: "new-token", origin: a.pairedOrigin}
	if !a.authorizedLocked(current, "new-token") {
		t.Error("current generation must be authorized")
	}
	if a.authorizedLocked(current, "wrong") {
		t.Error("wrong token must not be authorized")
	}
}

func TestScopeLossRelease(t *testing.T) {
	full := grantScopes{mouse: true, keyboard: true, system: true}
	if keys, buttons := scopeLossRelease(full, grantScopes{mouse: true, keyboard: true}); !keys || buttons {
		t.Errorf("system shrink must release keys only: keys=%v buttons=%v", keys, buttons)
	}
	if keys, buttons := scopeLossRelease(full, grantScopes{keyboard: true, system: true}); keys || !buttons {
		t.Errorf("mouse shrink must release buttons only: keys=%v buttons=%v", keys, buttons)
	}
	if keys, buttons := scopeLossRelease(full, full); keys || buttons {
		t.Error("no shrink must release nothing")
	}
}

func TestReleaseViewerKeysKeepsOtherHolders(t *testing.T) {
	a := testAgent()
	a.activeKeys["MetaLeft"] = map[string]bool{"v1": true}
	a.activeKeys["KeyA"] = map[string]bool{"v1": true, "v2": true}
	a.activeButtons[0] = map[string]bool{"v1": true}
	a.releaseViewerKeysLocked("v1")
	if _, ok := a.activeKeys["MetaLeft"]; ok {
		t.Error("sole-held Meta must be released on shrink")
	}
	if !a.activeKeys["KeyA"]["v2"] {
		t.Error("other viewer's held key must remain")
	}
	if !a.activeButtons[0]["v1"] {
		t.Error("key release must not touch buttons")
	}
}
