// Package auth gestiona autenticación, sesiones y 2FA (TOTP) del daemon.
// Contraseñas con Argon2id; tokens de sesión con 256 bits de entropía;
// rate limiting por IP y por username; rotación automática de tokens.
package auth

import (
	"context"
	"encoding/json"
	"errors"
	_ "fmt"
	"net"
	"time"

	"github.com/google/uuid"
	"github.com/pquerna/otp/totp"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/backend"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/crypto"
)

// ─────────────────────────────────────────────────────────────────────────────
// Errores exportados
// ─────────────────────────────────────────────────────────────────────────────

var (
	ErrInvalidCredentials = errors.New("auth: credenciales incorrectas")
	ErrAccountLocked      = errors.New("auth: cuenta bloqueada")
	ErrTOTPRequired       = errors.New("auth: se requiere código TOTP")
	ErrTOTPInvalid        = errors.New("auth: código TOTP inválido")
	ErrSessionNotFound    = errors.New("auth: sesión no encontrada")
	ErrSessionExpired     = errors.New("auth: sesión expirada")
	ErrRateLimited        = errors.New("auth: demasiados intentos; espera unos minutos")
)

// ─────────────────────────────────────────────────────────────────────────────
// Tipos
// ─────────────────────────────────────────────────────────────────────────────

// Session representa una sesión activa.
type Session struct {
	Token       string    `json:"token"`
	Username    string    `json:"username"`
	WorkspaceID string    `json:"workspace_id,omitempty"`
	CreatedAt   time.Time `json:"created_at"`
	RotatesAt   time.Time `json:"rotates_at"`
	ClientPubKey string   `json:"client_pub_key,omitempty"` // X25519 en base64
}

// LoginResult es la respuesta al login exitoso.
type LoginResult struct {
	Session      *Session
	TOTPRequired bool   // true si aún falta el código TOTP
	TempToken    string // token provisional (solo si TOTPRequired)
}

// Config de autenticación.
type Config struct {
	SessionTTL      time.Duration // default 24h
	RotateAfter     time.Duration // default 8h
	MaxFailedIP     int           // default 5 intentos por IP en 15min
	MaxFailedUser   int           // default 10 intentos → bloqueo
	IPWindowTTL     time.Duration // default 15min
}

