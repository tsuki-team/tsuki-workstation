/**
 * web-adapter.ts — implementaciones web de las funciones de tauri.ts.
 *
 * Se usa cuando isTauri() === false (p.ej. dentro de un contenedor Docker).
 * Todas las llamadas se dirigen al ide-server (HTTP + WebSocket) que corre
 * en el mismo origen que los archivos estáticos.
 */

import type { DirEntry, ProcessHandle, ShellInfo } from './tauri'

// ── Web detection ─────────────────────────────────────────────────────────────

/**
 * True when running in a browser without Tauri (containerised IDE / web mode).
 * Set at build time via TSUKI_TARGET=web, or detected at runtime by absence of __TAURI__.
 */
export const IS_WEB: boolean =
  (process.env.TSUKI_TARGET === 'web') ||
  (typeof window !== 'undefined' && !('__TAURI__' in window))

// ── Session token ─────────────────────────────────────────────────────────────

/** Called by the auth system to store the active session token. */
let _sessionToken: string | null = null
export function setSessionToken(token: string | null) { _sessionToken = token }
export function getSessionToken(): string | null { return _sessionToken }

// ── URL helpers ───────────────────────────────────────────────────────────────

/**
 * Detecta el prefijo de proxy del workspace a partir de window.location.pathname.
 * Cuando el IDE se sirve vía daemon en /ide/<workspaceId>/..., devuelve "/ide/<id>".
 * En acceso directo al contenedor (dev) devuelve "".
 */
function getIdeBasePath(): string {
  if (typeof window === 'undefined') return ''
  const m = window.location.pathname.match(/^\/ide\/([^/]+)/)
  return m ? `/ide/${m[1]}` : ''
}

/**
 * Devuelve el ID del workspace cuando se accede vía proxy daemon (/ide/<id>).
 * En acceso directo al contenedor devuelve 'default'.
 */
export function getWorkspaceId(): string {
  if (typeof window === 'undefined') return 'default'
  const m = window.location.pathname.match(/^\/ide\/([^/]+)/)
  return m ? m[1] : 'default'
}

/**
 * Rutas que pertenecen al ide-server (no al daemon).
 * Cuando se accede vía proxy del daemon deben prefijarse con /ide/<wsId>/.
 */
const IDE_SERVER_PREFIXES = [
  '/api/fs/', '/api/settings', '/api/home', '/api/shells',
  '/api/git', '/api/tools/', '/internal/', '/ws/',
]

/**
 * Devuelve la URL correcta para un path del ide-server.
 * - En acceso directo: usa el path tal cual (mismo origen = ide-server).
 * - Vía proxy daemon: prefija con /ide/<workspaceId>.
 */
export function idePath(path: string): string {
  const isIdeServerPath = IDE_SERVER_PREFIXES.some(p => path.startsWith(p))
  if (!isIdeServerPath) return path
  const base = getIdeBasePath()
  return base ? base + path : path
}

export function wsURL(path: string): string {
  if (typeof window === 'undefined') return path
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  // En acceso vía proxy, los WS del ide-server van bajo /ide/<wsId>/ws/...
  const base = getIdeBasePath()
  const fullPath = base ? base + path : path
  return `${proto}//${window.location.host}${fullPath}`
}

async function apiFetch<T>(path: string, opts?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    ...(opts?.headers as Record<string, string> ?? {}),
  }
  // Usar Authorization: Bearer para ser compatible con extractBearer() del daemon.
  if (_sessionToken) headers['Authorization'] = `Bearer ${_sessionToken}`

  // Rutas del ide-server se redirigen a través del proxy del daemon.
  const finalPath = idePath(path)

  const res = await fetch(finalPath, { ...opts, headers })
  if (res.status === 401) {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('tsuki:session-expired'))
    }
    throw new Error('session-expired')
  }
  if (!res.ok) {
    let msg = res.statusText
    try { msg = (await res.json()).error ?? msg } catch {}
    throw new Error(msg)
  }
  return res.json() as Promise<T>
}

// ── File system ───────────────────────────────────────────────────────────────

export async function webReadFile(path: string): Promise<string> {
  const r = await apiFetch<{ content: string }>(`/api/fs/read?path=${encodeURIComponent(path)}`)
  return r.content
}

export async function webWriteFile(path: string, content: string): Promise<void> {
  await apiFetch('/api/fs/write', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, content }),
  })
}

export async function webCreateDirectory(path: string): Promise<void> {
  await apiFetch('/api/fs/mkdir', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  })
}

export async function webDeleteFile(path: string): Promise<void> {
  await apiFetch(`/api/fs/delete?path=${encodeURIComponent(path)}`, { method: 'DELETE' })
}

export async function webRenamePath(oldPath: string, newPath: string): Promise<void> {
  await apiFetch('/api/fs/rename', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ oldPath, newPath }),
  })
}

