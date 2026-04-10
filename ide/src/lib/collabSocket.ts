/**
 * collabSocket.ts — WebSocket de colaboración y presencia.
 *
 * Canal: wss://<host>/ws/collab?workspace_id=<id>&project=<nombre>&token=<token>
 *
 * Mensajes outer (sin cifrar):
 *   user:join      { username, workstation, publicKey }
 *   user:leave     { username }
 *   user:workstation { username, workstation }
 *   upload:log     { line }
 *   upload:done    { ok, error? }
 *
 * Mensajes E2E (cifrados, envueltos en { type:'e2e', sender, iv, ct }):
 *   doc:patch      { file, content }
 *   cursor:move    { file, line, col, selLine?, selCol?, isTyping? }
 *   chat:message   { text, timestamp }
 *   follow:start   { target_username }
 *   follow:stop    {}
 *   viewport       { file, scroll }
 *   sandbox:cursor  { compId?, wireId?, action }
 *   sandbox:circuit { circuit }              — full circuit state sync
 *   board:change    { board }               — active board selection
 */

import { encrypt, decrypt, importPublicKey, deriveSessionKey } from './crypto'
import type { KeyPair } from './crypto'
import { wsURL } from './web-adapter'

export type Workstation = 'code' | 'sandbox' | 'export' | 'collab-tools'

export interface UserPresence {
  username:    string
  workstation: Workstation
  publicKey?:  string   // Base64 spki
  color?:      string   // HSL derivado del username
}

type Handler<T> = (payload: T, sender?: string) => void

function colorFromUsername(name: string): string {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) & 0xffffffff
  return `hsl(${Math.abs(h) % 360},65%,55%)`
}

// ── CollabSocket ──────────────────────────────────────────────────────────────

export class CollabSocket {
  private ws:            WebSocket | null = null
  private workspaceId:   string
  private project:       string
  private token:         string
  private myKeyPair:     KeyPair | null = null
  private sessionKeys:   Map<string, CryptoKey> = new Map()
  private publicKeys:    Map<string, CryptoKey> = new Map()

  /** Username del usuario local — se establece en connect/connectRelay. */
  myUsername: string = ''

  // Event listeners
  private joinHandlers:        Set<Handler<UserPresence>> = new Set()
  private leaveHandlers:       Set<Handler<string>>       = new Set()
  private workstationHandlers: Set<(u: string, ws: Workstation) => void> = new Set()
  private uploadLogHandlers:   Set<Handler<string>>       = new Set()
  private uploadDoneHandlers:  Set<(ok: boolean, err?: string) => void> = new Set()
  private e2eHandlers:         Map<string, Set<Handler<unknown>>> = new Map()

  /** Presencia de los usuarios conectados (incluye al usuario actual). */
  readonly users: Map<string, UserPresence> = new Map()

  constructor(workspaceId: string, project: string, token: string) {
    this.workspaceId = workspaceId
    this.project     = project
    this.token       = token
  }

  // ── Conexión ────────────────────────────────────────────────────────────────

  connect(keyPair: KeyPair, username = ''): void {
    this.myKeyPair  = keyPair
    this.myUsername = username
    this._openWS()
  }

  /** Conectar sin cifrado E2E (relay puro). El collab funciona pero los
   *  mensajes no se cifran extremo a extremo. Útil cuando no hay intercambio
   *  de claves X25519 configurado. */
  connectRelay(username = ''): void {
    this.myKeyPair  = null
    this.myUsername = username
    this._openWS()
  }

  private _openWS(): void {
    const url = wsURL(`/ws/collab?workspace_id=${encodeURIComponent(this.workspaceId)}&project=${encodeURIComponent(this.project)}&token=${encodeURIComponent(this.token)}`)
    this.ws = new WebSocket(url)
    this.ws.onmessage = this.onMessage.bind(this)
    this.ws.onclose   = () => {
      // Reconectar tras 3s, pero solo si no se cerró manualmente
      if (this.ws !== null) setTimeout(() => this._openWS(), 3000)
    }
  }

  close(): void {
    const ws = this.ws
    this.ws = null   // null = cierre manual → no reconectar
    ws?.close()
  }

  // ── Message dispatch ────────────────────────────────────────────────────────

