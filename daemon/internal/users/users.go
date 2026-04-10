// Package users gestiona el CRUD de usuarios y grupos.
// Los campos sensibles (contraseña, email, totp_secret) se almacenan cifrados
// con AES-256-GCM a través del backend.Store.
package users

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"time"

	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/backend"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/crypto"
)

// ─────────────────────────────────────────────────────────────────────────────
// Tipos
// ─────────────────────────────────────────────────────────────────────────────

// Role define el rol del usuario dentro del sistema.
type Role string

const (
	RoleAdmin  Role = "admin"
	RoleMember Role = "member"
)

// User representa un usuario del sistema (campos no sensibles en claro).
type User struct {
	Username   string    `json:"username"`
	Email      string    `json:"email,omitempty"` // descifrado solo en contexto admin
	Avatar     string    `json:"avatar,omitempty"`
	Role       Role      `json:"role"`
	TOTPEnabled bool     `json:"totp_enabled"`
	Locked     bool      `json:"locked"`
	CreatedAt  time.Time `json:"created_at"`
	Workspaces []string  `json:"workspaces,omitempty"` // IDs de workspaces asignados
	PublicKey  string    `json:"public_key,omitempty"` // X25519 (pública, en claro)
}

// CreateUserRequest es la petición de creación de usuario.
type CreateUserRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
	Email    string `json:"email"`
	Role     Role   `json:"role"`
	Avatar   string `json:"avatar,omitempty"`
}

// UpdateUserRequest es la petición de actualización (campos opcionales).
type UpdateUserRequest struct {
	Email    *string `json:"email,omitempty"`
	Password *string `json:"password,omitempty"`
	Avatar   *string `json:"avatar,omitempty"`
	Role     *Role   `json:"role,omitempty"`
}

// Group representa un grupo de usuarios.
type Group struct {
	Name       string   `json:"name"`
	Members    []string `json:"members"`
	Workspaces []string `json:"workspaces"`
}

// ─────────────────────────────────────────────────────────────────────────────
// Errores
// ─────────────────────────────────────────────────────────────────────────────

var (
	ErrUserNotFound      = errors.New("users: usuario no encontrado")
	ErrUserAlreadyExists = errors.New("users: el usuario ya existe")
	ErrGroupNotFound     = errors.New("users: grupo no encontrado")
	ErrGroupExists       = errors.New("users: el grupo ya existe")
	ErrCannotDeleteAdmin = errors.New("users: no se puede eliminar el usuario admin")
	ErrInvalidUsername   = errors.New("users: nombre de usuario inválido (solo letras, números, guiones y puntos)")
	ErrWeakPassword      = errors.New("users: contraseña demasiado débil (mín. 12 chars, 1 mayúscula, 1 número, 1 símbolo)")
)

var validUsername = regexp.MustCompile(`^[a-zA-Z0-9._-]{2,32}$`)

// Go's regexp engine (RE2) no soporta lookaheads (?=...).
// Validamos cada requisito de la contraseña por separado.
var (
	reHasUpper  = regexp.MustCompile(`[A-Z]`)
	reHasDigit  = regexp.MustCompile(`[0-9]`)
	reHasSymbol = regexp.MustCompile(`[^a-zA-Z0-9]`)
)

// validatePassword comprueba los requisitos de complejidad de la contraseña:
// mínimo 12 caracteres, al menos una mayúscula, un número y un símbolo.
func validatePassword(p string) bool {
	return len(p) >= 12 &&
		reHasUpper.MatchString(p) &&
		reHasDigit.MatchString(p) &&
		reHasSymbol.MatchString(p)
}

// ─────────────────────────────────────────────────────────────────────────────
// Service
// ─────────────────────────────────────────────────────────────────────────────

// Service gestiona usuarios y grupos.
type Service struct {
	store backend.Store
}

// New crea un Service de usuarios.
func New(store backend.Store) *Service {
	return &Service{store: store}
}

// ─────────────────────────────────────────────────────────────────────────────
// Usuarios — CRUD
// ─────────────────────────────────────────────────────────────────────────────

