package backend

import (
	"context"
	"errors"
	"fmt"
	"time"

	goredis "github.com/go-redis/redis/v8"

	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/crypto"
)

// ─────────────────────────────────────────────────────────────────────────────
// redisStore — implementa Store sobre go-redis con cifrado AES-256-GCM.
// ─────────────────────────────────────────────────────────────────────────────

type redisStore struct {
	rdb       *goredis.Client
	masterKey []byte
}

func newRedisStore(cfg Config, masterKey []byte) (*redisStore, error) {
	if len(masterKey) != 32 {
		return nil, errors.New("backend/redis: masterKey debe ser 32 bytes")
	}
	addr := cfg.RedisAddr
	if addr == "" {
		addr = "127.0.0.1:6379"
	}
	rdb := goredis.NewClient(&goredis.Options{
		Addr:         addr,
		Password:     cfg.RedisPassword,
		DB:           cfg.RedisDB,
		DialTimeout:  5 * time.Second,
		ReadTimeout:  3 * time.Second,
		WriteTimeout: 3 * time.Second,
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := rdb.Ping(ctx).Err(); err != nil {
		return nil, fmt.Errorf("backend/redis: no se pudo conectar a %s: %w", addr, err)
	}
	return &redisStore{rdb: rdb, masterKey: masterKey}, nil
}

func (s *redisStore) Close() error { return s.rdb.Close() }

// ── KV plano ──────────────────────────────────────────────────────────────────

func (s *redisStore) Set(ctx context.Context, key, value string, ttl time.Duration) error {
	return s.rdb.Set(ctx, key, value, ttl).Err()
}
func (s *redisStore) Get(ctx context.Context, key string) (string, error) {
	return s.rdb.Get(ctx, key).Result()
}
func (s *redisStore) Del(ctx context.Context, keys ...string) error {
	return s.rdb.Del(ctx, keys...).Err()
}
func (s *redisStore) Exists(ctx context.Context, key string) (bool, error) {
	n, err := s.rdb.Exists(ctx, key).Result()
	return n > 0, err
}
func (s *redisStore) Keys(ctx context.Context, pattern string) ([]string, error) {
	return s.rdb.Keys(ctx, pattern).Result()
}
func (s *redisStore) Expire(ctx context.Context, key string, ttl time.Duration) error {
	return s.rdb.Expire(ctx, key, ttl).Err()
}

// ── KV cifrado ────────────────────────────────────────────────────────────────

func (s *redisStore) SetEncrypted(ctx context.Context, key, value string, ttl time.Duration) error {
	enc, err := crypto.EncryptString(s.masterKey, value)
	if err != nil {
		return fmt.Errorf("backend/redis: cifrado de %q: %w", key, err)
	}
	return s.rdb.Set(ctx, key, enc, ttl).Err()
}
func (s *redisStore) GetEncrypted(ctx context.Context, key string) (string, error) {
	enc, err := s.rdb.Get(ctx, key).Result()
	if err != nil {
		return "", err
	}
	return crypto.DecryptString(s.masterKey, enc)
}

// ── Hash ──────────────────────────────────────────────────────────────────────

func (s *redisStore) HSet(ctx context.Context, key string, fields map[string]interface{}) error {
	args := make([]interface{}, 0, len(fields)*2)
	for f, v := range fields {
		args = append(args, f, v)
	}
	return s.rdb.HSet(ctx, key, args...).Err()
}
func (s *redisStore) HGetAll(ctx context.Context, key string) (map[string]string, error) {
	return s.rdb.HGetAll(ctx, key).Result()
}
func (s *redisStore) HGet(ctx context.Context, key, field string) (string, error) {
	return s.rdb.HGet(ctx, key, field).Result()
}
func (s *redisStore) HDel(ctx context.Context, key string, fields ...string) error {
	return s.rdb.HDel(ctx, key, fields...).Err()
}
func (s *redisStore) HSetEncrypted(ctx context.Context, key string, fields map[string]string) error {
	args := make([]interface{}, 0, len(fields)*2)
	for f, v := range fields {
		enc, err := crypto.EncryptString(s.masterKey, v)
		if err != nil {
			return fmt.Errorf("backend/redis: cifrado de campo %q: %w", f, err)
		}
		args = append(args, f, enc)
	}
	return s.rdb.HSet(ctx, key, args...).Err()
}
func (s *redisStore) HGetEncrypted(ctx context.Context, key, field string) (string, error) {
	enc, err := s.rdb.HGet(ctx, key, field).Result()
	if err != nil {
		return "", err
	}
	return crypto.DecryptString(s.masterKey, enc)
}
func (s *redisStore) HGetAllEncrypted(ctx context.Context, key string) (map[string]string, error) {
	raw, err := s.rdb.HGetAll(ctx, key).Result()
	if err != nil {
		return nil, err
	}
	out := make(map[string]string, len(raw))
	for f, enc := range raw {
		v, err := crypto.DecryptString(s.masterKey, enc)
		if err != nil {
			return nil, fmt.Errorf("backend/redis: descifrado de campo %q: %w", f, err)
		}
		out[f] = v
	}
	return out, nil
}

// ── Set ───────────────────────────────────────────────────────────────────────

func (s *redisStore) SAdd(ctx context.Context, key string, members ...interface{}) error {
	return s.rdb.SAdd(ctx, key, members...).Err()
}
func (s *redisStore) SRem(ctx context.Context, key string, members ...interface{}) error {
	return s.rdb.SRem(ctx, key, members...).Err()
}
func (s *redisStore) SMembers(ctx context.Context, key string) ([]string, error) {
	return s.rdb.SMembers(ctx, key).Result()
}
func (s *redisStore) SIsMember(ctx context.Context, key string, member interface{}) (bool, error) {
	return s.rdb.SIsMember(ctx, key, member).Result()
}

// ── Pub/Sub ───────────────────────────────────────────────────────────────────

func (s *redisStore) Publish(ctx context.Context, channel, message string) error {
	return s.rdb.Publish(ctx, channel, message).Err()
}
func (s *redisStore) Subscribe(ctx context.Context, channels ...string) (Subscription, error) {
	ps := s.rdb.Subscribe(ctx, channels...)
	// Verificar suscripción
	if _, err := ps.Receive(ctx); err != nil {
		_ = ps.Close()
		return nil, err
	}
	return &redisSub{ps: ps}, nil
}

// ── Contadores ────────────────────────────────────────────────────────────────

func (s *redisStore) Incr(ctx context.Context, key string) (int64, error) {
	return s.rdb.Incr(ctx, key).Result()
}
func (s *redisStore) Decr(ctx context.Context, key string) (int64, error) {
	return s.rdb.Decr(ctx, key).Result()
}

// ── redisSub ──────────────────────────────────────────────────────────────────

type redisSub struct {
	ps *goredis.PubSub
}

func (r *redisSub) Receive(ctx context.Context) (Message, error) {
	msg, err := r.ps.ReceiveMessage(ctx)
	if err != nil {
		return Message{}, err
	}
	return Message{Channel: msg.Channel, Payload: msg.Payload}, nil
}
func (r *redisSub) Close() error { return r.ps.Close() }