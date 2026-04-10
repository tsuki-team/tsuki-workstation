// ── Configuración del servidor ────────────────────────────────────────────────
//
// Mapea a `api.ServerConfig` de Go y al esquema de Redis config:server.

/** Configuración completa del tsuki-server-daemon. */
export interface ServerConfig {
  // ── Red ────────────────────────────────────────────────────────────────
  port_http:           number    // default 7780
  enable_https:        boolean
  ssl_cert:            string    // ruta al .pem
  ssl_key:             string    // ruta a la clave privada
  /** Orígenes CORS permitidos separados por comas. Vacío = solo mismo origen. */
  cors_origins:        string

  // ── Redis ──────────────────────────────────────────────────────────────
  redis_url:           string    // "redis://localhost:6379"
  redis_password:      string

  // ── Firecracker / VMs ─────────────────────────────────────────────────
  firecracker_bin:     string    // "/usr/bin/firecracker"
  workspace_base_dir:  string    // "/var/tsuki/workspaces/"
  /** Segundos de inactividad antes de suspender un microVM. */
  suspension_timeout:  number    // default 300

  // ── Backend de VM (desarrollo) ────────────────────────────────────────
  /** "firecracker" | "docker" | "wsl". Docker como fallback de desarrollo. */
  vm_backend:          string
}

/** Valores por defecto del servidor (mirrors de Go defaultConfig()). */
export const DEFAULT_SERVER_CONFIG: ServerConfig = {
  port_http:           7780,
  enable_https:        false,
  ssl_cert:            '',
  ssl_key:             '',
  cors_origins:        '',
  redis_url:           'redis://localhost:6379',
  redis_password:      '',
  firecracker_bin:     '/usr/bin/firecracker',
  workspace_base_dir:  '/var/tsuki/workspaces/',
  suspension_timeout:  300,
  vm_backend:          'docker',
}

/** Subset mutable por el admin desde la GUI (todos los campos son opcionales). */
export type UpdateServerConfigRequest = Partial<ServerConfig>