// lib/tauri.ts — Wrappers tipados para todos los comandos IPC del backend Tauri.
//
// El frontend llama a estas funciones en vez de usar invoke() directamente,
// de modo que los tipos se infieren correctamente y hay un único punto de entrada.
//
// Cuando la app corre fuera de Tauri (dev en navegador puro) las funciones
// devuelven valores de fallback para no romper la UI.

import { invoke } from '@tauri-apps/api/core'

// ── Detección de entorno ───────────────────────────────────────────────────────

/** true cuando la app corre dentro del runtime de Tauri. */
export const isTauri: boolean = (() => {
  try {
    return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
  } catch {
    return false
  }
})()

// ── Tipos ─────────────────────────────────────────────────────────────────────

export interface ServiceStatus {
  reachable:           boolean
  system_service:      string   // "active" | "inactive" | "failed" | "not-installed" | "unknown"
  subprocess_running:  boolean
  subprocess_pid:      number | null
}

export interface PlatformInfo {
  os:          'linux' | 'windows' | 'macos' | 'unknown'
  hostname:    string
  app_version: string
}

export interface FileFilter {
  name:       string
  extensions: string[]
}

// ── Daemon / servicio del sistema ─────────────────────────────────────────────

/**
 * Comprueba si el daemon está escuchando en `port` (TCP connect).
 * Rápido (~800 ms timeout). No requiere autenticación.
 */
export async function checkDaemon(port = 7780): Promise<boolean> {
  if (!isTauri) return false
  return invoke<boolean>('check_daemon', { port })
}

/**
 * Estado completo del daemon:
 * - ¿Responde en el puerto?
 * - Estado del servicio de sistema (systemd / Windows SCM)
 * - ¿Hay un subprocess activo lanzado por esta GUI?
 */
export async function getServiceStatus(port = 7780): Promise<ServiceStatus> {
  if (!isTauri) {
    return { reachable: false, system_service: 'unknown', subprocess_running: false, subprocess_pid: null }
  }
  return invoke<ServiceStatus>('get_service_status', { port })
}

/**
 * Lanza el daemon como subprocess.
 * Útil en dev o cuando no hay servicio de sistema instalado.
 * @returns PID del proceso lanzado.
 */
export async function startDaemon(binPath: string, port = 7780): Promise<number> {
  if (!isTauri) throw new Error('No disponible fuera de Tauri')
  return invoke<number>("start_daemon", { binPath, port })
}

/** Detiene el subprocess del daemon lanzado por esta GUI. */
export async function stopDaemon(): Promise<void> {
  if (!isTauri) return
  return invoke('stop_daemon')
}

/** Reinicia el servicio del sistema (systemd / Windows SCM). */
export async function restartSystemService(): Promise<void> {
  if (!isTauri) throw new Error('No disponible fuera de Tauri')
  return invoke('restart_system_service')
}

/** Habilita el servicio del sistema para arrancar automáticamente. */
export async function enableSystemService(): Promise<void> {
  if (!isTauri) throw new Error('No disponible fuera de Tauri')
  return invoke('enable_system_service')
}

// ── Plataforma ────────────────────────────────────────────────────────────────

/** Devuelve OS, hostname y versión de la app. */
export async function getPlatformInfo(): Promise<PlatformInfo> {
  if (!isTauri) {
    return { os: 'unknown', hostname: 'localhost', app_version: '0.0.0' }
  }
  return invoke<PlatformInfo>('get_platform_info')
}

// ── Navegador ─────────────────────────────────────────────────────────────────

/** Abre `url` en el navegador por defecto del sistema. */
export async function openInBrowser(url: string): Promise<void> {
  if (!isTauri) { window.open(url, '_blank', 'noopener'); return }
  return invoke('open_in_browser', { url })
}

// ── Diálogos nativos de archivos ──────────────────────────────────────────────

/**
 * Abre un diálogo nativo "Abrir archivo".
 * @returns La ruta elegida, o null si el usuario canceló.
 */
export async function pickFile(
  title:   string,
  filters: FileFilter[] = [],
): Promise<string | null> {
  if (!isTauri) return null
  return invoke<string | null>('pick_file', { title, filters })
}

