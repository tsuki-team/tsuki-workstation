// ide-server — servidor HTTP + WebSocket que alimenta el tsuki IDE cuando
// corre en un contenedor Docker (modo web, sin Tauri).
//
// Expone:
//   /api/fs/*         — operaciones de sistema de ficheros
//   /api/settings     — carga/guardado de ajustes
//   /api/home         — directorio home del proceso
//   /api/shells       — shells disponibles en el contenedor
//   /api/git          — comandos git
//   /api/tools/detect — detección de herramientas en PATH
//   /api/auth/*       — autenticación contra Redis (Argon2id)
//   /internal/*       — API interna Fase 12 (prefs, projects, ydoc, chat)
//   /ws/pty/{id}      — sesión PTY (xterm.js ↔ shell)
//   /ws/proc/{id}     — proceso con streaming línea a línea (compilar, etc.)
//   /ws/collab        — hub de colaboración en tiempo real
//   /                 — archivos estáticos del Next.js export (SPA fallback)
package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	goredis "github.com/go-redis/redis/v8"
	"github.com/creack/pty"
	"github.com/gorilla/websocket"
	"golang.org/x/crypto/argon2"
	"github.com/fsnotify/fsnotify"
)

var (
	port        = flag.Int("port", 3000, "puerto en el que escucha el servidor")
	staticRoot  = flag.String("static", "/app/out", "ruta al directorio de archivos estáticos (Next.js export)")
	workDir     = flag.String("workdir", "/workspace", "directorio de trabajo del workspace")
	username    = flag.String("username", "", "nombre de usuario autenticado (fallback sin Redis)")
	authToken   = flag.String("auth-token", "", "token de sesión esperado (fallback sin Redis)")
	authUser    = flag.String("auth-user", "admin", "nombre de usuario para autenticación (fallback)")
	redisAddr   = flag.String("redis-addr", "", "dirección Redis, p.ej. localhost:6379 (vacío = sin Redis)")
	redisPass   = flag.String("redis-password", "", "contraseña Redis")
	redisDB     = flag.Int("redis-db", 0, "base de datos Redis")
	workspaceID = flag.String("workspace-id", "default", "ID del workspace para el canal de colaboración")
)

// ── Redis client (nil si no está configurado) ─────────────────────────────────

var rdb *goredis.Client

func initRedis() {
	if *redisAddr == "" {
		log.Println("[redis] sin Redis — usando autenticación por token estático")
		return
	}
	rdb = goredis.NewClient(&goredis.Options{
		Addr:         *redisAddr,
		Password:     *redisPass,
		DB:           *redisDB,
		DialTimeout:  5 * time.Second,
		ReadTimeout:  3 * time.Second,
		WriteTimeout: 3 * time.Second,
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := rdb.Ping(ctx).Err(); err != nil {
		log.Printf("[redis] ADVERTENCIA: no se pudo conectar a %s: %v — usando auth fallback", *redisAddr, err)
		rdb = nil
		return
	}
	log.Printf("[redis] conectado a %s (db=%d)", *redisAddr, *redisDB)
}

// ── Argon2id (mismos parámetros que el daemon) ────────────────────────────────

// verifyArgon2 verifica una contraseña contra el hash "<salt_b64>$<hash_b64>"
// producido por el daemon con Argon2id (Memory=64KiB, Iterations=3, Parallelism=4).
func verifyArgon2(password, encoded string) bool {
	parts := strings.SplitN(encoded, "$", 2)
	if len(parts) != 2 {
		return false
	}
	salt, err := base64.RawStdEncoding.DecodeString(parts[0])
	if err != nil {
		return false
	}
	expected, err := base64.RawStdEncoding.DecodeString(parts[1])
	if err != nil {
		return false
	}
	actual := argon2.IDKey([]byte(password), salt, 3, 64*1024, 4, uint32(len(expected)))
	// Comparación en tiempo constante para evitar timing attacks
	if len(actual) != len(expected) {
		return false
	}
	var diff byte
	for i := range actual {
		diff |= actual[i] ^ expected[i]
	}
	return diff == 0
}

// ── Session tokens ────────────────────────────────────────────────────────────

const sessionTTL = 30 * 24 * time.Hour

// sessionKey devuelve la clave Redis para una sesión, con el workspaceID como
// prefijo para que al regenerar un workspace sus sesiones queden huérfanas
// (no hay colisión con sesiones de otro workspace en el mismo Redis).
func sessionKey(tok string) string {
	return "ide_session:" + *workspaceID + ":" + tok
}

// createSessionToken genera un token aleatorio, lo guarda en Redis y devuelve el token.
// Si Redis no está disponible, usa el mecanismo legacy.
func createSessionToken(uname string) (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	tok := base64.URLEncoding.EncodeToString(b)

	if rdb != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := rdb.Set(ctx, sessionKey(tok), uname, sessionTTL).Err(); err != nil {
			return "", fmt.Errorf("redis set session: %w", err)
		}
	}
	return tok, nil
}

// resolveSessionToken devuelve el username asociado al token, o "" si no es válido.
func resolveSessionToken(tok string) string {
	if tok == "" {
		return ""
	}
	if rdb != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		val, err := rdb.Get(ctx, sessionKey(tok)).Result()
		if err == nil {
			return val
		}
		if !errors.Is(err, goredis.Nil) {
			log.Printf("[redis] resolveSessionToken: %v", err)
		}
		return ""
	}
	// Fallback legacy
	if *authToken != "" {
		if tok == *authToken {
			u := *authUser
			if u == "" {
				u = *username
			}
			if u == "" {
				u = "user"
			}
			return u
		}
		return ""
	}
	// Dev mode
	return tok
}

// ── Collab hub ────────────────────────────────────────────────────────────────

type collabClient struct {
	conn     *websocket.Conn
	mu       sync.Mutex
	username string
	channel  string // "workspaceID:project"
	send     chan []byte
}

func (c *collabClient) writeMsg(data []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second)) //nolint
	c.conn.WriteMessage(websocket.TextMessage, data)           //nolint
}

type collabHub struct {
	mu      sync.RWMutex
	clients map[string]map[*collabClient]struct{} // channel → set of clients
}

var hub = &collabHub{
	clients: make(map[string]map[*collabClient]struct{}),
}

