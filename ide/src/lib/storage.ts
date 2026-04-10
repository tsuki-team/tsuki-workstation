/**
 * storage.ts — capa de persistencia abstracta.
 *
 * En modo desktop (Tauri): lee/escribe localStorage.
 * En modo web: usa GET/PUT/DEL contra ide-server /internal/prefs/:key
 *              con el token de sesión en la cabecera X-Session-Token.
 */

import { IS_WEB, getSessionToken, idePath } from './web-adapter'

export interface IStorage {
  get<T = unknown>(key: string): Promise<T | null>
  set(key: string, value: unknown): Promise<void>
  del(key: string): Promise<void>
}

// ── Desktop implementation ────────────────────────────────────────────────────

class LocalStorageImpl implements IStorage {
  async get<T>(key: string): Promise<T | null> {
    try {
      const raw = localStorage.getItem(key)
      if (raw == null) return null
      return JSON.parse(raw) as T
    } catch {
      return null
    }
  }

  async set(key: string, value: unknown): Promise<void> {
    try {
      localStorage.setItem(key, JSON.stringify(value))
    } catch { /* quota exceeded — ignore */ }
  }

  async del(key: string): Promise<void> {
    try { localStorage.removeItem(key) } catch {}
  }
}

// ── Web implementation ────────────────────────────────────────────────────────

class RemoteStorageImpl implements IStorage {
  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' }
    const tok = getSessionToken()
    if (tok) h['Authorization'] = `Bearer ${tok}`
    return h
  }

  async get<T>(key: string): Promise<T | null> {
    try {
      const res = await fetch(idePath(`/internal/prefs/${encodeURIComponent(key)}`), {
        headers: this.headers(),
      })
      if (res.status === 404) return null
      if (!res.ok) return null
      const body = await res.json() as { value: T }
      return body.value ?? null
    } catch {
      return null
    }
  }

  async set(key: string, value: unknown): Promise<void> {
    try {
      await fetch(idePath(`/internal/prefs/${encodeURIComponent(key)}`), {
        method: 'PUT',
        headers: this.headers(),
        body: JSON.stringify({ value }),
      })
    } catch { /* swallow — non-critical */ }
  }

  async del(key: string): Promise<void> {
    try {
      await fetch(idePath(`/internal/prefs/${encodeURIComponent(key)}`), {
        method: 'DELETE',
        headers: this.headers(),
      })
    } catch {}
  }
}

// ── Singleton export ──────────────────────────────────────────────────────────

/**
 * Singleton de almacenamiento. Usa RemoteStorageImpl en modo web y
 * LocalStorageImpl en modo desktop (Tauri).
 *
 * SSR-safe: durante la pre-renderización de Next.js `IS_WEB` puede ser false
 * aunque estemos en modo web; en ese caso el store cae al LocalStorage que
 * simplemente no hace nada en server-side (localStorage no existe en Node).
 */
let _storage: IStorage | null = null

function getStorage(): IStorage {
  if (_storage) return _storage
  // Runtime detection: en el servidor de Next.js siempre usamos el stub local
  if (typeof window === 'undefined') {
    _storage = new LocalStorageImpl()
  } else {
    _storage = IS_WEB ? new RemoteStorageImpl() : new LocalStorageImpl()
  }
  return _storage
}

export const storage: IStorage = new Proxy({} as IStorage, {
  get(_target, prop: keyof IStorage) {
    return (...args: unknown[]) => (getStorage() as unknown as Record<string, (...a: unknown[]) => unknown>)[prop](...args)
  },
})