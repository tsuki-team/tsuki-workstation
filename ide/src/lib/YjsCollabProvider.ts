/**
 * YjsCollabProvider.ts — proveedor Yjs con cifrado E2E.
 *
 * Sincroniza el Y.Doc del archivo activo entre todos los usuarios del workspace
 * usando el CollabSocket como transporte. Los patches de Yjs se cifran E2E
 * antes de enviarse a través del WebSocket.
 *
 * Uso:
 *   const provider = new YjsCollabProvider(ydoc, socket, currentFile)
 *   provider.mount()   // al abrir un archivo
 *   provider.unmount() // al cambiar de archivo o desmontar el editor
 */

import * as Y from 'yjs'
import type { CollabSocket } from './collabSocket'
import { getSessionToken } from './web-adapter'

export class YjsCollabProvider {
  private ydoc:    Y.Doc
  private socket:  CollabSocket
  private file:    string
  private unsubs:  Array<() => void> = []
  private mounted  = false

  constructor(ydoc: Y.Doc, socket: CollabSocket, file: string) {
    this.ydoc   = ydoc
    this.socket = socket
    this.file   = file
  }

  async mount(): Promise<void> {
    if (this.mounted) return
    this.mounted = true

    // 1. Cargar estado remoto persistido
    await this.loadRemoteState()

    // 2. Escuchar patches entrantes E2E
    const unsubPatch = this.socket.onE2E<{ file: string; ops: number[] }>(
      'doc:patch',
      ({ file, ops }) => {
        if (file === this.file) {
          Y.applyUpdate(this.ydoc, new Uint8Array(ops))
        }
      },
    )
    this.unsubs.push(unsubPatch)

    // 3. Enviar nuestros cambios locales cifrados E2E
    const updateHandler = (update: Uint8Array) => {
      this.socket.sendE2E('doc:patch', {
        file: this.file,
        ops:  Array.from(update),
      })
    }
    this.ydoc.on('update', updateHandler)
    this.unsubs.push(() => this.ydoc.off('update', updateHandler))

    // 4. Guardar estado cada 30s
    const saveInterval = setInterval(() => this.saveRemoteState(), 30_000)
    this.unsubs.push(() => clearInterval(saveInterval))
  }

  unmount(): void {
    if (!this.mounted) return
    this.mounted = false
    this.saveRemoteState()
    this.unsubs.forEach(u => u())
    this.unsubs = []
  }

  updateFile(file: string): void {
    this.unmount()
    this.file = file
    this.mount()
  }

  // ── Remote state persistence ───────────────────────────────────────────────

  private headers(): Record<string, string> {
    const h: Record<string, string> = {}
    const tok = getSessionToken()
    if (tok) h['X-Session-Token'] = tok
    return h
  }

  private async loadRemoteState(): Promise<void> {
    try {
      const res = await fetch(
        `/internal/ydoc/${encodeURIComponent(this.file)}`,
        { headers: this.headers() },
      )
      if (!res.ok) return
      const body = await res.json() as { state: string }
      if (body.state) {
        const state = Uint8Array.from(atob(body.state), c => c.charCodeAt(0))
        Y.applyUpdate(this.ydoc, state)
      }
    } catch { /* non-critical */ }
  }

  private async saveRemoteState(): Promise<void> {
    try {
      const state = Y.encodeStateAsUpdate(this.ydoc)
      const b64   = btoa(String.fromCharCode(...Array.from(state)))
      await fetch('/internal/ydoc/save', {
        method:  'POST',
        headers: { ...this.headers(), 'Content-Type': 'application/json' },
        body:    JSON.stringify({ file: this.file, state: b64 }),
      })
    } catch { /* non-critical */ }
  }
}
