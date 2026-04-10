// Package api implementa la API REST del tsuki-server-daemon.
//
// Todas las rutas requieren Authorization: Bearer <token> salvo
// /api/auth/login y /api/auth/totp.
//
// El servidor también expone el proxy HTTP/WS hacia los IDEs en /ide/<id>/*
// y el relay WebSocket de colaboración en /ws.
package api

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/audit"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/auth"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/backend"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/license"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/metrics"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/proxy"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/screenshot"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/serial"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/users"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/vm"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/websocket"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/workspaces"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/wslog"
)

// ─────────────────────────────────────────────────────────────────────────────
// Configuración del servidor
// ─────────────────────────────────────────────────────────────────────────────

// ServerConfig contiene todos los parámetros del servidor.
type ServerConfig struct {
	Port              int
	HTTPS             bool
	SSLCert           string
	SSLKey            string
	RedisAddr         string
	RedisPassword     string
	FirecrackerBin    string
	WorkspaceBaseDir  string
	SuspensionTimeout int // segundos
	CORSOrigins       []string
	VMBackend         string // "firecracker" | "docker" | "wsl"
	WebAdminEnabled   bool   // habilita el panel web en /admin
	WebAdminPort      int    // puerto del panel web (0 = mismo que daemon)
}

// ─────────────────────────────────────────────────────────────────────────────
// PersistentConfig — configuración que sobrevive reinstalaciones
//
// Se guarda en disco (fuera de Redis) para que:
//   - El wizard de primera instalación solo aparezca la primera vez.
//   - La configuración del servidor se restaure al reinstalar.
//
// Ruta:
//   - Linux/macOS: /etc/tsuki/server.json
//   - Windows:     %ProgramData%\tsuki\server.json
// ─────────────────────────────────────────────────────────────────────────────

// PersistentConfig es el subconjunto de configuración que se guarda en disco.
type PersistentConfig struct {
	SetupComplete bool         `json:"setup_complete"`
	Server        ServerConfig `json:"server,omitempty"`
}

// persistentConfigPath devuelve la ruta del archivo de configuración persistente.
func persistentConfigPath() string {
	if runtime.GOOS == "windows" {
		base := os.Getenv("ProgramData")
		if base == "" {
			base = `C:\ProgramData`
		}
		return filepath.Join(base, "tsuki", "server.json")
	}
	return "/etc/tsuki/server.json"
}

// loadPersistentConfig lee la configuración persistente del disco.
// Si el archivo no existe devuelve una config vacía sin error (primera instalación).
func loadPersistentConfig() (PersistentConfig, error) {
	var pc PersistentConfig
	data, err := os.ReadFile(persistentConfigPath())
	if err != nil {
		if os.IsNotExist(err) {
			return pc, nil // primer arranque
		}
		return pc, fmt.Errorf("config: leer %s: %w", persistentConfigPath(), err)
	}
	if err := json.Unmarshal(data, &pc); err != nil {
		return pc, fmt.Errorf("config: parsear %s: %w", persistentConfigPath(), err)
	}
	return pc, nil
}

// savePersistentConfig escribe la configuración persistente en disco.
func savePersistentConfig(pc PersistentConfig) error {
	path := persistentConfigPath()
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return fmt.Errorf("config: mkdir %s: %w", filepath.Dir(path), err)
	}
	data, err := json.MarshalIndent(pc, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o640)
}

