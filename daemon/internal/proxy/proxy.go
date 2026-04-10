// Package proxy implementa el reverse proxy HTTP y WebSocket que enruta
// el tráfico desde el daemon hacia los IDEs servidos dentro de cada microVM.
//
// Cada workspace tiene un microVM con su propio IDE Next.js en 172.16.x.x:3000.
// El proxy mapea:
//
//	GET /ide/<workspace-id>/*  ->  http://172.16.x.x:3000/*
//	WS  /ide/<workspace-id>/*  ->  ws://172.16.x.x:3000/*
package proxy

import (
	"fmt"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
)

// Manager gestiona los proxies HTTP/WS hacia los microVMs de los workspaces.
type Manager struct {
	mu      sync.RWMutex
	proxies map[string]*httputil.ReverseProxy // workspaceID -> proxy
	targets map[string]string                 // workspaceID -> "http://172.16.x.x:3000"
}

// New crea un nuevo Manager.
func New() *Manager {
	return &Manager{
		proxies: make(map[string]*httputil.ReverseProxy),
		targets: make(map[string]string),
	}
}

// Register registra o actualiza el destino del proxy para un workspace.
// ip es la IP interna de la VM (p.ej. "172.16.0.5"), idePort es el puerto
// donde responde el IDE (default 3000).
func (m *Manager) Register(workspaceID, ip string, idePort int) error {
	if ip == "" {
		return fmt.Errorf("proxy: ip vacía para workspace %s", workspaceID)
	}
	if idePort == 0 {
		idePort = 3000
	}
	target := fmt.Sprintf("http://%s:%d", ip, idePort)
	u, err := url.Parse(target)
	if err != nil {
		return fmt.Errorf("proxy: URL inválida %s: %w", target, err)
	}

	rp := httputil.NewSingleHostReverseProxy(u)

	origDirector := rp.Director
	rp.Director = func(req *http.Request) {
		origDirector(req)
		req.Header.Set("X-Tsuki-Workspace", workspaceID)
		req.Header.Set("X-Forwarded-Proto", "https")
	}

	m.mu.Lock()
	m.proxies[workspaceID] = rp
	m.targets[workspaceID] = target
	m.mu.Unlock()
	return nil
}

// Unregister elimina el proxy de un workspace.
func (m *Manager) Unregister(workspaceID string) {
	m.mu.Lock()
	delete(m.proxies, workspaceID)
	delete(m.targets, workspaceID)
	m.mu.Unlock()
}

// Target devuelve la URL base del IDE de un workspace.
func (m *Manager) Target(workspaceID string) (string, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	t, ok := m.targets[workspaceID]
	return t, ok
}

// Handler devuelve un http.Handler que enruta peticiones al IDE del workspace.
// El path de la request debe empezar por /ide/<workspaceID>/.
//
//	mux.Handle("/ide/", m.Handler())
func (m *Manager) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Extraer workspaceID del path: /ide/<id>/...
		path := strings.TrimPrefix(r.URL.Path, "/ide/")
		parts := strings.SplitN(path, "/", 2)
		workspaceID := parts[0]
		if workspaceID == "" {
			http.Error(w, "workspace no especificado", http.StatusBadRequest)
			return
		}

		m.mu.RLock()
		rp, ok := m.proxies[workspaceID]
		m.mu.RUnlock()

		if !ok {
			http.Error(w, "workspace no disponible", http.StatusServiceUnavailable)
			return
		}

		if len(parts) > 1 {
			r.URL.Path = "/" + parts[1]
		} else {
			r.URL.Path = "/"
		}
		r.URL.RawPath = ""

		rp.ServeHTTP(w, r)
	})
}