// Create crea un nuevo usuario.
func (s *Service) Create(ctx context.Context, req CreateUserRequest) (*User, error) {
	if !validUsername.MatchString(req.Username) {
		return nil, ErrInvalidUsername
	}
	if !validatePassword(req.Password) {
		return nil, ErrWeakPassword
	}
	if req.Role == "" {
		req.Role = RoleMember
	}

	// Verificar que no existe
	exists, _ := s.store.Exists(ctx, "users:"+req.Username+":role")
	if exists {
		return nil, ErrUserAlreadyExists
	}

	// Hash de contraseña
	hash, err := crypto.HashPassword(req.Password, crypto.DefaultArgon2Params)
	if err != nil {
		return nil, fmt.Errorf("users: hash password: %w", err)
	}

	now := time.Now().UTC()

	// Datos no sensibles en claro
	meta := map[string]interface{}{
		"role":       string(req.Role),
		"avatar":     req.Avatar,
		"created_at": now.Format(time.RFC3339),
		"public_key": "",
	}
	if err := s.store.HSet(ctx, "users:"+req.Username+":meta", meta); err != nil {
		return nil, err
	}

	// Campos sensibles cifrados
	if err := s.store.SetEncrypted(ctx, "users:"+req.Username+":password", hash, 0); err != nil {
		return nil, err
	}
	if req.Email != "" {
		if err := s.store.SetEncrypted(ctx, "users:"+req.Username+":email", req.Email, 0); err != nil {
			return nil, err
		}
	}

	// Añadir al índice
	_ = s.store.SAdd(ctx, "users:index", req.Username)

	u := &User{
		Username:  req.Username,
		Email:     req.Email,
		Avatar:    req.Avatar,
		Role:      req.Role,
		CreatedAt: now,
	}
	return u, nil
}

// Get carga un usuario del store. Si includeEmail es true, descifra el email.
func (s *Service) Get(ctx context.Context, username string, includeEmail bool) (*User, error) {
	meta, err := s.store.HGetAll(ctx, "users:"+username+":meta")
	if err != nil || len(meta) == 0 {
		return nil, ErrUserNotFound
	}
	u := &User{
		Username: username,
		Role:     Role(meta["role"]),
		Avatar:   meta["avatar"],
		PublicKey: meta["public_key"],
	}
	if ts, err := time.Parse(time.RFC3339, meta["created_at"]); err == nil {
		u.CreatedAt = ts
	}

	if includeEmail {
		if email, err := s.store.GetEncrypted(ctx, "users:"+username+":email"); err == nil {
			u.Email = email
		}
	}

	locked, _ := s.store.Get(ctx, "users:"+username+":locked")
	u.Locked = locked == "true"

	totpEnabled, _ := s.store.Get(ctx, "users:"+username+":totp_enabled")
	u.TOTPEnabled = totpEnabled == "true"

	// Workspaces
	ws, _ := s.store.SMembers(ctx, "users:"+username+":workspaces")
	u.Workspaces = ws

	return u, nil
}

// List devuelve todos los usuarios (sin email; solo admin lo necesita).
func (s *Service) List(ctx context.Context) ([]*User, error) {
	usernames, err := s.store.SMembers(ctx, "users:index")
	if err != nil {
		return nil, err
	}
	users := make([]*User, 0, len(usernames))
	for _, uname := range usernames {
		u, err := s.Get(ctx, uname, false)
		if err != nil {
			continue
		}
		users = append(users, u)
	}
	return users, nil
}

// Update modifica los campos de un usuario.
func (s *Service) Update(ctx context.Context, username string, req UpdateUserRequest) (*User, error) {
	_, err := s.Get(ctx, username, false)
	if err != nil {
		return nil, err
	}

	if req.Password != nil {
		if !validatePassword(*req.Password) {
			return nil, ErrWeakPassword
		}
		hash, err := crypto.HashPassword(*req.Password, crypto.DefaultArgon2Params)
		if err != nil {
			return nil, err
		}
		if err := s.store.SetEncrypted(ctx, "users:"+username+":password", hash, 0); err != nil {
			return nil, err
		}
	}
	if req.Email != nil {
		if err := s.store.SetEncrypted(ctx, "users:"+username+":email", *req.Email, 0); err != nil {
			return nil, err
		}
	}

	meta := map[string]interface{}{}
	if req.Avatar != nil {
		meta["avatar"] = *req.Avatar
	}
	if req.Role != nil {
		meta["role"] = string(*req.Role)
	}
	if len(meta) > 0 {
		if err := s.store.HSet(ctx, "users:"+username+":meta", meta); err != nil {
			return nil, err
		}
	}

	return s.Get(ctx, username, req.Email != nil)
}

// Delete elimina un usuario y todos sus datos.
// El usuario "admin" no puede eliminarse.
func (s *Service) Delete(ctx context.Context, username string) error {
	if username == "admin" {
		return ErrCannotDeleteAdmin
	}
	u, err := s.Get(ctx, username, false)
	if err != nil {
		return err
	}
	_ = u // futuro: limpiar workspaces

	keys := []string{
		"users:" + username + ":meta",
		"users:" + username + ":password",
		"users:" + username + ":email",
		"users:" + username + ":totp_secret",
		"users:" + username + ":totp_enabled",
		"users:" + username + ":locked",
		"users:" + username + ":failed_logins",
		"users:" + username + ":workspaces",
	}
	_ = s.store.Del(ctx, keys...)
	_ = s.store.SRem(ctx, "users:index", username)
	return nil
}