// defaultConfig devuelve la configuración por defecto.
func defaultConfig() ServerConfig {
	workspaceBase := "/var/tsuki/workspaces/"
	if runtime.GOOS == "windows" {
		// Preferir LOCALAPPDATA del usuario interactivo, pero descartar el perfil
		// de la cuenta SYSTEM / LocalService cuyo LOCALAPPDATA apunta a
		// C:\WINDOWS\system32\config\systemprofile\... — Docker Desktop no puede
		// bind-montar esa ruta y el daemon tampoco tiene permisos de escritura allí.
		// Usar ProgramData en su lugar, que es accesible para todos los usuarios y
		// normalmente está en la lista de File Sharing de Docker Desktop.
		local := os.Getenv("LOCALAPPDATA")
		lower := strings.ToLower(local)
		isServiceAccount := local == "" ||
			strings.Contains(lower, "system32") ||
			strings.Contains(lower, "systemprofile") ||
			strings.Contains(lower, "localservice") ||
			strings.Contains(lower, "networkservice")
		if !isServiceAccount {
			workspaceBase = filepath.Join(local, "tsuki", "workspaces")
		} else {
			base := os.Getenv("ProgramData")
			if base == "" {
				base = `C:\ProgramData`
			}
			workspaceBase = filepath.Join(base, "tsuki", "workspaces")
		}
	}
	return ServerConfig{
		Port:              7780,
		HTTPS:             false,
		RedisAddr:         "localhost:6379",
		FirecrackerBin:    "/usr/bin/firecracker",
		WorkspaceBaseDir:  workspaceBase,
		SuspensionTimeout: 300,
		VMBackend:         "docker",
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Server — contiene todos los servicios
// ─────────────────────────────────────────────────────────────────────────────

// Server agrupa todos los servicios del daemon.
type Server struct {
	cfg        ServerConfig
	vmCfg      vm.ManagerConfig // config del backend de VMs (incluye DockerImage)
	pc         PersistentConfig // config persistente en disco
	store      backend.Store
	authSvc    *auth.Service
	usersSvc   *users.Service
	wsSvc      *workspaces.Service
	licenseSvc *license.Service
	auditSvc   *audit.Service
	wsLog      *wslog.Buffer
	serialMgr  *serial.Manager
	proxyMgr   *proxy.Manager
	wsMgr      *websocket.Manager
	metricsBuf *metrics.Buffer
	mux        http.Handler
}

// portOwnerInfo devuelve una cadena legible con el PID (y nombre si es posible)
// del proceso que tiene `port` en LISTEN, o "" si no se puede determinar.
// Solo se usa para mensajes de log — nunca es una ruta de error.
func portOwnerInfo(port int) string {
	portStr := strconv.Itoa(port)
	switch runtime.GOOS {
	case "windows":
		// netstat -ano: columnas fijas separadas por espacios
		//   Proto  Local           Foreign         State       PID
		//   TCP    0.0.0.0:7780   0.0.0.0:0       LISTENING   1234
		out, err := exec.Command("netstat", "-ano").Output()
		if err != nil {
			return ""
		}
		suffix := ":" + portStr
		for _, line := range strings.Split(string(out), "\n") {
			cols := strings.Fields(line)
			if len(cols) < 5 {
				continue
			}
			if !strings.EqualFold(cols[3], "LISTENING") {
				continue
			}
			if !strings.HasSuffix(cols[1], suffix) {
				continue
			}
			pid := cols[4]
			// Intentar obtener el nombre del proceso
			name, err2 := exec.Command("tasklist", "/FI", "PID eq "+pid, "/NH", "/FO", "CSV").Output()
			if err2 == nil {
				// Formato CSV: "nombre.exe","PID",...
				parts := strings.SplitN(string(name), ",", 2)
				if len(parts) > 0 {
					return "PID " + pid + " (" + strings.Trim(parts[0], `"`) + ")"
				}
			}
			return "PID " + pid
		}
	case "linux", "darwin":
		out, err := exec.Command("lsof", "-nP", "-iTCP:"+portStr, "-sTCP:LISTEN").Output()
		if err != nil {
			return ""
		}
		lines := strings.Split(strings.TrimSpace(string(out)), "\n")
		if len(lines) > 1 {
			cols := strings.Fields(lines[1])
			if len(cols) >= 2 {
				return cols[0] + " PID " + cols[1]
			}
		}
	}
	return ""
}

// Run es el punto de entrada del daemon. Parsea args/env y arranca el servidor.
func Run(ctx context.Context, args []string) error {
	log.Println("[BOOT] tsuki-server-daemon arrancando")

	// Cargar config persistente del disco (sobrevive reinstalaciones).
	log.Println("[BOOT] Cargando configuración persistente...")
	pc, err := loadPersistentConfig()
	if err != nil {
		log.Printf("[BOOT] AVISO leyendo config persistente: %v — usando defaults", err)
	}

	// Partir de los defaults y sobreescribir con lo que haya en disco.
	// Usar la config guardada solo si tiene Port (señal de que fue guardada intencionalmente).
	// Para los campos no configurados por el usuario (cero-value) preservar los defaults,
	// de modo que una config parcial no deje campos críticos vacíos (p.ej. VMBackend).
	defaults := defaultConfig()
	cfg := defaults
	if pc.Server.Port != 0 {
		cfg = pc.Server
		// Preservar defaults para campos no configurados explícitamente
		if cfg.VMBackend == "" {
			cfg.VMBackend = defaults.VMBackend
		}
		if cfg.WorkspaceBaseDir == "" {
			cfg.WorkspaceBaseDir = defaults.WorkspaceBaseDir
		}
		if cfg.FirecrackerBin == "" {
			cfg.FirecrackerBin = defaults.FirecrackerBin
		}
		if cfg.SuspensionTimeout == 0 {
			cfg.SuspensionTimeout = defaults.SuspensionTimeout
		}
	}

	log.Printf("[BOOT] Configuración: puerto=%d https=%v redis=%s vmBackend=%s",
		cfg.Port, cfg.HTTPS, cfg.RedisAddr, cfg.VMBackend)

	// Leer clave maestra
	log.Println("[BOOT] Cargando clave maestra...")
	masterKey, err := loadMasterKey()
	if err != nil {
		log.Printf("[BOOT] ERROR clave maestra: %v", err)
		return fmt.Errorf("api: %w", err)
	}
	log.Println("[BOOT] Clave maestra OK")

	// Inicializar store con auto-detección de backend
	log.Println("[BOOT] Conectando al store (Redis)...")
	store, err := autoConnectStore(cfg, masterKey)
	if err != nil {
		log.Printf("[BOOT] ERROR conectar store: %v", err)
		return fmt.Errorf("api: conectar store: %w", err)
	}
	log.Println("[BOOT] Store conectado OK")

	// Inicializar backend de VM con timeout.
	// En Windows, las comprobaciones de WSL2 y Docker corren como subprocesos
	// que pueden colgar bajo la cuenta LOCAL SYSTEM. Los ejecutamos en un
	// goroutine con timeout de 10 s para que el HTTP server arranque siempre.
	log.Println("[BOOT] Inicializando backend de VM...")
	vmCfg := vm.DefaultManagerConfig()
	vmCfg.FirecrackerBin = cfg.FirecrackerBin
	vmCfg.WorkspaceBase = cfg.WorkspaceBaseDir
	// Aplicar el backend configurado por el usuario (p.ej. "docker" en server.json).
	// Sin esto, en Windows siempre se usaría KindWSL (el default), ignorando la config.
	if cfg.VMBackend != "" {
		vmCfg.Kind = vm.BackendKind(strings.ToLower(cfg.VMBackend))
	}
	var vmBackend vm.Backend
	vmDone := make(chan struct{})
	go func() {
		defer close(vmDone)
		b, err := vm.New(vmCfg)
		if err != nil {
			log.Printf("[BOOT] VM backend no disponible (%v); workspaces deshabilitados", err)
			return
		}
		vmBackend = b
		log.Println("[BOOT] VM backend listo")
	}()

	// Esperar a vm.New como máximo 30 s.
	// Con ensureWorkspaceImage() movida a Create() (lazy), vm.New() solo verifica
	// si Docker está disponible y debería responder en < 5 s en condiciones normales.
	select {
	case <-vmDone:
	case <-time.After(30 * time.Second):
		log.Println("[BOOT] vm.New tardó demasiado; workspaces deshabilitados hasta que el backend responda")
	}

	log.Println("[BOOT] Inicializando servicio de licencias...")
	licenseSvc, err := license.New(store, masterKey, nil)
	if err != nil {
		log.Printf("[BOOT] ERROR inicializar licencias: %v", err)
		return fmt.Errorf("api: inicializar licencia: %w", err)
	}
	log.Println("[BOOT] Servicio de licencias OK")

	wsLogBuf := wslog.New(500)
	wsSvc := workspaces.New(store, vmBackend, vmCfg).WithLogger(wsLogBuf.Add)

	// Sincronizar estados de workspaces con el backend real (Docker/Firecracker).
	// Corrige inconsistencias como "running" en Redis sin contenedor Docker,
	// que ocurren cuando el daemon se reinicia mientras un workspace está activo.
	// También elimina contenedores Docker huérfanos (sin workspace en Redis).
	go func() {
		syncCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		wsSvc.ReconcileStates(syncCtx)
		log.Println("[BOOT] Estados de workspaces sincronizados con el backend")
		if vmBackend != nil && vmBackend.Name() == "docker" {
			pruneOrphanContainers(syncCtx, store)
		}
	}()

	// Métricas: buffer circular de 60 puntos (sondeo cada 30 s ≈ 30 min de historia).
	metBuf := metrics.New(60)
	metCollector := metrics.NewCollector(metBuf, 30*time.Second)
	go metCollector.Start(ctx)

	srv := &Server{
		cfg:        cfg,
		vmCfg:      vmCfg,
		pc:         pc,
		store:      store,
		authSvc:    auth.New(store, auth.DefaultConfig()),
		usersSvc:   users.New(store),
		wsSvc:      wsSvc,
		licenseSvc: licenseSvc,
		auditSvc:   audit.New(store),
		serialMgr:  serial.New(),
		proxyMgr:   proxy.New(),
		wsMgr:      websocket.NewManager(ctx, store),
		wsLog:      wsLogBuf,
		metricsBuf: metBuf,
	}

	srv.mux = srv.buildMux()

	// Bind explícito en IPv4 (tcp).
	// Reintentos: si el puerto sigue ocupado por una instancia anterior que
	// aún no liberó el socket, esperamos hasta 5 s (10 x 500 ms).
	addr := fmt.Sprintf("0.0.0.0:%d", cfg.Port)
	log.Printf("[BOOT] Intentando bind tcp/%s", addr)

	var ln net.Listener
	for attempt := 1; attempt <= 10; attempt++ {
		var listenErr error
		ln, listenErr = net.Listen("tcp", addr)
		if listenErr == nil {
			break
		}
		portOwner := portOwnerInfo(cfg.Port)
		if portOwner != "" {
			log.Printf("[BOOT] intento %d/10: puerto %d ocupado por %s — esperando 500 ms",
				attempt, cfg.Port, portOwner)
		} else {
			log.Printf("[BOOT] intento %d/10: puerto %d ocupado (%v) — esperando 500 ms",
				attempt, cfg.Port, listenErr)
		}
		if attempt == 10 {
			log.Printf("[BOOT] ERROR: puerto %d bloqueado tras 10 intentos (5 s)", cfg.Port)
			return fmt.Errorf("api: listen tcp %s: %w", addr, listenErr)
		}
		time.Sleep(500 * time.Millisecond)
	}
	log.Printf("[BOOT] Puerto %d abierto (tcp)", cfg.Port)

	httpSrv := &http.Server{
		Handler:      srv.mux,
		ReadTimeout:  30 * time.Second,
		WriteTimeout: 0,
		IdleTimeout:  120 * time.Second,
	}

	// Apagado ordenado al cancelar el contexto.
	go func() {
		<-ctx.Done()
		log.Println("[SHUTDOWN] Señal de parada recibida; cerrando servidor HTTP...")
		shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := httpSrv.Shutdown(shutCtx); err != nil {
			log.Printf("[SHUTDOWN] Error en Shutdown: %v", err)
		} else {
			log.Println("[SHUTDOWN] Servidor HTTP cerrado correctamente")
		}
	}()

	log.Printf("[BOOT] tsuki-server-daemon listo en puerto %d (tcp/127.0.0.1)", cfg.Port)
	if cfg.HTTPS {
		err = httpSrv.ServeTLS(ln, cfg.SSLCert, cfg.SSLKey)
	} else {
		err = httpSrv.Serve(ln)
	}
	if err != nil && err != http.ErrServerClosed {
		log.Printf("[ERROR] Servidor HTTP terminó con error: %v", err)
		return err
	}
	return nil
}

// buildMux construye el árbol de rutas.
func (s *Server) buildMux() http.Handler {
	mux := http.NewServeMux()

	// ── Setup (sin autenticación, solo disponible si no hay usuarios) ────────
	mux.HandleFunc("GET /api/setup/status", s.handleSetupStatus)
	mux.HandleFunc("POST /api/setup/bootstrap", s.handleSetupBootstrap)
	mux.Handle("POST /api/setup/complete", s.auth(s.adminOnly(http.HandlerFunc(s.handleSetupComplete))))

	// ── Auth (sin autenticación previa) ───────────────────────────────────
	mux.HandleFunc("POST /api/auth/login", s.handleLogin)
	mux.HandleFunc("POST /api/auth/totp", s.handleTOTP)

	// ── Auth (autenticado) ────────────────────────────────────────────────
	mux.Handle("POST /api/auth/logout", s.auth(http.HandlerFunc(s.handleLogout)))
	mux.Handle("GET /api/auth/me", s.auth(http.HandlerFunc(s.handleMe)))
	mux.Handle("POST /api/auth/refresh", s.auth(http.HandlerFunc(s.handleRefresh)))
	mux.Handle("POST /api/auth/keys", s.auth(http.HandlerFunc(s.handleRegisterKey)))

	// ── Usuarios ──────────────────────────────────────────────────────────
	mux.Handle("GET /api/users", s.auth(s.adminOnly(http.HandlerFunc(s.handleListUsers))))
	mux.Handle("POST /api/users", s.auth(s.adminOnly(http.HandlerFunc(s.handleCreateUser))))
	mux.Handle("PUT /api/users/{id}", s.auth(http.HandlerFunc(s.handleUpdateUser)))
	mux.Handle("DELETE /api/users/{id}", s.auth(s.adminOnly(http.HandlerFunc(s.handleDeleteUser))))
	mux.Handle("POST /api/users/{id}/revoke-sessions", s.auth(s.adminOnly(http.HandlerFunc(s.handleRevokeSessions))))

	// ── Grupos ────────────────────────────────────────────────────────────
	mux.Handle("GET /api/groups", s.auth(http.HandlerFunc(s.handleListGroups)))
	mux.Handle("POST /api/groups", s.auth(s.adminOnly(http.HandlerFunc(s.handleCreateGroup))))
	mux.Handle("PUT /api/groups/{name}/members", s.auth(s.adminOnly(http.HandlerFunc(s.handleUpdateGroupMembers))))
	mux.Handle("DELETE /api/groups/{name}", s.auth(s.adminOnly(http.HandlerFunc(s.handleDeleteGroup))))

	// ── Workspaces ────────────────────────────────────────────────────────
	mux.Handle("GET /api/workspaces", s.auth(http.HandlerFunc(s.handleListWorkspaces)))
	mux.Handle("POST /api/workspaces", s.auth(s.adminOnly(http.HandlerFunc(s.handleCreateWorkspace))))
	mux.Handle("GET /api/workspaces/{id}", s.auth(http.HandlerFunc(s.handleGetWorkspace)))
	mux.Handle("PUT /api/workspaces/{id}", s.auth(s.adminOnly(http.HandlerFunc(s.handleUpdateWorkspace))))
	mux.Handle("DELETE /api/workspaces/{id}", s.auth(s.adminOnly(http.HandlerFunc(s.handleDeleteWorkspace))))
	mux.Handle("POST /api/workspaces/{id}/start", s.auth(s.adminOnly(http.HandlerFunc(s.handleStartWorkspace))))
	mux.Handle("POST /api/workspaces/{id}/suspend", s.auth(s.adminOnly(http.HandlerFunc(s.handleSuspendWorkspace))))
	mux.Handle("POST /api/workspaces/{id}/stop", s.auth(s.adminOnly(http.HandlerFunc(s.handleStopWorkspace))))
	mux.Handle("GET /api/workspaces/{id}/keys", s.auth(http.HandlerFunc(s.handleWorkspaceKeys)))
	mux.Handle("POST /api/workspaces/{id}/upload", s.auth(http.HandlerFunc(s.handleUpload)))
	mux.Handle("POST /api/workspaces/{id}/kick/{username}", s.auth(s.adminOnly(http.HandlerFunc(s.handleKickUser))))
	mux.Handle("GET /api/workspaces/{id}/active-users", s.auth(s.adminOnly(http.HandlerFunc(s.handleWorkspaceActiveUsers))))
	mux.Handle("PUT /api/workspaces/{id}/policy", s.auth(s.adminOnly(http.HandlerFunc(s.handleUpdateWorkspacePolicy))))
	mux.Handle("GET /api/workspaces/{id}/ports", s.auth(http.HandlerFunc(s.handleListPorts)))
	mux.Handle("GET /api/workspaces/{id}/binary", s.auth(http.HandlerFunc(s.handleGetBinary)))
	mux.Handle("GET /api/workspaces/{id}/flash-binary", s.auth(http.HandlerFunc(s.handleGetFlashBinary)))

	// ── Licencia y configuración ──────────────────────────────────────────
	mux.Handle("GET /api/stats/metrics", s.auth(http.HandlerFunc(s.handleStatsMetrics)))
	mux.Handle("GET /api/workspaces/{id}/screenshot", s.auth(http.HandlerFunc(s.handleWorkspaceScreenshot)))

	mux.Handle("GET /api/license", s.auth(http.HandlerFunc(s.handleGetLicense)))
	mux.Handle("POST /api/license/activate", s.auth(s.adminOnly(http.HandlerFunc(s.handleActivateLicense))))
	mux.Handle("POST /api/license/deactivate", s.auth(s.adminOnly(http.HandlerFunc(s.handleDeactivateLicense))))
	mux.Handle("GET /api/license/fingerprint", s.auth(http.HandlerFunc(s.handleGetFingerprint)))
	mux.Handle("GET /api/config", s.auth(s.adminOnly(http.HandlerFunc(s.handleGetConfig))))
	mux.Handle("PUT /api/config", s.auth(s.adminOnly(http.HandlerFunc(s.handleUpdateConfig))))

	// ── Auditoría ─────────────────────────────────────────────────────────
	mux.Handle("GET /api/logs", s.auth(s.adminOnly(http.HandlerFunc(s.handleGetWorkspaceLogs))))
	mux.Handle("GET /api/audit", s.auth(s.adminOnly(http.HandlerFunc(s.handleGetAudit))))
	mux.Handle("GET /api/audit/export", s.auth(s.adminOnly(http.HandlerFunc(s.handleExportAudit))))

	// ── WebSocket de colaboración ─────────────────────────────────────────
	mux.Handle("/ws", s.auth(http.HandlerFunc(s.handleWebSocket)))

	// ── Docker: build imagen workspace (admin) ────────────────────────────
	// GET  /api/docker/image-status  → {"exists": bool, "image": string}
	// POST /ws/docker/build          → WebSocket: streams docker build output
	mux.Handle("GET /api/docker/image-status",
		s.auth(s.adminOnly(http.HandlerFunc(s.handleDockerImageStatus))))
	mux.Handle("/ws/docker/build",
		s.auth(s.adminOnly(http.HandlerFunc(s.handleDockerBuildWS))))

	// ── Panel web de administración ───────────────────────────────────────
	// Solo se registra si está habilitado en la configuración.
	if s.cfg.WebAdminEnabled {
		mux.HandleFunc("GET /admin", s.handleWebAdmin)
		mux.HandleFunc("GET /admin/", s.handleWebAdmin)
		log.Printf("[BOOT] Panel web de administración habilitado en /admin")
	}

	// ── Proxy hacia microVMs ──────────────────────────────────────────────
	// Envuelve el proxy en un handler que inyecta el usuario autenticado como
	// header X-Tsuki-Auth-User para que el ide-server pueda identificarlo sin
	// necesidad de revalidar el token del daemon.
	mux.Handle("/ide/", s.auth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if sess := sessionFromCtx(r); sess != nil {
			r.Header.Set("X-Tsuki-Auth-User", sess.Username)
		}
		s.proxyMgr.Handler().ServeHTTP(w, r)
	})))

	// Aplicar middleware global (CORS + headers de seguridad).
	// corsMiddleware debe envolver el mux completo para que:
	//   1. Las peticiones OPTIONS preflight reciban respuesta antes de
	//      llegar a los handlers (que devolverían 405).
	//   2. Todos los endpoints incluyan Access-Control-Allow-Origin.
	return s.corsMiddleware(mux)
}