/**
 * Abre un diálogo nativo "Seleccionar carpeta".
 * @returns La ruta elegida, o null si el usuario canceló.
 */
export async function pickDirectory(title: string): Promise<string | null> {
  if (!isTauri) return null
  return invoke<string | null>('pick_directory', { title })
}

/**
 * Lee un archivo de disco y lo devuelve como string Base64.
 * Útil para importar .lic o certificados SSL.
 */
export async function readFileAsBase64(path: string): Promise<string> {
  if (!isTauri) throw new Error('No disponible fuera de Tauri')
  return invoke<string>('read_file_as_base64', { path })
}

/** Lee un archivo de texto de disco. */
export async function readTextFile(path: string): Promise<string> {
  if (!isTauri) throw new Error('No disponible fuera de Tauri')
  return invoke<string>('read_text_file', { path })
}

/**
 * Abre un diálogo "Guardar archivo" nativo y escribe el contenido.
 * @returns La ruta donde se guardó, o null si el usuario canceló.
 */
export async function saveTextFile(
  content:     string,
  defaultName: string,
  filters:     FileFilter[] = [],
): Promise<string | null> {
  if (!isTauri) {
    // Fallback web: descarga el blob en el navegador
    const blob = new Blob([content], { type: 'text/plain' })
    const a    = document.createElement('a')
    a.href     = URL.createObjectURL(blob)
    a.download = defaultName
    a.click()
    return defaultName
  }
  return invoke<string | null>('save_text_file', { content, defaultName, filters })
}

/** Comprueba si un path existe en el filesystem. */
export async function pathExists(path: string): Promise<boolean> {
  if (!isTauri) return false
  return invoke<boolean>('path_exists', { path })
}

// ── Rutas de configuración ────────────────────────────────────────────────────

/** Ruta por defecto de la clave maestra del servidor. */
export async function getDefaultServerKeyPath(): Promise<string> {
  if (!isTauri) return '/etc/tsuki/server.key'
  return invoke<string>('get_default_server_key_path')
}

/** Ruta por defecto del binario del daemon. */
export async function getDefaultDaemonPath(): Promise<string> {
  if (!isTauri) return '/usr/local/bin/tsuki-server-daemon'
  return invoke<string>('get_default_daemon_path')
}

/** Directorio de datos de la app. */
export async function getAppDataDir(): Promise<string> {
  if (!isTauri) return '/tmp/tsuki'
  return invoke<string>('get_app_data_dir')
}

// ── Diagnóstico del daemon ─────────────────────────────────────────────────────

/** Ruta del archivo de log del daemon (para mostrársela al usuario). */
export async function getDaemonLogPath(): Promise<string> {
  if (!isTauri) return '/var/log/tsuki/daemon.log'
  return invoke<string>('get_daemon_log_path')
}

/**
 * Lee las últimas `lines` líneas del log del daemon.
 * @param lines Número de líneas (por defecto 100 en el backend).
 */
export async function readDaemonLogTail(lines = 80): Promise<string> {
  if (!isTauri) return '[GUI] No disponible fuera de Tauri'
  return invoke<string>('read_daemon_log_tail', { lines })
}

// ── Controles de ventana ──────────────────────────────────────────────────────

export function windowMinimize(): void {
  if (isTauri) invoke('window_minimize').catch(() => {})
}

export function windowToggleMaximize(): void {
  if (isTauri) invoke('window_toggle_maximize').catch(() => {})
}

export function windowClose(): void {
  if (isTauri) invoke('window_close').catch(() => {})
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Filtros predefinidos reutilizables. */
export const FILTERS = {
  lic:  [{ name: 'Licencia tsuki', extensions: ['lic']       }] as FileFilter[],
  pem:  [{ name: 'Certificado PEM', extensions: ['pem','crt'] }] as FileFilter[],
  key:  [{ name: 'Clave privada',   extensions: ['pem','key'] }] as FileFilter[],
  csv:  [{ name: 'CSV',             extensions: ['csv']       }] as FileFilter[],
  json: [{ name: 'JSON',            extensions: ['json']      }] as FileFilter[],
  any:  [] as FileFilter[],
} as const