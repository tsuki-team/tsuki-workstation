package api

// docker.go — endpoints para build de la imagen Docker del workspace.
//
// GET  /api/docker/image-status  → {"exists": bool, "image": string}
// POST /ws/docker/build          → SSE stream de docker build output
//
// Se usa Server-Sent Events en lugar de WebSocket para no requerir deps
// adicionales (gorilla/websocket no está en el módulo del daemon).
//
// Formato SSE:
//   data: <línea de texto>\n\n
//   data: {"type":"done","code":0}\n\n
//   data: {"type":"error","msg":"..."}\n\n

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// handleDockerImageStatus devuelve si la imagen del workspace ya existe
// localmente en el daemon Docker.
//
// Response 200: {"exists": bool, "image": string}
func (s *Server) handleDockerImageStatus(w http.ResponseWriter, r *http.Request) {
	image := s.vmCfg.DockerImage
	if image == "" {
		image = "tsuki/workspace:latest"
	}

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()

	out, err := exec.CommandContext(ctx, "docker", "images", "-q", image).Output()
	exists := err == nil && strings.TrimSpace(string(out)) != ""

	jsonOK(w, map[string]interface{}{
		"exists": exists,
		"image":  image,
	})
}

// handleDockerBuildWS inicia un `docker build` y transmite la salida como
// Server-Sent Events.
//
// El cliente abre una conexión SSE con:
//   POST /ws/docker/build
//   Accept: text/event-stream
//
// Body JSON opcional: {"no_cache": bool}
//
// Eventos emitidos:
//   data: <línea de build>\n\n      — línea de texto del build
//   data: {"type":"done","code":0}\n\n  — build completado (code=0 ok, >0 fail)
//   data: {"type":"error","msg":"..."}\n\n — error al iniciar docker
func (s *Server) handleDockerBuildWS(w http.ResponseWriter, r *http.Request) {
	// ── Configurar SSE ─────────────────────────────────────────────────────
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no") // desactiva buffering en nginx

	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming not supported", http.StatusInternalServerError)
		return
	}

	// ── Parsear body opcional ──────────────────────────────────────────────
	var reqBody struct {
		NoCache   bool   `json:"no_cache"`
		BuildMode string `json:"build_mode"` // "prod" (default) | "dev"
	}
	if r.Header.Get("Content-Type") == "application/json" {
		_ = json.NewDecoder(io.LimitReader(r.Body, 1024)).Decode(&reqBody)
	}
	if reqBody.BuildMode == "" {
		reqBody.BuildMode = "prod"
	}
	if reqBody.BuildMode != "prod" && reqBody.BuildMode != "dev" {
		sendSSEJSON(w, flusher, map[string]string{
			"type": "error",
			"msg":  fmt.Sprintf("build_mode inválido: %q (usa \"prod\" o \"dev\")", reqBody.BuildMode),
		})
		return
	}

	// ── Localizar Dockerfile y raíz del contexto ──────────────────────────
	dockerfilePath, repoRoot, err := findDockerfileAndRoot(reqBody.BuildMode)
	if err != nil {
		sendSSEJSON(w, flusher, map[string]string{
			"type": "error",
			"msg":  err.Error(),
		})
		return
	}

	image := s.vmCfg.DockerImage
	if image == "" {
		image = "tsuki/workspace:latest"
	}

	// ── Construir el comando docker build ──────────────────────────────────
	args := []string{
		"build",
		"-t", image,
		"-f", dockerfilePath,
		"--progress=plain", // output sin color para facilitar el parsing
	}
	if reqBody.NoCache {
		args = append(args, "--no-cache")
	}
	args = append(args, repoRoot)

	log.Printf("[docker-build] modo=%s iniciando: docker %s", reqBody.BuildMode, strings.Join(args, " "))
	sendSSELine(w, flusher, fmt.Sprintf("$ docker %s", strings.Join(args, " ")))
	sendSSELine(w, flusher, "")

	// ── Ejecutar y transmitir ──────────────────────────────────────────────
	// Usamos un contexto cancelable para limpiar si el cliente desconecta.
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()

	cmd := exec.CommandContext(ctx, "docker", args...)
	cmd.Dir = repoRoot

	// Combinar stdout y stderr para capturar toda la salida del build.
	combined, err := cmd.StderrPipe()
	if err == nil {
		cmd.Stdout = cmd.Stderr.(io.Writer) // apuntar stdout al mismo pipe
	}
	// Fallback: si no se puede combinar, usar CombinedOutput al final.
	if combined == nil {
		pr, pw := io.Pipe()
		cmd.Stdout = pw
		cmd.Stderr = pw
		combined = pr
	}

	if startErr := cmd.Start(); startErr != nil {
		sendSSEJSON(w, flusher, map[string]string{
			"type": "error",
			"msg":  fmt.Sprintf("no se pudo iniciar docker: %v", startErr),
		})
		return
	}

	// Escuchar desconexión del cliente.
	go func() {
		<-r.Context().Done()
		cancel()
		_ = cmd.Process.Kill()
	}()

	// Leer y retransmitir línea a línea.
	scanner := bufio.NewScanner(combined)
	scanner.Buffer(make([]byte, 256*1024), 256*1024)
	for scanner.Scan() {
		line := scanner.Text()
		sendSSELine(w, flusher, line)
	}

	exitCode := 0
	if waitErr := cmd.Wait(); waitErr != nil {
		if exitErr, ok := waitErr.(*exec.ExitError); ok {
			exitCode = exitErr.ExitCode()
		} else {
			exitCode = 1
		}
	}

	log.Printf("[docker-build] finalizado con código %d", exitCode)

	sendSSEJSON(w, flusher, map[string]interface{}{
		"type": "done",
		"code": exitCode,
	})
}

