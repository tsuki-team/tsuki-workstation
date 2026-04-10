// Package license gestiona la activación y validación de licencias.
// Soporta activación online (HTTPS a license.tsuki.dev) y offline (.lic JWT).
package license

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/backend"
)

// ─────────────────────────────────────────────────────────────────────────────
// Tipos
// ─────────────────────────────────────────────────────────────────────────────

// Status del estado de la licencia.
type Status string

const (
	StatusActive  Status = "active"
	StatusGrace   Status = "grace"   // 72h tras fallos de revalidación
	StatusExpired Status = "expired"
	StatusTrial   Status = "trial"
)

// Info describe la licencia activa.
type Info struct {
	Status     Status    `json:"status"`
	Key        string    `json:"key,omitempty"`   // enmascarada (TSUKI-****-****-XXXX)
	Expires    time.Time `json:"expires"`
	Fingerprint string   `json:"fingerprint"`
	CheckedAt  time.Time `json:"checked_at"`
	GraceCount int       `json:"grace_count"`
	// Limits
	MaxWorkspaces    int `json:"max_workspaces"`
	MaxConcurrent    int `json:"max_concurrent"`
	MaxRegistered    int `json:"max_registered"`
	E2EEnabled       bool `json:"e2e_enabled"`
}

// trialLimits son los límites cuando no hay licencia.
var trialLimits = struct {
	workspaces, concurrent, registered int
	e2e                                bool
}{1, 2, 10, false}

// ─────────────────────────────────────────────────────────────────────────────
// Service
// ─────────────────────────────────────────────────────────────────────────────

const licenseServer = "https://license.tsuki.dev/v1"
const graceMaxCount = 3

// Service gestiona licencias.
type Service struct {
	store     backend.Store
	masterKey []byte
	jwtPubKey interface{} // clave pública RS256 del servidor de licencias
}

// New crea un Service de licencias.
// jwtPubKeyPEM es la clave pública RS256 del servidor de licencias en PEM
// (para verificar los JWT offline y online). Si es nil, la verificación JWT
// no se realiza (útil en tests).
func New(store backend.Store, masterKey []byte, jwtPubKeyPEM []byte) (*Service, error) {
	s := &Service{store: store, masterKey: masterKey}
	if len(jwtPubKeyPEM) > 0 {
		key, err := jwt.ParseRSAPublicKeyFromPEM(jwtPubKeyPEM)
		if err != nil {
			return nil, fmt.Errorf("license: clave pública JWT inválida: %w", err)
		}
		s.jwtPubKey = key
	}
	return s, nil
}

// ─────────────────────────────────────────────────────────────────────────────
// Activación
// ─────────────────────────────────────────────────────────────────────────────

