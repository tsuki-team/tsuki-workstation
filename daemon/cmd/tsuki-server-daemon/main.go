package main

import (
	"context"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/api"
)

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

// logFilePath devuelve la ruta del archivo de log según la plataforma.
// En Windows usa LOCALAPPDATA (escribible sin permisos de admin) cuando el
// proceso corre como subprocess del GUI. Solo cae a ProgramData si LOCALAPPDATA
// no está disponible (p. ej. cuenta de sistema cuando corre como servicio SCM).
func logFilePath() string {
	if runtime.GOOS == "windows" {
		if local := os.Getenv("LOCALAPPDATA"); local != "" {
			return filepath.Join(local, "tsuki", "daemon.log")
		}
		base := os.Getenv("ProgramData")
		if base == "" {
			base = `C:\ProgramData`
		}
		return filepath.Join(base, "tsuki", "daemon.log")
	}
	// Linux / macOS
	return "/var/log/tsuki/daemon.log"
}

// setupLogging configura log para escribir simultáneamente en stderr y en
// un archivo de texto rotativo (se trunca al arrancar para no crecer sin límite).
func setupLogging() {
	path := logFilePath()

	// Crear el directorio si no existe (sin fallar si ya existe).
	_ = os.MkdirAll(filepath.Dir(path), 0o755)

	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		// Si no se puede abrir el archivo (ej. sin permisos), seguimos solo con stderr.
		log.Printf("[LOG] No se pudo abrir el archivo de log %s: %v — los logs solo irán a stderr", path, err)
	} else {
		// Escribir en stderr Y en el archivo.
		multi := io.MultiWriter(os.Stderr, f)
		log.SetOutput(multi)
		log.Printf("[LOG] Logs también escritos en: %s", path)
	}

	// Formato: fecha + hora + microsegundos + ruta del archivo fuente.
	log.SetFlags(log.Ldate | log.Ltime | log.Lmicroseconds | log.Lshortfile)
	log.Printf("[LOG] tsuki-server-daemon iniciando — %s — pid=%d",
		time.Now().Format(time.RFC3339), os.Getpid())
	log.Printf("[LOG] OS: %s/%s  args: %v", runtime.GOOS, runtime.GOARCH, os.Args)
}

// run es el punto de entrada real. En Windows detecta si el proceso fue
// lanzado por el SCM y delega en runWindowsService (definida en
// service_windows.go); en cualquier otro caso arranca directamente.
func run() error {
	setupLogging()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	if isWindowsService() {
		log.Println("[BOOT] Lanzado como servicio de Windows (SCM)")
		// Lanzado por el SCM: el handler de servicio maneja el ciclo
		// de vida (StartPending → Running → StopPending) y llama a
		// api.Run con el contexto adecuado.
		return runWindowsService()
	}

	log.Println("[BOOT] Lanzado en modo consola / subprocess")
	// Ejecución directa (consola, subprocess de la GUI, etc.)
	setupSignalHandler(cancel) // SIGTERM / Ctrl-C
	if err := api.Run(ctx, os.Args); err != nil {
		return fmt.Errorf("daemon: %w", err)
	}
	return nil
}