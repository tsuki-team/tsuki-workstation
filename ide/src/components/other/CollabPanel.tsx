'use client'
/**
 * CollabPanel.tsx — panel lateral de colaboración (usuarios + chat).
 * Se muestra como columna derecha en modo web cuando IS_WEB = true.
 */

import { useState, useEffect, useRef } from 'react'
import { X, Send, Code2, Cpu, Share2, Users } from 'lucide-react'
import { getSessionToken, idePath } from '@/lib/web-adapter'
import type { CollabSocket, UserPresence, Workstation } from '@/lib/collabSocket'

interface ChatMessage {
  sender:    string
  text:      string
  timestamp: number
  own:       boolean
}

interface CollabPanelProps {
  socket:        CollabSocket
  currentUser:   string
  onClose?:      () => void
  onFollowUser?: (username: string) => void
}

const WS_ICONS: Record<Workstation, React.ReactNode> = {
  code:          <Code2  size={10} />,
  sandbox:       <Cpu    size={10} />,
  export:        <Share2 size={10} />,
  'collab-tools': <Users  size={10} />,
}
const WS_LABELS: Record<Workstation, string> = {
  code: 'Code', sandbox: 'Sand', export: 'Exp', 'collab-tools': 'Team',
}

export default function CollabPanel({ socket, currentUser, onClose, onFollowUser }: CollabPanelProps) {
  const [users,    setUsers]    = useState<UserPresence[]>(Array.from(socket.users.values()))
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input,    setInput]    = useState('')
  const messagesEndRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const unsubs = [
      socket.onUserJoin(() => setUsers(Array.from(socket.users.values()))),
      socket.onUserLeave(() => setUsers(Array.from(socket.users.values()))),
      socket.onUserWorkstation(() => setUsers(Array.from(socket.users.values()))),
      socket.onE2E<{ text: string; timestamp: number }>('chat:message', (payload, sender) => {
        setMessages(prev => [...prev, {
          sender:    sender ?? '?',
          text:      payload.text,
          timestamp: payload.timestamp,
          own:       false,
        }])
      }),
    ]

    // Load history
    const headers: Record<string, string> = {}
    const tok = getSessionToken()
    if (tok) headers['Authorization'] = `Bearer ${tok}`
    fetch(idePath('/internal/chat/history'), { headers }).then(r => r.ok ? r.json() : []).then((hist: ChatMessage[]) => {
      setMessages(hist.map(m => ({ ...m, own: m.sender === currentUser })))
    }).catch(() => {})

    return () => unsubs.forEach(u => u())
  }, [socket, currentUser])

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  async function sendMessage() {
    const text = input.trim()
    if (!text) return
    setInput('')
    const timestamp = Date.now()
    setMessages(prev => [...prev, { sender: currentUser, text, timestamp, own: true }])
    await socket.sendE2E('chat:message', { text, timestamp })
    // Persist
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    const tok2 = getSessionToken()
    if (tok2) headers['Authorization'] = `Bearer ${tok2}`
    fetch(idePath('/internal/chat/history'), {
      method: 'POST',
      headers,
      body: JSON.stringify({ sender: currentUser, text, timestamp }),
    }).catch(() => {})
  }

  return (
    <div
      className="flex flex-col h-full"
      style={{
        width: 220,
        borderLeft: '1px solid var(--border, #1e2022)',
        background: 'var(--panel-bg, #0e0f10)',
        fontSize: 12,
      }}
    >
      {/* Users section */}
      <div className="flex flex-col gap-0" style={{ borderBottom: '1px solid var(--border, #1e2022)' }}>
        <div
          className="flex items-center justify-between px-3 py-2"
          style={{ color: 'var(--fg-muted, #6b6f72)', fontSize: 10, fontWeight: 600, letterSpacing: '0.08em', textTransform: 'uppercase' }}
        >
          <span>Usuarios ({users.length})</span>
          {onClose && (
            <button onClick={onClose} className="p-0.5 rounded hover:bg-white/10 transition-colors">
              <X size={11} />
            </button>
          )}
        </div>

        <div className="flex flex-col gap-0.5 px-2 pb-2">
          {users.map(u => (
            <div
              key={u.username}
              className="flex items-center gap-2 px-2 py-1.5 rounded-md"
              style={{ background: u.username === currentUser ? 'rgba(255,255,255,0.04)' : 'transparent' }}
            >
              {/* Presence dot */}
              <span
                className="w-1.5 h-1.5 rounded-full flex-shrink-0"
                style={{ background: u.color ?? '#00b87a' }}
              />
              {/* Name */}
              <span className="flex-1 truncate text-[11px]" style={{ color: 'var(--fg, #c8ccd0)' }}>
                {u.username}
              </span>
              {/* Workstation badge */}
              <span
                className="flex items-center gap-0.5 px-1 py-0.5 rounded text-[9px]"
                style={{ background: 'rgba(255,255,255,0.06)', color: 'var(--fg-muted, #6b6f72)' }}
              >
                {WS_ICONS[u.workstation]}
                {WS_LABELS[u.workstation]}
              </span>
              {/* Follow button */}
              {u.username !== currentUser && onFollowUser && (
                <button
                  onClick={() => onFollowUser(u.username)}
                  className="text-[9px] px-1.5 py-0.5 rounded transition-colors"
                  style={{ color: 'var(--accent, #00b87a)', background: 'rgba(0,184,122,0.08)' }}
                >
                  Follow
                </button>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Chat section */}
      <div className="flex flex-col flex-1 min-h-0">
        <div
          className="px-3 py-2"
          style={{ color: 'var(--fg-muted, #6b6f72)', fontSize: 10, fontWeight: 600, letterSpacing: '0.08em', textTransform: 'uppercase', borderBottom: '1px solid var(--border, #1e2022)' }}
        >
          Chat
        </div>

        {/* Messages */}
        <div className="flex-1 overflow-y-auto px-3 py-2 flex flex-col gap-2">
          {messages.map((m, i) => (
            <div key={i} className={`flex flex-col gap-0.5 ${m.own ? 'items-end' : 'items-start'}`}>
              {!m.own && (
                <span className="text-[9px]" style={{ color: 'var(--fg-muted, #6b6f72)' }}>{m.sender}</span>
              )}
              <div
                className="max-w-[80%] px-2 py-1 rounded-lg text-[11px] break-words"
                style={{
                  background: m.own ? 'rgba(0,184,122,0.15)' : 'rgba(255,255,255,0.06)',
                  color: 'var(--fg, #c8ccd0)',
                }}
              >
                {m.text}
              </div>
            </div>
          ))}
          <div ref={messagesEndRef} />
        </div>

        {/* Input */}
        <div
          className="flex gap-1.5 p-2"
          style={{ borderTop: '1px solid var(--border, #1e2022)' }}
        >
          <input
            value={input}
            onChange={e => setInput(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage() } }}
            placeholder="Escribe un mensaje…"
            className="flex-1 h-7 px-2 rounded-md text-[11px] outline-none"
            style={{
              background: 'var(--input-bg, #151719)',
              border: '1px solid var(--border, #252729)',
              color: 'var(--fg, #c8ccd0)',
            }}
          />
          <button
            onClick={sendMessage}
            disabled={!input.trim()}
            className="w-7 h-7 flex items-center justify-center rounded-md transition-colors disabled:opacity-40"
            style={{ background: 'rgba(0,184,122,0.15)', color: '#00b87a' }}
          >
            <Send size={11} />
          </button>
        </div>
      </div>
    </div>
  )
}