func (h *collabHub) join(c *collabClient) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.clients[c.channel] == nil {
		h.clients[c.channel] = make(map[*collabClient]struct{})
	}
	h.clients[c.channel][c] = struct{}{}
}

func (h *collabHub) leave(c *collabClient) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.clients[c.channel], c)
	if len(h.clients[c.channel]) == 0 {
		delete(h.clients, c.channel)
	}
}

// broadcast envía msg a todos los clientes del canal excepto el remitente.
func (h *collabHub) broadcast(sender *collabClient, msg []byte) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.clients[sender.channel] {
		if c != sender {
			c.writeMsg(msg)
		}
	}
}

// userList devuelve la lista de usernames en el canal.
func (h *collabHub) userList(channel string) []string {
	h.mu.RLock()
	defer h.mu.RUnlock()
	var out []string
	for c := range h.clients[channel] {
		out = append(out, c.username)
	}
	return out
}

var upgrader = websocket.Upgrader{
	CheckOrigin:     func(r *http.Request) bool { return true },
	ReadBufferSize:  1024,
	WriteBufferSize: 4096,
}

// ── main ──────────────────────────────────────────────────────────────────────

func main() {
	flag.Parse()
	initRedis()

	mux := http.NewServeMux()

	// API REST
	mux.HandleFunc("/api/fs/read", handleFSRead)
	mux.HandleFunc("/api/fs/write", handleFSWrite)
	mux.HandleFunc("/api/fs/delete", handleFSDelete)
	mux.HandleFunc("/api/fs/rename", handleFSRename)
	mux.HandleFunc("/api/fs/mkdir", handleFSMkdir)
	mux.HandleFunc("/api/fs/list", handleFSList)
	mux.HandleFunc("/api/fs/exists", handleFSExists)
	mux.HandleFunc("/api/settings", handleSettings)
	mux.HandleFunc("/api/home", handleHome)
	mux.HandleFunc("/api/shells", handleShells)
	mux.HandleFunc("/api/git", handleGit)
	mux.HandleFunc("/api/tools/detect", handleDetectTool)
	mux.HandleFunc("GET /api/workspace-policy", handleWorkspacePolicy)
	

	// Auth — Redis-backed con Argon2id, fallback a token estático
	mux.HandleFunc("POST /api/auth/login", handleAuthLogin)
	mux.HandleFunc("GET /api/auth/me", handleAuthMe)
	mux.HandleFunc("POST /api/auth/refresh", handleAuthRefresh)
	mux.HandleFunc("POST /api/auth/logout", handleAuthLogout)

	// Internal API (Fase 12)
	mux.HandleFunc("GET /internal/prefs/{key}", handlePrefsGet)
	mux.HandleFunc("PUT /internal/prefs/{key}", handlePrefsPut)
	mux.HandleFunc("DELETE /internal/prefs/{key}", handlePrefsDelete)
	mux.HandleFunc("GET /internal/projects", handleProjectsList)
	mux.HandleFunc("POST /internal/projects", handleProjectsCreate)
	mux.HandleFunc("DELETE /internal/projects/{name}", handleProjectsDelete)
	mux.HandleFunc("GET /internal/project", handleProjectGet)
	mux.HandleFunc("GET /internal/ydoc/{file}", handleYDocGet)
	mux.HandleFunc("POST /internal/ydoc/save", handleYDocSave)
	mux.HandleFunc("GET /internal/chat/history", handleChatGet)
	mux.HandleFunc("POST /internal/chat/history", handleChatPost)

	// WebSocket
	mux.HandleFunc("/ws/pty/{id}", handlePtyWS)
	mux.HandleFunc("/ws/proc/{id}", handleProcWS)
	mux.HandleFunc("/ws/collab", handleCollabWS)
	mux.HandleFunc("/ws/files", handleFilesWS)

	// Archivos estáticos con SPA fallback
	mux.Handle("/", newSPAHandler(*staticRoot))

	// Garantizar que /workspace existe y tiene al menos un proyecto por defecto.
	_ = os.MkdirAll(*workDir, 0o755)
	ensureDefaultProject()

	addr := fmt.Sprintf("0.0.0.0:%d", *port)
	log.Printf("[ide-server] escuchando en %s  static=%s  workdir=%s  redis=%s", addr, *staticRoot, *workDir, *redisAddr)
	log.Fatal(http.ListenAndServe(addr, mux))
}

// ── Helpers ───────────────────────────────────────────────────────────────────

func jsonOK(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func jsonErr(w http.ResponseWriter, err error, code int) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
}

// safePath limpia y valida que la ruta sea absoluta (sin traversal).
func safePath(p string) (string, error) {
	if p == "" {
		return "", fmt.Errorf("path is required")
	}
	if !filepath.IsAbs(p) {
		return "", fmt.Errorf("path must be absolute: %q", p)
	}
	return filepath.Clean(p), nil
}

// ── SPA handler ───────────────────────────────────────────────────────────────

type spaHandler struct {
	root       string
	fileServer http.Handler
}

func newSPAHandler(root string) *spaHandler {
	return &spaHandler{root: root, fileServer: http.FileServer(http.Dir(root))}
}

func (s *spaHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Intentar servir el archivo tal cual.
	abs := filepath.Join(s.root, filepath.Clean("/"+r.URL.Path))
	if _, err := os.Stat(abs); err == nil {
		s.fileServer.ServeHTTP(w, r)
		return
	}
	// SPA fallback: siempre index.html.
	http.ServeFile(w, r, filepath.Join(s.root, "index.html"))
}

// ── File system ───────────────────────────────────────────────────────────────

func handleFSRead(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		jsonErr(w, fmt.Errorf("method not allowed"), http.StatusMethodNotAllowed)
		return
	}
	path, err := safePath(r.URL.Query().Get("path"))
	if err != nil {
		jsonErr(w, err, http.StatusBadRequest)
		return
	}
	data, err := os.ReadFile(path)
	if err != nil {
		jsonErr(w, err, http.StatusInternalServerError)
		return
	}
	jsonOK(w, map[string]string{"content": string(data)})
}

