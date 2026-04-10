/**
 * Subida de firmware desde el cliente (Opción C).
 *
 * El cliente descarga el .hex del servidor, verifica el hash SHA-256,
 * y ejecuta tsuki-flash localmente vía Tauri invoke.
 */

export interface FlashOptions {
  serverUrl:     string
  workspaceId:   string
  token:         string
  port:          string   // e.g. /dev/ttyUSB0 | COM3
  board:         string
}

export type FlashEvent =
  | { type: 'log';  line: string }
  | { type: 'done'; success: boolean; error?: string }

/**
 * Descarga el binario compilado del workspace y flashea la placa local.
 * Emite eventos de progreso vía el callback `onEvent`.
 */
export async function flashLocal(
  opts: FlashOptions,
  onEvent: (e: FlashEvent) => void,
): Promise<void> {
  onEvent({ type: 'log', line: `Descargando firmware de ${opts.serverUrl}…` })

  // En producción: invoke('flash_local', { ...opts })
  // Mock para desarrollo:
  await new Promise((r) => setTimeout(r, 600))
  onEvent({ type: 'log', line: 'Verificando hash SHA-256…' })
  await new Promise((r) => setTimeout(r, 300))
  onEvent({ type: 'log', line: `Flashing ${opts.port} con ${opts.board}…` })
  await new Promise((r) => setTimeout(r, 1200))
  onEvent({ type: 'done', success: true })
}

/** Lista los puertos serie disponibles en la máquina del cliente. */
export async function listLocalPorts(): Promise<string[]> {
  // En producción: return await invoke<string[]>('list_serial_ports')
  return ['/dev/ttyUSB0', '/dev/ttyACM0', 'COM3', 'COM4']
}