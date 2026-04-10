/**
 * Persistencia de workspaces guardados.
 *
 * En producción (Tauri) se usaría tauri-plugin-store o el keychain del SO
 * vía invoke('plugin:stronghold|...') para credenciales sensibles.
 * Por ahora usamos localStorage como fallback portable.
 */
import type { SavedWorkspace } from './store'

const STORAGE_KEY = 'tsuki:client:workspaces'

export function loadWorkspaces(): SavedWorkspace[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed: SavedWorkspace[] = JSON.parse(raw)
    // Resetear estado de conexión al cargar
    return parsed.map((w) => ({ ...w, status: 'offline' as const }))
  } catch {
    return []
  }
}

export function saveWorkspaces(workspaces: SavedWorkspace[]): void {
  try {
    // No persistir tokens en localStorage en producción — aquí solo para dev
    localStorage.setItem(STORAGE_KEY, JSON.stringify(workspaces))
  } catch {
    console.warn('[workspaces] No se pudo persistir la lista de workspaces')
  }
}

export function generateId(): string {
  return crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2)
}

/** Colores de cursor disponibles para los usuarios */
export const CURSOR_COLORS = [
  '#60a5fa', '#34d399', '#f472b6', '#fb923c',
  '#a78bfa', '#facc15', '#38bdf8', '#4ade80',
]

export function pickCursorColor(index: number): string {
  return CURSOR_COLORS[index % CURSOR_COLORS.length]
}