func handleFSWrite(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		jsonErr(w, fmt.Errorf("method not allowed"), http.StatusMethodNotAllowed)
		return
	}
	var body struct {
		Path    string `json:"path"`
		Content string `json:"content"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonErr(w, err, http.StatusBadRequest)
		return
	}
	path, err := safePath(body.Path)
	if err != nil {
		jsonErr(w, err, http.StatusBadRequest)
		return
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		jsonErr(w, err, http.StatusInternalServerError)
		return
	}
	if err := os.WriteFile(path, []byte(body.Content), 0o644); err != nil {
		jsonErr(w, err, http.StatusInternalServerError)
		return
	}
	jsonOK(w, map[string]string{"ok": "true"})
}

func handleFSDelete(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodDelete {
		jsonErr(w, fmt.Errorf("method not allowed"), http.StatusMethodNotAllowed)
		return
	}
	path, err := safePath(r.URL.Query().Get("path"))
	if err != nil {
		jsonErr(w, err, http.StatusBadRequest)
		return
	}
	if err := os.RemoveAll(path); err != nil {
		jsonErr(w, err, http.StatusInternalServerError)
		return
	}
	jsonOK(w, map[string]string{"ok": "true"})
}

func handleFSRename(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		jsonErr(w, fmt.Errorf("method not allowed"), http.StatusMethodNotAllowed)
		return
	}
	var body struct {
		OldPath string `json:"oldPath"`
		NewPath string `json:"newPath"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonErr(w, err, http.StatusBadRequest)
		return
	}
	oldPath, err := safePath(body.OldPath)
	if err != nil {
		jsonErr(w, err, http.StatusBadRequest)
		return
	}
	newPath, err := safePath(body.NewPath)
	if err != nil {
		jsonErr(w, err, http.StatusBadRequest)
		return
	}
	if err := os.Rename(oldPath, newPath); err != nil {
		jsonErr(w, err, http.StatusInternalServerError)
		return
	}
	jsonOK(w, map[string]string{"ok": "true"})
}

func handleFSMkdir(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		jsonErr(w, fmt.Errorf("method not allowed"), http.StatusMethodNotAllowed)
		return
	}
	var body struct {
		Path string `json:"path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonErr(w, err, http.StatusBadRequest)
		return
	}
	path, err := safePath(body.Path)
	if err != nil {
		jsonErr(w, err, http.StatusBadRequest)
		return
	}
	if err := os.MkdirAll(path, 0o755); err != nil {
		jsonErr(w, err, http.StatusInternalServerError)
		return
	}
	jsonOK(w, map[string]string{"ok": "true"})
}

func handleFSList(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		jsonErr(w, fmt.Errorf("method not allowed"), http.StatusMethodNotAllowed)
		return
	}
	path, err := safePath(r.URL.Query().Get("path"))
	if err != nil {
		jsonErr(w, err, http.StatusBadRequest)
		return
	}
	entries, err := os.ReadDir(path)
	if err != nil {
		jsonErr(w, err, http.StatusInternalServerError)
		return
	}
	type Entry struct {
		Name  string `json:"name"`
		IsDir bool   `json:"is_dir"`
	}
	result := make([]Entry, 0, len(entries))
	for _, e := range entries {
		result = append(result, Entry{Name: e.Name(), IsDir: e.IsDir()})
	}
	jsonOK(w, result)
}

func handleFSExists(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		jsonErr(w, fmt.Errorf("method not allowed"), http.StatusMethodNotAllowed)
		return
	}
	path, err := safePath(r.URL.Query().Get("path"))
	if err != nil {
		jsonErr(w, err, http.StatusBadRequest)
		return
	}
	_, statErr := os.Stat(path)
	jsonOK(w, map[string]bool{"exists": statErr == nil})
}

// ── Settings ──────────────────────────────────────────────────────────────────

func settingsFilePath() string {
	return filepath.Join(*workDir, ".ide-settings.json")
}

func handleSettings(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		data, err := os.ReadFile(settingsFilePath())
		if os.IsNotExist(err) {
			jsonOK(w, map[string]string{"settings": "{}"})
			return
		}
		if err != nil {
			jsonErr(w, err, http.StatusInternalServerError)
			return
		}
		jsonOK(w, map[string]string{"settings": string(data)})
	case http.MethodPost:
		data, err := io.ReadAll(r.Body)
		if err != nil {
			jsonErr(w, err, http.StatusBadRequest)
			return
		}
		_ = os.MkdirAll(filepath.Dir(settingsFilePath()), 0o755)
		if err := os.WriteFile(settingsFilePath(), data, 0o644); err != nil {
			jsonErr(w, err, http.StatusInternalServerError)
			return
		}
		jsonOK(w, map[string]string{"ok": "true"})
	default:
		jsonErr(w, fmt.Errorf("method not allowed"), http.StatusMethodNotAllowed)
	}
}

// ── Home dir ──────────────────────────────────────────────────────────────────

func handleHome(w http.ResponseWriter, r *http.Request) {
	home, _ := os.UserHomeDir()
	jsonOK(w, map[string]string{"home": home})
}

// ── Shells ────────────────────────────────────────────────────────────────────

type shellDef struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Path string `json:"path"`
	Icon string `json:"icon"`
}

// tsuki-shell va primero: si está instalado en el contenedor tiene prioridad.
// Los demás son fallback en orden de preferencia.
var shellCandidates = []shellDef{
	{ID: "tsuki-shell", Name: "Tsuki Shell", Path: "/usr/local/bin/tsuki-shell", Icon: "tsuki"},
	{ID: "zsh", Name: "Zsh", Path: "/usr/bin/zsh", Icon: "zsh"},
	{ID: "bash", Name: "Bash", Path: "/bin/bash", Icon: "bash"},
	{ID: "fish", Name: "Fish", Path: "/usr/bin/fish", Icon: "fish"},
	{ID: "sh", Name: "Sh", Path: "/bin/sh", Icon: "sh"},
}

func handleShells(w http.ResponseWriter, r *http.Request) {
	var available []shellDef
	for _, s := range shellCandidates {
		if _, err := os.Stat(s.Path); err == nil {
			available = append(available, s)
		}
	}
	if len(available) == 0 {
		available = []shellDef{{ID: "sh", Name: "Sh", Path: "/bin/sh", Icon: "sh"}}
	}
	jsonOK(w, available)
}

// ── Git ───────────────────────────────────────────────────────────────────────

func handleGit(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		jsonErr(w, fmt.Errorf("method not allowed"), http.StatusMethodNotAllowed)
		return
	}
	var body struct {
		Args []string `json:"args"`
		Cwd  string   `json:"cwd"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonErr(w, err, http.StatusBadRequest)
		return
	}
	cmd := exec.Command("git", body.Args...)
	cmd.Env = append(os.Environ(),
		"GIT_DISCOVERY_ACROSS_FILESYSTEM=1",
		"GIT_SAFE_DIRECTORY=*", // git ≥ 2.35 rechaza repos con distinto owner (común en Docker)
	)
	if body.Cwd != "" {
		cmd.Dir = body.Cwd
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		jsonErr(w, fmt.Errorf("%s\n%s", err.Error(), strings.TrimSpace(string(out))), http.StatusInternalServerError)
		return
	}
	jsonOK(w, map[string]string{"output": string(out)})
}