export async function webPathExists(path: string): Promise<boolean> {
  const r = await apiFetch<{ exists: boolean }>(`/api/fs/exists?path=${encodeURIComponent(path)}`)
  return r.exists
}

export async function webReadDirEntries(path: string): Promise<DirEntry[]> {
  return apiFetch<DirEntry[]>(`/api/fs/list?path=${encodeURIComponent(path)}`)
}

// ── Active project ────────────────────────────────────────────────────────────

/** Persists the active project in the user's prefs so it survives page refreshes. */
export async function webSaveActiveProject(name: string, path: string): Promise<void> {
  await apiFetch('/internal/prefs/active-project', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: { name, path } }),
  })
}

// ── Settings ──────────────────────────────────────────────────────────────────

export async function webLoadSettings(): Promise<string> {
  try {
    const r = await apiFetch<{ settings: string }>('/api/settings')
    return r.settings ?? '{}'
  } catch {
    return '{}'
  }
}

export async function webSaveSettings(settings: unknown): Promise<void> {
  const json = JSON.stringify(settings, null, 2)
  await apiFetch('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: json,
  })
}

// ── Shells ────────────────────────────────────────────────────────────────────

export async function webListShells(): Promise<ShellInfo[]> {
  return apiFetch<ShellInfo[]>('/api/shells')
}

// ── Git ───────────────────────────────────────────────────────────────────────

export async function webRunGit(args: string[], cwd: string): Promise<string> {
  const r = await apiFetch<{ output: string }>('/api/git', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ args, cwd }),
  })
  return r.output
}

// ── Tool detection ────────────────────────────────────────────────────────────

export async function webDetectTool(name: string): Promise<string> {
  const r = await apiFetch<{ path: string }>(`/api/tools/detect?name=${encodeURIComponent(name)}`)
  return r.path
}

// ── Home dir ──────────────────────────────────────────────────────────────────

export async function webGetHomeDir(): Promise<string | null> {
  try {
    const r = await apiFetch<{ home: string }>('/api/home')
    return r.home || null
  } catch {
    return null
  }
}

// ── PTY sessions ──────────────────────────────────────────────────────────────
//
// Protocolo WebSocket con /ws/pty/{id}:
//   Cliente → servidor  {"type":"init","cmd":...,"args":[],"cwd":...,"cols":80,"rows":24}
//                        {"type":"input","d":"ls\n"}
//                        {"type":"resize","cols":120,"rows":30}
//                        {"type":"kill"}
//   Servidor → cliente  {"type":"data","d":"<salida terminal>"}
//                        {"type":"exit","code":0}

type DataHandler = (data: string) => void
type ExitHandler = (code: number) => void

const ptyWS:          Map<string, WebSocket>        = new Map()
const ptyDataHdlrs:   Map<string, Set<DataHandler>> = new Map()
const ptyExitHdlrs:   Map<string, Set<ExitHandler>> = new Map()
const ptyDataBuffer:  Map<string, string[]>         = new Map()

export function webPtyCreate(
  id: string,
  cmd: string,
  args: string[],
  cwd: string | undefined,
  cols: number,
  rows: number,
  env?: Array<[string, string]>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    // Inicializar colecciones antes de abrir el socket para evitar
    // condiciones de carrera si onmessage dispara antes de que
    // webPtyOnData registre sus handlers.
    if (!ptyDataHdlrs.has(id)) ptyDataHdlrs.set(id, new Set())
    if (!ptyExitHdlrs.has(id)) ptyExitHdlrs.set(id, new Set())
    if (!ptyDataBuffer.has(id)) ptyDataBuffer.set(id, [])

    const ws = new WebSocket(wsURL(`/ws/pty/${id}`))
    ptyWS.set(id, ws)

    ws.onopen = () => {
      ws.send(JSON.stringify({
        type: 'init', cmd, args,
        cwd: cwd ?? '',
        cols, rows,
        env: env ?? [],
      }))
      resolve()
    }

    ws.onerror = () => reject(new Error(`[web-adapter] PTY WS failed for id=${id}`))

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data as string) as { type: string; d?: string; code?: number }
        if (msg.type === 'data' && msg.d !== undefined) {
          const hdlrs = ptyDataHdlrs.get(id)
          if (hdlrs && hdlrs.size > 0) {
            hdlrs.forEach(h => h(msg.d!))
          } else {
            ptyDataBuffer.get(id)?.push(msg.d)
          }
        } else if (msg.type === 'exit') {
          ptyExitHdlrs.get(id)?.forEach(h => h(msg.code ?? -1))
        }
      } catch {}
    }

    ws.onclose = () => {
      ptyExitHdlrs.get(id)?.forEach(h => h(-1))
      ptyWS.delete(id)
    }
  })
}

export async function webPtyWrite(id: string, data: string): Promise<void> {
  ptyWS.get(id)?.send(JSON.stringify({ type: 'input', d: data }))
}

