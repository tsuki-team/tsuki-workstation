// Package backend define la interfaz de almacenamiento del daemon.
// Permite intercambiar el backend entre Redis (nativo), Docker (Redis en
// contenedor) y Firebase (Firestore + Firebase Auth) sin cambiar el resto
// del código.
//
// Selección de backend en tiempo de ejecución mediante la variable de entorno
// TSUKI_BACKEND o el campo "backend" de config:server en Redis/Firestore:
//
//	redis    — go-redis contra un Redis local o remoto           (default)
//	docker   — Redis ejecutado en Docker; el daemon gestiona el contenedor
//	firebase — Firestore + Firebase Auth (requiere credenciales Google)
//
// En Windows la opción docker usa Docker Desktop; la opción firebase es
// transparente al SO (solo HTTPS). Ambas son compatibles con WSL2.
package backend

import (
	"context"
	"time"
)

// ─────────────────────────────────────────────────────────────────────────────
// Tipos de datos
// ─────────────────────────────────────────────────────────────────────────────

// Kind identifica el backend en uso.
type Kind string

const (
	KindRedis    Kind = "redis"
	KindDocker   Kind = "docker"
	KindFirebase Kind = "firebase"
)

// Config agrupa los parámetros necesarios para cada backend.
// Solo se leen los campos relevantes para el Kind seleccionado.
type Config struct {
	Kind Kind

	// ── Redis / Docker ──────────────────────────────────────────────────────
	// Dirección Redis (host:port). En modo docker, si está vacío, el daemon
	// arranca un contenedor Redis y usa 127.0.0.1:<puerto aleatorio>.
	RedisAddr     string
	RedisPassword string
	RedisDB       int

	// Docker: imagen Redis a usar (default: "redis:7-alpine")
	DockerRedisImage string
	// Docker: nombre del contenedor gestionado por el daemon
	DockerContainerName string

	// ── Firebase ────────────────────────────────────────────────────────────
	// Ruta al fichero JSON de credenciales de servicio de Google.
	// También puede setearse con GOOGLE_APPLICATION_CREDENTIALS.
	FirebaseCredentialsFile string
	// ID del proyecto Firebase.
	FirebaseProjectID string
}

// ─────────────────────────────────────────────────────────────────────────────
// Interfaz principal
// ─────────────────────────────────────────────────────────────────────────────

// Store es la interfaz que todos los backends deben implementar.
// Modela el subconjunto de Redis que usa el daemon:
//   - KV plano (no sensible)
//   - KV cifrado (sensible)
//   - Hash (HSet/HGet)
//   - Set (SAdd/SRem/SMembers)
//   - Pub/Sub
//   - Contadores atómicos
type Store interface {
	// ── Ciclo de vida ────────────────────────────────────────────────────────
	// Close libera recursos (conexiones, contenedores gestionados, etc.).
	Close() error

	// ── KV plano (para estados, flags, metadatos no sensibles) ──────────────
	Set(ctx context.Context, key, value string, ttl time.Duration) error
	Get(ctx context.Context, key string) (string, error)
	Del(ctx context.Context, keys ...string) error
	Exists(ctx context.Context, key string) (bool, error)
	Keys(ctx context.Context, pattern string) ([]string, error)
	Expire(ctx context.Context, key string, ttl time.Duration) error

	// ── KV cifrado (para campos sensibles: passwords, tokens, PII) ──────────
	// La clave maestra se fija en New; el Store la aplica internamente.
	SetEncrypted(ctx context.Context, key, value string, ttl time.Duration) error
	GetEncrypted(ctx context.Context, key string) (string, error)

	// ── Hash ─────────────────────────────────────────────────────────────────
	HSet(ctx context.Context, key string, fields map[string]interface{}) error
	HGetAll(ctx context.Context, key string) (map[string]string, error)
	HGet(ctx context.Context, key, field string) (string, error)
	HDel(ctx context.Context, key string, fields ...string) error

	HSetEncrypted(ctx context.Context, key string, fields map[string]string) error
	HGetEncrypted(ctx context.Context, key, field string) (string, error)
	HGetAllEncrypted(ctx context.Context, key string) (map[string]string, error)

	// ── Set ──────────────────────────────────────────────────────────────────
	SAdd(ctx context.Context, key string, members ...interface{}) error
	SRem(ctx context.Context, key string, members ...interface{}) error
	SMembers(ctx context.Context, key string) ([]string, error)
	SIsMember(ctx context.Context, key string, member interface{}) (bool, error)

	// ── Pub/Sub ──────────────────────────────────────────────────────────────
	Publish(ctx context.Context, channel, message string) error
	Subscribe(ctx context.Context, channels ...string) (Subscription, error)

	// ── Contadores atómicos ───────────────────────────────────────────────────
	Incr(ctx context.Context, key string) (int64, error)
	Decr(ctx context.Context, key string) (int64, error)
}

// Subscription abstrae el canal de mensajes de Pub/Sub.
// El backend Redis lo implementa sobre *goredis.PubSub;
// Docker lo implementa igual; Firebase lo implementa sobre Firestore onSnapshot.
type Subscription interface {
	// Receive bloquea hasta que llega un mensaje o el contexto se cancela.
	Receive(ctx context.Context) (Message, error)
	// Close cancela la suscripción.
	Close() error
}

// Message es un mensaje de Pub/Sub normalizado.
type Message struct {
	Channel string
	Payload string
}