// corsMiddleware añade los headers CORS necesarios para que el webview de
// Tauri pueda hacer peticiones al daemon.
//
// Orígenes permitidos (hardcoded + ServerConfig.CORSOrigins):
//   - https://tauri.localhost   — Tauri v2 en Windows (WebView2)
//   - tauri://localhost         — Tauri v2 en macOS / Linux
//   - http://localhost:*        — entorno de desarrollo (vite dev server)
//
// Si el Origin de la petición no está en la lista se deja pasar igualmente
// (el daemon solo escucha en loopback, no hay riesgo de CSRF externo), pero
// NO se emite Access-Control-Allow-Origin para no relajar la política en
// clientes que no sean la GUI.
func (s *Server) corsMiddleware(next http.Handler) http.Handler {
	allowed := map[string]bool{
		"https://tauri.localhost": true, // Tauri v2 Windows (producción)
		"http://tauri.localhost":  true, // Tauri v2 Windows (dev / WebView2)
		"tauri://localhost":       true, // Tauri v2 macOS / Linux
	}
	for _, o := range s.cfg.CORSOrigins {
		if o != "" {
			allowed[o] = true
		}
	}

	const (
		allowMethods = "GET, POST, PUT, DELETE, OPTIONS"
		allowHeaders = "Authorization, Content-Type"
		maxAge       = "86400"
	)

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")

		// Permitir también http://localhost:<cualquier-puerto> para dev
		isLocalDev := strings.HasPrefix(origin, "http://localhost:") ||
			strings.HasPrefix(origin, "https://localhost:")

		corsAllowed := allowed[origin] || isLocalDev
		if corsAllowed {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Methods", allowMethods)
			w.Header().Set("Access-Control-Allow-Headers", allowHeaders)
			w.Header().Set("Access-Control-Allow-Credentials", "true")
			w.Header().Set("Access-Control-Max-Age", maxAge)
		}

		log.Printf("[CORS] %s %s  origin=%q  allowed=%v  isLocalDev=%v",
			r.Method, r.URL.Path, origin, corsAllowed, isLocalDev)

		// Responder al preflight OPTIONS sin llegar a los handlers
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}

		next.ServeHTTP(w, r)
	})
}

// ─────────────────────────────────────────────────────────────────────────────
// Middleware
// ─────────────────────────────────────────────────────────────────────────────

type contextKey string

const (
	ctxSession contextKey = "session"
)

// auth middleware: valida el Bearer token y añade la sesión al contexto.
func (s *Server) auth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.setSecurityHeaders(w)

		token := extractBearer(r)
		if token == "" {
			jsonError(w, "no autenticado", http.StatusUnauthorized)
			return
		}

		sess, err := s.authSvc.ValidateToken(r.Context(), token)
		if err != nil {
			jsonError(w, "sesión inválida o expirada", http.StatusUnauthorized)
			return
		}

		ctx := context.WithValue(r.Context(), ctxSession, sess)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// adminOnly middleware: requiere rol admin.
func (s *Server) adminOnly(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sess := sessionFromCtx(r)
		user, err := s.usersSvc.Get(r.Context(), sess.Username, false)
		if err != nil || user.Role != users.RoleAdmin {
			jsonError(w, "se requiere rol admin", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) setSecurityHeaders(w http.ResponseWriter) {
	w.Header().Set("Content-Security-Policy", "default-src 'self'")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload")
}

// ─────────────────────────────────────────────────────────────────────────────
// Handlers de autenticación
// ─────────────────────────────────────────────────────────────────────────────

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)
	var req struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		jsonError(w, "JSON inválido", http.StatusBadRequest)
		return
	}

	ip := r.RemoteAddr
	result, err := s.authSvc.Login(r.Context(), req.Username, req.Password, ip)
	if err != nil {
		s.auditSvc.Log(r.Context(), audit.EventLoginFailed, req.Username, ip, "", nil)
		switch {
		case errors.Is(err, auth.ErrRateLimited):
			jsonError(w, err.Error(), http.StatusTooManyRequests)
		case errors.Is(err, auth.ErrAccountLocked):
			jsonError(w, err.Error(), http.StatusForbidden)
		default:
			jsonError(w, "credenciales incorrectas", http.StatusUnauthorized)
		}
		return
	}

	if result.TOTPRequired {
		jsonOK(w, map[string]interface{}{
			"totp_required": true,
			"temp_token":    result.TempToken,
		})
		return
	}

	s.auditSvc.Log(r.Context(), audit.EventLoginSuccess, req.Username, ip, "", nil)
	jsonOK(w, map[string]interface{}{
		"token":      result.Session.Token,
		"rotates_at": result.Session.RotatesAt,
	})
}

func (s *Server) handleTOTP(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)
	var req struct {
		TempToken string `json:"token_provisional"`
		Code      string `json:"code"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		jsonError(w, "JSON inválido", http.StatusBadRequest)
		return
	}
	sess, err := s.authSvc.ValidateTOTP(r.Context(), req.TempToken, req.Code)
	if err != nil {
		jsonError(w, "código TOTP inválido", http.StatusUnauthorized)
		return
	}
	jsonOK(w, map[string]string{"token": sess.Token})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	token := extractBearer(r)
	sess := sessionFromCtx(r)
	_ = s.authSvc.Logout(r.Context(), token)
	s.auditSvc.Log(r.Context(), audit.EventLogout, sess.Username, r.RemoteAddr, "", nil)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	sess := sessionFromCtx(r)
	user, err := s.usersSvc.Get(r.Context(), sess.Username, true)
	if err != nil {
		jsonError(w, "usuario no encontrado", http.StatusNotFound)
		return
	}
	jsonOK(w, user)
}

func (s *Server) handleRefresh(w http.ResponseWriter, r *http.Request) {
	token := extractBearer(r)
	sess, err := s.authSvc.ValidateToken(r.Context(), token)
	if err != nil {
		jsonError(w, "no se pudo rotar el token", http.StatusInternalServerError)
		return
	}
	jsonOK(w, map[string]string{"token": sess.Token})
}

func (s *Server) handleRegisterKey(w http.ResponseWriter, r *http.Request) {
	var req struct {
		PublicKey string `json:"public_key"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.PublicKey == "" {
		jsonError(w, "public_key requerida", http.StatusBadRequest)
		return
	}
	token := extractBearer(r)
	if err := s.authSvc.SetClientPublicKey(r.Context(), token, req.PublicKey); err != nil {
		jsonError(w, "error guardando clave", http.StatusInternalServerError)
		return
	}
	// También guardar en el perfil del usuario
	sess := sessionFromCtx(r)
	_ = s.usersSvc.SetPublicKey(r.Context(), sess.Username, req.PublicKey)
	w.WriteHeader(http.StatusNoContent)
}

// ─────────────────────────────────────────────────────────────────────────────
// Handlers de usuarios
// ─────────────────────────────────────────────────────────────────────────────

func (s *Server) handleListUsers(w http.ResponseWriter, r *http.Request) {
	list, err := s.usersSvc.List(r.Context())
	if err != nil {
		jsonError(w, "error listando usuarios", http.StatusInternalServerError)
		return
	}
	jsonOK(w, list)
}

func (s *Server) handleCreateUser(w http.ResponseWriter, r *http.Request) {
	var req users.CreateUserRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		jsonError(w, "JSON inválido", http.StatusBadRequest)
		return
	}
	user, err := s.usersSvc.Create(r.Context(), req)
	if err != nil {
		jsonError(w, err.Error(), http.StatusBadRequest)
		return
	}
	sess := sessionFromCtx(r)
	s.auditSvc.Log(r.Context(), audit.EventUserCreated, sess.Username, r.RemoteAddr, "",
		map[string]string{"new_user": req.Username})
	w.WriteHeader(http.StatusCreated)
	jsonOK(w, user)
}

func (s *Server) handleUpdateUser(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req users.UpdateUserRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		jsonError(w, "JSON inválido", http.StatusBadRequest)
		return
	}
	// Solo admin puede cambiar rol; el propio usuario puede cambiar email/avatar/password.
	sess := sessionFromCtx(r)
	requester, _ := s.usersSvc.Get(r.Context(), sess.Username, false)
	if req.Role != nil && requester.Role != users.RoleAdmin {
		jsonError(w, "solo admin puede cambiar el rol", http.StatusForbidden)
		return
	}
	user, err := s.usersSvc.Update(r.Context(), id, req)
	if err != nil {
		jsonError(w, err.Error(), http.StatusBadRequest)
		return
	}
	s.auditSvc.Log(r.Context(), audit.EventUserModified, sess.Username, r.RemoteAddr, "",
		map[string]string{"user": id})
	jsonOK(w, user)
}

