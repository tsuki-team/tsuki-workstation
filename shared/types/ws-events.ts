// ── Protocolo WebSocket de colaboración ──────────────────────────────────────
//
// El servidor actúa como relay opaco. Solo ve los campos outer (routing).
// El contenido de los eventos de colaboración va cifrado E2E con AES-256-GCM
// y solo puede ser descifrado por los clientes del workspace.
//
// Estructura de capas:
//   OuterMessage  →  visible al servidor (routing metadata)
//     └─ payload  →  base64(AES-256-GCM(JSON del InnerEvent))

// ── Outer (visible al servidor) ───────────────────────────────────────────────

/**
 * Tipos de mensaje outer que el servidor maneja directamente.
 * Mapea a los tipos en `websocket.OuterMessage` de Go.
 */
export type OuterMessageType =
  | 'e2e'           // payload cifrado E2E, relay opaco
  | 'user:join'     // presencia — no E2E
  | 'user:leave'    // presencia — no E2E
  | 'upload:log'    // stream de output de flash — no E2E
  | 'upload:done'   // resultado del flash — no E2E
  | 'ping'
  | 'pong'

/**
 * Mensaje outer enviado/recibido desde el WebSocket.
 * Los campos `nonce` y `tag` solo están presentes en mensajes de tipo `e2e`.
 */
export interface OuterMessage {
  type:         OuterMessageType
  workspace_id: string
  /** Username del remitente (en claro, solo para routing). */
  sender:       string
  /** base64(AES-256-GCM(JSON del InnerEvent)) — solo en type "e2e". */
  payload:      string
  /** base64(96-bit nonce) — solo en type "e2e". */
  nonce?:       string
  /** base64(GCM auth tag) — solo en type "e2e". */
  tag?:         string
}

// ── Presencia (outer, no E2E) ─────────────────────────────────────────────────

export interface PresenceJoinPayload {
  username: string
  avatar:   string
  /** Color hex asignado al cursor del usuario (#RRGGBB). */
  color:    string
}

export interface PresenceLeavePayload {
  username: string
}

export interface UploadLogPayload {
  line: string
}

export interface UploadDonePayload {
  success: boolean
  error?:  string
}

// ── Inner events (E2E, descifrados solo en el cliente) ────────────────────────

/**
 * Tipos de evento inner cifrados E2E.
 * El servidor nunca los ve en texto plano.
 */
export type InnerEventType =
  | 'doc:patch'     // Yjs binary update
  | 'cursor:move'   // posición del cursor
  | 'cursor:sel'    // selección de texto
  | 'follow:start'  // activar follow-user
  | 'follow:stop'   // desactivar follow-user
  | 'viewport'      // scroll del viewport
  | 'chat:message'  // mensaje de chat

// ── Payloads de eventos inner ─────────────────────────────────────────────────

export interface DocPatchPayload {
  file: string
  /** Yjs binary update en base64. */
  ops:  string
}

export interface CursorMovePayload {
  file: string
  line: number
  col:  number
}

export interface CursorSelPayload {
  file:   string
  anchor: number
  head:   number
}

export interface FollowStartPayload {
  target_username: string
}

export interface ViewportPayload {
  file:   string
  scroll: number
}

export interface ChatMessagePayload {
  text:      string
  timestamp: string   // ISO 8601
}

// ── Unión discriminada de InnerEvent ─────────────────────────────────────────

export type InnerEvent =
  | { type: 'doc:patch';     payload: DocPatchPayload    }
  | { type: 'cursor:move';   payload: CursorMovePayload  }
  | { type: 'cursor:sel';    payload: CursorSelPayload   }
  | { type: 'follow:start';  payload: FollowStartPayload }
  | { type: 'follow:stop';   payload: Record<string, never> }
  | { type: 'viewport';      payload: ViewportPayload    }
  | { type: 'chat:message';  payload: ChatMessagePayload }