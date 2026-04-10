// ── Enums ────────────────────────────────────────────────────────────────────

/**
 * Estado de la licencia del servidor.
 * Mapea a `license.Status` en Go.
 *
 * - `trial`   — sin licencia, límites reducidos (1 WS, 2 concurrent, sin E2E)
 * - `active`  — licencia válida y verificada
 * - `grace`   — 72h tras fallos de revalidación; workspaces existentes siguen
 * - `expired` — licencia caducada; workspaces bloqueados
 */
export type LicenseStatus = 'trial' | 'active' | 'grace' | 'expired'

// ── License ───────────────────────────────────────────────────────────────────

/**
 * Información de licencia devuelta por el daemon.
 * Mapea a `license.Info` de Go.
 */
export interface License {
  /** Clave enmascarada (TSUKI-****-****-XXXX). Vacío en modo trial. */
  key:             string
  status:          LicenseStatus
  /** Timestamp de expiración (ISO 8601). Zero value si trial. */
  expires:         string
  /** Fingerprint hardware del servidor (MAC + CPU UUID + hostname). */
  fingerprint:     string
  /** Última verificación satisfactoria (ISO 8601). */
  checked_at:      string
  /** Número de fallos consecutivos de revalidación online. */
  grace_count:     number
  // ── Límites según la licencia ──────────────────────────────────────────
  /** Workspaces totales permitidos. */
  max_workspaces:  number
  /** Sesiones simultáneas permitidas por workspace. */
  max_concurrent:  number
  /** Usuarios registrados permitidos por workspace. */
  max_registered:  number
  /** Si el cifrado E2E está habilitado (false en trial). */
  e2e_enabled:     boolean
}

// ── Requests ──────────────────────────────────────────────────────────────────

/** Activación online con clave. */
export interface ActivateLicenseOnlineRequest {
  key: string
}

/** Activación offline con archivo .lic en base64. */
export interface ActivateLicenseOfflineRequest {
  file: string  // base64 del .lic
}

/** Respuesta del endpoint de fingerprint. */
export interface FingerprintResponse {
  fp: string
}