// DefaultConfig devuelve la config por defecto.
func DefaultConfig() Config {
	return Config{
		SessionTTL:    24 * time.Hour,
		RotateAfter:   8 * time.Hour,
		MaxFailedIP:   5,
		MaxFailedUser: 10,
		IPWindowTTL:   15 * time.Minute,
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Service
// ─────────────────────────────────────────────────────────────────────────────

// Service gestiona autenticación y sesiones.
type Service struct {
	store  backend.Store
	cfg    Config
}

// New crea un Service de autenticación.
func New(store backend.Store, cfg Config) *Service {
	return &Service{store: store, cfg: cfg}
}

// ─────────────────────────────────────────────────────────────────────────────
// Login
// ─────────────────────────────────────────────────────────────────────────────

// Login autentica usuario/contraseña. Si el usuario tiene 2FA activo,
// devuelve TOTPRequired=true y un TempToken para completar con ValidateTOTP.
func (s *Service) Login(ctx context.Context, username, password, ip string) (*LoginResult, error) {
	// Rate limit por IP
	if err := s.checkIPRateLimit(ctx, ip); err != nil {
		return nil, err
	}

	// Cargar usuario (stub — los datos vienen de users.Service en la práctica;
	// aquí accedemos al store directamente para evitar dependencia circular)
	locked, _ := s.store.Get(ctx, "users:"+username+":locked")
	if locked == "true" {
		return nil, ErrAccountLocked
	}

	hashEnc, err := s.store.GetEncrypted(ctx, "users:"+username+":password")
	if err != nil {
		_ = s.recordFailedLogin(ctx, username, ip)
		return nil, ErrInvalidCredentials
	}

	ok, err := crypto.VerifyPassword(password, hashEnc)
	if err != nil || !ok {
		_ = s.recordFailedLogin(ctx, username, ip)
		return nil, ErrInvalidCredentials
	}

	// Login correcto — resetear contador de fallos
	_ = s.store.Del(ctx, "users:"+username+":failed_logins")

	// ¿Tiene 2FA?
	totpEnabled, _ := s.store.Get(ctx, "users:"+username+":totp_enabled")
	if totpEnabled == "true" {
		tempToken, err := crypto.RandomBase64(32)
		if err != nil {
			return nil, err
		}
		// Guardar token provisional (5min TTL)
		data, _ := json.Marshal(map[string]string{"username": username, "ip": ip})
		_ = s.store.Set(ctx, "auth:totp_pending:"+tempToken, string(data), 5*time.Minute)
		return &LoginResult{TOTPRequired: true, TempToken: tempToken}, nil
	}

	sess, err := s.createSession(ctx, username, "")
	if err != nil {
		return nil, err
	}
	return &LoginResult{Session: sess}, nil
}

// ValidateTOTP completa el login 2FA con el código TOTP.
func (s *Service) ValidateTOTP(ctx context.Context, tempToken, code string) (*Session, error) {
	raw, err := s.store.Get(ctx, "auth:totp_pending:"+tempToken)
	if err != nil {
		return nil, ErrSessionNotFound
	}
	var pending map[string]string
	if err := json.Unmarshal([]byte(raw), &pending); err != nil {
		return nil, ErrSessionNotFound
	}
	username := pending["username"]

	// Cargar el secreto TOTP cifrado
	secret, err := s.store.GetEncrypted(ctx, "users:"+username+":totp_secret")
	if err != nil {
		return nil, ErrTOTPInvalid
	}

	if !totp.Validate(code, secret) {
		return nil, ErrTOTPInvalid
	}

	// Invalidar token provisional
	_ = s.store.Del(ctx, "auth:totp_pending:"+tempToken)

	return s.createSession(ctx, username, "")
}

// ─────────────────────────────────────────────────────────────────────────────
// Sesiones
// ─────────────────────────────────────────────────────────────────────────────

// createSession crea y persiste una nueva sesión.
func (s *Service) createSession(ctx context.Context, username, workspaceID string) (*Session, error) {
	token, err := crypto.RandomBase64(32)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	sess := &Session{
		Token:       token,
		Username:    username,
		WorkspaceID: workspaceID,
		CreatedAt:   now,
		RotatesAt:   now.Add(s.cfg.RotateAfter),
	}
	data, err := json.Marshal(sess)
	if err != nil {
		return nil, err
	}
	if err := s.store.Set(ctx, "sessions:"+token, string(data), s.cfg.SessionTTL); err != nil {
		return nil, err
	}
	return sess, nil
}

// ValidateToken comprueba un token y devuelve la sesión. Rota el token si
// ha alcanzado RotatesAt (el antiguo token queda inválido inmediatamente).
func (s *Service) ValidateToken(ctx context.Context, token string) (*Session, error) {
	raw, err := s.store.Get(ctx, "sessions:"+token)
	if err != nil {
		return nil, ErrSessionNotFound
	}
	var sess Session
	if err := json.Unmarshal([]byte(raw), &sess); err != nil {
		return nil, ErrSessionExpired
	}

	now := time.Now().UTC()
	if now.After(sess.RotatesAt) {
		// Rotar: crear nueva sesión, invalidar la vieja
		newSess, err := s.createSession(ctx, sess.Username, sess.WorkspaceID)
		if err != nil {
			return nil, err
		}
		_ = s.store.Del(ctx, "sessions:"+token)
		return newSess, nil
	}
	return &sess, nil
}

// Logout invalida el token de sesión.
func (s *Service) Logout(ctx context.Context, token string) error {
	return s.store.Del(ctx, "sessions:"+token)
}

// RevokeAllSessions elimina todas las sesiones de un usuario.
func (s *Service) RevokeAllSessions(ctx context.Context, username string) error {
	keys, err := s.store.Keys(ctx, "sessions:*")
	if err != nil {
		return err
	}
	for _, k := range keys {
		raw, err := s.store.Get(ctx, k)
		if err != nil {
			continue
		}
		var sess Session
		if json.Unmarshal([]byte(raw), &sess) == nil && sess.Username == username {
			_ = s.store.Del(ctx, k)
		}
	}
	return nil
}

// SetClientPublicKey actualiza la clave pública X25519 de la sesión.
func (s *Service) SetClientPublicKey(ctx context.Context, token, pubKey string) error {
	raw, err := s.store.Get(ctx, "sessions:"+token)
	if err != nil {
		return ErrSessionNotFound
	}
	var sess Session
	if err := json.Unmarshal([]byte(raw), &sess); err != nil {
		return err
	}
	sess.ClientPubKey = pubKey
	data, _ := json.Marshal(sess)
	return s.store.Set(ctx, "sessions:"+token, string(data), s.cfg.SessionTTL)
}

// ─────────────────────────────────────────────────────────────────────────────
// TOTP setup
// ─────────────────────────────────────────────────────────────────────────────

// GenerateTOTPSecret genera un secreto TOTP y lo guarda cifrado.
// Devuelve la URL de aprovisionamiento (otpauth://) para el QR.
func (s *Service) GenerateTOTPSecret(ctx context.Context, username, issuer string) (string, error) {
	key, err := totp.Generate(totp.GenerateOpts{
		Issuer:      issuer,
		AccountName: username,
	})
	if err != nil {
		return "", err
	}
	if err := s.store.SetEncrypted(ctx, "users:"+username+":totp_secret", key.Secret(), 0); err != nil {
		return "", err
	}
	return key.URL(), nil
}

// EnableTOTP activa 2FA para un usuario (previamente debe haber un secreto
// generado con GenerateTOTPSecret y validado con un código).
func (s *Service) EnableTOTP(ctx context.Context, username, code string) error {
	secret, err := s.store.GetEncrypted(ctx, "users:"+username+":totp_secret")
	if err != nil {
		return errors.New("auth: no hay secreto TOTP pendiente")
	}
	if !totp.Validate(code, secret) {
		return ErrTOTPInvalid
	}
	return s.store.Set(ctx, "users:"+username+":totp_enabled", "true", 0)
}

// DisableTOTP desactiva 2FA.
func (s *Service) DisableTOTP(ctx context.Context, username string) error {
	_ = s.store.Del(ctx, "users:"+username+":totp_secret", "users:"+username+":totp_enabled")
	return nil
}

// ─────────────────────────────────────────────────────────────────────────────
// Rate limiting
// ─────────────────────────────────────────────────────────────────────────────

func (s *Service) checkIPRateLimit(ctx context.Context, ip string) error {
	// Normalizar IP (quitar puerto si viene con él)
	host, _, err := net.SplitHostPort(ip)
	if err != nil {
		host = ip
	}
	key := "auth:ip_fails:" + host
	n, err := s.store.Incr(ctx, key)
	if err != nil {
		return nil // en caso de error del store, no bloquear
	}
	if n == 1 {
		// Primera vez: poner TTL
		_ = s.store.Expire(ctx, key, s.cfg.IPWindowTTL)
	}
	if n > int64(s.cfg.MaxFailedIP) {
		return ErrRateLimited
	}
	return nil
}

func (s *Service) recordFailedLogin(ctx context.Context, username, ip string) error {
	// Contador por IP
	host, _, err := net.SplitHostPort(ip)
	if err != nil {
		host = ip
	}
	ipKey := "auth:ip_fails:" + host
	if n, _ := s.store.Incr(ctx, ipKey); n == 1 {
		_ = s.store.Expire(ctx, ipKey, s.cfg.IPWindowTTL)
	}

	// Contador por username → bloqueo permanente (hasta reset por admin)
	userKey := "users:" + username + ":failed_logins"
	n, _ := s.store.Incr(ctx, userKey)
	_ = s.store.Expire(ctx, userKey, s.cfg.IPWindowTTL)
	if int(n) >= s.cfg.MaxFailedUser {
		_ = s.store.Set(ctx, "users:"+username+":locked", "true", 0)
	}
	return nil
}

// UnlockUser desbloquea una cuenta (solo admin).
func (s *Service) UnlockUser(ctx context.Context, username string) error {
	return s.store.Del(ctx, "users:"+username+":locked", "users:"+username+":failed_logins")
}

// GenerateRegistrationID genera un ID único para nuevos recursos.
func GenerateRegistrationID() string {
	return uuid.New().String()
}