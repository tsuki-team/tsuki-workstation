// ── Auth — request/response shapes ───────────────────────────────────────────

// ── Login ─────────────────────────────────────────────────────────────────────

export interface LoginRequest {
  username: string
  password: string
}

/**
 * Respuesta del endpoint POST /api/auth/login.
 *
 * - Si `totp_required` es false → `token` viene relleno; sesión establecida.
 * - Si `totp_required` es true  → `temp_token` viene relleno; hay que llamar
 *   a POST /api/auth/totp con el código TOTP para obtener el token definitivo.
 */
export interface LoginResponse {
  token?:         string
  totp_required?: boolean
  temp_token?:    string
}

// ── TOTP ──────────────────────────────────────────────────────────────────────

export interface TotpRequest {
  /** Token provisional recibido en LoginResponse cuando totp_required=true. */
  token_provisional: string
  /** Código TOTP de 6 dígitos. */
  code:              string
}

export interface TotpResponse {
  token: string
}

// ── Token refresh ─────────────────────────────────────────────────────────────

export interface RefreshTokenResponse {
  token: string
}

// ── Session ───────────────────────────────────────────────────────────────────

/**
 * Metadatos de una sesión activa (almacenados en Redis con TTL).
 * Usados internamente por el daemon; la GUI no los consume directamente.
 */
export interface SessionMeta {
  username:       string
  workspace_id:   string
  created_at:     string   // ISO 8601
  /** Clave pública X25519 del cliente (para E2E). */
  client_pub_key: string
  rotates_at:     string   // ISO 8601
}