// ActivateOnline activa la licencia contactando license.tsuki.dev.
func (s *Service) ActivateOnline(ctx context.Context, key string) (*Info, error) {
	fp := HardwareFingerprint()
	payload, _ := json.Marshal(map[string]string{
		"key":                 key,
		"hardware_fingerprint": fp,
		"version":             "workstation-1.0",
	})
	req, err := http.NewRequestWithContext(ctx, "POST", licenseServer+"/activate", bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("license: no se pudo contactar con el servidor: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("license: servidor respondió %d", resp.StatusCode)
	}

	var result struct {
		Token   string `json:"token"`
		Expires string `json:"expires"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, err
	}

	info, err := s.parseAndStoreLicense(ctx, key, result.Token)
	if err != nil {
		return nil, err
	}
	return info, nil
}

// ActivateOffline activa con un archivo .lic (JWT firmado offline).
func (s *Service) ActivateOffline(ctx context.Context, licFileBase64 string) (*Info, error) {
	// licFileBase64 es el contenido del .lic en base64 o en texto plano (JWT directo)
	token := strings.TrimSpace(licFileBase64)
	// Si viene en base64, decodificar
	if !strings.Contains(token, ".") {
		decoded, err := decodeBase64(token)
		if err != nil {
			return nil, fmt.Errorf("license: fichero .lic inválido: %w", err)
		}
		token = strings.TrimSpace(string(decoded))
	}
	info, err := s.parseAndStoreLicense(ctx, "", token)
	if err != nil {
		return nil, err
	}
	return info, nil
}

// ─────────────────────────────────────────────────────────────────────────────
// Validación continua
// ─────────────────────────────────────────────────────────────────────────────

// Validate lee el estado actual de la licencia del store.
// Si no hay licencia, devuelve modo trial.
func (s *Service) Validate(ctx context.Context) (*Info, error) {
	statusRaw, err := s.store.Get(ctx, "license:status")
	if err != nil {
		// Sin licencia → trial
		return s.trialInfo(ctx), nil
	}
	status := Status(statusRaw)

	info := &Info{Status: status}
	info.Fingerprint = HardwareFingerprint()

	if checkedAt, err := s.store.Get(ctx, "license:checked_at"); err == nil {
		if t, err := time.Parse(time.RFC3339, checkedAt); err == nil {
			info.CheckedAt = t
		}
	}
	if expiresRaw, err := s.store.Get(ctx, "license:expires"); err == nil {
		if t, err := time.Parse(time.RFC3339, expiresRaw); err == nil {
			info.Expires = t
		}
	}
	if graceRaw, err := s.store.Get(ctx, "license:grace_count"); err == nil {
		fmt.Sscanf(graceRaw, "%d", &info.GraceCount)
	}

	s.fillLimits(info)
	return info, nil
}

// Revalidate intenta revalidar la licencia online. Si falla, incrementa
// grace_count. Si llega a graceMaxCount, pone estado grace.
func (s *Service) Revalidate(ctx context.Context) error {
	tokenEnc, err := s.store.GetEncrypted(ctx, "license:token")
	if err != nil {
		return errors.New("license: no hay token guardado")
	}
	keyEnc, _ := s.store.GetEncrypted(ctx, "license:key")

	// Intentar reactivación online
	_, err = s.ActivateOnline(ctx, keyEnc)
	if err != nil {
		// Fallo: incrementar grace_count
		n, _ := s.store.Incr(ctx, "license:grace_count")
		if int(n) >= graceMaxCount {
			_ = s.store.Set(ctx, "license:status", string(StatusGrace), 0)
		}
		return fmt.Errorf("license: revalidación fallida (intento %d): %w", n, err)
	}
	_ = tokenEnc // evitar unused
	// Reset grace_count en éxito
	_ = s.store.Set(ctx, "license:grace_count", "0", 0)
	return nil
}

// Deactivate elimina la licencia del store.
func (s *Service) Deactivate(ctx context.Context) error {
	keys := []string{
		"license:key", "license:token", "license:hardware",
		"license:expires", "license:status", "license:checked_at", "license:grace_count",
	}
	return s.store.Del(ctx, keys...)
}

// ─────────────────────────────────────────────────────────────────────────────
// Hardware fingerprint
// ─────────────────────────────────────────────────────────────────────────────

// HardwareFingerprint genera un fingerprint único del servidor combinando
// la MAC de la interfaz principal, el hostname y el UUID de CPU si está disponible.
func HardwareFingerprint() string {
	hostname, _ := os.Hostname()
	mac := primaryMAC()
	cpuID := readCPUID()
	raw := fmt.Sprintf("%s:%s:%s", hostname, mac, cpuID)
	sum := sha256.Sum256([]byte(raw))
	return fmt.Sprintf("%x", sum[:16]) // 32 chars hex
}

func primaryMAC() string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return "unknown"
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		if iface.HardwareAddr != nil {
			return iface.HardwareAddr.String()
		}
	}
	return "unknown"
}

func readCPUID() string {
	// Linux: /sys/class/dmi/id/product_uuid
	data, err := os.ReadFile("/sys/class/dmi/id/product_uuid")
	if err == nil {
		return strings.TrimSpace(string(data))
	}
	// Windows: wmic csproduct get UUID — no disponible en todos los entornos
	return "unknown"
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers internos
// ─────────────────────────────────────────────────────────────────────────────

func (s *Service) parseAndStoreLicense(ctx context.Context, key, token string) (*Info, error) {
	// Verificar JWT si tenemos la clave pública
	var claims jwt.MapClaims
	if s.jwtPubKey != nil {
		parsed, err := jwt.ParseWithClaims(token, &jwt.MapClaims{}, func(t *jwt.Token) (interface{}, error) {
			return s.jwtPubKey, nil
		})
		if err != nil || !parsed.Valid {
			return nil, fmt.Errorf("license: JWT inválido: %w", err)
		}
		claims = *parsed.Claims.(*jwt.MapClaims)
	} else {
		// Sin verificación (dev/test): parsear sin validar firma
		parts := strings.Split(token, ".")
		if len(parts) < 2 {
			return nil, errors.New("license: JWT malformado")
		}
		claimsBytes, err := decodeBase64URL(parts[1])
		if err != nil {
			return nil, err
		}
		if err := json.Unmarshal(claimsBytes, &claims); err != nil {
			return nil, err
		}
	}

	expiresStr := ""
	if exp, ok := claims["expires"].(string); ok {
		expiresStr = exp
	} else if exp, ok := claims["exp"].(float64); ok {
		expiresStr = time.Unix(int64(exp), 0).UTC().Format(time.RFC3339)
	}
	now := time.Now().UTC()

	// Persistir
	if key != "" {
		_ = s.store.SetEncrypted(ctx, "license:key", key, 0)
	}
	_ = s.store.SetEncrypted(ctx, "license:token", token, 0)
	_ = s.store.Set(ctx, "license:hardware", HardwareFingerprint(), 0)
	_ = s.store.Set(ctx, "license:expires", expiresStr, 0)
	_ = s.store.Set(ctx, "license:status", string(StatusActive), 0)
	_ = s.store.Set(ctx, "license:checked_at", now.Format(time.RFC3339), 0)
	_ = s.store.Set(ctx, "license:grace_count", "0", 0)

	info := &Info{
		Status:      StatusActive,
		Fingerprint: HardwareFingerprint(),
		CheckedAt:   now,
	}
	if expiresStr != "" {
		if t, err := time.Parse(time.RFC3339, expiresStr); err == nil {
			info.Expires = t
		}
	}
	s.fillLimits(info)
	return info, nil
}

func (s *Service) trialInfo(ctx context.Context) *Info {
	return &Info{
		Status:           StatusTrial,
		Fingerprint:      HardwareFingerprint(),
		CheckedAt:        time.Now().UTC(),
		MaxWorkspaces:    trialLimits.workspaces,
		MaxConcurrent:    trialLimits.concurrent,
		MaxRegistered:    trialLimits.registered,
		E2EEnabled:       trialLimits.e2e,
	}
}

func (s *Service) fillLimits(info *Info) {
	switch info.Status {
	case StatusTrial:
		info.MaxWorkspaces = trialLimits.workspaces
		info.MaxConcurrent = trialLimits.concurrent
		info.MaxRegistered = trialLimits.registered
		info.E2EEnabled = trialLimits.e2e
	case StatusGrace, StatusActive:
		// En producción, estos límites vendrían del JWT.
		// Por ahora usamos valores por defecto generosos.
		info.MaxWorkspaces = 100
		info.MaxConcurrent = 50
		info.MaxRegistered = 1000
		info.E2EEnabled = true
	case StatusExpired:
		info.MaxWorkspaces = 0
		info.MaxConcurrent = 0
		info.MaxRegistered = 0
		info.E2EEnabled = false
	}
}

func decodeBase64(s string) ([]byte, error) {
	return base64.StdEncoding.DecodeString(s)
}

func decodeBase64URL(s string) ([]byte, error) {
	// Añadir padding si falta
	switch len(s) % 4 {
	case 2:
		s += "=="
	case 3:
		s += "="
	}
	return base64.URLEncoding.DecodeString(s)
}	