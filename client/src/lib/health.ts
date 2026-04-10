/**
 * health.ts — health check poller para workspaces.
 *
 * Comprueba periódicamente si cada workspace (con token) es accesible.
 * Actualiza el status del workspace en el store: 'connected' | 'offline' | 'error'.
 *
 * Se activa llamando a startHealthPoller() y se detiene con stopHealthPoller().
 * Solo comprueba workspaces que tengan token configurado.
 */

import { useStore } from './store'

const POLL_INTERVAL_MS = 15_000   // cada 15 segundos
const CHECK_TIMEOUT_MS = 5_000    // timeout por petición

let pollTimer: ReturnType<typeof setInterval> | null = null

async function checkWorkspace(id: string, serverUrl: string, token: string): Promise<void> {
  const { updateWorkspace } = useStore.getState()
  try {
    const controller = new AbortController()
    const timeout    = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS)
    updateWorkspace(id, { status: 'connecting' })
    const res = await fetch(`${serverUrl}/api/health`, {
      headers: { Authorization: `Bearer ${token}` },
      signal:  controller.signal,
    })
    clearTimeout(timeout)
    if (res.ok) {
      updateWorkspace(id, {
        status:   'connected',
        lastSeen: new Date().toISOString(),
      })
    } else {
      updateWorkspace(id, { status: 'error' })
    }
  } catch {
    updateWorkspace(id, { status: 'offline' })
  }
}

async function pollAll(): Promise<void> {
  const { workspaces } = useStore.getState()
  const candidates = workspaces.filter((w) => w.token && w.serverUrl)
  // Check all concurrently
  await Promise.allSettled(
    candidates.map((w) => checkWorkspace(w.id, w.serverUrl, w.token!))
  )
}

export function startHealthPoller(): void {
  if (pollTimer) return
  // Immediate first check
  pollAll()
  pollTimer = setInterval(pollAll, POLL_INTERVAL_MS)
}

export function stopHealthPoller(): void {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

/** Check a single workspace immediately (e.g. after adding or editing). */
export function checkNow(id: string): void {
  const ws = useStore.getState().workspaces.find((w) => w.id === id)
  if (ws?.token && ws.serverUrl) {
    checkWorkspace(ws.id, ws.serverUrl, ws.token)
  }
}