// ── Tool detection ────────────────────────────────────────────────────────────

func handleDetectTool(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		jsonErr(w, fmt.Errorf("method not allowed"), http.StatusMethodNotAllowed)
		return
	}
	name := r.URL.Query().Get("name")
	if name == "" {
		jsonErr(w, fmt.Errorf("name is required"), http.StatusBadRequest)
		return
	}
	p, err := exec.LookPath(name)
	if err != nil {
		jsonErr(w, fmt.Errorf("tool not found: %s", name), http.StatusNotFound)
		return
	}
	jsonOK(w, map[string]string{"path": p})
}

// ── Workspace policy ─────────────────────────────────────────────────────────

func handleWorkspacePolicy(w http.ResponseWriter, r *http.Request) {
	raw := os.Getenv("TSUKI_WORKSPACE_POLICY")
	if raw == "" {
		// Default: allow everything
		jsonOK(w, map[string]any{
			"allow_sandbox": true, "allow_git": true, "allow_packages": true,
			"allow_export": true, "allow_collab_tools": true,
			"allow_settings": true, "allow_terminal": true,
			"restricted_shell": true, "screenshots_enabled": false,
		})
		return
	}
	var policy map[string]any
	if err := json.Unmarshal([]byte(raw), &policy); err != nil {
		jsonOK(w, map[string]any{
			"allow_sandbox": true, "allow_git": true, "allow_packages": true,
			"allow_export": true, "allow_collab_tools": true,
			"allow_settings": true, "allow_terminal": true,
			"restricted_shell": true, "screenshots_enabled": false,
		})
		return
	}
	jsonOK(w, policy)
}

// ── Internal prefs ────────────────────────────────────────────────────────────
// Almacena preferencias por usuario en /workspace/.tsuki/users/<username>/prefs/<key>.json

// prefsDirForUser devuelve el directorio de prefs para el usuario dado.
func prefsDirForUser(u string) string {
	if u == "" {
		u = "default"
	}
	return filepath.Join(*workDir, ".tsuki", "users", u, "prefs")
}

// prefsDirFromRequest devuelve el directorio de prefs para el usuario de la request.
// Usa getAuthenticatedUser que implementa la cadena completa de resolución:
//   1. X-Tsuki-Auth-User inyectado por el proxy del daemon
//   2. Token Bearer en Redis  ide_session:<token>  → username
//   3. Fallback: -auth-token flag (token estático) o -username
//   4. Dev mode: cualquier token no vacío = username
// Antes usaba solo el header o el flag -username, ignorando el token Redis.
// Esto causaba que los prefs del usuario (incluyendo active-project y user-preset)
// no se encontraran cuando la request venía directamente del cliente con Bearer token.
func prefsDirFromRequest(r *http.Request) string {
	u := getAuthenticatedUser(r)
	return prefsDirForUser(u)
}

func handlePrefsGet(w http.ResponseWriter, r *http.Request) {
	key := r.PathValue("key")
	path := filepath.Join(prefsDirFromRequest(r), filepath.Clean(key+".json"))
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		w.WriteHeader(http.StatusNotFound)
		jsonErr(w, fmt.Errorf("not found"), http.StatusNotFound)
		return
	}
	if err != nil {
		jsonErr(w, err, http.StatusInternalServerError)
		return
	}
	var value any
	if err := json.Unmarshal(data, &value); err != nil {
		jsonErr(w, err, http.StatusInternalServerError)
		return
	}
	jsonOK(w, map[string]any{"value": value})
}

