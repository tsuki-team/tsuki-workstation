//go:build windows

package main

import (
	"context"
	"fmt"
	"net"
	"os"
	"os/exec"
	"strconv"
	"log"
	"strings"
	"time"

	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/api"
	"golang.org/x/sys/windows/svc"
)

// isWindowsService devuelve true cuando el proceso fue lanzado por el SCM
// de Windows (no desde una consola ni como subprocess de la GUI).
func isWindowsService() bool {
	ok, err := svc.IsWindowsService()
	return err == nil && ok
}

// killPortOwner mata el proceso que tiene el puerto en LISTEN, si hay alguno.
// Solo se usa en modo servicio para liberar el socket antes del primer bind.
func killPortOwner(port int) {
	out, err := exec.Command("netstat", "-ano").Output()
	if err != nil {
		return
	}
	target := fmt.Sprintf(":%d", port)
	for _, line := range strings.Split(string(out), "\n") {
		cols := strings.Fields(line)
		if len(cols) < 5 {
			continue
		}
		if !strings.HasSuffix(cols[1], target) || cols[3] != "LISTENING" {
			continue
		}
		pid, err := strconv.Atoi(cols[4])
		if err != nil || pid <= 0 {
			continue
		}
		proc, err := os.FindProcess(pid)
		if err != nil {
			continue
		}
		if err := proc.Kill(); err != nil {
			log.Printf("[SERVICE] No se pudo matar PID %d (puerto %d): %v", pid, port, err)
		} else {
			log.Printf("[SERVICE] Proceso PID %d (puerto %d) terminado para liberar el socket", pid, port)
			time.Sleep(600 * time.Millisecond)
		}
		return
	}
}

// portInUse devuelve true si hay alguien escuchando en el puerto dado.
func portInUse(port int) bool {
	ln, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return true
	}
	_ = ln.Close()
	return false
}

// tsukiSvc implementa svc.Handler — el contrato que Windows exige para que
// un proceso funcione como servicio del sistema.
type tsukiSvc struct{}

func (s *tsukiSvc) Execute(
	_ []string,
	r <-chan svc.ChangeRequest,
	status chan<- svc.Status,
) (bool, uint32) {

	// 1. Notificar al SCM que estamos iniciando.
	//    Esto debe ocurrir lo antes posible para no superar el timeout (30 s).
	status <- svc.Status{State: svc.StartPending}

	// 2. Si el puerto 7780 ya está ocupado por otra instancia (ej. el daemon
	//    lanzado manualmente desde consola), matarla antes de intentar el bind.
	//    Sin este paso api.Run fallaría tras 10 reintentos y el servicio se
	//    detendría sin ningún mensaje claro en el visor de eventos.
	const daemonPort = 7780
	if portInUse(daemonPort) {
		log.Printf("[SERVICE] Puerto %d ocupado; intentando liberar proceso anterior...", daemonPort)
		killPortOwner(daemonPort)
	}

	// 3. Crear contexto cancelable para el apagado ordenado.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// 4. Lanzar el servidor HTTP en background.
	srvErr := make(chan error, 1)
	go func() { srvErr <- api.Run(ctx, os.Args) }()

	// 5. Notificar que el servicio está activo. A partir de aquí Windows
	//    considera el servicio como "En ejecución" y el Error 1053 desaparece.
	status <- svc.Status{
		State:   svc.Running,
		Accepts: svc.AcceptStop | svc.AcceptShutdown,
	}

	// 6. Bucle de control de servicio.
	for {
		select {
		case c := <-r:
			switch c.Cmd {
			case svc.Stop, svc.Shutdown:
				status <- svc.Status{State: svc.StopPending}
				cancel() // señal de parada → api.Run hace Shutdown ordenado
				if err := <-srvErr; err != nil {
					log.Printf("[SERVICE] api.Run terminó con error durante el cierre: %v", err)
				}
				return false, 0
			default:
				// Otros comandos (Interrogate, etc.) los ignora Go automáticamente.
			}
		case err := <-srvErr:
			// El servidor terminó por su cuenta (error de bind, error fatal, etc.)
			// Loggear siempre — antes se perdía con `_ = err`.
			if err != nil {
				log.Printf("[SERVICE] api.Run terminó inesperadamente: %v", err)
			} else {
				log.Println("[SERVICE] api.Run terminó sin error (inesperado en modo servicio)")
			}
			status <- svc.Status{State: svc.StopPending}
			return false, 0
		}
	}
}

// runWindowsService registra el handler con el SCM y bloquea hasta que
// el servicio se detenga.
func runWindowsService() error {
	const serviceName = "tsuki-server-daemon"
	if err := svc.Run(serviceName, &tsukiSvc{}); err != nil {
		return fmt.Errorf("svc.Run: %w", err)
	}
	return nil
}