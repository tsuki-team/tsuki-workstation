// Package audit gestiona el log de auditoría del daemon.
// Todos los eventos de seguridad relevantes se persisten en el Store con TTL
// configurable (default 90 días). El admin puede consultarlos y exportarlos.
package audit

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/backend"
)

// EventType identifica el tipo de evento auditado.
type EventType string

const (
	EventLoginSuccess      EventType = "login_success"
	EventLoginFailed       EventType = "login_failed"
	EventLogout            EventType = "logout"
	EventSessionRevoked    EventType = "session_revoked"
	EventWorkspaceCreated  EventType = "workspace_created"
	EventWorkspaceDeleted  EventType = "workspace_deleted"
	EventWorkspaceStarted  EventType = "workspace_started"
	EventWorkspaceStopped  EventType = "workspace_stopped"
	EventWorkspaceSuspended EventType = "workspace_suspended"
	EventUserCreated       EventType = "user_created"
	EventUserDeleted       EventType = "user_deleted"
	EventUserModified      EventType = "user_modified"
	EventUploadStarted     EventType = "upload_started"
	EventLicenseChanged    EventType = "license_changed"
	EventConfigChanged     EventType = "config_changed"
)

// Entry representa un evento auditado.
type Entry struct {
	ID        string            `json:"id"`
	Event     EventType         `json:"event"`
	Username  string            `json:"username"`
	IP        string            `json:"ip"`
	Workspace string            `json:"workspace,omitempty"`
	Details   map[string]string `json:"details,omitempty"`
	Timestamp time.Time         `json:"timestamp"`
}

const (
	defaultTTL   = 90 * 24 * time.Hour // 90 días
	keyPrefix    = "audit:"
	indexKey     = "audit:index" // sorted set: score=unix_ts, member=key
	maxPageSize  = 200
)

// Service gestiona el log de auditoría.
type Service struct {
	store backend.Store
	ttl   time.Duration
}

// New crea un Service de auditoría.
func New(store backend.Store) *Service {
	return &Service{store: store, ttl: defaultTTL}
}

// WithTTL configura el TTL de retención de eventos.
func (s *Service) WithTTL(d time.Duration) *Service {
	s.ttl = d
	return s
}

// Log registra un evento de auditoría.
func (s *Service) Log(ctx context.Context, event EventType, username, ip, workspace string, details map[string]string) error {
	id := uuid.New().String()
	ts := time.Now().UTC()
	entry := Entry{
		ID:        id,
		Event:     event,
		Username:  username,
		IP:        ip,
		Workspace: workspace,
		Details:   details,
		Timestamp: ts,
	}
	data, err := json.Marshal(entry)
	if err != nil {
		return fmt.Errorf("audit: marshal: %w", err)
	}
	key := fmt.Sprintf("%s%d:%s", keyPrefix, ts.UnixNano(), id)
	if err := s.store.Set(ctx, key, string(data), s.ttl); err != nil {
		return fmt.Errorf("audit: store: %w", err)
	}
	return nil
}

// ListOptions filtra y pagina el log.
type ListOptions struct {
	Limit  int
	Offset int
	// filtros opcionales (vacío = sin filtro)
	Username  string
	Workspace string
	Event     EventType
	Since     time.Time
	Until     time.Time
}

// List devuelve entradas del log según los filtros dados.
// Nota: usa Keys + scan; para producción con millones de entradas, migrar a
// un sorted set por timestamp.
func (s *Service) List(ctx context.Context, opts ListOptions) ([]Entry, error) {
	keys, err := s.store.Keys(ctx, keyPrefix+"*")
	if err != nil {
		return nil, fmt.Errorf("audit: keys: %w", err)
	}

	if opts.Limit <= 0 || opts.Limit > maxPageSize {
		opts.Limit = maxPageSize
	}

	var entries []Entry
	for _, k := range keys {
		raw, err := s.store.Get(ctx, k)
		if err != nil {
			continue // clave expirada entre keys y get
		}
		var e Entry
		if err := json.Unmarshal([]byte(raw), &e); err != nil {
			continue
		}
		if opts.Username != "" && e.Username != opts.Username {
			continue
		}
		if opts.Workspace != "" && e.Workspace != opts.Workspace {
			continue
		}
		if opts.Event != "" && e.Event != opts.Event {
			continue
		}
		if !opts.Since.IsZero() && e.Timestamp.Before(opts.Since) {
			continue
		}
		if !opts.Until.IsZero() && e.Timestamp.After(opts.Until) {
			continue
		}
		entries = append(entries, e)
	}

	// Ordenar por timestamp descendente (más reciente primero)
	sortEntries(entries)

	// Paginación
	start := opts.Offset
	if start > len(entries) {
		return []Entry{}, nil
	}
	end := start + opts.Limit
	if end > len(entries) {
		end = len(entries)
	}
	return entries[start:end], nil
}

// sortEntries ordena por Timestamp descendente (insertion sort para listas pequeñas).
func sortEntries(e []Entry) {
	for i := 1; i < len(e); i++ {
		for j := i; j > 0 && e[j].Timestamp.After(e[j-1].Timestamp); j-- {
			e[j], e[j-1] = e[j-1], e[j]
		}
	}
}