func handlePrefsPut(w http.ResponseWriter, r *http.Request) {
	key := r.PathValue("key")
	var body struct {
		Value json.RawMessage `json:"value"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonErr(w, err, http.StatusBadRequest)
		return
	}
	dir := prefsDirFromRequest(r)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		jsonErr(w, err, http.StatusInternalServerError)
		return
	}
	path := filepath.Join(dir, filepath.Clean(key+".json"))
	if err := os.WriteFile(path, body.Value, 0o644); err != nil {
		jsonErr(w, err, http.StatusInternalServerError)
		return
	}
	jsonOK(w, map[string]string{"ok": "true"})
}

func handlePrefsDelete(w http.ResponseWriter, r *http.Request) {
	key := r.PathValue("key")
	path := filepath.Join(prefsDirFromRequest(r), filepath.Clean(key+".json"))
	_ = os.Remove(path)
	jsonOK(w, map[string]string{"ok": "true"})
}

// ── Internal projects ─────────────────────────────────────────────────────────

// ensureDefaultProject crea un proyecto "hello-tsuki" con scaffold completo si
// /workspace está vacío (primera vez que se inicializa el contenedor).
// Es idempotente: si ya existe algún directorio de proyecto no hace nada.
func ensureDefaultProject() {
	entries, _ := os.ReadDir(*workDir)
	for _, e := range entries {
		if e.IsDir() && !strings.HasPrefix(e.Name(), ".") {
			return // ya hay al menos un proyecto
		}
	}

	projPath := filepath.Join(*workDir, "hello-tsuki")
	_ = os.MkdirAll(filepath.Join(projPath, "src"), 0o755)

	pkg := `{
  "name": "hello-tsuki",
  "version": "0.1.0",
  "board": "arduino:avr:uno",
  "backend": "tsuki-flash",
  "language": "go",
  "packages": []
}
`
	_ = os.WriteFile(filepath.Join(projPath, "tsuki_package.json"), []byte(pkg), 0o644)

	mainGo := `package main

import (
	"arduino"
	"time"
)

func setup() {
	arduino.PinMode(arduino.LED_BUILTIN, arduino.OUTPUT)
	arduino.Serial.Begin(9600)
}

func loop() {
	arduino.DigitalWrite(arduino.LED_BUILTIN, arduino.HIGH)
	time.Sleep(500 * time.Millisecond)
	arduino.DigitalWrite(arduino.LED_BUILTIN, arduino.LOW)
	time.Sleep(500 * time.Millisecond)
}
`
	_ = os.WriteFile(filepath.Join(projPath, "src", "main.go"), []byte(mainGo), 0o644)
	_ = os.WriteFile(filepath.Join(projPath, ".gitignore"), []byte("build/\n*.hex\n*.bin\n*.elf\n"), 0o644)

	log.Printf("[ide-server] workspace vacío — proyecto por defecto creado en %s", projPath)
}

type ProjectMeta struct {
	Name     string `json:"name"`
	Path     string `json:"path"`
	Board    string `json:"board,omitempty"`
	Language string `json:"language,omitempty"`
}

func handleProjectsList(w http.ResponseWriter, r *http.Request) {
	entries, err := os.ReadDir(*workDir)
	if err != nil {
		jsonErr(w, err, http.StatusInternalServerError)
		return
	}
	projects := []ProjectMeta{}
	for _, e := range entries {
		if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		proj := ProjectMeta{
			Name: e.Name(),
			Path: filepath.Join(*workDir, e.Name()),
		}
		// Intentar leer tsuki.toml para obtener metadatos
		pkgPath := filepath.Join(*workDir, e.Name(), "tsuki_package.json")
		if data, err := os.ReadFile(pkgPath); err == nil {
			var pkg struct {
				Board    string `json:"board"`
				Language string `json:"language"`
			}
			if json.Unmarshal(data, &pkg) == nil {
				proj.Board    = pkg.Board
				proj.Language = pkg.Language
			}
		}
		projects = append(projects, proj)
	}
	jsonOK(w, projects)
}

func handleProjectsCreate(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name string `json:"name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonErr(w, err, http.StatusBadRequest)
		return
	}
	if body.Name == "" {
		jsonErr(w, fmt.Errorf("name is required"), http.StatusBadRequest)
		return
	}
	// Sanitize name
	safe := strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			return r
		}
		return '-'
	}, body.Name)
	projPath := filepath.Join(*workDir, safe)
	if err := os.MkdirAll(filepath.Join(projPath, "src"), 0o755); err != nil {
		jsonErr(w, err, http.StatusInternalServerError)
		return
	}

	// Scaffold mínimo: tsuki_package.json + src/main.go vacío + .gitignore
	pkgContent := fmt.Sprintf(`{"name":%q,"version":"0.1.0","board":"arduino:avr:uno","backend":"tsuki-flash","language":"go","packages":[]}`, safe)
	_ = os.WriteFile(filepath.Join(projPath, "tsuki_package.json"), []byte(pkgContent), 0o644)
	_ = os.WriteFile(filepath.Join(projPath, "src", "main.go"), []byte("package main\n\nimport \"arduino\"\n\nfunc setup() {\n}\n\nfunc loop() {\n}\n"), 0o644)
	_ = os.WriteFile(filepath.Join(projPath, ".gitignore"), []byte("build/\n*.hex\n*.bin\n*.elf\n"), 0o644)

	jsonOK(w, ProjectMeta{Name: safe, Path: projPath})
}

func handleProjectsDelete(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if name == "" || strings.Contains(name, "..") {
		jsonErr(w, fmt.Errorf("invalid name"), http.StatusBadRequest)
		return
	}
	projPath := filepath.Join(*workDir, name)
	if err := os.RemoveAll(projPath); err != nil {
		jsonErr(w, err, http.StatusInternalServerError)
		return
	}
	jsonOK(w, map[string]string{"ok": "true"})
}

func handleProjectGet(w http.ResponseWriter, r *http.Request) {
	// Devolver el proyecto activo guardado en prefs del usuario autenticado
	key  := "active-project"
	path := filepath.Join(prefsDirFromRequest(r), key+".json")
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		// Default: primer directorio en workDir.
		// Si no hay ninguno, crear el proyecto por defecto y devolverlo.
		entries, _ := os.ReadDir(*workDir)
		for _, e := range entries {
			if e.IsDir() && !strings.HasPrefix(e.Name(), ".") {
				jsonOK(w, ProjectMeta{Name: e.Name(), Path: filepath.Join(*workDir, e.Name())})
				return
			}
		}
		// Workspace vacío — crear proyecto por defecto ahora y devolverlo.
		ensureDefaultProject()
		entries2, _ := os.ReadDir(*workDir)
		for _, e := range entries2 {
			if e.IsDir() && !strings.HasPrefix(e.Name(), ".") {
				jsonOK(w, ProjectMeta{Name: e.Name(), Path: filepath.Join(*workDir, e.Name())})
				return
			}
		}
		jsonOK(w, ProjectMeta{Name: "", Path: *workDir})
		return
	}
	if err != nil {
		jsonErr(w, err, http.StatusInternalServerError)
		return
	}
	var proj ProjectMeta
	_ = json.Unmarshal(data, &proj)
	jsonOK(w, proj)
}

// ── Internal Y.Doc ────────────────────────────────────────────────────────────

func ydocDir() string {
	return filepath.Join(*workDir, ".tsuki", "ydocs")
}

func handleYDocGet(w http.ResponseWriter, r *http.Request) {
	file := r.PathValue("file")
	safe := filepath.Clean(file)
	if safe == "" || safe == "." {
		jsonErr(w, fmt.Errorf("invalid file"), http.StatusBadRequest)
		return
	}
	path := filepath.Join(ydocDir(), safe+".b64")
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		jsonOK(w, map[string]string{"state": ""})
		return
	}
	if err != nil {
		jsonErr(w, err, http.StatusInternalServerError)
		return
	}
	jsonOK(w, map[string]string{"state": strings.TrimSpace(string(data))})
}

func handleYDocSave(w http.ResponseWriter, r *http.Request) {
	var body struct {
		File  string `json:"file"`
		State string `json:"state"` // base64
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonErr(w, err, http.StatusBadRequest)
		return
	}
	safe := filepath.Clean(body.File)
	dir := ydocDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		jsonErr(w, err, http.StatusInternalServerError)
		return
	}
	path := filepath.Join(dir, safe+".b64")
	if err := os.WriteFile(path, []byte(body.State), 0o644); err != nil {
		jsonErr(w, err, http.StatusInternalServerError)
		return
	}
	jsonOK(w, map[string]string{"ok": "true"})
}

