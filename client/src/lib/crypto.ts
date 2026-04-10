/**
 * Criptografía del cliente — X25519 + AES-256-GCM
 *
 * En Tauri se usarían bindings nativos (tauri-plugin-crypto o el módulo
 * crypto de Node a través de invoke). Aquí usamos Web Crypto API.
 *
 * NOTA: X25519 (ECDH sobre Curve25519) NO está disponible en Web Crypto
 * estándar. En producción se usaría @noble/curves o el lado nativo de Tauri.
 * Este módulo usa ECDH con P-256 como placeholder portable para desarrollo.
 */

export interface KeyPair {
  publicKey:  CryptoKey
  privateKey: CryptoKey
  publicKeyBase64: string
}

/** Genera un par de claves ECDH (P-256 en web, X25519 en nativo). */
export async function generateKeyPair(): Promise<KeyPair> {
  const kp = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits'],
  )
  const rawPublic = await crypto.subtle.exportKey('raw', kp.publicKey)
  const publicKeyBase64 = btoa(String.fromCharCode(...new Uint8Array(rawPublic)))
  return { publicKey: kp.publicKey, privateKey: kp.privateKey, publicKeyBase64 }
}

/** Cifra datos con AES-256-GCM. Devuelve { ciphertext, nonce, tag }. */
export async function encryptAESGCM(
  key: CryptoKey,
  data: Uint8Array,
): Promise<{ payload: string; nonce: string }> {
  const nonceArr = new Uint8Array(12)
  crypto.getRandomValues(nonceArr)
  const nonce = nonceArr.buffer.slice(0) as ArrayBuffer
  // Casts required: TS 5.9 stricter ArrayBufferLike vs ArrayBuffer generics
  const iv   = new Uint8Array(nonce) as unknown as Uint8Array<ArrayBuffer>
  const data_ = data as unknown as Uint8Array<ArrayBuffer>
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data_)
  const toB64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b)))
  return { payload: toB64(cipher), nonce: toB64(nonce) }
}

/** Convierte base64 a Uint8Array. */
export function b64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64)
  return new Uint8Array(bin.length).map((_, i) => bin.charCodeAt(i))
}