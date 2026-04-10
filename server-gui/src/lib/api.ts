// Calls to tsuki-server-daemon via HTTP REST.
// En desarrollo apunta a localhost:7780.

import type { Workspace, User, License } from '../../../shared/types'
import type { WorkspacePolicy, WorkspaceSession } from '../../../shared/types/workspace'

export const BASE = (import.meta as any).env?.VITE_DAEMON_URL ?? 'http://127.0.0.1:7780'

// ── Token de sesión ──────────────────────────────────────────────────────────

let _token: string | null = localStorage.getItem('tsuki_token')

export function setToken(t: string | null) {
  _token = t
  if (t) localStorage.setItem('tsuki_token', t)
  else   localStorage.removeItem('tsuki_token')
}
export function getToken() { return _token }

// ── Fetch helper ─────────────────────────────────────────────────────────────

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (_token) headers['Authorization'] = `Bearer ${_token}`
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body != null ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }))
    throw new Error(err.error ?? `HTTP ${res.status}`)
  }
  if (res.status === 204) return undefined as unknown as T
  return res.json() as Promise<T>
}

// ── Auth ─────────────────────────────────────────────────────────────────────

export interface LoginResult {
  token?: string
  totp_required?: boolean
  temp_token?: string
}

export async function login(username: string, password: string): Promise<LoginResult> {
  const r = await req<LoginResult>('POST', '/api/auth/login', { username, password })
  if (r.token) setToken(r.token)
  return r
}
export async function loginTotp(tempToken: string, code: string): Promise<void> {
  const r = await req<{ token: string }>('POST', '/api/auth/totp', { token_provisional: tempToken, code })
  setToken(r.token)
}
export async function logout(): Promise<void> {
  await req('POST', '/api/auth/logout').catch(() => {})
  setToken(null)
}
export async function getMe(): Promise<User> {
  return req<User>('GET', '/api/auth/me')
}
export async function refreshToken(): Promise<void> {
  const r = await req<{ token: string }>('POST', '/api/auth/refresh')
  setToken(r.token)
}

// ── Workspaces ───────────────────────────────────────────────────────────────

export async function getWorkspaces(): Promise<Workspace[]> {
  return req<Workspace[]>('GET', '/api/workspaces')
}
export async function createWorkspace(data: { name: string; description?: string; users?: string[]; groups?: string[] }): Promise<Workspace> {
  return req<Workspace>('POST', '/api/workspaces', data)
}
export async function updateWorkspace(id: string, data: Partial<{ name: string; description: string; users: string[]; groups: string[]; project: unknown; vm: unknown }>): Promise<Workspace> {
  return req<Workspace>('PUT', `/api/workspaces/${id}`, data)
}
export async function deleteWorkspace(id: string): Promise<void> {
  return req('DELETE', `/api/workspaces/${id}`)
}
export async function startWorkspace(id: string): Promise<void> {
  return req('POST', `/api/workspaces/${id}/start`)
}
export async function stopWorkspace(id: string): Promise<void> {
  return req('POST', `/api/workspaces/${id}/stop`)
}
export async function suspendWorkspace(id: string): Promise<void> {
  return req('POST', `/api/workspaces/${id}/suspend`)
}

// ── Usuarios ─────────────────────────────────────────────────────────────────

export async function getUsers(): Promise<User[]> {
  return req<User[]>('GET', '/api/users')
}
export async function createUser(data: { username: string; password: string; email: string; role: string }): Promise<User> {
  return req<User>('POST', '/api/users', data)
}
export async function updateUser(id: string, data: Partial<{ email: string; role: string; password: string }>): Promise<User> {
  return req<User>('PUT', `/api/users/${id}`, data)
}
export async function deleteUser(id: string): Promise<void> {
  return req('DELETE', `/api/users/${id}`)
}
export async function revokeUserSessions(id: string): Promise<void> {
  return req('POST', `/api/users/${id}/revoke-sessions`)
}

// ── Licencia ─────────────────────────────────────────────────────────────────

export async function getLicense(): Promise<License> {
  return req<License>('GET', '/api/license')
}
export async function activateLicenseOnline(key: string): Promise<void> {
  return req('POST', '/api/license/activate', { key })
}
export async function activateLicenseOffline(fileBase64: string): Promise<void> {
  return req('POST', '/api/license/activate', { file: fileBase64 })
}
export async function deactivateLicense(): Promise<void> {
  return req('POST', '/api/license/deactivate')
}
export async function getLicenseFingerprint(): Promise<string> {
  const r = await req<{ fp: string }>('GET', '/api/license/fingerprint')
  return r.fp
}

// ── Config ────────────────────────────────────────────────────────────────────

export async function getConfig(): Promise<Record<string, unknown>> {
  return req('GET', '/api/config')
}
export async function updateConfig(cfg: Record<string, unknown>): Promise<void> {
  return req('PUT', '/api/config', cfg)
}

