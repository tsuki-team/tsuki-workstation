// ── Enums ────────────────────────────────────────────────────────────────────

/** Rol de usuario. Mapea a `users.Role` en Go. */
export type UserRole = 'admin' | 'member'

// ── User ──────────────────────────────────────────────────────────────────────

/**
 * Usuario tal como lo devuelve el daemon.
 * Mapea al struct `users.User` de Go.
 *
 * El campo `email` solo viene relleno en contexto admin.
 */
export interface User {
  username:     string
  email:        string          // descifrado solo si el caller es admin
  avatar:       string          // base64 data-URI o URL
  role:         UserRole
  totp_enabled: boolean
  locked:       boolean
  created_at:   string          // ISO 8601
  /** IDs de workspaces asignados (puede estar vacío según contexto). */
  workspaces:   string[]
  /** Clave pública X25519 del usuario (texto plano, es pública). */
  public_key:   string
}

// ── Group ─────────────────────────────────────────────────────────────────────

/** Grupo de usuarios. Mapea a `users.Group` de Go. */
export interface Group {
  name:       string
  members:    string[]   // usernames
  workspaces: string[]   // workspace IDs
}

// ── Requests ──────────────────────────────────────────────────────────────────

export interface CreateUserRequest {
  username: string
  password: string
  email:    string
  role:     UserRole
  avatar?:  string
}

export interface UpdateUserRequest {
  email?:    string
  password?: string
  avatar?:   string
  role?:     UserRole
}

export interface CreateGroupRequest {
  name:    string
  members: string[]
}

export interface UpdateGroupMembersRequest {
  add:    string[]
  remove: string[]
}