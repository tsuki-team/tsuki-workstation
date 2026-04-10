// Package websocket implementa el relay WebSocket E2E del daemon.
//
// El daemon actúa como relay opaco: recibe mensajes cifrados de los clientes
// y los retransmite a los demás participantes del workspace. Nunca descifra
// el contenido de los mensajes de colaboración (tipo "e2e").
//
// Mensajes outer (visibles al servidor — solo metadatos de routing):
//
//	user:join   { username, avatar, color }   — presencia; no E2E
//	user:leave  { username }                   — presencia; no E2E
//	upload:log  { line: string }               — output de flash; no E2E
//	upload:done { success, error? }            — fin de upload; no E2E
//	e2e         { workspace_id, sender, payload, nonce, tag } — cifrado E2E
package websocket

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"sync"
	"time"

	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/backend"
)

// ─────────────────────────────────────────────────────────────────────────────
// Tipos de mensajes
// ─────────────────────────────────────────────────────────────────────────────

// OuterMessage es el sobre visible al servidor.
// Para mensajes e2e, el contenido real está en Payload (bytes cifrados).
type OuterMessage struct {
	Type        string          `json:"type"`
	WorkspaceID string          `json:"workspace_id,omitempty"`
	Sender      string          `json:"sender,omitempty"`
	Payload     json.RawMessage `json:"payload,omitempty"`
	Nonce       string          `json:"nonce,omitempty"`
	Tag         string          `json:"tag,omitempty"`
}

// PresenceEvent se usa para user:join y user:leave.
type PresenceEvent struct {
	Username string `json:"username"`
	Avatar   string `json:"avatar,omitempty"`
	Color    string `json:"color,omitempty"`
}

// ─────────────────────────────────────────────────────────────────────────────
// Hub — gestiona conexiones por workspace
// ─────────────────────────────────────────────────────────────────────────────

// Conn abstrae una conexión WebSocket.
// En producción se implementa con gorilla/websocket o nhooyr.io/websocket.
type Conn interface {
	ReadJSON(v interface{}) error
	WriteJSON(v interface{}) error
	WriteMessage(messageType int, data []byte) error
	Close() error
	RemoteAddr() string
}

// client representa un usuario conectado al hub de un workspace.
type client struct {
	conn        Conn
	username    string
	workspaceID string
	send        chan []byte
}

// Hub gestiona todos los clientes WebSocket de un workspace.
type Hub struct {
	workspaceID string
	clients     map[*client]struct{}
	register    chan *client
	unregister  chan *client
	broadcast   chan []byte
	mu          sync.RWMutex
	store       backend.Store
}

func newHub(workspaceID string, store backend.Store) *Hub {
	return &Hub{
		workspaceID: workspaceID,
		clients:     make(map[*client]struct{}),
		register:    make(chan *client, 16),
		unregister:  make(chan *client, 16),
		broadcast:   make(chan []byte, 256),
		store:       store,
	}
}

// run es el loop principal del hub.
func (h *Hub) run(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case c := <-h.register:
			h.mu.Lock()
			h.clients[c] = struct{}{}
			h.mu.Unlock()
		case c := <-h.unregister:
			h.mu.Lock()
			if _, ok := h.clients[c]; ok {
				delete(h.clients, c)
				close(c.send)
			}
			h.mu.Unlock()
		case msg := <-h.broadcast:
			h.mu.RLock()
			for c := range h.clients {
				select {
				case c.send <- msg:
				default:
					// El canal del cliente está lleno: desconectar.
					close(c.send)
					delete(h.clients, c)
				}
			}
			h.mu.RUnlock()
		}
	}
}

// broadcastTo retransmite un mensaje a todos los clientes del hub excepto al remitente.
func (h *Hub) broadcastTo(msg []byte, sender *client) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.clients {
		if c == sender {
			continue
		}
		select {
		case c.send <- msg:
		default:
		}
	}
}

// activeCount devuelve el número de clientes conectados.
func (h *Hub) activeCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.clients)
}

// ─────────────────────────────────────────────────────────────────────────────
// Manager — gestiona hubs por workspace
// ─────────────────────────────────────────────────────────────────────────────

// Manager gestiona todos los hubs WebSocket activos.
type Manager struct {
	mu    sync.Mutex
	hubs  map[string]*Hub
	store backend.Store
	ctx   context.Context
}