// ── Helpers SSE ───────────────────────────────────────────────────────────────

// sendSSELine envía una línea de texto como evento SSE con formato JSON
// compatible con el frontend: {"type":"log","msg":"..."}.
func sendSSELine(w http.ResponseWriter, f http.Flusher, line string) {
	b, _ := json.Marshal(map[string]string{"type": "log", "msg": line})
	fmt.Fprintf(w, "data: %s\n\n", b)
	f.Flush()
}

// sendSSEJSON envía un objeto JSON como evento SSE.
func sendSSEJSON(w http.ResponseWriter, f http.Flusher, v interface{}) {
	b, _ := json.Marshal(v)
	fmt.Fprintf(w, "data: %s\n\n", b)
	f.Flush()
}

// findDockerfileAndRoot localiza el Dockerfile y el directorio de contexto
// a pasar a `docker build` según el modo solicitado:
//
//	mode="prod"  →  contexto precompilado (binarios linux-amd64)
//	               Dockerfile: {distCtx}/prod/Dockerfile
//	               Context:    {distCtx}/prod/
//
//	mode="dev"   →  build multi-stage desde fuentes (igual que el manual)
//	               Dockerfile: {repoRoot}/daemon/docker/workspace/Dockerfile
//	               Context:    {repoRoot}/
//	               Es el mismo comando que:
//	                 docker build -f daemon/docker/workspace/Dockerfile .
//
// Orden de búsqueda:
//  1. Variable de entorno TSUKI_DOCKER_CONTEXT  (override explícito)
//  2. Para dev: raíz del repositorio (contiene daemon/, ide/, tsuki/)
//  3. Para prod: rutas de instalación / dist/docker-context/
func findDockerfileAndRoot(mode string) (dockerfilePath, contextDir string, err error) {
	exe, _ := os.Executable()
	exeDir := filepath.Dir(exe)
	cwd, _ := os.Getwd()

	// ── 1. Variable de entorno ────────────────────────────────────────────
	if envCtx := os.Getenv("TSUKI_DOCKER_CONTEXT"); envCtx != "" {
		subdir := mode
		resolveEnv := func(ctxRoot string) (string, string) {
			dir := filepath.Join(ctxRoot, subdir)
			df := filepath.Join(dir, "Dockerfile")
			if _, e := os.Stat(df); e != nil {
				return "", ""
			}
			absDF, _ := filepath.Abs(df)
			absDir, _ := filepath.Abs(dir)
			return absDF, absDir
		}
		if df, dir := resolveEnv(envCtx); df != "" {
			return df, dir, nil
		}
		// Acepta también la ruta directa al Dockerfile (sin subdir de modo).
		df := filepath.Join(envCtx, "Dockerfile")
		if _, e := os.Stat(df); e == nil {
			absDF, _ := filepath.Abs(df)
			absDir, _ := filepath.Abs(envCtx)
			return absDF, absDir, nil
		}
		return "", "", fmt.Errorf(
			"TSUKI_DOCKER_CONTEXT=%q no contiene un contexto %q válido", envCtx, mode)
	}

	// ── 2. Modo dev: buscar la raíz del repositorio ───────────────────────
	//
	// El Dockerfile de dev es daemon/docker/workspace/Dockerfile y el
	// contexto de build es la raíz del repo (igual que `docker build
	// -f daemon/docker/workspace/Dockerfile .` desde la raíz).
	//
	// Se busca un directorio que contenga simultaneamente daemon/, ide/ y
	// tsuki/ — eso identifica inequívocamente la raíz del repo.
	if mode == "dev" {
		devDockerfile := filepath.Join("daemon", "docker", "workspace", "Dockerfile")

		isRepoRoot := func(dir string) bool {
			for _, marker := range []string{"daemon", "ide", "tsuki"} {
				if _, e := os.Stat(filepath.Join(dir, marker)); e != nil {
					return false
				}
			}
			df := filepath.Join(dir, devDockerfile)
			_, e := os.Stat(df)
			return e == nil
		}

		// Candidatos de raíz del repo, del más probable al menos probable.
		repoRootCandidates := []string{
			cwd,
			filepath.Join(cwd, ".."),
			filepath.Join(cwd, "..", ".."),
			// exe puede estar en daemon/dist/, daemon/bin/, dist/bin/, etc.
			filepath.Join(exeDir, ".."),
			filepath.Join(exeDir, "..", ".."),
			filepath.Join(exeDir, "..", "..", ".."),
		}

		for _, candidate := range repoRootCandidates {
			abs, _ := filepath.Abs(candidate)
			if isRepoRoot(abs) {
				absDF, _ := filepath.Abs(filepath.Join(abs, devDockerfile))
				return absDF, abs, nil
			}
		}

		return "", "", fmt.Errorf(
			"raíz del repositorio no encontrada para el build dev (buscada en %d ubicaciones desde %s).\n"+
				"El Dockerfile esperado es daemon/docker/workspace/Dockerfile relativo a la raíz del repo.\n"+
				"Establece TSUKI_DOCKER_CONTEXT a la raíz del repositorio para forzar la ruta.",
			len(repoRootCandidates), exeDir,
		)
	}

	// ── 3. Modo prod: buscar dist/docker-context/prod/ ────────────────────
	resolveProd := func(ctxRoot string) (string, string) {
		dir := filepath.Join(ctxRoot, "prod")
		df := filepath.Join(dir, "Dockerfile")
		if _, e := os.Stat(df); e != nil {
			return "", ""
		}
		absDF, _ := filepath.Abs(df)
		absDir, _ := filepath.Abs(dir)
		return absDF, absDir
	}

	prodRoots := []string{
		// Instalación: {app}/bin/daemon → contexto en {app}/docker/context/
		filepath.Join(exeDir, "..", "docker", "context"),
		filepath.Join(exeDir, "docker", "context"),
		// Dev: exe en daemon/dist/ o dist/bin/
		filepath.Join(exeDir, "..", "..", "dist", "docker-context"),
		filepath.Join(exeDir, "..", "dist", "docker-context"),
		// Desde cwd (go run .)
		filepath.Join(cwd, "dist", "docker-context"),
		filepath.Join(cwd, "..", "dist", "docker-context"),
	}

	for _, root := range prodRoots {
		if df, dir := resolveProd(root); df != "" {
			return df, dir, nil
		}
	}

	return "", "", fmt.Errorf(
		"contexto Docker prod no encontrado (buscado en %d ubicaciones desde %s).\n"+
			"Establece TSUKI_DOCKER_CONTEXT al directorio que contiene el subdirectorio prod/.\n"+
			"Ejemplo:  TSUKI_DOCKER_CONTEXT=/opt/tsuki/docker/context",
		len(prodRoots), exeDir,
	)
}

// Asegura que el paquete sea válido en Windows también.
var _ = runtime.GOOS