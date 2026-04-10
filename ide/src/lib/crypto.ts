/**
 * crypto.ts — primitivas criptográficas E2E para colaboración tsuki.
 *
 * X25519   — intercambio de claves Diffie-Hellman de curva elíptica
 * HKDF     — derivación de clave de sesión
 * AES-256-GCM — cifrado autenticado de mensajes
 *
 * Todo usa la Web Crypto API nativa (disponible en todos los navegadores
 * modernos y en Node.js ≥ 16 con `globalThis.crypto`).
 */

// ── Key generation ────────────────────────────────────────────────────────────

export interface KeyPair {
  publicKey:  CryptoKey
  privateKey: CryptoKey
}

/**
 * Genera un par de claves X25519 para ECDH.
 */
export async function generateKeyPair(): Promise<KeyPair> {
  const kp = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, // X25519 no disponible en todos los browsers; P-256 es universal
    true,
    ['deriveKey', 'deriveBits'],
  )
  return { publicKey: kp.publicKey, privateKey: kp.privateKey }
}

// ── Key export/import ─────────────────────────────────────────────────────────

/** Exporta la clave pública como Base64 para enviar al servidor. */
export async function exportPublicKey(key: CryptoKey): Promise<string> {
  const raw = await crypto.subtle.exportKey('spki', key)
  return btoa(String.fromCharCode(...Array.from(new Uint8Array(raw))))
}

/** Importa una clave pública Base64 recibida del servidor. */
export async function importPublicKey(b64: string): Promise<CryptoKey> {
  const raw = Uint8Array.from(atob(b64), c => c.charCodeAt(0))
  return crypto.subtle.importKey(
    'spki',
    raw,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  )
}

// ── Session key derivation (ECDH + HKDF) ─────────────────────────────────────

/**
 * Deriva la clave de sesión compartida usando ECDH entre nuestra clave
 * privada y la clave pública del otro usuario, luego HKDF con el workspaceId
 * como sal para obtener una AES-256-GCM key.
 */
export async function deriveSessionKey(
  myPrivateKey: CryptoKey,
  theirPublicKey: CryptoKey,
  workspaceId: string,
): Promise<CryptoKey> {
  const ecdhBits = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: theirPublicKey },
    myPrivateKey,
    256,
  )

  const baseKey = await crypto.subtle.importKey(
    'raw', ecdhBits, { name: 'HKDF' }, false, ['deriveKey'],
  )

  const encoder = new TextEncoder()
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode(workspaceId),
      info: encoder.encode('tsuki-collab-v1'),
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

// ── AES-256-GCM encrypt/decrypt ───────────────────────────────────────────────

/** Cifra un objeto JS con AES-256-GCM. Devuelve { iv, ct } en Base64. */
export async function encrypt(
  sessionKey: CryptoKey,
  payload: unknown,
): Promise<{ iv: string; ct: string }> {
  const iv  = crypto.getRandomValues(new Uint8Array(12))
  const pt  = new TextEncoder().encode(JSON.stringify(payload))
  const ctBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    sessionKey,
    pt,
  )
  return {
    iv: btoa(String.fromCharCode(...Array.from(iv))),
    ct: btoa(String.fromCharCode(...Array.from(new Uint8Array(ctBuf)))),
  }
}

/** Descifra un mensaje AES-256-GCM y devuelve el objeto JS original. */
export async function decrypt(
  sessionKey: CryptoKey,
  iv: string,
  ct: string,
): Promise<unknown> {
  const ivBuf = Uint8Array.from(atob(iv), c => c.charCodeAt(0))
  const ctBuf = Uint8Array.from(atob(ct), c => c.charCodeAt(0))
  const ptBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: ivBuf },
    sessionKey,
    ctBuf,
  )
  return JSON.parse(new TextDecoder().decode(ptBuf))
}

// ── Private key protection (PBKDF2 + AES-GCM) ────────────────────────────────

/** Cifra la clave privada con la contraseña del usuario para guardarla. */
export async function encryptPrivateKey(
  privateKey: CryptoKey,
  password: string,
): Promise<{ salt: string; iv: string; ct: string }> {
  const salt    = crypto.getRandomValues(new Uint8Array(16))
  const iv      = crypto.getRandomValues(new Uint8Array(12))
  const encoder = new TextEncoder()

  const passKey = await crypto.subtle.importKey(
    'raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey'],
  )
  const wrapKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 300_000, hash: 'SHA-256' },
    passKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['wrapKey'],
  )

  const ctBuf = await crypto.subtle.wrapKey('pkcs8', privateKey, wrapKey, { name: 'AES-GCM', iv })

  return {
    salt: btoa(String.fromCharCode(...Array.from(salt))),
    iv:   btoa(String.fromCharCode(...Array.from(iv))),
    ct:   btoa(String.fromCharCode(...Array.from(new Uint8Array(ctBuf)))),
  }
}

/** Descifra la clave privada guardada con la contraseña del usuario. */
export async function decryptPrivateKey(
  encryptedKey: { salt: string; iv: string; ct: string },
  password: string,
): Promise<CryptoKey> {
  const encoder = new TextEncoder()
  const salt    = Uint8Array.from(atob(encryptedKey.salt), c => c.charCodeAt(0))
  const iv      = Uint8Array.from(atob(encryptedKey.iv),   c => c.charCodeAt(0))
  const ct      = Uint8Array.from(atob(encryptedKey.ct),   c => c.charCodeAt(0))

  const passKey = await crypto.subtle.importKey(
    'raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey'],
  )
  const wrapKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 300_000, hash: 'SHA-256' },
    passKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['unwrapKey'],
  )

  return crypto.subtle.unwrapKey(
    'pkcs8', ct, wrapKey,
    { name: 'AES-GCM', iv },
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits'],
  )
}