// ── Auditoría ─────────────────────────────────────────────────────────────────

export interface AuditEntry {
  event: string
  username: string
  ip: string
  workspace: string | null
  details: Record<string, unknown>
  timestamp: string
}

export async function getAuditLog(params?: { page?: number; page_size?: number; username?: string; event?: string }): Promise<AuditEntry[]> {
  const q = new URLSearchParams()
  if (params?.page)      q.set('page',      String(params.page))
  if (params?.page_size) q.set('page_size', String(params.page_size))
  if (params?.username)  q.set('username',  params.username)
  if (params?.event)     q.set('event',     params.event)
  const qs = q.toString()
  return req<AuditEntry[]>('GET', `/api/audit${qs ? '?' + qs : ''}`)
}

// ── Grupos ────────────────────────────────────────────────────────────────────

export interface Group {
  name:       string
  members:    string[]
  workspaces: string[]
}

export async function getGroups(): Promise<Group[]> {
  return req<Group[]>('GET', '/api/groups')
}
export async function createGroup(data: { name: string; members?: string[] }): Promise<Group> {
  return req<Group>('POST', '/api/groups', data)
}
export async function updateGroupMembers(name: string, data: { add: string[]; remove: string[] }): Promise<void> {
  return req('PUT', `/api/groups/${name}/members`, data)
}
export async function deleteGroup(name: string): Promise<void> {
  return req('DELETE', `/api/groups/${name}`)
}
// ── Setup ─────────────────────────────────────────────────────────────────────

/** Comprueba si el servidor necesita configuración inicial (sin auth). */
export async function getSetupStatus(): Promise<{ needs_setup: boolean }> {
  const res = await fetch(`${BASE}/api/setup/status`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

/**
 * Crea el primer usuario admin y devuelve un token de sesión.
 * Solo funciona si no existe ningún usuario en el servidor.
 * Guarda el token automáticamente para que los pasos siguientes del
 * wizard (config, licencia, workspace) puedan usar la API autenticada.
 */
export async function setupComplete(): Promise<void> {
  return req('POST', '/api/setup/complete')
}

export async function setupBootstrap(
  username: string,
  password: string,
  email:    string,
): Promise<{ token: string; username: string }> {
  const res = await fetch(`${BASE}/api/setup/bootstrap`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ username, password, email }),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }))
    throw new Error(err.error ?? `HTTP ${res.status}`)
  }
  const data: { token: string; username: string } = await res.json()
  // Guardar token para que los pasos siguientes del wizard funcionen
  if (data.token) setToken(data.token)
  return data
}

// ── Métricas y capturas ───────────────────────────────────────────────────────

export interface MetricPoint {
  t:       number  // Unix ms
  running: number
  cpu:     number  // % total
  ram_mb:  number
}

export interface StatsMetrics {
  points:     MetricPoint[]
  latest:     MetricPoint | null
  interval_s: number
}

export async function getStatsMetrics(): Promise<StatsMetrics> {
  return req<StatsMetrics>('GET', '/api/stats/metrics')
}

// ── Workspace policy & sessions ───────────────────────────────────────────────

export async function getWorkspacePolicy(id: string): Promise<WorkspacePolicy> {
  return req<WorkspacePolicy>('GET', `/api/workspaces/${id}/policy`)
}
export async function updateWorkspacePolicy(id: string, policy: WorkspacePolicy): Promise<void> {
  return req('PUT', `/api/workspaces/${id}/policy`, policy)
}
export async function getWorkspaceSessions(id: string): Promise<WorkspaceSession[]> {
  return req<WorkspaceSession[]>('GET', `/api/workspaces/${id}/sessions`)
}
export async function kickSession(workspaceId: string, sessionId: string): Promise<void> {
  return req('DELETE', `/api/workspaces/${workspaceId}/sessions/${sessionId}`)
}

/** URL de la captura de pantalla del IDE (token via ?token= para uso en <img src>). */
export function screenshotUrl(workspaceId: string): string {
  const tok = getToken()
  const qs = tok ? `?token=${encodeURIComponent(tok)}` : ''
  return `${BASE}/api/workspaces/${workspaceId}/screenshot${qs}`
}

// ── Logs de workspace ─────────────────────────────────────────────────────────

export interface WorkspaceLogEntry {
  id: string
  timestamp: string
  level: 'info' | 'warn' | 'error'
  op: string
  workspace_id: string
  message: string
}

export async function getWorkspaceLogs(params?: { workspace_id?: string; limit?: number }): Promise<WorkspaceLogEntry[]> {
  const q = new URLSearchParams()
  if (params?.workspace_id) q.set('workspace_id', params.workspace_id)
  if (params?.limit)        q.set('limit', String(params.limit))
  const qs = q.toString()
  return req<WorkspaceLogEntry[]>('GET', `/api/logs${qs ? '?' + qs : ''}`)
}