// ── Internal chat ─────────────────────────────────────────────────────────────

type ChatEntry struct {
	Sender    string `json:"sender"`
	Text      string `json:"text"`
	Timestamp int64  `json:"timestamp"`
	Own       bool   `json:"own,omitempty"`
}

func chatFilePath() string {
	return filepath.Join(*workDir, ".tsuki", "chat-history.json")
}

func handleChatGet(w http.ResponseWriter, r *http.Request) {
	data, err := os.ReadFile(chatFilePath())
	if os.IsNotExist(err) {
		jsonOK(w, []ChatEntry{})
		return
	}
	if err != nil {
		jsonErr(w, err, http.StatusInternalServerError)
		return
	}
	var entries []ChatEntry
	if err := json.Unmarshal(data, &entries); err != nil {
		jsonOK(w, []ChatEntry{})
		return
	}
	jsonOK(w, entries)
}

func handleChatPost(w http.ResponseWriter, r *http.Request) {
	var entry ChatEntry
	if err := json.NewDecoder(r.Body).Decode(&entry); err != nil {
		jsonErr(w, err, http.StatusBadRequest)
		return
	}
	// Load existing, append, save (limit to last 500 messages)
	var entries []ChatEntry
	if data, err := os.ReadFile(chatFilePath()); err == nil {
		_ = json.Unmarshal(data, &entries)
	}
	entries = append(entries, entry)
	if len(entries) > 500 {
		entries = entries[len(entries)-500:]
	}
	dir := filepath.Join(*workDir, ".tsuki")
	_ = os.MkdirAll(dir, 0o755)
	data, _ := json.Marshal(entries)
	_ = os.WriteFile(chatFilePath(), data, 0o644)
	jsonOK(w, map[string]string{"ok": "true"})
}

// ── PTY WebSocket ─────────────────────────────────────────────────────────────
//
// Protocolo:
//   Cliente → servidor (JSON text):
//     {"type":"init","cmd":"/bin/bash","args":[],"cwd":"/workspace","cols":80,"rows":24,"env":[["K","V"]]}
//     {"type":"input","d":"ls\n"}
//     {"type":"resize","cols":120,"rows":30}
//     {"type":"kill"}
//
//   Servidor → cliente (JSON text):
//     {"type":"data","d":"<salida de terminal (utf-8, puede incluir ANSI)>"}
//     {"type":"exit","code":0}

func handlePtyWS(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	_ = id

	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("[pty/%s] upgrade: %v", id, err)
		return
	}
	defer conn.Close()

	// Leer mensaje de inicialización.
	var initMsg struct {
		Type string      `json:"type"`
		Cmd  string      `json:"cmd"`
		Args []string    `json:"args"`
		Cwd  string      `json:"cwd"`
		Cols int         `json:"cols"`
		Rows int         `json:"rows"`
		Env  [][2]string `json:"env"`
	}
	if err := conn.ReadJSON(&initMsg); err != nil {
		log.Printf("[pty/%s] read init: %v", id, err)
		return
	}

	if initMsg.Cmd == "" {
		initMsg.Cmd = "/bin/bash"
	}
	if initMsg.Cols <= 0 {
		initMsg.Cols = 80
	}
	if initMsg.Rows <= 0 {
		initMsg.Rows = 24
	}

	// Use restricted shell if policy requires it.
	if raw := os.Getenv("TSUKI_WORKSPACE_POLICY"); raw != "" {
		var pol struct {
			RestrictedShell bool `json:"restricted_shell"`
		}
		if json.Unmarshal([]byte(raw), &pol) == nil && pol.RestrictedShell {
			if _, statErr := os.Stat("/usr/local/bin/tsuki-shell"); statErr == nil {
				initMsg.Cmd = "/usr/local/bin/tsuki-shell"
				initMsg.Args = nil
			}
		}
	}

	cmd := exec.Command(initMsg.Cmd, initMsg.Args...)
	if initMsg.Cwd != "" {
		cmd.Dir = initMsg.Cwd
	}
	env := os.Environ()
	env = append(env, "TERM=xterm-256color", "COLORTERM=truecolor")
	for _, kv := range initMsg.Env {
		env = append(env, kv[0]+"="+kv[1])
	}
	cmd.Env = env

	ptmx, err := pty.StartWithSize(cmd, &pty.Winsize{
		Rows: uint16(initMsg.Rows),
		Cols: uint16(initMsg.Cols),
	})
	if err != nil {
		log.Printf("[pty/%s] start: %v", id, err)
		writeJSON(conn, nil, map[string]any{"type": "exit", "code": 1})
		return
	}
	defer func() {
		ptmx.Close()
		cmd.Process.Kill() //nolint
		cmd.Wait()         //nolint
	}()

	var wsMu sync.Mutex

	// PTY → WS: streaming de salida en goroutine separada.
	go func() {
		buf := make([]byte, 4096)
		for {
			n, err := ptmx.Read(buf)
			if n > 0 {
				writeJSON(conn, &wsMu, map[string]any{"type": "data", "d": string(buf[:n])})
			}
			if err != nil {
				break
			}
		}
		code := -1
		if cmd.ProcessState != nil {
			code = cmd.ProcessState.ExitCode()
		}
		writeJSON(conn, &wsMu, map[string]any{"type": "exit", "code": code})
	}()

	// WS → PTY: comandos del cliente.
	for {
		var msg struct {
			Type string `json:"type"`
			D    string `json:"d"`
			Cols int    `json:"cols"`
			Rows int    `json:"rows"`
		}
		if err := conn.ReadJSON(&msg); err != nil {
			break
		}
		switch msg.Type {
		case "input":
			ptmx.Write([]byte(msg.D)) //nolint
		case "resize":
			if msg.Cols > 0 && msg.Rows > 0 {
				pty.Setsize(ptmx, &pty.Winsize{ //nolint
					Rows: uint16(msg.Rows),
					Cols: uint16(msg.Cols),
				})
			}
		case "kill":
			cmd.Process.Kill() //nolint
			return
		}
	}
}

