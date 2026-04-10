// ── Enums ────────────────────────────────────────────────────────────────────

/**
 * Tipos de evento auditado.
 * Mapea a `audit.EventType` en Go.
 */
export type AuditEventType =
  | 'login_success'
  | 'login_failed'
  | 'logout'
  | 'session_revoked'
  | 'workspace_created'
  | 'workspace_deleted'
  | 'workspace_started'
  | 'workspace_stopped'
  | 'workspace_suspended'
  | 'user_created'
  | 'user_deleted'
  | 'user_modified'
  | 'upload_started'
  | 'license_changed'
  | 'config_changed'

// ── AuditEntry ────────────────────────────────────────────────────────────────

/**
 * Entrada del log de auditoría.
 * Mapea a `audit.Entry` de Go.
 */
export interface AuditEntry {
  id:        string
  event:     AuditEventType
  username:  string
  ip:        string
  /** ID del workspace implicado (vacío si no aplica). */
  workspace: string
  details:   Record<string, string>
  timestamp: string   // ISO 8601
}

// ── Query params ──────────────────────────────────────────────────────────────

export interface AuditQueryParams {
  page?:      number
  page_size?: number
  username?:  string
  event?:     AuditEventType | string
}

/** Formatos de exportación del log de auditoría. */
export type AuditExportFormat = 'csv' | 'json'