// Package crypto provee las primitivas criptográficas del daemon:
//   - AES-256-GCM  (cifrado simétrico en reposo y en tránsito)
//   - Argon2id     (hashing de contraseñas resistente a GPU)
//   - X25519+HKDF  (intercambio de claves E2E; el daemon solo hace relay)
package crypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"io"
	"os"
	"strings"

	"golang.org/x/crypto/argon2"
	"golang.org/x/crypto/curve25519"
	"golang.org/x/crypto/hkdf"
)

// ── Argon2id ─────────────────────────────────────────────────────────────────

// Argon2Params controla el coste del hash de contraseñas.
type Argon2Params struct {
	Memory      uint32 // KiB en RAM
	Iterations  uint32 // número de pasadas
	Parallelism uint8  // hilos paralelos
	SaltLen     uint32 // bytes de salt
	KeyLen      uint32 // bytes del hash resultante
}

// DefaultArgon2Params es conservador para un servidor con 1+ GiB de RAM.
var DefaultArgon2Params = Argon2Params{
	Memory:      64 * 1024,
	Iterations:  3,
	Parallelism: 4,
	SaltLen:     16,
	KeyLen:      32,
}

// HashPassword devuelve "<salt_b64>$<hash_b64>" usando Argon2id.
func HashPassword(password string, p Argon2Params) (string, error) {
	salt := make([]byte, p.SaltLen)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	hash := argon2.IDKey([]byte(password), salt, p.Iterations, p.Memory, p.Parallelism, p.KeyLen)
	return base64.RawStdEncoding.EncodeToString(salt) +
		"$" +
		base64.RawStdEncoding.EncodeToString(hash), nil
}

// VerifyPassword comprueba un hash producido por HashPassword en tiempo constante.
func VerifyPassword(password, encoded string) (bool, error) {
	parts := strings.SplitN(encoded, "$", 2)
	if len(parts) != 2 {
		return false, errors.New("crypto: formato de hash inválido")
	}
	salt, err := base64.RawStdEncoding.DecodeString(parts[0])
	if err != nil {
		return false, err
	}
	expectedHash, err := base64.RawStdEncoding.DecodeString(parts[1])
	if err != nil {
		return false, err
	}
	p := DefaultArgon2Params
	p.SaltLen = uint32(len(salt))
	p.KeyLen = uint32(len(expectedHash))
	actualHash := argon2.IDKey([]byte(password), salt, p.Iterations, p.Memory, p.Parallelism, p.KeyLen)
	return constantTimeEqual(actualHash, expectedHash), nil
}

// ── AES-256-GCM ──────────────────────────────────────────────────────────────

// Encrypt cifra plaintext con AES-256-GCM.
// Devuelve base64(nonce || ciphertext || tag).
func Encrypt(key, plaintext []byte) (string, error) {
	if len(key) != 32 {
		return "", errors.New("crypto: clave AES-256 debe ser 32 bytes")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err = io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}
	// Seal añade tag GCM al final
	sealed := gcm.Seal(nonce, nonce, plaintext, nil)
	return base64.RawStdEncoding.EncodeToString(sealed), nil
}

// Decrypt descifra un blob producido por Encrypt.
func Decrypt(key []byte, encoded string) ([]byte, error) {
	if len(key) != 32 {
		return nil, errors.New("crypto: clave AES-256 debe ser 32 bytes")
	}
	data, err := base64.RawStdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	ns := gcm.NonceSize()
	if len(data) < ns {
		return nil, errors.New("crypto: ciphertext demasiado corto")
	}
	return gcm.Open(nil, data[:ns], data[ns:], nil)
}

// EncryptString cifra un string UTF-8.
func EncryptString(key []byte, s string) (string, error) {
	return Encrypt(key, []byte(s))
}

// DecryptString descifra a string.
func DecryptString(key []byte, encoded string) (string, error) {
	b, err := Decrypt(key, encoded)
	return string(b), err
}

// ── X25519 + HKDF ────────────────────────────────────────────────────────────

// KeyPair es un par de claves X25519 (Curve25519).
type KeyPair struct {
	Public  [32]byte
	Private [32]byte
}

// GenerateKeyPair genera un par de claves X25519 aleatorio conforme a RFC 7748.
func GenerateKeyPair() (*KeyPair, error) {
	var priv [32]byte
	if _, err := rand.Read(priv[:]); err != nil {
		return nil, err
	}
	// Clamp mandatorio (RFC 7748 §5)
	priv[0] &= 248
	priv[31] &= 127
	priv[31] |= 64

	pub, err := curve25519.X25519(priv[:], curve25519.Basepoint)
	if err != nil {
		return nil, err
	}
	kp := &KeyPair{Private: priv}
	copy(kp.Public[:], pub)
	return kp, nil
}

// ECDH calcula el secreto compartido X25519.
func ECDH(priv, peerPub [32]byte) ([32]byte, error) {
	shared, err := curve25519.X25519(priv[:], peerPub[:])
	if err != nil {
		return [32]byte{}, err
	}
	var out [32]byte
	copy(out[:], shared)
	return out, nil
}

// DeriveSessionKey aplica HKDF-SHA256 sobre el secreto ECDH.
// info debe identificar el workspace (p.ej. el workspace ID en bytes).
// Nota: el daemon NUNCA llama a esta función; existe solo para referencia
// y para tests de integración. La derivación ocurre en el cliente.
func DeriveSessionKey(sharedSecret [32]byte, info []byte) ([]byte, error) {
	r := hkdf.New(sha256.New, sharedSecret[:], nil, info)
	key := make([]byte, 32)
	if _, err := io.ReadFull(r, key); err != nil {
		return nil, err
	}
	return key, nil
}

// ── Clave maestra del servidor ────────────────────────────────────────────────

// LoadServerKey carga la clave maestra de 32 bytes desde keyPath.
// Esta clave cifra los campos sensibles en Redis (nunca sale del servidor).
func LoadServerKey(keyPath string) ([]byte, error) {
	data, err := os.ReadFile(keyPath)
	if err != nil {
		return nil, err
	}
	if len(data) < 32 {
		return nil, errors.New("crypto: server.key debe tener al menos 32 bytes")
	}
	return data[:32], nil
}

// GenerateServerKey genera una nueva clave maestra y la escribe en keyPath
// con permisos 0600. Solo se usa durante el setup wizard.
func GenerateServerKey(keyPath string) ([]byte, error) {
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	if err := os.WriteFile(keyPath, key, 0o600); err != nil {
		return nil, err
	}
	return key, nil
}

// ── Utilidades ────────────────────────────────────────────────────────────────

// RandomBytes genera n bytes criptográficamente aleatorios.
func RandomBytes(n int) ([]byte, error) {
	b := make([]byte, n)
	_, err := rand.Read(b)
	return b, err
}

// RandomBase64 devuelve n bytes aleatorios en base64url sin padding.
func RandomBase64(n int) (string, error) {
	b, err := RandomBytes(n)
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// ── internos ─────────────────────────────────────────────────────────────────

func constantTimeEqual(a, b []byte) bool {
	if len(a) != len(b) {
		return false
	}
	var v byte
	for i := range a {
		v |= a[i] ^ b[i]
	}
	return v == 0
}