// Exists indica si el usuario existe.
func (s *Service) Exists(ctx context.Context, username string) bool {
	ok, _ := s.store.SIsMember(ctx, "users:index", username)
	return ok
}

// SetPublicKey guarda la clave pública X25519 del usuario (en claro).
func (s *Service) SetPublicKey(ctx context.Context, username, pubKey string) error {
	return s.store.HSet(ctx, "users:"+username+":meta", map[string]interface{}{"public_key": pubKey})
}

// AddWorkspace añade un workspace al conjunto del usuario.
func (s *Service) AddWorkspace(ctx context.Context, username, workspaceID string) error {
	return s.store.SAdd(ctx, "users:"+username+":workspaces", workspaceID)
}

// RemoveWorkspace quita un workspace del conjunto del usuario.
func (s *Service) RemoveWorkspace(ctx context.Context, username, workspaceID string) error {
	return s.store.SRem(ctx, "users:"+username+":workspaces", workspaceID)
}

// ─────────────────────────────────────────────────────────────────────────────
// Grupos
// ─────────────────────────────────────────────────────────────────────────────

// CreateGroup crea un grupo.
func (s *Service) CreateGroup(ctx context.Context, name string, members []string) (*Group, error) {
	exists, _ := s.store.SIsMember(ctx, "groups:index", name)
	if exists {
		return nil, ErrGroupExists
	}
	_ = s.store.SAdd(ctx, "groups:index", name)
	for _, m := range members {
		_ = s.store.SAdd(ctx, "groups:"+name+":members", m)
	}
	return &Group{Name: name, Members: members}, nil
}

// GetGroup carga un grupo.
func (s *Service) GetGroup(ctx context.Context, name string) (*Group, error) {
	ok, _ := s.store.SIsMember(ctx, "groups:index", name)
	if !ok {
		return nil, ErrGroupNotFound
	}
	members, _ := s.store.SMembers(ctx, "groups:"+name+":members")
	workspaces, _ := s.store.SMembers(ctx, "groups:"+name+":workspaces")
	return &Group{Name: name, Members: members, Workspaces: workspaces}, nil
}

// ListGroups devuelve todos los grupos.
func (s *Service) ListGroups(ctx context.Context) ([]*Group, error) {
	names, err := s.store.SMembers(ctx, "groups:index")
	if err != nil {
		return nil, err
	}
	groups := make([]*Group, 0, len(names))
	for _, n := range names {
		g, err := s.GetGroup(ctx, n)
		if err == nil {
			groups = append(groups, g)
		}
	}
	return groups, nil
}

// UpdateGroupMembers añade/elimina miembros de un grupo.
func (s *Service) UpdateGroupMembers(ctx context.Context, name string, add, remove []string) error {
	ok, _ := s.store.SIsMember(ctx, "groups:index", name)
	if !ok {
		return ErrGroupNotFound
	}
	for _, m := range add {
		_ = s.store.SAdd(ctx, "groups:"+name+":members", m)
	}
	for _, m := range remove {
		_ = s.store.SRem(ctx, "groups:"+name+":members", m)
	}
	return nil
}

// DeleteGroup elimina un grupo.
func (s *Service) DeleteGroup(ctx context.Context, name string) error {
	ok, _ := s.store.SIsMember(ctx, "groups:index", name)
	if !ok {
		return ErrGroupNotFound
	}
	_ = s.store.Del(ctx, "groups:"+name+":members", "groups:"+name+":workspaces")
	_ = s.store.SRem(ctx, "groups:index", name)
	return nil
}

// HasWorkspaceAccess comprueba si el usuario tiene acceso al workspace,
// directamente o a través de algún grupo.
func (s *Service) HasWorkspaceAccess(ctx context.Context, username, workspaceID string) (bool, error) {
	// Acceso directo
	direct, _ := s.store.SIsMember(ctx, "workspaces:"+workspaceID+":users", username)
	if direct {
		return true, nil
	}
	// Acceso por grupo
	groupNames, _ := s.store.SMembers(ctx, "groups:index")
	for _, g := range groupNames {
		isMember, _ := s.store.SIsMember(ctx, "groups:"+g+":members", username)
		if !isMember {
			continue
		}
		hasWS, _ := s.store.SIsMember(ctx, "groups:"+g+":workspaces", workspaceID)
		if hasWS {
			return true, nil
		}
	}
	return false, nil
}

// roleFromString convierte un string a Role con fallback seguro.
func roleFromString(s string) Role {
	if Role(s) == RoleAdmin {
		return RoleAdmin
	}
	return RoleMember
}

// ensure el compilador no se queja del import de json (lo usamos implícitamente)
var _ = json.Marshal