export async function webPtyResize(id: string, cols: number, rows: number): Promise<void> {
  ptyWS.get(id)?.send(JSON.stringify({ type: 'resize', cols, rows }))
}

export async function webPtyKill(id: string): Promise<void> {
  const ws = ptyWS.get(id)
  try { ws?.send(JSON.stringify({ type: 'kill' })) } catch {}
  ws?.close()
  ptyWS.delete(id)
  ptyDataHdlrs.delete(id)
  ptyExitHdlrs.delete(id)
  ptyDataBuffer.delete(id)
}

export function webPtyOnData(id: string, handler: DataHandler): Promise<() => void> {
  let hdlrs = ptyDataHdlrs.get(id)
  if (!hdlrs) { hdlrs = new Set(); ptyDataHdlrs.set(id, hdlrs) }
  hdlrs.add(handler)

  // Vaciar buffer acumulado antes de registrar el handler.
  const buf = ptyDataBuffer.get(id)
  if (buf && buf.length > 0) {
    buf.splice(0).forEach(d => handler(d))
  }

  return Promise.resolve(() => { hdlrs!.delete(handler) })
}

export function webPtyOnExit(id: string, handler: ExitHandler): Promise<() => void> {
  let hdlrs = ptyExitHdlrs.get(id)
  if (!hdlrs) { hdlrs = new Set(); ptyExitHdlrs.set(id, hdlrs) }
  hdlrs.add(handler)
  return Promise.resolve(() => { hdlrs!.delete(handler) })
}

// ── Process spawning ──────────────────────────────────────────────────────────
//
// Protocolo WebSocket con /ws/proc/{id}:
//   Cliente → servidor  {"type":"init","cmd":...,"args":[],"cwd":...}
//                        {"type":"stdin","data":"..."}
//                        {"type":"kill"}
//   Servidor → cliente  {"type":"out","line":"..."}
//                        {"type":"err","line":"..."}
//                        {"type":"done","code":0}

function genProcID(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export function webSpawnProcess(
  cmd: string,
  args: string[],
  cwd: string | undefined,
  onLine: (line: string, isErr: boolean) => void,
): Promise<ProcessHandle> {
  const id = genProcID()

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsURL(`/ws/proc/${id}`))
    let resolveDone!: (code: number) => void
    const done = new Promise<number>(r => { resolveDone = r })
    let settled = false

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'init', cmd, args, cwd: cwd ?? '' }))
      if (!settled) {
        settled = true
        resolve({
          pid: -1,
          done,
          write: async (data) => ws.send(JSON.stringify({ type: 'stdin', data })),
          kill: async () => ws.send(JSON.stringify({ type: 'kill' })),
          dispose: () => { try { ws.close() } catch {} },
        })
      }
    }

    ws.onerror = () => {
      if (!settled) { settled = true; reject(new Error('[web-adapter] process WS failed')) }
      resolveDone(1)
    }

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data as string) as { type: string; line?: string; code?: number }
        if (msg.type === 'out') onLine(msg.line ?? '', false)
        else if (msg.type === 'err') onLine(msg.line ?? '', true)
        else if (msg.type === 'done') {
          resolveDone(msg.code ?? 0)
          ws.close()
        }
      } catch {}
    }

    ws.onclose = () => {
      if (!settled) { settled = true; reject(new Error('[web-adapter] process WS closed before init')) }
      resolveDone(1)
    }
  })
}

export function webSpawnShell(
  shell: ShellInfo,
  cwd: string | undefined,
  onLine: (line: string, isErr: boolean) => void,
): Promise<ProcessHandle> {
  return webSpawnProcess(shell.path, [], cwd, onLine)
}

// ── Workspace policy ──────────────────────────────────────────────────────────

export interface WorkspacePolicy {
  allow_sandbox: boolean
  allow_git: boolean
  allow_packages: boolean
  allow_export: boolean
  allow_collab_tools: boolean
  allow_settings: boolean
  allow_terminal: boolean
  restricted_shell: boolean
  screenshots_enabled: boolean
}

const _defaultPolicy: WorkspacePolicy = {
  allow_sandbox: true, allow_git: true, allow_packages: true,
  allow_export: true, allow_collab_tools: true, allow_settings: true,
  allow_terminal: true, restricted_shell: true, screenshots_enabled: false,
}

let _cachedPolicy: WorkspacePolicy | null = null

export async function getWorkspacePolicy(): Promise<WorkspacePolicy> {
  if (_cachedPolicy) return _cachedPolicy
  try {
    const p = await apiFetch<WorkspacePolicy>('/api/workspace-policy')
    _cachedPolicy = { ..._defaultPolicy, ...p }
    return _cachedPolicy
  } catch {
    return _defaultPolicy
  }
}

export function getCachedPolicy(): WorkspacePolicy {
  return _cachedPolicy ?? _defaultPolicy
}