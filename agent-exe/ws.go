package main

// Minimal WebSocket server (RFC 6455) using only the standard library.
// The agent only ever talks to the OneDisplay host page on loopback, so a
// small, auditable implementation is preferable to an external dependency.

import (
	"bufio"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

type wsConn struct {
	conn   net.Conn
	reader *bufio.Reader
	mu     sync.Mutex
	closed bool
	pings  []int64

	authenticated bool
	token         string
	origin        string
	onActivity    func()
	rateMove      []int64
	rateInput     []int64
	seqByViewer   map[string]int64
}

func wsAccept(w http.ResponseWriter, r *http.Request) (*wsConn, error) {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		return nil, errors.New("not a websocket upgrade")
	}
	key := r.Header.Get("Sec-WebSocket-Key")
	if key == "" {
		return nil, errors.New("missing Sec-WebSocket-Key")
	}
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		return nil, errors.New("hijacking not supported")
	}
	conn, rw, err := hijacker.Hijack()
	if err != nil {
		return nil, err
	}
	sum := sha1.Sum([]byte(key + wsGUID))
	accept := base64.StdEncoding.EncodeToString(sum[:])
	fmt.Fprintf(rw, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", accept)
	if err := rw.Flush(); err != nil {
		conn.Close()
		return nil, err
	}
	return &wsConn{conn: conn, reader: rw.Reader, seqByViewer: map[string]int64{}}, nil
}

// readMessage returns the next complete text message, answering pings and
// handling close frames along the way.
func (c *wsConn) readMessage(maxPayload int) (string, error) {
	var assembled []byte
	for {
		opcode, payload, fin, err := c.readFrame(maxPayload)
		if err != nil {
			return "", err
		}
		switch opcode {
		case 0x8: // close
			c.writeFrame(0x8, nil)
			return "", io.EOF
		case 0x9: // ping
			now := time.Now().UnixMilli()
			c.pings = append(c.pings, now)
			for len(c.pings) > 0 && c.pings[0] <= now-60_000 {
				c.pings = c.pings[1:]
			}
			if len(c.pings) > 60 {
				return "", errors.New("ping flood")
			}
			if c.onActivity != nil {
				c.onActivity()
			}
			c.writeFrame(0xA, payload)
		case 0xA: // pong
			// pongで読み取り期限を延ばす（認証済み接続が90秒で
			// 切れてtoken/grantが消える問題の修正）。
			if c.onActivity != nil {
				c.onActivity()
			}
			continue
		case 0x1, 0x2, 0x0: // text, binary, continuation
			assembled = append(assembled, payload...)
			if len(assembled) > maxPayload {
				return "", errors.New("message too large")
			}
			if fin {
				if !utf8.Valid(assembled) {
					return "", errors.New("invalid utf-8")
				}
				return string(assembled), nil
			}
		default:
			return "", fmt.Errorf("unsupported opcode %d", opcode)
		}
	}
}

func (c *wsConn) readFrame(maxPayload int) (opcode byte, payload []byte, fin bool, err error) {
	header := make([]byte, 2)
	if _, err = io.ReadFull(c.reader, header); err != nil {
		return 0, nil, false, err
	}
	fin = header[0]&0x80 != 0
	if header[0]&0x70 != 0 {
		return 0, nil, false, errors.New("rsv bits set")
	}
	opcode = header[0] & 0x0F
	masked := header[1]&0x80 != 0
	if !masked {
		return 0, nil, false, errors.New("unmasked client frame")
	}
	if opcode >= 0x8 && !fin {
		return 0, nil, false, errors.New("fragmented control frame")
	}
	length := uint64(header[1] & 0x7F)
	switch length {
	case 126:
		buf := make([]byte, 2)
		if _, err = io.ReadFull(c.reader, buf); err != nil {
			return 0, nil, false, err
		}
		length = uint64(binary.BigEndian.Uint16(buf))
	case 127:
		buf := make([]byte, 8)
		if _, err = io.ReadFull(c.reader, buf); err != nil {
			return 0, nil, false, err
		}
		length = binary.BigEndian.Uint64(buf)
	}
	if length > uint64(maxPayload) || (opcode >= 0x8 && length > 125) {
		return 0, nil, false, errors.New("frame too large")
	}
	var mask [4]byte
	if masked {
		if _, err = io.ReadFull(c.reader, mask[:]); err != nil {
			return 0, nil, false, err
		}
	}
	payload = make([]byte, length)
	if _, err = io.ReadFull(c.reader, payload); err != nil {
		return 0, nil, false, err
	}
	if masked {
		for i := range payload {
			payload[i] ^= mask[i%4]
		}
	}
	return opcode, payload, fin, nil
}

func (c *wsConn) isClosed() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closed
}

func (c *wsConn) writeFrame(opcode byte, payload []byte) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return io.EOF
	}
	c.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	var header []byte
	header = append(header, 0x80|opcode)
	switch {
	case len(payload) < 126:
		header = append(header, byte(len(payload)))
	case len(payload) <= 0xFFFF:
		header = append(header, 126, byte(len(payload)>>8), byte(len(payload)))
	default:
		header = append(header, 127)
		var buf [8]byte
		binary.BigEndian.PutUint64(buf[:], uint64(len(payload)))
		header = append(header, buf[:]...)
	}
	if _, err := c.conn.Write(header); err != nil {
		return err
	}
	if len(payload) > 0 {
		if _, err := c.conn.Write(payload); err != nil {
			return err
		}
	}
	return nil
}

func (c *wsConn) sendText(text string) {
	c.writeFrame(0x1, []byte(text))
}

func (c *wsConn) close() {
	c.mu.Lock()
	c.closed = true
	c.mu.Unlock()
	c.conn.Close()
}
