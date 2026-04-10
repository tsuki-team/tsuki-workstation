// ── Enums ────────────────────────────────────────────────────────────────────

/** Estado de ejecución del microVM Firecracker. */
export type VMStatus = 'running' | 'suspended' | 'stopped'

/** Método de acceso habilitado en el workspace. */
export type AccessMethod = 'web' | 'client'

/** Modo de proyecto dentro del microVM. */
export type ProjectMode = 'single' | 'multi'

/** Lenguajes de programación soportados. */
export type ProjectLanguage = 'go' | 'python' | 'cpp' | 'ino'

// ── Sub-shapes ───────────────────────────────────────────────────────────────

/** Configuración del proyecto tsuki dentro del microVM. */
export interface ProjectConfig {
  mode:     ProjectMode
  board:    string
  language: ProjectLanguage
  packages: string[]
}

/** Recursos asignados al microVM. */
export interface VMResourceConfig {
  memory_mb: number
  vcpus:     number
  disk_gb:   number
  encrypted: boolean
}

// ── Workspace ─────────────────────────────────────────────────────────────────

/**
 * Workspace completo tal como lo devuelve el daemon.
 * Mapea directamente al struct `workspaces.Workspace` de Go.
 */
export interface Workspace {
  id:              string
  name:            string
  description:     string
  /** Usernames con acceso directo (sin grupo). */
  users:           string[]
  /** Nombres de grupos con acceso. */
  groups:          string[]
  access_methods:  AccessMethod[]
  project:         ProjectConfig
  vm:              VMResourceConfig
  /** Estado actual del microVM. */
  vm_state:        VMStatus
  /** IP interna del microVM (vacío si stopped). */
  vm_ip:           string
  /** Sesiones WebSocket activas en este momento. */
  active_sessions: number
  created_at:      string   // ISO 8601
  /** Admin-controlled policy; may be absent if server is pre-policy. */
  policy?:         WorkspacePolicy
}

/**
 * Workspace enriquecido con métricas de recursos del microVM.
 * El daemon puede incluir estas métricas cuando el VM está running.
 */
export interface WorkspaceWithMetrics extends Workspace {
  cpu_percent:  number
  ram_used_mb:  number
  ram_total_mb: number
}

// ── Requests ──────────────────────────────────────────────────────────────────

export interface CreateWorkspaceRequest {
  name:            string
  description?:    string
  users?:          string[]
  groups?:         string[]
  access_methods?: AccessMethod[]
  project?:        Partial<ProjectConfig>
  vm?:             Partial<VMResourceConfig>
}

// ── WorkspacePolicy ───────────────────────────────────────────────────────────

/**
 * Admin-controlled policy for a workspace. When a field is false, the
 * corresponding feature is disabled in the IDE regardless of user settings.
 * When lock_experiments is true, users cannot change experiment flags.
 */
export interface WorkspacePolicy {
  allow_terminal:      boolean
  allow_git:           boolean
  allow_packages:      boolean
  allow_export:        boolean
  allow_collab_tools:  boolean
  allow_settings:      boolean
  allow_sandbox:       boolean
  restricted_shell:    boolean
  screenshots_enabled: boolean
  lock_experiments:    boolean
  /** Forced experiment flag values (only applied when lock_experiments is true). */
  forced_experiments?: Record<string, boolean>
}

export interface WorkspaceSession {
  id:         string
  username:   string
  connected_at: string
  ip:         string
}

export interface UpdateWorkspaceRequest {
  name?:           string
  description?:    string
  users?:          string[]
  groups?:         string[]
  access_methods?: AccessMethod[]
  project?:        Partial<ProjectConfig>
  vm?:             Partial<VMResourceConfig>
}