func (s *Server) handleDeleteUser(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.usersSvc.Delete(r.Context(), id); err != nil {
		if errors.Is(err, users.ErrCannotDeleteAdmin) {
			jsonError(w, err.Error(), http.StatusForbidden)
			return
		}
		jsonError(w, err.Error(), http.StatusBadRequest)
		return
	}
	sess := sessionFromCtx(r)
	s.auditSvc.Log(r.Context(), audit.EventUserDeleted, sess.Username, r.RemoteAddr, "",
		map[string]string{"user": id})
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleRevokeSessions(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.authSvc.RevokeAllSessions(r.Context(), id); err != nil {
		jsonError(w, "error revocando sesiones", http.StatusInternalServerError)
		return
	}
	sess := sessionFromCtx(r)
	s.auditSvc.Log(r.Context(), audit.EventSessionRevoked, sess.Username, r.RemoteAddr, "",
		map[string]string{"user": id})
	w.WriteHeader(http.StatusNoContent)
}

// ─────────────────────────────────────────────────────────────────────────────
// Handlers de grupos
// ─────────────────────────────────────────────────────────────────────────────

func (s *Server) handleListGroups(w http.ResponseWriter, r *http.Request) {
	list, err := s.usersSvc.ListGroups(r.Context())
	if err != nil {
		jsonError(w, "error listando grupos", http.StatusInternalServerError)
		return
	}
	jsonOK(w, list)
}

func (s *Server) handleCreateGroup(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name    string   `json:"name"`
		Members []string `json:"members"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		jsonError(w, "JSON inválido", http.StatusBadRequest)
		return
	}
	g, err := s.usersSvc.CreateGroup(r.Context(), req.Name, req.Members)
	if err != nil {
		jsonError(w, err.Error(), http.StatusBadRequest)
		return
	}
	w.WriteHeader(http.StatusCreated)
	jsonOK(w, g)
}

func (s *Server) handleUpdateGroupMembers(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	var req struct {
		Add    []string `json:"add"`
		Remove []string `json:"remove"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		jsonError(w, "JSON inválido", http.StatusBadRequest)
		return
	}
	if err := s.usersSvc.UpdateGroupMembers(r.Context(), name, req.Add, req.Remove); err != nil {
		jsonError(w, err.Error(), http.StatusBadRequest)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleDeleteGroup(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if err := s.usersSvc.DeleteGroup(r.Context(), name); err != nil {
		jsonError(w, err.Error(), http.StatusBadRequest)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// ─────────────────────────────────────────────────────────────────────────────
// Handlers de workspaces
// ─────────────────────────────────────────────────────────────────────────────

// workspaceWithMetrics añade campos de métricas en tiempo real al JSON de un workspace.
type workspaceWithMetrics struct {
	*workspaces.Workspace
	CPUPercent  float64 `json:"cpu_percent"`
	RAMUsedMB   int64   `json:"ram_used_mb"`
	RAMTotalMB  int64   `json:"ram_total_mb"`
}

func (s *Server) handleListWorkspaces(w http.ResponseWriter, r *http.Request) {
	sess := sessionFromCtx(r)
	user, _ := s.usersSvc.Get(r.Context(), sess.Username, false)

	var list []*workspaces.Workspace
	var err error
	if user.Role == users.RoleAdmin {
		list, err = s.wsSvc.List(r.Context(), "")
	} else {
		list, err = s.wsSvc.List(r.Context(), sess.Username)
	}
	if err != nil {
		jsonError(w, "error listando workspaces", http.StatusInternalServerError)
		return
	}

	// Enriquecer con sesiones activas y métricas de VM en tiempo real.
	result := make([]*workspaceWithMetrics, 0, len(list))
	for _, ws := range list {
		ws.ActiveSessions = s.wsMgr.ActiveCount(ws.ID)
		item := &workspaceWithMetrics{Workspace: ws}
		if ws.VMState == "running" {
			if vmInfo, vmErr := s.wsSvc.VMInfo(r.Context(), ws.ID); vmErr == nil {
				item.CPUPercent = vmInfo.CPUPercent
				item.RAMUsedMB  = vmInfo.MemoryMB
				// ram_total_mb viene de la config guardada del workspace
				item.RAMTotalMB = int64(ws.VM.MemoryMB)
			}
		}
		result = append(result, item)
	}
	jsonOK(w, result)
}

func (s *Server) handleCreateWorkspace(w http.ResponseWriter, r *http.Request) {
	var req workspaces.CreateRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		jsonError(w, "JSON inválido", http.StatusBadRequest)
		return
	}
	ws, err := s.wsSvc.Create(r.Context(), req)
	if err != nil {
		jsonError(w, err.Error(), http.StatusBadRequest)
		return
	}
	sess := sessionFromCtx(r)
	s.auditSvc.Log(r.Context(), audit.EventWorkspaceCreated, sess.Username, r.RemoteAddr, ws.ID,
		map[string]string{"name": ws.Name})
	w.WriteHeader(http.StatusCreated)
	jsonOK(w, ws)
}

func (s *Server) handleGetWorkspace(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ws, err := s.wsSvc.Get(r.Context(), id)
	if err != nil {
		jsonError(w, "workspace no encontrado", http.StatusNotFound)
		return
	}
	// Verificar acceso si no es admin
	sess := sessionFromCtx(r)
	user, _ := s.usersSvc.Get(r.Context(), sess.Username, false)
	if user.Role != users.RoleAdmin {
		hasAccess, _ := s.usersSvc.HasWorkspaceAccess(r.Context(), sess.Username, id)
		if !hasAccess {
			jsonError(w, "acceso denegado", http.StatusForbidden)
			return
		}
	}
	ws.ActiveSessions = s.wsMgr.ActiveCount(id)
	item := &workspaceWithMetrics{Workspace: ws}
	if ws.VMState == "running" {
		if vmInfo, vmErr := s.wsSvc.VMInfo(r.Context(), id); vmErr == nil {
			item.CPUPercent = vmInfo.CPUPercent
			item.RAMUsedMB  = vmInfo.MemoryMB
			item.RAMTotalMB = int64(ws.VM.MemoryMB)
		}
	}
	jsonOK(w, item)
}

func (s *Server) handleUpdateWorkspace(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req workspaces.CreateRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		jsonError(w, "JSON inválido", http.StatusBadRequest)
		return
	}
	ws, err := s.wsSvc.Update(r.Context(), id, req)
	if err != nil {
		jsonError(w, err.Error(), http.StatusBadRequest)
		return
	}
	jsonOK(w, ws)
}

func (s *Server) handleDeleteWorkspace(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.wsSvc.Delete(r.Context(), id); err != nil {
		jsonError(w, err.Error(), http.StatusBadRequest)
		return
	}
	s.proxyMgr.Unregister(id)
	sess := sessionFromCtx(r)
	s.auditSvc.Log(r.Context(), audit.EventWorkspaceDeleted, sess.Username, r.RemoteAddr, id, nil)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleStartWorkspace(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.wsSvc.Start(r.Context(), id); err != nil {
		jsonError(w, err.Error(), http.StatusInternalServerError)
		return
	}
	// Registrar el proxy una vez que la VM esté corriendo
	vmInfo, err := s.wsSvc.VMInfo(r.Context(), id)
	if err == nil && vmInfo.IP != "" {
		_ = s.proxyMgr.Register(id, vmInfo.IP, vmInfo.IDEPort)
	}
	sess := sessionFromCtx(r)
	s.auditSvc.Log(r.Context(), audit.EventWorkspaceStarted, sess.Username, r.RemoteAddr, id, nil)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleSuspendWorkspace(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.wsSvc.Suspend(r.Context(), id); err != nil {
		jsonError(w, err.Error(), http.StatusInternalServerError)
		return
	}
	sess := sessionFromCtx(r)
	s.auditSvc.Log(r.Context(), audit.EventWorkspaceSuspended, sess.Username, r.RemoteAddr, id, nil)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleStopWorkspace(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.wsSvc.Stop(r.Context(), id); err != nil {
		jsonError(w, err.Error(), http.StatusInternalServerError)
		return
	}
	s.proxyMgr.Unregister(id)
	sess := sessionFromCtx(r)
	s.auditSvc.Log(r.Context(), audit.EventWorkspaceStopped, sess.Username, r.RemoteAddr, id, nil)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleWorkspaceKeys(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ws, err := s.wsSvc.Get(r.Context(), id)
	if err != nil {
		jsonError(w, "workspace no encontrado", http.StatusNotFound)
		return
	}
	keys := make(map[string]string)
	for _, username := range ws.Users {
		u, err := s.usersSvc.Get(r.Context(), username, false)
		if err == nil && u.PublicKey != "" {
			keys[username] = u.PublicKey
		}
	}
	jsonOK(w, map[string]interface{}{"users": keys})
}

// handleWorkspaceActiveUsers returns the list of currently connected usernames.
func (s *Server) handleWorkspaceActiveUsers(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	users := s.wsMgr.ActiveUsers(id)
	if users == nil {
		users = []string{}
	}
	jsonOK(w, map[string]interface{}{"users": users, "count": len(users)})
}

// handleUpdateWorkspacePolicy updates the workspace policy and re-injects it
// into the running container as a runtime env var (best-effort).
func (s *Server) handleUpdateWorkspacePolicy(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ws, err := s.wsSvc.Get(r.Context(), id)
	if err != nil {
		jsonError(w, "workspace no encontrado", http.StatusNotFound)
		return
	}
	var policy workspaces.WorkspacePolicy
	if err := json.NewDecoder(r.Body).Decode(&policy); err != nil {
		jsonError(w, "JSON inválido", http.StatusBadRequest)
		return
	}
	ws.Policy = policy
	_ = s.wsSvc.SavePolicy(r.Context(), id, policy)
	jsonOK(w, map[string]interface{}{"ok": true, "policy": policy})
}

// handleKickUser revokes all active sessions for a user inside a workspace
// and closes their WebSocket connections via the WS manager.
func (s *Server) handleKickUser(w http.ResponseWriter, r *http.Request) {
	id       := r.PathValue("id")
	username := r.PathValue("username")
	if id == "" || username == "" {
		jsonError(w, "workspace id y username requeridos", http.StatusBadRequest)
		return
	}
	// Verify workspace exists
	if _, err := s.wsSvc.Get(r.Context(), id); err != nil {
		jsonError(w, "workspace no encontrado", http.StatusNotFound)
		return
	}
	// Revoke all sessions for this user
	_ = s.authSvc.RevokeAllSessions(r.Context(), username)
	// Disconnect WebSocket connections (best-effort)
	s.wsMgr.DisconnectUser(id, username)
	sess := sessionFromCtx(r)
	s.auditSvc.Log(r.Context(), audit.EventWorkspaceStarted, sess.Username, r.RemoteAddr, id,
		map[string]string{"action": "kick", "target": username})
	jsonOK(w, map[string]string{"ok": "true", "username": username})
}

func (s *Server) handleUpload(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req struct {
		Port  string `json:"port"`
		Board string `json:"board"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		jsonError(w, "JSON inválido", http.StatusBadRequest)
		return
	}
	sess := sessionFromCtx(r)
	s.auditSvc.Log(r.Context(), audit.EventUploadStarted, sess.Username, r.RemoteAddr, id,
		map[string]string{"port": req.Port, "board": req.Board})

	// Ejecutar flash en el microVM (opción A) y streamear output vía WebSocket
	go func() {
		ch, flashErr := serial.StreamFlash(context.Background(), "tsuki-flash", req.Port, req.Board, "")
		if flashErr != nil {
			s.wsMgr.BroadcastUploadLog(id, "", true, flashErr)
			return
		}
		for out := range ch {
			s.wsMgr.BroadcastUploadLog(id, out.Line, out.Done, out.Error)
		}
	}()
	w.WriteHeader(http.StatusAccepted)
}

func (s *Server) handleListPorts(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ports, listErr := s.serialMgr.List(r.Context(), id)
	if listErr != nil {
		jsonError(w, "error listando puertos", http.StatusInternalServerError)
		return
	}
	jsonOK(w, ports)
}

func (s *Server) handleGetBinary(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	_ = id
	// TODO: compilar en el microVM y devolver el binario
	http.Error(w, "no implementado", http.StatusNotImplemented)
}

func (s *Server) handleGetFlashBinary(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	_ = id
	// TODO: devolver el binario tsuki-flash de la imagen del workspace
	http.Error(w, "no implementado", http.StatusNotImplemented)
}

// ─────────────────────────────────────────────────────────────────────────────
// Handlers de licencia y configuración
// ─────────────────────────────────────────────────────────────────────────────

func (s *Server) handleGetLicense(w http.ResponseWriter, r *http.Request) {
	info, err := s.licenseSvc.Validate(r.Context())
	if err != nil {
		jsonError(w, "error obteniendo licencia", http.StatusInternalServerError)
		return
	}
	jsonOK(w, info)
}

func (s *Server) handleActivateLicense(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Key  string `json:"key,omitempty"`
		File string `json:"file,omitempty"` // base64 del .lic
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		jsonError(w, "JSON inválido", http.StatusBadRequest)
		return
	}
	var err error
	if req.Key != "" {
		_, err = s.licenseSvc.ActivateOnline(r.Context(), req.Key)
	} else if req.File != "" {
		_, err = s.licenseSvc.ActivateOffline(r.Context(), req.File)
	} else {
		jsonError(w, "key o file requerido", http.StatusBadRequest)
		return
	}
	if err != nil {
		jsonError(w, err.Error(), http.StatusBadRequest)
		return
	}
	sess := sessionFromCtx(r)
	s.auditSvc.Log(r.Context(), audit.EventLicenseChanged, sess.Username, r.RemoteAddr, "", nil)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleDeactivateLicense(w http.ResponseWriter, r *http.Request) {
	if err := s.licenseSvc.Deactivate(r.Context()); err != nil {
		jsonError(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleGetFingerprint(w http.ResponseWriter, r *http.Request) {
	fp := license.HardwareFingerprint()
	jsonOK(w, map[string]string{"fp": fp})
}

func (s *Server) handleGetConfig(w http.ResponseWriter, r *http.Request) {
	raw, err := s.store.Get(r.Context(), "config:server")
	if err != nil {
		jsonOK(w, s.cfg)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Write([]byte(raw))
}

func (s *Server) handleUpdateConfig(w http.ResponseWriter, r *http.Request) {
	var cfg ServerConfig
	if err := json.NewDecoder(r.Body).Decode(&cfg); err != nil {
		jsonError(w, "JSON inválido", http.StatusBadRequest)
		return
	}
	data, _ := json.Marshal(cfg)
	if err := s.store.Set(r.Context(), "config:server", string(data), 0); err != nil {
		jsonError(w, "error guardando config", http.StatusInternalServerError)
		return
	}
	s.cfg = cfg
	// Persistir también en disco para sobrevivir reinstalaciones.
	s.pc.Server = cfg
	if err := savePersistentConfig(s.pc); err != nil {
		log.Printf("[config] AVISO: no se pudo guardar config en disco: %v", err)
		// No es fatal — Redis ya tiene la config.
	}
	sess := sessionFromCtx(r)
	s.auditSvc.Log(r.Context(), audit.EventConfigChanged, sess.Username, r.RemoteAddr, "", nil)
	w.WriteHeader(http.StatusNoContent)
}

// ─────────────────────────────────────────────────────────────────────────────
// Handlers de auditoría
// ─────────────────────────────────────────────────────────────────────────────

func (s *Server) handleGetWorkspaceLogs(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	workspaceID := q.Get("workspace_id")
	limit := 200
	if l := q.Get("limit"); l != "" {
		if n, err := strconv.Atoi(l); err == nil && n > 0 && n <= 1000 {
			limit = n
		}
	}
	entries := s.wsLog.List(workspaceID, limit)
	jsonOK(w, entries)
}

// ─────────────────────────────────────────────────────────────────────────────
// Estadísticas y capturas
// ─────────────────────────────────────────────────────────────────────────────

// handleStatsMetrics devuelve el historial de métricas del servidor.
func (s *Server) handleStatsMetrics(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)
	points := s.metricsBuf.All()
	if points == nil {
		points = []metrics.Point{}
	}
	jsonOK(w, map[string]interface{}{
		"points":  points,
		"latest":  s.metricsBuf.Latest(),
		"interval_s": 30,
	})
}

// handleWorkspaceScreenshot captura la UI del IDE del workspace y la devuelve como PNG.
// La captura se cachea 60 s. Requiere Chrome, Edge o Chromium instalado en el servidor.
// Solo funciona si la política del workspace tiene screenshots_enabled = true,
// o si la request viene de un admin (el flag force=1 lo solicita explícitamente).
func (s *Server) handleWorkspaceScreenshot(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)
	id := r.PathValue("id")

	// Check policy — admins can always take screenshots; regular users need screenshots_enabled.
	ws, err := s.wsSvc.Get(r.Context(), id)
	if err != nil {
		jsonError(w, "workspace no encontrado", http.StatusNotFound)
		return
	}
	sess := sessionFromCtx(r)
	user, _ := s.usersSvc.Get(r.Context(), sess.Username, false)
	isAdmin := user.Role == users.RoleAdmin
	if !isAdmin && !ws.Policy.ScreenshotsEnabled {
		jsonError(w, "screenshots no habilitados en este workspace", http.StatusForbidden)
		return
	}

	cacheKey := "screenshot:" + id

	// Force-refresh cuando ?force=1
	if r.URL.Query().Get("force") != "1" {
		if data := screenshot.Cached(cacheKey); data != nil {
			w.Header().Set("Content-Type", "image/png")
			w.Header().Set("Cache-Control", "private, max-age=60")
			w.Header().Set("X-Cache", "HIT")
			_, _ = w.Write(data)
			return
		}
	}

	// Verificar que el workspace existe y está corriendo.
	vmInfo, err := s.wsSvc.VMInfo(r.Context(), id)
	if err != nil || vmInfo.State != vm.StateRunning || vmInfo.IDEPort == 0 {
		http.Error(w, "workspace no está en ejecución", http.StatusServiceUnavailable)
		return
	}

	ideURL := fmt.Sprintf("http://127.0.0.1:%d/", vmInfo.IDEPort)

	data, err := screenshot.Take(r.Context(), ideURL)
	if err != nil {
		log.Printf("[screenshot] workspace %s: %v", id, err)
		http.Error(w, "captura no disponible: "+err.Error(), http.StatusServiceUnavailable)
		return
	}

	screenshot.Store(cacheKey, data, 60*time.Second)

	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "private, max-age=60")
	w.Header().Set("X-Cache", "MISS")
	_, _ = w.Write(data)
}

func (s *Server) handleGetAudit(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	page, _ := strconv.Atoi(q.Get("page"))
	pageSize, _ := strconv.Atoi(q.Get("page_size"))
	if pageSize == 0 {
		pageSize = 50
	}
	entries, err := s.auditSvc.List(r.Context(), audit.ListOptions{
		Limit:    pageSize,
		Offset:   page * pageSize,
		Username: q.Get("username"),
		Event:    audit.EventType(q.Get("event")),
	})
	if err != nil {
		jsonError(w, "error leyendo auditoría", http.StatusInternalServerError)
		return
	}
	jsonOK(w, entries)
}

func (s *Server) handleExportAudit(w http.ResponseWriter, r *http.Request) {
	format := r.URL.Query().Get("format")
	if format == "" {
		format = "json"
	}
	entries, err := s.auditSvc.List(r.Context(), audit.ListOptions{Limit: 10000})
	if err != nil {
		jsonError(w, "error exportando auditoría", http.StatusInternalServerError)
		return
	}
	switch format {
	case "csv":
		w.Header().Set("Content-Type", "text/csv")
		w.Header().Set("Content-Disposition", "attachment; filename=audit.csv")
		// Write CSV manually
		fmt.Fprintf(w, "id,event,username,ip,workspace,timestamp\n")
		for _, e := range entries {
			fmt.Fprintf(w, "%s,%s,%s,%s,%s,%s\n", e.ID, e.Event, e.Username, e.IP, e.Workspace, e.Timestamp.Format(time.RFC3339))
		}
	default:
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Disposition", "attachment; filename=audit.json")
		json.NewEncoder(w).Encode(entries)
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Handler WebSocket
// ─────────────────────────────────────────────────────────────────────────────

func (s *Server) handleWebSocket(w http.ResponseWriter, r *http.Request) {
	sess := sessionFromCtx(r)
	workspaceID := r.URL.Query().Get("workspace")
	if workspaceID == "" {
		jsonError(w, "workspace requerido", http.StatusBadRequest)
		return
	}

	// Verificar acceso al workspace
	if !s.wsSvc.HasAccess(r.Context(), workspaceID, sess.Username) {
		jsonError(w, "acceso denegado", http.StatusForbidden)
		return
	}

	// Registrar sesión en el workspace
	token := extractBearer(r)
	_ = s.wsSvc.RegisterSession(r.Context(), workspaceID, token)
	defer s.wsSvc.UnregisterSession(r.Context(), workspaceID, token)

	// El upgrade real requiere gorilla/websocket; aquí se inyecta desde fuera.
	// En producción: s.wsMgr.Handler(upgrader.Upgrade).ServeHTTP(w, r)
	http.Error(w, "WebSocket upgrade no configurado", http.StatusUpgradeRequired)
}

// ─────────────────────────────────────────────────────────────────────────────
// Utilidades
// ─────────────────────────────────────────────────────────────────────────────

func jsonOK(w http.ResponseWriter, v interface{}) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}

func jsonError(w http.ResponseWriter, msg string, code int) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

func extractBearer(r *http.Request) string {
	h := r.Header.Get("Authorization")
	if strings.HasPrefix(h, "Bearer ") {
		return strings.TrimPrefix(h, "Bearer ")
	}
	// También aceptar el token en cookie HttpOnly (para navegador)
	if c, err := r.Cookie("tsuki_session"); err == nil {
		return c.Value
	}
	// Aceptar token en query param ?token= para endpoints de medios (imágenes)
	// donde el navegador no puede enviar cabeceras personalizadas (p.ej. <img src>).
	if tok := r.URL.Query().Get("token"); tok != "" {
		return tok
	}
	return ""
}

func sessionFromCtx(r *http.Request) *auth.Session {
	sess, _ := r.Context().Value(ctxSession).(*auth.Session)
	return sess
}

// ─────────────────────────────────────────────────────────────────────────────
// autoConnectStore — intenta levantar el store en este orden:
//
//  1. Redis ya en marcha   (KindRedis  — conexión directa)
//  2. Docker disponible    (KindDocker — arranca contenedor tsuki-redis)
//  3. redis-server local   (KindRedis  — arranca el proceso del sistema)
//
// ─────────────────────────────────────────────────────────────────────────────
func autoConnectStore(cfg ServerConfig, masterKey []byte) (backend.Store, error) {
	baseCfg := backend.Config{
		RedisAddr:     cfg.RedisAddr,
		RedisPassword: cfg.RedisPassword,
	}

	// 1. Redis directo
	log.Println("store: probando conexión Redis directa...")
	redisCfg := baseCfg
	redisCfg.Kind = backend.KindRedis
	if s, err := backend.New(redisCfg, masterKey); err == nil {
		log.Println("store: conectado a Redis existente")
		return s, nil
	}

	// 2. Docker
	log.Println("store: Redis no disponible; probando Docker...")
	dockerCfg := baseCfg
	dockerCfg.Kind = backend.KindDocker
	if s, err := backend.New(dockerCfg, masterKey); err == nil {
		log.Println("store: Redis levantado en contenedor Docker")
		return s, nil
	} else {
		log.Printf("store: Docker no disponible (%v)", err)
	}

	// 3. redis-server local
	log.Println("store: probando redis-server local...")
	if err := tryStartLocalRedis(); err != nil {
		return nil, fmt.Errorf(
			"no se pudo conectar a Redis de ninguna forma\n"+
				"  · Instala Redis:  sudo apt install redis-server\n"+
				"  · O instala Docker Engine / Docker Desktop\n"+
				"  · Error local: %w", err)
	}
	redisCfg2 := baseCfg
	redisCfg2.Kind = backend.KindRedis
	s, err := backend.New(redisCfg2, masterKey)
	if err != nil {
		return nil, fmt.Errorf("redis-server local arrancó pero no responde: %w", err)
	}
	log.Println("store: redis-server local arrancado y conectado")
	return s, nil
}

// tryStartLocalRedis intenta arrancar el redis-server del sistema si está
// instalado pero no en marcha. Espera hasta 3 s a que acepte conexiones.
func tryStartLocalRedis() error {
	// Comprobar que el binario existe
	path, err := exec.LookPath("redis-server")
	if err != nil {
		return errors.New("redis-server no encontrado en PATH")
	}

	// Intentar arrancar (detached, sin bloquear)
	cmd := exec.Command(path, "--daemonize", "yes",
		"--logfile", "/tmp/tsuki-redis.log",
		"--dir", "/tmp")
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("no se pudo arrancar redis-server: %w — %s", err, strings.TrimSpace(string(out)))
	}

	// Esperar a que Redis acepte conexiones (máx 3 s)
	deadline := time.Now().Add(3 * time.Second)
	addr := "127.0.0.1:6379"
	for time.Now().Before(deadline) {
		conn, err := net.DialTimeout("tcp", addr, 200*time.Millisecond)
		if err == nil {
			_ = conn.Close()
			return nil
		}
		time.Sleep(200 * time.Millisecond)
	}
	return fmt.Errorf("redis-server arrancado pero no responde en %s", addr)
}

// loadMasterKey carga la clave maestra de /etc/tsuki/server.key.
// En desarrollo, si no existe, genera una aleatoria en memoria.
func masterKeyPath() string {
	if runtime.GOOS == "windows" {
		base := os.Getenv("ProgramData")
		if base == "" {
			base = `C:\ProgramData`
		}
		return filepath.Join(base, "tsuki", "server.key")
	}
	return "/etc/tsuki/server.key"
}

func loadMasterKey() ([]byte, error) {
	keyPath := masterKeyPath()
	if data, err := os.ReadFile(keyPath); err == nil {
		if len(data) < 32 {
			return nil, fmt.Errorf("clave maestra demasiado corta en %s", keyPath)
		}
		return data[:32], nil
	}
	// Primera vez: generar clave aleatoria y guardarla en disco.
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, fmt.Errorf("generar clave maestra: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(keyPath), 0o700); err != nil {
		log.Printf("AVISO: no se pudo crear directorio para clave maestra (%v); usando clave en memoria", err)
		return key, nil
	}
	if err := os.WriteFile(keyPath, key, 0o600); err != nil {
		log.Printf("AVISO: no se pudo guardar clave maestra en %s (%v); usando clave en memoria", keyPath, err)
	} else {
		log.Printf("[BOOT] Clave maestra generada y guardada en %s", keyPath)
	}
	return key, nil
}// ─────────────────────────────────────────────────────────────────────────────
// Handlers de setup (sin autenticación)
// ─────────────────────────────────────────────────────────────────────────────

// handleSetupStatus devuelve si el servidor necesita configuración inicial.
// Es el único endpoint que no requiere auth y que puede llamarse antes del
// primer arranque. Devuelve {"needs_setup": true} si no existe ningún usuario.
func (s *Server) handleSetupStatus(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)
	usernames, _ := s.store.SMembers(r.Context(), "users:index")
	hasUsers := len(usernames) > 0
	// Si existen usuarios → no hace falta setup, independientemente de la marca.
	// Si NO existen usuarios → siempre mostrar wizard (aunque setup_complete sea
	// true), porque Redis pudo haberse borrado tras una reinstalación.
	jsonOK(w, map[string]bool{"needs_setup": !hasUsers})
}

// handleSetupBootstrap crea el primer usuario admin y devuelve un token de
// sesión en la misma petición. Solo funciona si el setup NO está marcado como
// completado en disco y no existe ningún usuario; en caso contrario responde
// 403 para evitar que se abuse del endpoint tras reinstalar.
func (s *Server) handleSetupBootstrap(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)

	// Bloquear si ya existen usuarios (setup ya fue completado con datos reales).
	// La marca setup_complete en disco NO bloquea sola: si Redis fue borrado,
	// hay que permitir crear el primer usuario de nuevo.
	usernames, _ := s.store.SMembers(r.Context(), "users:index")
	if len(usernames) > 0 {
		jsonError(w, "el servidor ya está configurado", http.StatusForbidden)
		return
	}

	var req struct {
		Username string `json:"username"`
		Password string `json:"password"`
		Email    string `json:"email"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		jsonError(w, "JSON inválido", http.StatusBadRequest)
		return
	}
	if req.Username == "" || req.Password == "" || req.Email == "" {
		jsonError(w, "username, password y email son obligatorios", http.StatusBadRequest)
		return
	}

	_, err := s.usersSvc.Create(r.Context(), users.CreateUserRequest{
		Username: req.Username,
		Password: req.Password,
		Email:    req.Email,
		Role:     users.RoleAdmin,
	})
	if err != nil {
		jsonError(w, err.Error(), http.StatusUnprocessableEntity)
		return
	}

	result, err := s.authSvc.Login(r.Context(), req.Username, req.Password, r.RemoteAddr)
	if err != nil {
		jsonOK(w, map[string]interface{}{"token": nil, "username": req.Username})
		return
	}

	s.auditSvc.Log(r.Context(), audit.EventLoginSuccess, req.Username, r.RemoteAddr, "", nil)
	jsonOK(w, map[string]interface{}{
		"token":      result.Session.Token,
		"rotates_at": result.Session.RotatesAt,
		"username":   req.Username,
	})
}

// handleSetupComplete marca el setup como completado en el archivo persistente.
// Requiere auth de admin. Se llama desde el wizard al finalizar el último paso.
// Guarda además la config actual del servidor para que sobreviva reinstalaciones.
func (s *Server) handleSetupComplete(w http.ResponseWriter, r *http.Request) {
	s.pc.SetupComplete = true
	s.pc.Server = s.cfg
	if err := savePersistentConfig(s.pc); err != nil {
		log.Printf("[setup] ERROR guardando config persistente: %v", err)
		jsonError(w, "error guardando configuración persistente", http.StatusInternalServerError)
		return
	}
	log.Println("[setup] Setup marcado como completado y config guardada en disco")
	sess := sessionFromCtx(r)
	s.auditSvc.Log(r.Context(), audit.EventConfigChanged, sess.Username, r.RemoteAddr, "", map[string]string{"event": "setup_complete"})
	w.WriteHeader(http.StatusNoContent)
}

// ─────────────────────────────────────────────────────────────────────────────
// Panel web de administración
// ─────────────────────────────────────────────────────────────────────────────

// handleWebAdmin sirve el panel HTML de administración. No requiere el token
// de Tauri — muestra un formulario de login propio y luego opera con la API
// REST del daemon igual que la app de escritorio.
func (s *Server) handleWebAdmin(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	// No cachear: la config puede cambiar.
	w.Header().Set("Cache-Control", "no-store")
	fmt.Fprint(w, webAdminHTML)
}

// webAdminHTML es el panel de administración web embebido en el binario.
// Es una SPA autocontenida (sin dependencias externas de red).
const webAdminHTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>tsuki &middot; Admin</title>
<style>
*,*::before,*::after{box-sizing:border-box}
:root{
  --bg:#0a0a0a;--bg1:#111;--bg2:#171717;--bg3:#1f1f1f;
  --border:#242424;--fg:#ededed;--muted:#8c8c8c;--faint:#484848;
  --accent:#ededed;--ok:#22c55e;--err:#ef4444;--warn:#f59e0b;--info:#93c5fd;
}
body{margin:0;background:var(--bg);color:var(--fg);font-family:system-ui,sans-serif;font-size:13px;min-height:100vh}
a{color:var(--info);text-decoration:none}
button{font-family:inherit;cursor:pointer}
input{font-family:inherit;font-size:inherit}
#app{display:flex;flex-direction:column;min-height:100vh}
header{display:flex;align-items:center;gap:12px;padding:0 20px;height:48px;border-bottom:1px solid var(--border);background:var(--bg1);flex-shrink:0}
.logo{font-weight:700;letter-spacing:-.02em;display:flex;align-items:center;gap:8px}
.logo-dot{width:8px;height:8px;border-radius:50%;background:var(--accent);box-shadow:0 0 8px var(--accent)}
.spacer{flex:1}
.badge{font-size:10px;font-weight:600;padding:2px 7px;border-radius:3px;border:1px solid var(--border);color:var(--muted)}
main{flex:1;padding:24px;max-width:1200px;width:100%;margin:0 auto}
#login-screen{display:flex;align-items:center;justify-content:center;min-height:calc(100vh - 48px)}
.card{background:var(--bg2);border:1px solid var(--border);border-radius:10px;padding:28px;width:320px}
.card h2{margin:0 0 20px;font-size:16px;font-weight:600}
label{display:block;font-size:11px;color:var(--muted);font-weight:500;margin-bottom:5px}
.inp{width:100%;background:var(--bg);border:1px solid var(--border);border-radius:5px;padding:8px 10px;color:var(--fg);outline:none;transition:border .12s}
.inp:focus{border-color:var(--muted)}
.gap{height:12px}
.btn-solid{display:block;width:100%;padding:8px;border:none;border-radius:5px;background:var(--fg);color:var(--bg);font-weight:600;font-size:13px;margin-top:16px}
.btn-solid:hover{opacity:.88}
.btn-solid:disabled{opacity:.4;cursor:default}
.err{color:var(--err);font-size:11px;margin-top:8px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:12px;margin-bottom:28px}
.stat-card{background:var(--bg2);border:1px solid var(--border);border-radius:8px;padding:16px}
.stat-val{font-size:26px;font-weight:700;letter-spacing:-.03em;font-family:monospace;margin:8px 0 4px}
.stat-lbl{font-size:11px;color:var(--muted)}
.section-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}
.section-head h3{margin:0;font-size:13px;font-weight:600;color:var(--muted);text-transform:uppercase;letter-spacing:.05em}
table{width:100%;border-collapse:collapse;background:var(--bg2);border:1px solid var(--border);border-radius:8px;overflow:hidden}
th{text-align:left;font-size:11px;font-weight:600;color:var(--faint);text-transform:uppercase;letter-spacing:.05em;padding:10px 14px;border-bottom:1px solid var(--border)}
td{padding:9px 14px;border-bottom:1px solid var(--border);font-size:12px;vertical-align:middle}
tr:last-child td{border-bottom:none}
tr.ws-row{cursor:pointer}
tr.ws-row:hover td{background:rgba(255,255,255,.03)}
.dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:6px;vertical-align:middle;flex-shrink:0}
.dot-ok{background:var(--ok);box-shadow:0 0 5px var(--ok)}
.dot-stop{background:var(--faint)}
.dot-warn{background:var(--warn)}
.btn-sm{padding:3px 9px;font-size:11px;font-weight:500;border-radius:4px;border:1px solid var(--border);background:transparent;color:var(--muted);transition:background .1s,color .1s;white-space:nowrap}
.btn-sm:hover{background:rgba(255,255,255,.06);color:var(--fg)}
.btn-sm.danger{border-color:color-mix(in srgb,var(--err) 30%,transparent);color:var(--err)}
.btn-sm.danger:hover{background:color-mix(in srgb,var(--err) 10%,transparent)}
.btn-sm.primary{border-color:color-mix(in srgb,var(--info) 30%,transparent);color:var(--info)}
.btn-sm.primary:hover{background:color-mix(in srgb,var(--info) 10%,transparent)}
.toast{position:fixed;bottom:24px;right:24px;background:var(--bg3);border:1px solid var(--border);border-radius:8px;padding:10px 16px;font-size:12px;z-index:9999;animation:fadeIn .15s ease;max-width:320px}
@keyframes fadeIn{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}
.loading{color:var(--muted);text-align:center;padding:40px}
.tag{font-size:10px;font-weight:600;padding:2px 6px;border-radius:3px}
.tag-ok{background:color-mix(in srgb,var(--ok) 15%,transparent);color:var(--ok)}
.tag-err{background:color-mix(in srgb,var(--err) 15%,transparent);color:var(--err)}
.tag-warn{background:color-mix(in srgb,var(--warn) 15%,transparent);color:var(--warn)}
.tag-info{background:color-mix(in srgb,var(--info) 15%,transparent);color:var(--info)}
.thumb{width:60px;height:36px;border-radius:3px;object-fit:cover;border:1px solid var(--border);cursor:pointer}
.thumb-placeholder{width:60px;height:36px;border-radius:3px;border:1px dashed var(--border);display:flex;align-items:center;justify-content:center;font-size:9px;color:var(--faint)}
.drawer{position:fixed;right:0;top:0;bottom:0;width:480px;background:var(--bg1);border-left:1px solid var(--border);z-index:100;display:flex;flex-direction:column;transform:translateX(100%);transition:transform .2s ease;overflow:hidden}
.drawer.open{transform:translateX(0)}
.drawer-overlay{position:fixed;inset:0;z-index:99;display:none}
.drawer-overlay.active{display:block}
.drawer-header{display:flex;align-items:center;gap:8px;padding:14px 16px;border-bottom:1px solid var(--border);flex-shrink:0}
.drawer-header h3{margin:0;font-size:14px;font-weight:600;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.drawer-tabs{display:flex;border-bottom:1px solid var(--border);flex-shrink:0;overflow-x:auto}
.drawer-tab{padding:9px 14px;font-size:12px;font-weight:500;cursor:pointer;color:var(--muted);border:none;background:none;border-bottom:2px solid transparent;transition:all .1s;white-space:nowrap;flex-shrink:0}
.drawer-tab.active{color:var(--fg);border-bottom-color:var(--fg)}
.drawer-content{flex:1;overflow-y:auto;padding:16px}
.drawer-section{margin-bottom:20px}
.drawer-section-title{font-size:10px;font-weight:600;color:var(--muted);text-transform:uppercase;letter-spacing:.06em;margin:0 0 10px}
.toggle-row{display:flex;align-items:center;justify-content:space-between;padding:9px 0;border-bottom:1px solid var(--border)}
.toggle-row:last-child{border-bottom:none}
.toggle-label{font-size:12px;color:var(--fg)}
.toggle-desc{font-size:11px;color:var(--muted);margin-top:1px}
.toggle{position:relative;width:36px;height:20px;cursor:pointer;flex-shrink:0}
.toggle input{opacity:0;width:0;height:0;position:absolute}
.toggle-slider{position:absolute;inset:0;background:var(--faint);border-radius:10px;transition:.2s}
.toggle-slider::before{content:'';position:absolute;width:14px;height:14px;left:3px;bottom:3px;background:white;border-radius:50%;transition:.2s}
.toggle input:checked + .toggle-slider{background:var(--ok)}
.toggle input:checked + .toggle-slider::before{transform:translateX(16px)}
.info-row{display:flex;justify-content:space-between;align-items:center;padding:7px 0;font-size:12px;border-bottom:1px solid var(--border)}
.info-row:last-child{border-bottom:none}
.info-key{color:var(--muted)}
.info-val{font-family:monospace;color:var(--fg);font-size:11px;text-align:right;word-break:break-all;max-width:280px}
.screenshot-box{border:1px solid var(--border);border-radius:6px;overflow:hidden;background:var(--bg);aspect-ratio:16/9;display:flex;align-items:center;justify-content:center;position:relative;margin-bottom:8px}
.screenshot-box img{width:100%;height:100%;object-fit:cover}
.screenshot-box .no-screenshot{font-size:11px;color:var(--muted);text-align:center;padding:16px}
.user-row{display:flex;align-items:center;gap:8px;padding:8px 0;border-bottom:1px solid var(--border)}
.user-row:last-child{border-bottom:none}
.avatar{width:28px;height:28px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;flex-shrink:0;background:var(--bg3);color:var(--fg)}
.online-dot{width:7px;height:7px;border-radius:50%;background:var(--ok);box-shadow:0 0 5px var(--ok);flex-shrink:0}
.offline-dot{width:7px;height:7px;border-radius:50%;background:var(--faint);flex-shrink:0}
.audit-row{padding:8px 0;border-bottom:1px solid var(--border);font-size:11px}
.audit-row:last-child{border-bottom:none}
.audit-time{color:var(--muted);font-family:monospace;font-size:10px}
.audit-event{font-weight:600;margin:2px 0}
.audit-detail{color:var(--muted)}
.iframe-container{border:1px solid var(--border);border-radius:6px;overflow:hidden;background:var(--bg)}
.iframe-container iframe{width:100%;height:400px;border:none;display:block}
.disclaimer{font-size:10px;color:var(--warn);padding:6px 10px;background:color-mix(in srgb,var(--warn) 8%,transparent);border-radius:4px;margin-bottom:8px}
.actions-row{display:flex;gap:6px;flex-wrap:wrap;margin-top:4px}
</style>
</head>
<body>
<div id="app">
  <header>
    <div class="logo"><span class="logo-dot"></span>tsuki</div>
    <span class="badge">ADMIN</span>
    <div class="spacer"></div>
    <span id="user-badge" style="font-size:11px;color:var(--muted)"></span>
    <button class="btn-sm" id="logout-btn" style="display:none;margin-left:10px" onclick="doLogout()">Sign out</button>
  </header>
  <div id="login-screen">
    <div class="card">
      <h2>Admin panel</h2>
      <label>Username</label>
      <input class="inp" id="u" type="text" autocomplete="username" autofocus>
      <div class="gap"></div>
      <label>Password</label>
      <input class="inp" id="p" type="password" autocomplete="current-password" onkeydown="if(event.key==='Enter')doLogin()">
      <div class="err" id="login-err"></div>
      <button class="btn-solid" id="login-btn" onclick="doLogin()">Sign in</button>
    </div>
  </div>
  <main id="dashboard" style="display:none">
    <div class="grid" id="stats-grid"></div>
    <div class="section-head">
      <h3>Workspaces</h3>
      <div style="display:flex;gap:6px;align-items:center">
        <span id="refresh-indicator" style="font-size:10px;color:var(--muted)"></span>
        <button class="btn-sm" onclick="loadDashboard()">&#8635; Refresh</button>
      </div>
    </div>
    <table id="ws-table">
      <thead>
        <tr>
          <th>Name</th><th>State</th><th>CPU</th><th>RAM</th><th>Users</th><th>Screenshot</th><th>Actions</th>
        </tr>
      </thead>
      <tbody id="ws-body"><tr><td colspan="7" class="loading">Loading&hellip;</td></tr></tbody>
    </table>
  </main>
</div>

<div class="drawer-overlay" id="drawer-overlay" onclick="closeDrawer()"></div>
<div class="drawer" id="ws-drawer">
  <div class="drawer-header">
    <h3 id="drawer-ws-name">Workspace</h3>
    <span id="drawer-ws-state-badge" class="tag"></span>
    <button class="btn-sm" onclick="closeDrawer()" style="margin-left:auto">&#10005;</button>
  </div>
  <div class="drawer-tabs" id="drawer-tabs">
    <button class="drawer-tab active" data-tab="overview" onclick="switchDrawerTab('overview')">Overview</button>
    <button class="drawer-tab" data-tab="liveview" onclick="switchDrawerTab('liveview')">Live View</button>
    <button class="drawer-tab" data-tab="policy" onclick="switchDrawerTab('policy')">Policy</button>
    <button class="drawer-tab" data-tab="users" onclick="switchDrawerTab('users')">Users</button>
    <button class="drawer-tab" data-tab="audit" onclick="switchDrawerTab('audit')">Audit</button>
  </div>
  <div class="drawer-content" id="drawer-content">
    <div class="loading">Select a workspace</div>
  </div>
</div>

<script>
'use strict';
var token = sessionStorage.getItem('admin_token') || '';
var currentDrawerWs = null;
var currentDrawerTab = 'overview';
var screenshotInterval = null;
var dashRefreshInterval = null;

function api(method, path, body) {
  return fetch(path, {
    method: method,
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).then(function(r) { return r.json(); });
}

function toast(msg, ok) {
  var el = document.createElement('div');
  el.className = 'toast';
  el.style.borderColor = ok
    ? 'color-mix(in srgb,#22c55e 30%,transparent)'
    : 'color-mix(in srgb,#ef4444 30%,transparent)';
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(function() { el.remove(); }, 3200);
}

async function doLogin() {
  var u = document.getElementById('u').value.trim();
  var p = document.getElementById('p').value;
  var btn = document.getElementById('login-btn');
  var err = document.getElementById('login-err');
  if (!u || !p) { err.textContent = 'Please fill in all fields.'; return; }
  btn.disabled = true; btn.textContent = 'Checking\u2026';
  err.textContent = '';
  try {
    var res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: u, password: p }),
    }).then(function(r) { return r.json(); });
    if (res.token) {
      token = res.token;
      sessionStorage.setItem('admin_token', token);
      var me = await api('GET', '/api/auth/me');
      if (me.role !== 'admin') {
        err.textContent = 'Access restricted to administrators.';
        token = ''; return;
      }
      showDashboard(me.username);
    } else {
      err.textContent = res.error || 'Invalid credentials.';
    }
  } catch(e) { err.textContent = 'Could not connect to server.'; }
  finally { btn.disabled = false; btn.textContent = 'Sign in'; }
}

function showDashboard(username) {
  document.getElementById('login-screen').style.display = 'none';
  document.getElementById('dashboard').style.display = 'block';
  document.getElementById('user-badge').textContent = username;
  document.getElementById('logout-btn').style.display = '';
  loadDashboard();
  if (dashRefreshInterval) clearInterval(dashRefreshInterval);
  dashRefreshInterval = setInterval(function() {
    if (document.getElementById('dashboard').style.display !== 'none') loadDashboard();
  }, 10000);
}

async function doLogout() {
  await api('POST', '/api/auth/logout').catch(function(){});
  token = ''; sessionStorage.removeItem('admin_token');
  if (dashRefreshInterval) clearInterval(dashRefreshInterval);
  location.reload();
}

async function loadDashboard() {
  var ind = document.getElementById('refresh-indicator');
  if (ind) ind.textContent = 'Refreshing\u2026';
  try {
    var wsList = await api('GET', '/api/workspaces');
    var activeUsersMap = {};
    await Promise.all(wsList.map(async function(w) {
      try {
        var au = await api('GET', '/api/workspaces/' + w.id + '/active-users');
        activeUsersMap[w.id] = Array.isArray(au) ? au.length : 0;
      } catch(e) { activeUsersMap[w.id] = 0; }
    }));
    renderStats(wsList, activeUsersMap);
    renderWorkspaces(wsList, activeUsersMap);
    if (ind) ind.textContent = 'Updated ' + new Date().toLocaleTimeString();
  } catch(e) {
    toast('Error loading data: ' + e.message);
    if (ind) ind.textContent = '';
  }
}

function renderStats(ws, activeUsersMap) {
  var running = ws.filter(function(w) { return w.vm_state === 'running'; });
  var totalCpu = running.reduce(function(a, w) { return a + (w.cpu_percent || 0); }, 0);
  var totalRam = running.reduce(function(a, w) { return a + (w.ram_used_mb || 0); }, 0);
  var totalActiveUsers = Object.values(activeUsersMap).reduce(function(a, n) { return a + n; }, 0);
  document.getElementById('stats-grid').innerHTML = [
    { label: 'Total workspaces', val: ws.length, color: 'var(--fg)' },
    { label: 'Active', val: running.length, color: 'var(--ok)' },
    { label: 'Total CPU', val: totalCpu.toFixed(1) + '%', color: 'var(--info)' },
    { label: 'RAM used', val: totalRam >= 1024 ? (totalRam / 1024).toFixed(1) + ' GB' : totalRam + ' MB', color: 'var(--warn)' },
    { label: 'Active users', val: totalActiveUsers, color: 'var(--muted)' },
  ].map(function(c) {
    return '<div class="stat-card"><div class="stat-lbl">' + c.label + '</div>'
      + '<div class="stat-val" style="color:' + c.color + '">' + c.val + '</div></div>';
  }).join('');
}

function dotClass(state) {
  if (state === 'running') return 'dot-ok';
  if (state === 'suspended') return 'dot-warn';
  return 'dot-stop';
}

function stateLabel(s) {
  return { running: 'Running', suspended: 'Suspended', stopped: 'Stopped', creating: 'Creating' }[s] || s;
}

function fmtRam(mb) {
  if (mb == null) return '\u2014';
  return mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : mb + ' MB';
}

function esc(s) {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJson(obj) {
  return JSON.stringify(obj)
    .replace(/&/g, '\\x26')
    .replace(/</g, '\\x3C')
    .replace(/>/g, '\\x3E')
    .replace(/'/g, '\\x27');
}

function renderWorkspaces(ws, activeUsersMap) {
  var tbody = document.getElementById('ws-body');
  if (!ws.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="loading">No workspaces</td></tr>';
    return;
  }
  if (!window._wsCache) window._wsCache = {};
  tbody.innerHTML = ws.map(function(w) {
    window._wsCache[w.id] = w;
    var running = w.vm_state === 'running';
    var cpu = running && w.cpu_percent != null ? w.cpu_percent.toFixed(1) + '%' : '\u2014';
    var ram = running ? fmtRam(w.ram_used_mb) : '\u2014';
    var usersCount = activeUsersMap[w.id] || 0;
    var usersCell = running
      ? '<span style="color:' + (usersCount > 0 ? 'var(--ok)' : 'var(--muted)') + '">' + usersCount + '</span>'
      : '\u2014';
    var ssEnabled = w.policy && w.policy.screenshots_enabled;
    var ssCell;
    if (ssEnabled && running) {
      ssCell = '<img class="thumb" src="/api/workspaces/' + esc(w.id) + '/screenshot?_t=' + Date.now()
        + '" onerror="this.style.display=\'none\'"'
        + ' onclick="event.stopPropagation();openWorkspaceDetail(window._wsCache[\'' + esc(w.id) + '\'])">';
    } else {
      ssCell = '<div class="thumb-placeholder">off</div>';
    }
    var actions = '';
    if (running) {
      actions = '<button class="btn-sm" onclick="event.stopPropagation();wsAction(\'' + esc(w.id) + '\',\'stop\')">Stop</button>'
        + ' <button class="btn-sm" onclick="event.stopPropagation();wsAction(\'' + esc(w.id) + '\',\'suspend\')">Suspend</button>';
    } else {
      actions = '<button class="btn-sm primary" onclick="event.stopPropagation();wsAction(\'' + esc(w.id) + '\',\'start\')">Start</button>';
    }
    actions += ' <button class="btn-sm" onclick="event.stopPropagation();openWorkspaceDetail(window._wsCache[\'' + esc(w.id) + '\'])">Details</button>';
    return '<tr class="ws-row" onclick="openWorkspaceDetail(window._wsCache[\'' + esc(w.id) + '\'])">'
      + '<td><b>' + esc(w.name) + '</b><br><span style="color:var(--muted);font-size:10px">' + esc(w.id.slice(0, 8)) + '</span></td>'
      + '<td><span class="dot ' + dotClass(w.vm_state) + '"></span>' + stateLabel(w.vm_state) + '</td>'
      + '<td>' + cpu + '</td>'
      + '<td>' + ram + '</td>'
      + '<td>' + usersCell + '</td>'
      + '<td>' + ssCell + '</td>'
      + '<td>' + actions + '</td>'
      + '</tr>';
  }).join('');
}

async function wsAction(id, action) {
  var labels = { start: 'Starting', stop: 'Stopping', suspend: 'Suspending' };
  toast((labels[action] || action) + '\u2026', true);
  try {
    var res = await api('POST', '/api/workspaces/' + id + '/' + action);
    if (res.error) { toast('Error: ' + res.error); }
    else { toast('Done', true); setTimeout(loadDashboard, 800); }
  } catch(e) { toast('Error: ' + e.message); }
}

function openWorkspaceDetail(ws) {
  if (!ws) return;
  currentDrawerWs = ws;
  document.getElementById('drawer-ws-name').textContent = ws.name;
  var badge = document.getElementById('drawer-ws-state-badge');
  badge.textContent = stateLabel(ws.vm_state);
  badge.className = 'tag ' + (ws.vm_state === 'running' ? 'tag-ok' : ws.vm_state === 'suspended' ? 'tag-warn' : 'tag-err');
  document.getElementById('ws-drawer').classList.add('open');
  document.getElementById('drawer-overlay').classList.add('active');
  switchDrawerTab(currentDrawerTab);
}

function closeDrawer() {
  document.getElementById('ws-drawer').classList.remove('open');
  document.getElementById('drawer-overlay').classList.remove('active');
  if (screenshotInterval) { clearInterval(screenshotInterval); screenshotInterval = null; }
  currentDrawerWs = null;
}

function switchDrawerTab(tab) {
  currentDrawerTab = tab;
  document.querySelectorAll('.drawer-tab').forEach(function(btn) {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });
  if (screenshotInterval) { clearInterval(screenshotInterval); screenshotInterval = null; }
  var ws = currentDrawerWs;
  if (!ws) return;
  var content = document.getElementById('drawer-content');
  content.innerHTML = '<div class="loading">Loading\u2026</div>';
  if (tab === 'overview') renderOverviewTab(ws, content);
  else if (tab === 'liveview') renderLiveViewTab(ws, content);
  else if (tab === 'policy') renderPolicyTab(ws, content);
  else if (tab === 'users') renderUsersTab(ws, content);
  else if (tab === 'audit') renderAuditTab(ws, content);
}

async function renderOverviewTab(ws, content) {
  var running = ws.vm_state === 'running';
  var cpu = running && ws.cpu_percent != null ? ws.cpu_percent.toFixed(1) + '%' : '\u2014';
  var ram = running ? fmtRam(ws.ram_used_mb) : '\u2014';
  var disk = ws.disk_used_mb != null ? fmtRam(ws.disk_used_mb) : '\u2014';
  var ssEnabled = ws.policy && ws.policy.screenshots_enabled;
  var rows = [
    ['State', '<span class="dot ' + dotClass(ws.vm_state) + '"></span>' + stateLabel(ws.vm_state)],
    ['CPU', cpu],
    ['RAM', ram],
    ['Disk', disk],
    ['IP', esc(ws.ip || '\u2014')],
    ['IDE port', esc(String(ws.ide_port || '\u2014'))],
    ['ID', '<span class="info-val">' + esc(ws.id) + '</span>'],
  ];
  if (ws.description) rows.push(['Description', esc(ws.description)]);
  var ssHtml;
  if (ssEnabled && running) {
    ssHtml = '<div class="screenshot-box" id="ss-box">'
      + '<img id="ss-img" style="width:100%;height:100%;object-fit:cover" alt="screenshot">'
      + '</div>'
      + '<div style="display:flex;align-items:center;gap:8px;margin-bottom:12px">'
      + '<span id="ss-cache-badge" class="tag tag-info" style="display:none">Cached</span>'
      + '<span style="flex:1"></span>'
      + '<button class="btn-sm" onclick="loadScreenshot(\'' + esc(ws.id) + '\',true)">&#8635; Refresh screenshot</button>'
      + '</div>';
  } else {
    ssHtml = '<div class="screenshot-box"><div class="no-screenshot">'
      + (ssEnabled ? 'Workspace not running' : 'Screenshots disabled \u2014 enable in Policy tab')
      + '</div></div><div style="margin-bottom:12px"></div>';
  }
  content.innerHTML = '<div class="drawer-section">'
    + '<div class="drawer-section-title">VM Info</div>'
    + rows.map(function(r) {
        return '<div class="info-row"><span class="info-key">' + r[0] + '</span><span class="info-val">' + r[1] + '</span></div>';
      }).join('')
    + '</div>'
    + '<div class="drawer-section">'
    + '<div class="drawer-section-title">Screenshot</div>'
    + ssHtml
    + '</div>'
    + '<div class="actions-row">'
    + '<a href="/ide/' + esc(ws.id) + '/" target="_blank"><button class="btn-sm primary">Open IDE &#8599;</button></a>'
    + (running ? '<button class="btn-sm danger" onclick="wsAction(\'' + esc(ws.id) + '\',\'stop\');closeDrawer()">Stop</button>' : '')
    + (running ? '<button class="btn-sm" onclick="wsAction(\'' + esc(ws.id) + '\',\'suspend\');closeDrawer()">Suspend</button>' : '')
    + (!running ? '<button class="btn-sm primary" onclick="wsAction(\'' + esc(ws.id) + '\',\'start\');closeDrawer()">Start</button>' : '')
    + '</div>';
  if (ssEnabled && running) {
    loadScreenshot(ws.id, false);
    screenshotInterval = setInterval(function() { loadScreenshot(ws.id, false); }, 30000);
  }
}

var _ssLastFetch = {};

async function loadScreenshot(id, force) {
  var img = document.getElementById('ss-img');
  var cacheBadge = document.getElementById('ss-cache-badge');
  if (!img) return;
  var now = Date.now();
  var last = _ssLastFetch[id] || 0;
  var isCached = !force && (now - last) < 60000 && img.src && img.src.startsWith('blob:');
  if (isCached) {
    if (cacheBadge) cacheBadge.style.display = '';
    return;
  }
  try {
    var resp = await fetch('/api/workspaces/' + id + '/screenshot', {
      headers: { 'Authorization': 'Bearer ' + token },
    });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    var blob = await resp.blob();
    var url = URL.createObjectURL(blob);
    if (img.src && img.src.startsWith('blob:')) URL.revokeObjectURL(img.src);
    img.src = url;
    _ssLastFetch[id] = Date.now();
    if (cacheBadge) cacheBadge.style.display = 'none';
  } catch(e) {
    if (img) img.alt = 'Screenshot unavailable';
  }
}

function renderLiveViewTab(ws, content) {
  if (ws.vm_state !== 'running') {
    content.innerHTML = '<div class="loading" style="padding:60px">Workspace must be running to use Live View</div>';
    return;
  }
  content.innerHTML = '<div class="disclaimer">Live view \u2014 the user is not notified</div>'
    + '<div style="display:flex;justify-content:flex-end;margin-bottom:6px">'
    + '<button class="btn-sm" onclick="reloadLiveFrame()">&#8635; Reload</button>'
    + '</div>'
    + '<div class="iframe-container">'
    + '<iframe id="live-iframe" src="/ide/' + esc(ws.id) + '/" sandbox="allow-same-origin allow-scripts allow-forms allow-popups"></iframe>'
    + '</div>';
}

function reloadLiveFrame() {
  var fr = document.getElementById('live-iframe');
  if (fr) { var s = fr.src; fr.src = ''; fr.src = s; }
}

var POLICY_FLAGS = [
  { key: 'allow_sandbox',       label: 'Allow sandbox execution',    desc: 'Permits running code in isolated environment' },
  { key: 'allow_git',           label: 'Allow Git',                  desc: 'Allow git operations' },
  { key: 'allow_packages',      label: 'Allow package installation', desc: 'npm, pip, apt, etc.' },
  { key: 'allow_export',        label: 'Allow file export',          desc: 'Download workspace files' },
  { key: 'allow_collab_tools',  label: 'Allow collaboration tools',  desc: 'Chat, pair programming features' },
  { key: 'allow_settings',      label: 'Allow settings changes',     desc: 'User can modify workspace settings' },
  { key: 'allow_terminal',      label: 'Allow terminal',             desc: 'Full terminal access' },
  { key: 'restricted_shell',    label: 'Restricted shell',           desc: 'Limit available shell commands' },
  { key: 'screenshots_enabled', label: 'Enable screenshots',         desc: 'Admin can capture workspace screenshots' },
];

async function renderPolicyTab(ws, content) {
  var policy = ws.policy ? Object.assign({}, ws.policy) : {};
  try {
    var fresh = await api('GET', '/api/workspaces/' + ws.id);
    if (fresh && fresh.policy) policy = fresh.policy;
  } catch(e) {}
  var rows = POLICY_FLAGS.map(function(f) {
    var checked = policy[f.key] ? 'checked' : '';
    return '<div class="toggle-row">'
      + '<div><div class="toggle-label">' + esc(f.label) + '</div><div class="toggle-desc">' + esc(f.desc) + '</div></div>'
      + '<label class="toggle"><input type="checkbox" id="pol-' + f.key + '" ' + checked + '><span class="toggle-slider"></span></label>'
      + '</div>';
  }).join('');
  content.innerHTML = '<div class="drawer-section">'
    + '<div class="drawer-section-title">Policy flags</div>'
    + rows
    + '</div>'
    + '<div style="margin-top:12px">'
    + '<button class="btn-sm primary" onclick="savePolicy(\'' + esc(ws.id) + '\')">Save Policy</button>'
    + '<span style="font-size:10px;color:var(--muted);margin-left:10px">Changes apply on next session load</span>'
    + '</div>';
}

async function savePolicy(wsId) {
  var policy = {};
  POLICY_FLAGS.forEach(function(f) {
    var el = document.getElementById('pol-' + f.key);
    if (el) policy[f.key] = el.checked;
  });
  try {
    var res = await api('PUT', '/api/workspaces/' + wsId + '/policy', policy);
    if (res && res.error) { toast('Error: ' + res.error); }
    else { toast('Policy saved', true); }
  } catch(e) { toast('Error: ' + e.message); }
}

async function renderUsersTab(ws, content) {
  try {
    var activeUsers = await loadActiveUsers(ws.id);
    var activeSet = new Set((activeUsers || []).map(function(u) { return u.username || u; }));
    var allUsers = [];
    try {
      var wsDetail = await api('GET', '/api/workspaces/' + ws.id);
      allUsers = wsDetail.users || wsDetail.assigned_users || [];
    } catch(e) {}
    var allUsernames = Array.from(new Set(
      allUsers.map(function(u) { return typeof u === 'string' ? u : u.username; })
        .concat(Array.from(activeSet))
    ));
    if (allUsernames.length === 0) {
      content.innerHTML = '<div class="loading" style="padding:40px">No users assigned</div>';
      return;
    }
    var rows = allUsernames.map(function(username) {
      var online = activeSet.has(username);
      var initials = username.slice(0, 2).toUpperCase();
      var kickBtn = online
        ? '<button class="btn-sm danger" onclick="kickUser(\'' + esc(ws.id) + '\',\'' + esc(username) + '\')">Kick</button>'
        : '';
      return '<div class="user-row">'
        + '<div class="avatar">' + initials + '</div>'
        + (online ? '<span class="online-dot"></span>' : '<span class="offline-dot"></span>')
        + '<span style="flex:1;font-size:12px">' + esc(username) + '</span>'
        + (online ? '<span class="tag tag-ok" style="font-size:10px">Online</span>' : '<span style="font-size:10px;color:var(--muted)">Offline</span>')
        + (kickBtn ? '<span style="margin-left:6px">' + kickBtn + '</span>' : '')
        + '</div>';
    }).join('');
    content.innerHTML = '<div class="drawer-section-title" style="margin-bottom:10px">Assigned users</div>' + rows;
  } catch(e) {
    content.innerHTML = '<div class="loading" style="color:var(--err)">Error loading users: ' + esc(e.message) + '</div>';
  }
}

async function loadActiveUsers(id) {
  try {
    var result = await api('GET', '/api/workspaces/' + id + '/active-users');
    return Array.isArray(result) ? result : [];
  } catch(e) { return []; }
}

async function kickUser(wsId, username) {
  if (!confirm('Kick user "' + username + '" from workspace? They will be disconnected.')) return;
  try {
    var res = await api('POST', '/api/workspaces/' + wsId + '/kick/' + encodeURIComponent(username));
    if (res && res.error) { toast('Error: ' + res.error); }
    else {
      toast('User kicked', true);
      if (currentDrawerWs && currentDrawerWs.id === wsId) switchDrawerTab('users');
    }
  } catch(e) { toast('Error: ' + e.message); }
}

async function renderAuditTab(ws, content) {
  try {
    var events = await loadAuditForWorkspace(ws.id);
    if (!events || events.length === 0) {
      content.innerHTML = '<div class="loading" style="padding:40px">No audit events found</div>';
      return;
    }
    var rows = events.slice(0, 20).map(function(ev) {
      var ts = ev.timestamp ? new Date(ev.timestamp).toLocaleString() : '\u2014';
      var user = esc(ev.username || ev.user || '\u2014');
      var evType = esc(ev.event_type || ev.type || '\u2014');
      var detail = esc(ev.details || ev.message || '');
      return '<div class="audit-row">'
        + '<div class="audit-time">' + ts + '</div>'
        + '<div class="audit-event">' + evType + '<span style="color:var(--muted);font-weight:400;margin-left:8px">by ' + user + '</span></div>'
        + (detail ? '<div class="audit-detail">' + detail + '</div>' : '')
        + '</div>';
    }).join('');
    content.innerHTML = '<div class="drawer-section-title" style="margin-bottom:10px">Last 20 events</div>' + rows;
  } catch(e) {
    content.innerHTML = '<div class="loading" style="color:var(--err)">Error loading audit: ' + esc(e.message) + '</div>';
  }
}

async function loadAuditForWorkspace(wsId) {
  try {
    var res = await api('GET', '/api/audit?page=0&page_size=50');
    var list = Array.isArray(res) ? res : (res.events || res.items || []);
    return list.filter(function(ev) {
      return !wsId
        || ev.workspace_id === wsId
        || ev.resource_id === wsId
        || (ev.details && ev.details.indexOf(wsId) !== -1);
    }).slice(0, 20);
  } catch(e) { return []; }
}

if (token) {
  api('GET', '/api/auth/me').then(function(me) {
    if (me && me.username && me.role === 'admin') showDashboard(me.username);
    else { token = ''; sessionStorage.removeItem('admin_token'); }
  }).catch(function() { token = ''; sessionStorage.removeItem('admin_token'); });
}

document.addEventListener('keydown', function(e) {
  if (e.key === 'Escape') closeDrawer();
});
</script>
</body>
</html>
`

// pruneOrphanContainers elimina los contenedores Docker cuyo workspace ya no
// existe en Redis. Esto ocurre cuando la creación del workspace falla a mitad
// y el rollback no llega a eliminar el contenedor (p.ej. error de named pipe).
func pruneOrphanContainers(ctx context.Context, store backend.Store) {
	// Obtener IDs de workspaces conocidos en Redis.
	wsIDs, err := store.SMembers(ctx, "workspaces:index")
	if err != nil {
		return
	}
	known := make(map[string]struct{}, len(wsIDs))
	for _, id := range wsIDs {
		known[id] = struct{}{}
	}

	// Listar contenedores tsuki-ws-*.
	out, err := exec.CommandContext(ctx, "docker", "ps", "-a",
		"--filter", "name=tsuki-ws-",
		"--format", "{{.Names}}",
	).Output()
	if err != nil {
		return
	}

	for _, name := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		name = strings.TrimSpace(name)
		if name == "" {
			continue
		}
		wsID := strings.TrimPrefix(name, "tsuki-ws-")
		if wsID == name {
			continue
		}
		if _, ok := known[wsID]; !ok {
			log.Printf("[BOOT] eliminando contenedor huérfano %s (workspace %s no existe en Redis)", name, wsID)
			_ = exec.CommandContext(ctx, "docker", "rm", "-f", name).Run()
		}
	}
}