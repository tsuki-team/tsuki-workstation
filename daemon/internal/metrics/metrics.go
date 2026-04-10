// Package metrics mantiene un historial circular de métricas del servidor.
//
// Una goroutine de fondo sondea Docker cada 30 s para obtener CPU y RAM
// agregados de todos los contenedores tsuki activos. Los últimos 60 puntos
// (≈ 30 min de historia) se mantienen en memoria y se exponen vía API.
package metrics

import (
	"context"
	"fmt"
	"log"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ─────────────────────────────────────────────────────────────────────────────
// Tipos
// ─────────────────────────────────────────────────────────────────────────────

// Point es un snapshot de métricas en un instante dado.
type Point struct {
	Timestamp int64   `json:"t"`       // Unix ms
	Running   int     `json:"running"` // contenedores tsuki corriendo
	CPU       float64 `json:"cpu"`     // % CPU total (suma de todos los contenedores)
	RAMMB     int64   `json:"ram_mb"`  // RAM total usada (MB)
}

// ─────────────────────────────────────────────────────────────────────────────
// Buffer circular
// ─────────────────────────────────────────────────────────────────────────────

// Buffer es un buffer circular thread-safe de Points.
type Buffer struct {
	mu     sync.RWMutex
	points []Point
	cap    int
	head   int // índice del próximo punto a sobrescribir
	count  int // cuántos puntos válidos hay
}

// New crea un buffer con capacidad cap.
func New(capacity int) *Buffer {
	return &Buffer{
		points: make([]Point, capacity),
		cap:    capacity,
	}
}

// Add añade un punto al buffer. Si el buffer está lleno, sobreescribe el más antiguo.
func (b *Buffer) Add(p Point) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.points[b.head] = p
	b.head = (b.head + 1) % b.cap
	if b.count < b.cap {
		b.count++
	}
}

// All devuelve todos los puntos ordenados del más antiguo al más reciente.
func (b *Buffer) All() []Point {
	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.count == 0 {
		return nil
	}
	out := make([]Point, b.count)
	// El punto más antiguo empieza en (head - count + cap) % cap
	start := (b.head - b.count + b.cap) % b.cap
	for i := 0; i < b.count; i++ {
		out[i] = b.points[(start+i)%b.cap]
	}
	return out
}

// Latest devuelve el punto más reciente, o nil si el buffer está vacío.
func (b *Buffer) Latest() *Point {
	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.count == 0 {
		return nil
	}
	idx := (b.head - 1 + b.cap) % b.cap
	p := b.points[idx]
	return &p
}

// ─────────────────────────────────────────────────────────────────────────────
// Colector
// ─────────────────────────────────────────────────────────────────────────────

// Collector sondea Docker periódicamente y rellena el Buffer.
type Collector struct {
	buf      *Buffer
	interval time.Duration
}

// NewCollector crea un Collector que escribe en buf cada interval.
func NewCollector(buf *Buffer, interval time.Duration) *Collector {
	return &Collector{buf: buf, interval: interval}
}

// Start arranca la goroutine de sondeo. Cancela cuando ctx termina.
func (c *Collector) Start(ctx context.Context) {
	// Primer punto inmediato
	c.buf.Add(c.sample(ctx))

	ticker := time.NewTicker(c.interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			c.buf.Add(c.sample(ctx))
		}
	}
}

// sample obtiene las métricas actuales de Docker.
func (c *Collector) sample(ctx context.Context) Point {
	p := Point{Timestamp: time.Now().UnixMilli()}

	sctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	// docker stats --no-stream --filter name=tsuki-ws-
	// Formato: NAME\tCPU%\tMEM USAGE / LIMIT
	out, err := exec.CommandContext(sctx, "docker", "stats",
		"--no-stream",
		"--filter", "name=tsuki-ws-",
		"--format", "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}",
	).Output()
	if err != nil {
		// Docker no disponible o sin contenedores — devolver ceros
		return p
	}

	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "\t", 3)
		if len(parts) < 3 {
			continue
		}
		p.Running++

		// CPU% viene como "0.12%"
		cpuStr := strings.TrimSuffix(strings.TrimSpace(parts[1]), "%")
		if cpu, err := strconv.ParseFloat(cpuStr, 64); err == nil {
			p.CPU += cpu
		}

		// MemUsage viene como "512MiB / 1GiB" o "512MB / 1GB"
		memStr := strings.TrimSpace(parts[2])
		if idx := strings.Index(memStr, " /"); idx > 0 {
			memStr = memStr[:idx]
		}
		p.RAMMB += parseMem(memStr)
	}

	return p
}

// parseMem convierte una cadena de memoria Docker ("512MiB", "1.2GiB", "256MB") a MB.
func parseMem(s string) int64 {
	s = strings.TrimSpace(s)
	if s == "" || s == "--" {
		return 0
	}
	multipliers := []struct {
		suffix string
		mult   float64
	}{
		{"GiB", 1024},
		{"MiB", 1},
		{"KiB", 1.0 / 1024},
		{"GB", 1000},
		{"MB", 1},
		{"KB", 1.0 / 1000},
		{"B", 1.0 / (1024 * 1024)},
	}
	for _, m := range multipliers {
		if strings.HasSuffix(s, m.suffix) {
			numStr := strings.TrimSuffix(s, m.suffix)
			if v, err := strconv.ParseFloat(strings.TrimSpace(numStr), 64); err == nil {
				return int64(v * m.mult)
			}
		}
	}
	log.Printf("[metrics] no se pudo parsear memoria: %q", s)
	return 0
}

// ScreenshotKey genera la clave de caché para un screenshot.
func ScreenshotKey(workspaceID string) string {
	return fmt.Sprintf("screenshot:%s", workspaceID)
}