// ── Process WebSocket ─────────────────────────────────────────────────────────
//
// Protocolo:
//   Cliente → servidor (JSON text):
//     {"type":"init","cmd":"go","args":["build","./..."],"cwd":"/workspace"}
//     {"type":"stdin","data":"some input\n"}
//     {"type":"kill"}
//
//   Servidor → cliente (JSON text):
//     {"type":"out","line":"salida de stdout"}
//     {"type":"err","line":"salida de stderr"}
//     {"type":"done","code":0}

func handleProcWS(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	_ = id

	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()

	var initMsg struct {
		Type string   `json:"type"`
		Cmd  string   `json:"cmd"`
		Args []string `json:"args"`
		Cwd  string   `json:"cwd"`
	}
	if err := conn.ReadJSON(&initMsg); err != nil {
		return
	}

	cmd := exec.Command(initMsg.Cmd, initMsg.Args...)
	if initMsg.Cwd != "" {
		cmd.Dir = initMsg.Cwd
	}
	cmd.Env = os.Environ()

	stdout, _ := cmd.StdoutPipe()
	stderr, _ := cmd.StderrPipe()
	stdin, _ := cmd.StdinPipe()

	var wsMu sync.Mutex

	if err := cmd.Start(); err != nil {
		writeJSON(conn, &wsMu, map[string]any{"type": "err", "line": err.Error()})
		writeJSON(conn, &wsMu, map[string]any{"type": "done", "code": 1})
		return
	}

	var wg sync.WaitGroup
	wg.Add(2)

	go func() {
		defer wg.Done()
		sc := bufio.NewScanner(stdout)
		for sc.Scan() {
			writeJSON(conn, &wsMu, map[string]any{"type": "out", "line": sc.Text()})
		}
	}()

	go func() {
		defer wg.Done()
		sc := bufio.NewScanner(stderr)
		for sc.Scan() {
			writeJSON(conn, &wsMu, map[string]any{"type": "err", "line": sc.Text()})
		}
	}()

	// Leer stdin / kill del cliente en segundo plano.
	go func() {
		for {
			var msg struct {
				Type string `json:"type"`
				Data string `json:"data"`
			}
			if err := conn.ReadJSON(&msg); err != nil {
				break
			}
			switch msg.Type {
			case "stdin":
				stdin.Write([]byte(msg.Data)) //nolint
			case "kill":
				cmd.Process.Kill() //nolint
				return
			}
		}
		stdin.Close() //nolint
	}()

	wg.Wait()
	cmd.Wait() //nolint

	code := 0
	if cmd.ProcessState != nil {
		code = cmd.ProcessState.ExitCode()
	}
	writeJSON(conn, &wsMu, map[string]any{"type": "done", "code": code})
}

func handleFilesWS(w http.ResponseWriter, r *http.Request) {
	conn, _ := upgrader.Upgrade(w, r, nil)
	watcher, _ := fsnotify.NewWatcher()

	// Watch workDir and ALL existing subdirectories recursively.
	// fsnotify does not recurse on its own — we must add each directory manually.
	_ = filepath.WalkDir(*workDir, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			_ = watcher.Add(path)
		}
		return nil
	})

	defer watcher.Close()
	var mu sync.Mutex
	for ev := range watcher.Events {
		// When a new directory appears, add it so its children are also watched.
		if ev.Op&fsnotify.Create != 0 {
			if info, err := os.Stat(ev.Name); err == nil && info.IsDir() {
				_ = watcher.Add(ev.Name)
			}
		}
		op := "change"
		if ev.Op&fsnotify.Create != 0 {
			op = "create"
		} else if ev.Op&fsnotify.Remove != 0 {
			op = "remove"
		} else if ev.Op&fsnotify.Rename != 0 {
			op = "rename"
		}
		writeJSON(conn, &mu, map[string]string{"op": op, "path": ev.Name})
	}
}

// ── Auth helpers ──────────────────────────────────────────────────────────────
//
// Prioridad:
//  1. X-Tsuki-Auth-User inyectado por el proxy del daemon
//  2. Token en Redis  ide_session:<token>  → username
//  3. Fallback: -auth-token flag (token estático)
//  4. Dev mode (-auth-token ""): cualquier token no vacío = username

func getRequestToken(r *http.Request) string {
	if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer ") {
		return strings.TrimPrefix(h, "Bearer ")
	}
	if tok := r.Header.Get("X-Session-Token"); tok != "" {
		return tok
	}
	if c, err := r.Cookie("session_token"); err == nil {
		return c.Value
	}
	if tok := r.URL.Query().Get("token"); tok != "" {
		return tok
	}
	return ""
}

func getAuthenticatedUser(r *http.Request) string {
	if u := r.Header.Get("X-Tsuki-Auth-User"); u != "" {
		return u
	}
	tok := getRequestToken(r)
	return resolveSessionToken(tok)
}

func isAuthenticated(r *http.Request) bool {
	return getAuthenticatedUser(r) != ""
}

