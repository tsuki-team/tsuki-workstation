// Package redis envuelve go-redis con cifrado AES-256-GCM por campo.
// Ningún valor sensible (contraseñas, tokens, datos de usuario) se almacena
// en Redis en claro. La clave maestra viene de /etc/tsuki/server.key.
package redis

import (
	"context"
	"errors"
	"fmt"
	"time"

	goredis "github.com/go-redis/redis/v8"

	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/crypto"
)

// Client envuelve un *goredis.Client añadiendo cifrado transparente.
type Client struct {
	rdb       *goredis.Client
	masterKey []byte // 32 bytes AES-256
}

// Config contiene los parámetros de conexión a Redis.
type Config struct {
	Addr     string // "localhost:6379"
	Password string // "" si no hay contraseña
	DB       int    // base de datos (0 por defecto)
}

// New crea un nuevo Client. masterKey debe ser 32 bytes.
func New(cfg Config, masterKey []byte) (*Client, error) {
	if len(masterKey) != 32 {
		return nil, errors.New("redis: masterKey debe ser 32 bytes")
	}
	rdb := goredis.NewClient(&goredis.Options{
		Addr:         cfg.Addr,
		Password:     cfg.Password,
		DB:           cfg.DB,
		DialTimeout:  5 * time.Second,
		ReadTimeout:  3 * time.Second,
		WriteTimeout: 3 * time.Second,
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := rdb.Ping(ctx).Err(); err != nil {
		return nil, fmt.Errorf("redis: no se pudo conectar a %s: %w", cfg.Addr, err)
	}
	return &Client{rdb: rdb, masterKey: masterKey}, nil
}

// Close cierra la conexión a Redis.
func (c *Client) Close() error {
	return c.rdb.Close()
}

// ── Operaciones de clave-valor planas (sin cifrado) ───────────────────────────
// Usar para flags, contadores, estados de VM — nada sensible.

// Set establece key = value con TTL (0 = sin expiración).
func (c *Client) Set(ctx context.Context, key, value string, ttl time.Duration) error {
	return c.rdb.Set(ctx, key, value, ttl).Err()
}

// Get obtiene el valor de key.
func (c *Client) Get(ctx context.Context, key string) (string, error) {
	return c.rdb.Get(ctx, key).Result()
}

// Del elimina una o varias claves.
func (c *Client) Del(ctx context.Context, keys ...string) error {
	return c.rdb.Del(ctx, keys...).Err()
}

// Exists comprueba si key existe.
func (c *Client) Exists(ctx context.Context, key string) (bool, error) {
	n, err := c.rdb.Exists(ctx, key).Result()
	return n > 0, err
}

// Keys devuelve todas las claves que coinciden con el patrón.
func (c *Client) Keys(ctx context.Context, pattern string) ([]string, error) {
	return c.rdb.Keys(ctx, pattern).Result()
}

// Expire establece el TTL de una clave existente.
func (c *Client) Expire(ctx context.Context, key string, ttl time.Duration) error {
	return c.rdb.Expire(ctx, key, ttl).Err()
}

// ── Operaciones cifradas ───────────────────────────────────────────────────────
// SetEncrypted / GetEncrypted para campos sensibles (contraseñas, tokens, PII).

// SetEncrypted cifra value con AES-256-GCM y lo almacena.
func (c *Client) SetEncrypted(ctx context.Context, key, value string, ttl time.Duration) error {
	encrypted, err := crypto.EncryptString(c.masterKey, value)
	if err != nil {
		return fmt.Errorf("redis: cifrado fallido para clave %q: %w", key, err)
	}
	return c.rdb.Set(ctx, key, encrypted, ttl).Err()
}

// GetEncrypted obtiene y descifra un campo almacenado con SetEncrypted.
func (c *Client) GetEncrypted(ctx context.Context, key string) (string, error) {
	encoded, err := c.rdb.Get(ctx, key).Result()
	if err != nil {
		return "", err
	}
	return crypto.DecryptString(c.masterKey, encoded)
}

// ── Hash (HSet/HGet) con cifrado por campo ────────────────────────────────────

// HSetEncrypted cifra cada valor del mapa y lo almacena en un hash Redis.
func (c *Client) HSetEncrypted(ctx context.Context, key string, fields map[string]string) error {
	args := make([]interface{}, 0, len(fields)*2)
	for f, v := range fields {
		encrypted, err := crypto.EncryptString(c.masterKey, v)
		if err != nil {
			return fmt.Errorf("redis: cifrado fallido para campo %q: %w", f, err)
		}
		args = append(args, f, encrypted)
	}
	return c.rdb.HSet(ctx, key, args...).Err()
}

// HGetEncrypted obtiene y descifra un campo de un hash Redis.
func (c *Client) HGetEncrypted(ctx context.Context, key, field string) (string, error) {
	encoded, err := c.rdb.HGet(ctx, key, field).Result()
	if err != nil {
		return "", err
	}
	return crypto.DecryptString(c.masterKey, encoded)
}

// HGetAllEncrypted obtiene y descifra todos los campos de un hash.
func (c *Client) HGetAllEncrypted(ctx context.Context, key string) (map[string]string, error) {
	raw, err := c.rdb.HGetAll(ctx, key).Result()
	if err != nil {
		return nil, err
	}
	out := make(map[string]string, len(raw))
	for f, encoded := range raw {
		v, err := crypto.DecryptString(c.masterKey, encoded)
		if err != nil {
			return nil, fmt.Errorf("redis: descifrado fallido para campo %q: %w", f, err)
		}
		out[f] = v
	}
	return out, nil
}

// HSet almacena campos en claro (para datos no sensibles como estado de VM).
func (c *Client) HSet(ctx context.Context, key string, fields map[string]interface{}) error {
	args := make([]interface{}, 0, len(fields)*2)
	for f, v := range fields {
		args = append(args, f, v)
	}
	return c.rdb.HSet(ctx, key, args...).Err()
}

// HGetAll obtiene todos los campos de un hash en claro.
func (c *Client) HGetAll(ctx context.Context, key string) (map[string]string, error) {
	return c.rdb.HGetAll(ctx, key).Result()
}

// HGet obtiene un campo de un hash en claro.
func (c *Client) HGet(ctx context.Context, key, field string) (string, error) {
	return c.rdb.HGet(ctx, key, field).Result()
}

// HDel elimina campos de un hash.
func (c *Client) HDel(ctx context.Context, key string, fields ...string) error {
	return c.rdb.HDel(ctx, key, fields...).Err()
}

// ── Set (conjunto) ────────────────────────────────────────────────────────────

// SAdd añade miembros a un conjunto.
func (c *Client) SAdd(ctx context.Context, key string, members ...interface{}) error {
	return c.rdb.SAdd(ctx, key, members...).Err()
}

// SRem elimina miembros de un conjunto.
func (c *Client) SRem(ctx context.Context, key string, members ...interface{}) error {
	return c.rdb.SRem(ctx, key, members...).Err()
}

// SMembers devuelve todos los miembros de un conjunto.
func (c *Client) SMembers(ctx context.Context, key string) ([]string, error) {
	return c.rdb.SMembers(ctx, key).Result()
}

// SIsMember comprueba si member pertenece al conjunto.
func (c *Client) SIsMember(ctx context.Context, key string, member interface{}) (bool, error) {
	return c.rdb.SIsMember(ctx, key, member).Result()
}

// ── Pub/Sub ───────────────────────────────────────────────────────────────────

// Publish publica un mensaje en un canal.
func (c *Client) Publish(ctx context.Context, channel, message string) error {
	return c.rdb.Publish(ctx, channel, message).Err()
}

// Subscribe se suscribe a un canal y devuelve el canal de mensajes.
func (c *Client) Subscribe(ctx context.Context, channels ...string) *goredis.PubSub {
	return c.rdb.Subscribe(ctx, channels...)
}

// ── Atomic counters ───────────────────────────────────────────────────────────

// Incr incrementa un contador atómicamente.
func (c *Client) Incr(ctx context.Context, key string) (int64, error) {
	return c.rdb.Incr(ctx, key).Result()
}

// Decr decrementa un contador atómicamente.
func (c *Client) Decr(ctx context.Context, key string) (int64, error) {
	return c.rdb.Decr(ctx, key).Result()
}

// ── Prefijos de claves ────────────────────────────────────────────────────────
// Convenio: usar estas constantes para evitar colisiones entre módulos.

const (
	PrefixUser      = "tsuki:user:"       // tsuki:user:<id>
	PrefixUserIndex = "tsuki:users"       // set con todos los IDs de usuario
	PrefixSession   = "tsuki:session:"    // tsuki:session:<token>
	PrefixWorkspace = "tsuki:workspace:"  // tsuki:workspace:<id>
	PrefixWSUsers   = "tsuki:ws:users:"   // tsuki:ws:users:<workspace_id>  (set)
	PrefixVMStatus  = "tsuki:vm:status:"  // tsuki:vm:status:<workspace_id>
	PrefixLicense   = "tsuki:license"     // único
	PrefixAudit     = "tsuki:audit"       // lista (lpush)
	PrefixSerial    = "tsuki:serial:"     // tsuki:serial:<port>
)