  private async onMessage(ev: MessageEvent) {
    try {
      const msg = JSON.parse(ev.data as string) as Record<string, unknown>
      switch (msg.type as string) {
        case 'users:list': {
          // Servidor envía la lista de usuarios ya conectados al unirse
          const list = msg.users as Array<{ username: string; workstation?: Workstation }>
          if (!Array.isArray(list)) break
          for (const u of list) {
            if (!u.username) continue
            const presence: UserPresence = {
              username:    u.username,
              workstation: u.workstation ?? 'code',
              color:       colorFromUsername(u.username),
            }
            this.users.set(u.username, presence)
            this.joinHandlers.forEach(h => h(presence))
          }
          break
        }
        case 'user:join': {
          const u = msg as unknown as UserPresence & { publicKey?: string }
          if (u.publicKey) {
            const pk = await importPublicKey(u.publicKey)
            this.publicKeys.set(u.username, pk)
            if (this.myKeyPair) {
              const sk = await deriveSessionKey(this.myKeyPair.privateKey, pk, this.workspaceId)
              this.sessionKeys.set(u.username, sk)
            }
          }
          const presence: UserPresence = {
            username:    u.username,
            workstation: u.workstation ?? 'code',
            color:       colorFromUsername(u.username),
          }
          this.users.set(u.username, presence)
          this.joinHandlers.forEach(h => h(presence))
          break
        }
        case 'user:leave': {
          const username = msg.username as string
          this.users.delete(username)
          this.sessionKeys.delete(username)
          this.publicKeys.delete(username)
          this.leaveHandlers.forEach(h => h(username))
          break
        }
        case 'user:workstation': {
          const { username, workstation } = msg as { username: string; workstation: Workstation }
          const u = this.users.get(username)
          if (u) u.workstation = workstation
          this.workstationHandlers.forEach(h => h(username, workstation))
          break
        }
        case 'upload:log':
          this.uploadLogHandlers.forEach(h => h(msg.line as string))
          break
        case 'upload:done':
          this.uploadDoneHandlers.forEach(h => h(msg.ok as boolean, msg.error as string | undefined))
          break
        case 'e2e': {
          const m = msg as { sender?: string; iv?: string; ct?: string; msgType: string; payload?: unknown }
          const { sender, iv, ct, msgType } = m

          // Relay mode: mensaje plain sin cifrar
          if (!iv || !ct) {
            const handlers = this.e2eHandlers.get(msgType)
            handlers?.forEach(h => h((m.payload ?? {}) as object, sender))
            break
          }

          // E2E mode: descifrar con la clave de sesión del remitente
          if (sender) {
            const sk = this.sessionKeys.get(sender)
            if (sk) {
              const payload = await decrypt(sk, iv, ct)
              const handlers = this.e2eHandlers.get(msgType)
              handlers?.forEach(h => h(payload as object, sender))
            }
          }
          break
        }
      }
    } catch { /* ignore malformed messages */ }
  }

  // ── Send E2E ────────────────────────────────────────────────────────────────

  async sendE2E(type: string, payload: object): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return

    if (this.sessionKeys.size === 0) {
      // Relay mode — sin cifrado, enviar como mensaje plain para que el hub redistribuya
      this.ws.send(JSON.stringify({ type: 'e2e', msgType: type, payload }))
      return
    }

    // Cifrar para cada usuario conectado con la clave de sesión correspondiente
    for (const [username, sessionKey] of Array.from(this.sessionKeys.entries())) {
      const { iv, ct } = await encrypt(sessionKey, payload)
      this.ws.send(JSON.stringify({ type: 'e2e', target: username, msgType: type, iv, ct }))
    }
  }

  // ── Send outer (unencrypted metadata) ──────────────────────────────────────

  sendOuter(type: string, payload: object = {}): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    this.ws.send(JSON.stringify({ type, ...payload }))
  }

  // ── Event subscription ──────────────────────────────────────────────────────

  onUserJoin(cb: Handler<UserPresence>):    () => void { this.joinHandlers.add(cb);        return () => this.joinHandlers.delete(cb) }
  onUserLeave(cb: Handler<string>):         () => void { this.leaveHandlers.add(cb);       return () => this.leaveHandlers.delete(cb) }
  onUserWorkstation(cb: (u: string, ws: Workstation) => void): () => void { this.workstationHandlers.add(cb); return () => this.workstationHandlers.delete(cb) }
  onUploadLog(cb: Handler<string>):         () => void { this.uploadLogHandlers.add(cb);   return () => this.uploadLogHandlers.delete(cb) }
  onUploadDone(cb: (ok: boolean, err?: string) => void): () => void { this.uploadDoneHandlers.add(cb); return () => this.uploadDoneHandlers.delete(cb) }

  onE2E<T = unknown>(type: string, cb: Handler<T>): () => void {
    if (!this.e2eHandlers.has(type)) this.e2eHandlers.set(type, new Set())
    const set = this.e2eHandlers.get(type)!
    set.add(cb as Handler<unknown>)
    return () => set.delete(cb as Handler<unknown>)
  }
}

// ── Singleton factory ─────────────────────────────────────────────────────────

let _socket: CollabSocket | null = null

export function getCollabSocket(): CollabSocket | null { return _socket }

export function createCollabSocket(workspaceId: string, project: string, token: string): CollabSocket {
  _socket?.close()
  _socket = new CollabSocket(workspaceId, project, token)
  return _socket
}