// handleAuthLogin autentica contra Redis (Argon2id) o cae al mecanismo legacy.
func handleAuthLogin(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
		Totp     string `json:"totp"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonErr(w, err, http.StatusBadRequest)
		return
	}

	// Proxy del daemon → login automático
	if u := r.Header.Get("X-Tsuki-Auth-User"); u != "" {
		tok, _ := createSessionToken(u)
		http.SetCookie(w, &http.Cookie{
			Name: "session_token", Value: tok, Path: "/",
			HttpOnly: true, SameSite: http.SameSiteStrictMode, MaxAge: 86400 * 30,
		})
		jsonOK(w, map[string]string{"token": tok, "username": u})
		return
	}

	// ── Redis auth ────────────────────────────────────────────────────────────
	if rdb != nil {
		if body.Username == "" || body.Password == "" {
			w.WriteHeader(http.StatusUnauthorized)
			jsonOK(w, map[string]any{"error": "usuario y contraseña requeridos"})
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()

		hashKey := "user:" + body.Username
		exists, err := rdb.Exists(ctx, hashKey).Result()
		if err != nil || exists == 0 {
			log.Printf("[auth] usuario %q no encontrado en Redis", body.Username)
			w.WriteHeader(http.StatusUnauthorized)
			jsonOK(w, map[string]any{"error": "credenciales incorrectas"})
			return
		}
		passwordHash, err := rdb.HGet(ctx, hashKey, "password_hash").Result()
		if err != nil {
			log.Printf("[auth] password_hash no encontrado para %q: %v", body.Username, err)
			w.WriteHeader(http.StatusUnauthorized)
			jsonOK(w, map[string]any{"error": "credenciales incorrectas"})
			return
		}
		if !verifyArgon2(body.Password, passwordHash) {
			log.Printf("[auth] contraseña incorrecta para %q", body.Username)
			w.WriteHeader(http.StatusUnauthorized)
			jsonOK(w, map[string]any{"error": "credenciales incorrectas"})
			return
		}
		tok, err := createSessionToken(body.Username)
		if err != nil {
			jsonErr(w, err, http.StatusInternalServerError)
			return
		}
		http.SetCookie(w, &http.Cookie{
			Name: "session_token", Value: tok, Path: "/",
			HttpOnly: true, SameSite: http.SameSiteStrictMode, MaxAge: 86400 * 30,
		})
		log.Printf("[auth] login exitoso (Redis): %q", body.Username)
		jsonOK(w, map[string]string{"token": tok, "username": body.Username})
		return
	}

	// ── Fallback: -auth-token ─────────────────────────────────────────────────
	if *authToken != "" {
		if body.Password == *authToken {
			tok, _ := createSessionToken(body.Username)
			if tok == "" {
				tok = *authToken
			}
			http.SetCookie(w, &http.Cookie{
				Name: "session_token", Value: tok, Path: "/",
				HttpOnly: true, SameSite: http.SameSiteStrictMode, MaxAge: 86400 * 30,
			})
			jsonOK(w, map[string]string{"token": tok, "username": body.Username})
			return
		}
		w.WriteHeader(http.StatusUnauthorized)
		jsonOK(w, map[string]any{"error": "credenciales incorrectas"})
		return
	}

	// ── Dev mode ──────────────────────────────────────────────────────────────
	tok := body.Username
	if tok == "" {
		tok = "user"
	}
	http.SetCookie(w, &http.Cookie{
		Name: "session_token", Value: tok, Path: "/",
		HttpOnly: true, SameSite: http.SameSiteStrictMode, MaxAge: 86400 * 30,
	})
	jsonOK(w, map[string]string{"token": tok, "username": tok})
}

func handleAuthMe(w http.ResponseWriter, r *http.Request) {
	u := getAuthenticatedUser(r)
	if u == "" {
		w.WriteHeader(http.StatusUnauthorized)
		jsonOK(w, map[string]any{"error": "not authenticated"})
		return
	}
	// También devolvemos el token para que el cliente pueda usarlo en WS
	tok := getRequestToken(r)
	jsonOK(w, map[string]string{"username": u, "token": tok})
}

func handleAuthRefresh(w http.ResponseWriter, r *http.Request) {
	u := getAuthenticatedUser(r)
	if u == "" {
		w.WriteHeader(http.StatusUnauthorized)
		jsonOK(w, map[string]any{"error": "not authenticated"})
		return
	}
	tok, err := createSessionToken(u)
	if err != nil {
		tok = getRequestToken(r)
	}
	jsonOK(w, map[string]string{"token": tok, "username": u})
}

func handleAuthLogout(w http.ResponseWriter, r *http.Request) {
	tok := getRequestToken(r)

	// Borrar de Redis si está disponible
	if rdb != nil && tok != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = rdb.Del(ctx, sessionKey(tok)).Err()
	}

	// Borrar cookie
	http.SetCookie(w, &http.Cookie{
		Name:     "session_token",
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
		MaxAge:   -1,
	})
	jsonOK(w, map[string]string{"ok": "true"})
}

// ── Collab WebSocket hub ──────────────────────────────────────────────────────

func handleCollabWS(w http.ResponseWriter, r *http.Request) {
	tok := r.URL.Query().Get("token")
	if tok == "" {
		tok = getRequestToken(r)
	}
	uname := resolveSessionToken(tok)
	if uname == "" {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	project := r.URL.Query().Get("project")
	if project == "" {
		project = "default"
	}
	// workspace_id del cliente tiene preferencia sobre el flag del servidor
	wsID := r.URL.Query().Get("workspace_id")
	if wsID == "" {
		wsID = *workspaceID
	}
	channel := wsID + ":" + project

	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("[collab] upgrade: %v", err)
		return
	}

	client := &collabClient{
		conn:     conn,
		username: uname,
		channel:  channel,
		send:     make(chan []byte, 256),
	}

	hub.join(client)
	log.Printf("[collab] %q joined %q", uname, channel)

	// Enviar lista de usuarios actuales como objetos {username, workstation}
	// para que el cliente pueda construir la presencia correctamente.
	type userEntry struct {
		Username    string `json:"username"`
		Workstation string `json:"workstation"`
	}
	rawList := hub.userList(channel)
	userObjs := make([]userEntry, 0, len(rawList))
	for _, u := range rawList {
		if u != uname { // no incluir al propio usuario
			userObjs = append(userObjs, userEntry{Username: u, Workstation: "code"})
		}
	}
	listMsg, _ := json.Marshal(map[string]any{"type": "users:list", "users": userObjs})
	client.writeMsg(listMsg)

	// Anunciar al canal (incluir workstation para que peers actualicen presencia)
	joinMsg, _ := json.Marshal(map[string]any{"type": "user:join", "username": uname, "workstation": "code"})
	hub.broadcast(client, joinMsg)

	defer func() {
		hub.leave(client)
		conn.Close()
		log.Printf("[collab] %q left %q", uname, channel)
		leaveMsg, _ := json.Marshal(map[string]any{"type": "user:leave", "username": uname})
		hub.broadcast(client, leaveMsg)
	}()

	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			break
		}
		// Inyectar sender en mensajes E2E
		var msg map[string]any
		if err := json.Unmarshal(data, &msg); err == nil {
			if t, _ := msg["type"].(string); t == "e2e" {
				msg["sender"] = uname
				if patched, err := json.Marshal(msg); err == nil {
					data = patched
				}
			}
		}
		hub.broadcast(client, data)
	}
}

// ── Utility ───────────────────────────────────────────────────────────────────

// writeJSON escribe un mensaje JSON en el WebSocket de forma thread-safe.
// mu puede ser nil si el llamante ya garantiza exclusión mutua.
func writeJSON(conn *websocket.Conn, mu *sync.Mutex, v any) {
	if mu != nil {
		mu.Lock()
		defer mu.Unlock()
	}
	conn.WriteJSON(v) //nolint
}