// NewManager crea un Manager de WebSocket.
func NewManager(ctx context.Context, store backend.Store) *Manager {
	return &Manager{
		hubs:  make(map[string]*Hub),
		store: store,
		ctx:   ctx,
	}
}

// getOrCreateHub devuelve el Hub de un workspace, creándolo si no existe.
func (m *Manager) getOrCreateHub(workspaceID string) *Hub {
	m.mu.Lock()
	defer m.mu.Unlock()
	if h, ok := m.hubs[workspaceID]; ok {
		return h
	}
	h := newHub(workspaceID, m.store)
	m.hubs[workspaceID] = h
	go h.run(m.ctx)
	return h
}

// ActiveCount devuelve el número de usuarios conectados a un workspace.
func (m *Manager) ActiveCount(workspaceID string) int {
	m.mu.Lock()
	h, ok := m.hubs[workspaceID]
	m.mu.Unlock()
	if !ok {
		return 0
	}
	return h.activeCount()
}

// ServeWS maneja la conexión WebSocket de un cliente autenticado.
// conn es la conexión ya actualizada, username y workspaceID vienen del token.
func (m *Manager) ServeWS(conn Conn, username, workspaceID string) {
	hub := m.getOrCreateHub(workspaceID)

	c := &client{
		conn:        conn,
		username:    username,
		workspaceID: workspaceID,
		send:        make(chan []byte, 64),
	}

	hub.register <- c

	// Anunciar presencia
	joinMsg, _ := json.Marshal(OuterMessage{
		Type:        "user:join",
		WorkspaceID: workspaceID,
		Payload:     mustJSON(PresenceEvent{Username: username}),
	})
	hub.broadcastTo(joinMsg, c)

	// Goroutine de escritura
	go func() {
		defer conn.Close()
		for msg := range c.send {
			if err := conn.WriteMessage(1 /*TextMessage*/, msg); err != nil {
				return
			}
		}
	}()

	// Loop de lectura (goroutine actual)
	defer func() {
		hub.unregister <- c

		leaveMsg, _ := json.Marshal(OuterMessage{
			Type:        "user:leave",
			WorkspaceID: workspaceID,
			Payload:     mustJSON(PresenceEvent{Username: username}),
		})
		hub.broadcastTo(leaveMsg, c)
	}()

	conn.(*rateLimitedConn).deadline = time.Now().Add(24 * time.Hour)

	for {
		var msg OuterMessage
		if err := conn.ReadJSON(&msg); err != nil {
			break
		}
		msg.Sender = username
		msg.WorkspaceID = workspaceID

		switch msg.Type {
		case "e2e":
			// Relay opaco: retransmitir cifrado sin tocar el payload.
			data, err := json.Marshal(msg)
			if err != nil {
				continue
			}
			hub.broadcastTo(data, c)

		case "user:join", "user:leave":
			// Ignorar: el servidor gestiona la presencia.

		case "upload:log", "upload:done":
			// Retransmitir metadatos de upload sin cifrar.
			data, _ := json.Marshal(msg)
			hub.broadcastTo(data, c)

		default:
			log.Printf("ws[%s]: tipo desconocido %q de %s", workspaceID, msg.Type, username)
		}
	}
}

// BroadcastUploadLog envía una línea de output de flash a todos los clientes
// de un workspace. Llamado por el daemon cuando procesa una subida opción A.
func (m *Manager) BroadcastUploadLog(workspaceID, line string, done bool, uploadErr error) {
	m.mu.Lock()
	h, ok := m.hubs[workspaceID]
	m.mu.Unlock()
	if !ok {
		return
	}

	var msg OuterMessage
	if done {
		errStr := ""
		if uploadErr != nil {
			errStr = uploadErr.Error()
		}
		msg = OuterMessage{
			Type:        "upload:done",
			WorkspaceID: workspaceID,
			Payload:     mustJSON(map[string]interface{}{"success": uploadErr == nil, "error": errStr}),
		}
	} else {
		msg = OuterMessage{
			Type:        "upload:log",
			WorkspaceID: workspaceID,
			Payload:     mustJSON(map[string]string{"line": line}),
		}
	}

	data, _ := json.Marshal(msg)
	h.broadcast <- data
}

