// ── Tipos de criptografía ─────────────────────────────────────────────────────
//
// Esquema E2E:
//   1. Cada usuario genera un par X25519 en el cliente al registrarse.
//   2. Al entrar a un workspace, se deriva una session key via ECDH + HKDF.
//   3. Los mensajes de colaboración se cifran con AES-256-GCM antes de enviar.
//   4. El servidor actúa como relay opaco y nunca ve las session keys.

// ── Claves ────────────────────────────────────────────────────────────────────

/** Par de claves X25519 del usuario. La clave privada nunca sale del cliente. */
export interface KeyPair {
  /** Clave pública X25519 (32 bytes). Se envía al servidor y se almacena en Redis. */
  publicKey:  Uint8Array
  /** Clave privada X25519 (32 bytes). Almacenada localmente cifrada con la contraseña. */
  privateKey: Uint8Array
}

/**
 * Session key derivada por ECDH (X25519) + HKDF.
 * Compartida entre todos los participantes del workspace, cifrada E2E.
 * El servidor nunca la conoce en texto plano.
 */
export interface SessionKey {
  /** Clave AES-256-GCM (32 bytes). */
  key:         Uint8Array
  workspaceId: string
}

// ── Clave pública serializada ─────────────────────────────────────────────────

/**
 * Clave pública de un usuario tal como viene del servidor
 * (base64 o hex, según implementación del daemon).
 */
export interface UserPublicKey {
  username:  string
  publicKey: string   // base64
}

/** Respuesta del endpoint GET /api/workspaces/:id/keys */
export interface WorkspaceKeysResponse {
  users: UserPublicKey[]
}

// ── Mensaje cifrado ───────────────────────────────────────────────────────────

/**
 * Resultado de cifrar un InnerEvent con AES-256-GCM.
 * Los tres campos van dentro del OuterMessage que se envía por WebSocket.
 */
export interface EncryptedMessage {
  /** Ciphertext en base64. */
  payload: string
  /** Nonce de 96 bits en base64. */
  nonce:   string
  /** GCM auth tag en base64. */
  tag:     string
}

// ── Almacenamiento local de clave privada ─────────────────────────────────────

/**
 * Formato de la clave privada almacenada localmente en el cliente.
 * La clave privada se cifra con AES-256-GCM derivando una clave
 * a partir de la contraseña del usuario mediante PBKDF2.
 */
export interface StoredPrivateKey {
  /** Clave privada cifrada (base64). */
  encryptedKey: string
  /** Salt de PBKDF2 (base64). */
  salt:         string
  /** Nonce AES-GCM (base64). */
  nonce:        string
  /** Iteraciones PBKDF2. */
  iterations:   number
}

// ── Auth — clave pública X25519 ───────────────────────────────────────────────

/** Body del endpoint POST /api/auth/keys */
export interface RegisterPublicKeyRequest {
  public_key: string   // base64
}