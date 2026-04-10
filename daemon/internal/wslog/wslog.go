// Package wslog implementa un buffer circular thread-safe para logs de
// operaciones de workspace. Los logs se mantienen en memoria (no se persisten)
// y son accesibles vía GET /api/logs en tiempo real.
package wslog

import (
	"sync"
	"time"
)

// Level indica la severidad del log.
type Level string

const (
	LevelInfo  Level = "info"
	LevelWarn  Level = "warn"
	LevelError Level = "error"
)

// Entry es una entrada de log de operación de workspace.
type Entry struct {
	ID          string    `json:"id"`
	Timestamp   time.Time `json:"timestamp"`
	Level       Level     `json:"level"`
	Op          string    `json:"op"`           // "create" | "start" | "stop" | "suspend" | "delete"
	WorkspaceID string    `json:"workspace_id"` // vacío si es global
	Message     string    `json:"message"`
}

const defaultCap = 500

// Buffer es un ring buffer thread-safe de entradas de log.
type Buffer struct {
	mu      sync.RWMutex
	entries []Entry
	cap     int
	seq     uint64
}

// New crea un Buffer con capacidad máxima cap.
// Si cap <= 0 se usa 500.
func New(cap int) *Buffer {
	if cap <= 0 {
		cap = defaultCap
	}
	return &Buffer{cap: cap}
}

// Add añade una entrada al buffer.
// Si se supera la capacidad, se descarta la entrada más antigua (FIFO).
func (b *Buffer) Add(level Level, op, workspaceID, msg string) {
	b.mu.Lock()
	defer b.mu.Unlock()

	b.seq++
	e := Entry{
		ID:          idFor(b.seq),
		Timestamp:   time.Now().UTC(),
		Level:       level,
		Op:          op,
		WorkspaceID: workspaceID,
		Message:     msg,
	}
	if len(b.entries) >= b.cap {
		// Descartar el más antiguo (FIFO)
		copy(b.entries, b.entries[1:])
		b.entries[len(b.entries)-1] = e
	} else {
		b.entries = append(b.entries, e)
	}
}

// List devuelve hasta limit entradas (las más recientes primero).
// Si workspaceID != "" filtra por ese workspace.
func (b *Buffer) List(workspaceID string, limit int) []Entry {
	b.mu.RLock()
	defer b.mu.RUnlock()

	if limit <= 0 || limit > len(b.entries) {
		limit = len(b.entries)
	}

	// Copiar en orden descendente (más reciente primero)
	out := make([]Entry, 0, limit)
	for i := len(b.entries) - 1; i >= 0 && len(out) < limit; i-- {
		e := b.entries[i]
		if workspaceID != "" && e.WorkspaceID != workspaceID {
			continue
		}
		out = append(out, e)
	}
	return out
}

// Func devuelve una función conveniente para añadir logs a este buffer.
func (b *Buffer) Func() func(level Level, op, workspaceID, msg string) {
	return b.Add
}

func idFor(seq uint64) string {
	// ID simple basado en nanosegundos + seq. No necesita ser UUID.
	return time.Now().UTC().Format("20060102T150405.999999999Z") + "-" + uint64ToStr(seq)
}

func uint64ToStr(n uint64) string {
	if n == 0 {
		return "0"
	}
	buf := [20]byte{}
	pos := len(buf)
	for n > 0 {
		pos--
		buf[pos] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[pos:])
}