// DisconnectUser cierra todas las conexiones WebSocket de un usuario en un workspace.
func (m *Manager) DisconnectUser(workspaceID, username string) {
	m.mu.Lock()
	h, ok := m.hubs[workspaceID]
	m.mu.Unlock()
	if !ok {
		return
	}
	// Collect matching clients under the read lock, then unregister them
	// through the hub's unregister channel to avoid closing an already-closed channel.
	h.mu.RLock()
	var toKick []*client
	for c := range h.clients {
		if c.username == username {
			toKick = append(toKick, c)
		}
	}
	h.mu.RUnlock()
	for _, c := range toKick {
		h.unregister <- c
	}
}

// ActiveUsers returns a list of connected usernames for a workspace.
func (m *Manager) ActiveUsers(workspaceID string) []string {
	m.mu.Lock()
	h, ok := m.hubs[workspaceID]
	m.mu.Unlock()
	if !ok {
		return nil
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	seen := make(map[string]struct{})
	var users []string
	for c := range h.clients {
		if _, dup := seen[c.username]; !dup {
			seen[c.username] = struct{}{}
			users = append(users, c.username)
		}
	}
	return users
}

// ─────────────────────────────────────────────────────────────────────────────
// Handler HTTP — actualiza conexiones WebSocket
// ─────────────────────────────────────────────────────────────────────────────

// UpgradeFunc actualiza una conexión HTTP a WebSocket.
// Se inyecta desde fuera para desacoplar la dependencia de gorilla/websocket.
type UpgradeFunc func(w http.ResponseWriter, r *http.Request) (Conn, error)

// Handler devuelve un http.Handler para la ruta /ws.
// El handler espera que la request tenga el username y workspaceID en el contexto
// (puestos por el middleware de autenticación).
func (m *Manager) Handler(upgrade UpgradeFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		username, _ := ctx.Value(ctxKeyUsername).(string)
		workspaceID, _ := ctx.Value(ctxKeyWorkspaceID).(string)
		if username == "" || workspaceID == "" {
			http.Error(w, "no autenticado", http.StatusUnauthorized)
			return
		}

		conn, err := upgrade(w, r)
		if err != nil {
			log.Printf("ws: upgrade error: %v", err)
			return
		}

		rlConn := &rateLimitedConn{Conn: conn}
		m.ServeWS(rlConn, username, workspaceID)
	})
}

// ─────────────────────────────────────────────────────────────────────────────
// Context keys
// ─────────────────────────────────────────────────────────────────────────────

type contextKey string

const (
	ctxKeyUsername    contextKey = "username"
	ctxKeyWorkspaceID contextKey = "workspace_id"
)

// WithUsername añade el username al contexto.
func WithUsername(ctx context.Context, username string) context.Context {
	return context.WithValue(ctx, ctxKeyUsername, username)
}

// WithWorkspaceID añade el workspaceID al contexto.
func WithWorkspaceID(ctx context.Context, id string) context.Context {
	return context.WithValue(ctx, ctxKeyWorkspaceID, id)
}

// ─────────────────────────────────────────────────────────────────────────────
// Rate-limited conn wrapper
// ─────────────────────────────────────────────────────────────────────────────

// rateLimitedConn envuelve Conn con rate limiting de mensajes por conexión.
// Máximo 500 mensajes/segundo.
type rateLimitedConn struct {
	Conn
	mu       sync.Mutex
	count    int
	window   time.Time
	deadline time.Time
}

func (c *rateLimitedConn) ReadJSON(v interface{}) error {
	return c.Conn.ReadJSON(v)
}

func (c *rateLimitedConn) WriteJSON(v interface{}) error {
	if err := c.checkRate(); err != nil {
		return err
	}
	return c.Conn.WriteJSON(v)
}

func (c *rateLimitedConn) WriteMessage(t int, data []byte) error {
	if err := c.checkRate(); err != nil {
		return err
	}
	return c.Conn.WriteMessage(t, data)
}

func (c *rateLimitedConn) checkRate() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now()
	if now.Sub(c.window) > time.Second {
		c.window = now
		c.count = 0
	}
	c.count++
	if c.count > 500 {
		return fmt.Errorf("ws: rate limit excedido (500 msg/s)")
	}
	return nil
}

func (c *rateLimitedConn) RemoteAddr() string {
	return c.Conn.RemoteAddr()
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

func mustJSON(v interface{}) json.RawMessage {
	data, _ := json.Marshal(v)
	return data
}