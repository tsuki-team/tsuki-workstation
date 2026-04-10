// docker_store.go — backend Docker.
//
// Levanta un contenedor Redis mediante `docker run` si no está ya activo.
// Una vez el contenedor responde en el puerto asignado, delega toda la lógica
// en redisStore. Al llamar a Close() el contenedor gestionado se detiene.
//
// Compatible con:
//   - Linux nativo (Docker Engine)
//   - Windows con Docker Desktop (WSL2 backend)
//   - WSL2 con Docker-in-WSL
//
// Para instalar Redis en WSL (alternativa sin Docker):
//
//	sudo apt update && sudo apt install -y redis-server
//	sudo service redis-server start
//
// Uso desde config (config:server en el Store o TSUKI_BACKEND=docker):
//
//	{
//	  "backend": "docker",
//	  "docker_redis_image": "redis:7-alpine",   // opcional, default
//	  "docker_container_name": "tsuki-redis"    // opcional, default
//	}
package backend

import (
	_ "context"
	"errors"
	"fmt"
	"net"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

const (
	defaultDockerImage     = "redis:7-alpine"
	defaultContainerName   = "tsuki-redis"
	defaultContainerPort   = 6379
	dockerHealthRetries    = 20
	dockerHealthRetryDelay = 500 * time.Millisecond
)

type dockerStore struct {
	*redisStore
	containerName string
	managed       bool // true si nosotros iniciamos el contenedor
}

func newDockerStore(cfg Config, masterKey []byte) (*dockerStore, error) {
	image := cfg.DockerRedisImage
	if image == "" {
		image = defaultDockerImage
	}
	cname := cfg.DockerContainerName
	if cname == "" {
		cname = defaultContainerName
	}

	// Comprobamos si docker está disponible
	if err := checkDockerAvailable(); err != nil {
		return nil, fmt.Errorf("backend/docker: %w", err)
	}

	// Determinar el puerto: si RedisAddr ya tiene puerto, reutilizarlo
	port := defaultContainerPort
	if cfg.RedisAddr != "" {
		_, portStr, err := net.SplitHostPort(cfg.RedisAddr)
		if err == nil {
			if p, err := strconv.Atoi(portStr); err == nil {
				port = p
			}
		}
	}

	managed := false

	// ¿Ya está corriendo el contenedor?
	if !containerRunning(cname) {
		// ¿Existe pero detenido?
		if containerExists(cname) {
			if err := dockerStart(cname); err != nil {
				return nil, fmt.Errorf("backend/docker: no se pudo iniciar el contenedor %q: %w", cname, err)
			}
		} else {
			// Crear y levantar contenedor nuevo
			if err := dockerRun(cname, image, port, cfg.RedisPassword); err != nil {
				return nil, fmt.Errorf("backend/docker: no se pudo crear el contenedor Redis: %w", err)
			}
		}
		managed = true
	}

	// Esperar a que Redis responda
	addr := fmt.Sprintf("127.0.0.1:%d", port)
	if err := waitRedisReady(addr, dockerHealthRetries, dockerHealthRetryDelay); err != nil {
		return nil, fmt.Errorf("backend/docker: Redis no respondió en %s: %w", addr, err)
	}

	redisCfg := Config{
		RedisAddr:     addr,
		RedisPassword: cfg.RedisPassword,
		RedisDB:       cfg.RedisDB,
	}
	inner, err := newRedisStore(redisCfg, masterKey)
	if err != nil {
		return nil, err
	}
	return &dockerStore{redisStore: inner, containerName: cname, managed: managed}, nil
}

// Close detiene el contenedor gestionado (si fue iniciado por nosotros) y
// cierra la conexión Redis.
func (d *dockerStore) Close() error {
	err := d.redisStore.Close()
	if d.managed {
		_ = exec.Command("docker", "stop", d.containerName).Run()
	}
	return err
}

// ── helpers ───────────────────────────────────────────────────────────────────

func checkDockerAvailable() error {
	cmd := exec.Command("docker", "info", "--format", "{{.ServerVersion}}")
	// CombinedOutput para capturar los errores de Hyper-V que van a stderr.
	out, err := cmd.CombinedOutput()
	if err != nil || strings.TrimSpace(string(out)) == "" {
		combined := strings.ToLower(string(out))
		// Docker Desktop no puede arrancar su VM Hyper-V por RAM insuficiente.
		// 0x800705AA = ERROR_NO_SYSTEM_RESOURCES, 0x8007000E = ERROR_OUTOFMEMORY
		if strings.Contains(combined, "memory") || strings.Contains(combined, "ram") ||
			strings.Contains(combined, "hyper-v") || strings.Contains(combined, "hyperv") ||
			strings.Contains(combined, "0x800705aa") || strings.Contains(combined, "0x8007000e") ||
			strings.Contains(combined, "insufficient") || strings.Contains(combined, "insuficientes") {
			return errors.New("docker no puede iniciarse: RAM insuficiente para la VM Hyper-V de Docker Desktop — " +
				"cierra otras aplicaciones o reduce la memoria asignada en Docker Desktop → Settings → Resources")
		}
		return errors.New("docker no está disponible — instala Docker Engine o Docker Desktop")
	}
	return nil
}

func containerRunning(name string) bool {
	out, err := exec.Command("docker", "inspect", "-f", "{{.State.Running}}", name).Output()
	return err == nil && strings.TrimSpace(string(out)) == "true"
}

func containerExists(name string) bool {
	out, err := exec.Command("docker", "inspect", "-f", "{{.Id}}", name).Output()
	return err == nil && strings.TrimSpace(string(out)) != ""
}

func dockerStart(name string) error {
	return exec.Command("docker", "start", name).Run()
}

func dockerRun(name, image string, port int, password string) error {
	args := []string{
		"run", "-d",
		"--name", name,
		"--restart", "unless-stopped",
		"-p", fmt.Sprintf("127.0.0.1:%d:%d", port, defaultContainerPort),
	}
	if password != "" {
		args = append(args, image, "redis-server", "--requirepass", password)
	} else {
		args = append(args, image)
	}
	out, err := exec.Command("docker", args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func waitRedisReady(addr string, retries int, delay time.Duration) error {
	for i := 0; i < retries; i++ {
		conn, err := net.DialTimeout("tcp", addr, time.Second)
		if err == nil {
			_ = conn.Close()
			return nil
		}
		time.Sleep(delay)
	}
	return fmt.Errorf("timeout tras %d intentos", retries)
}