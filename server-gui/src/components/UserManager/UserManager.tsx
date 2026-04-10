import React, { useEffect, useState } from 'react'
import {
  getUsers, createUser, updateUser, deleteUser, revokeUserSessions,
} from '../../lib/api'
import type { User, UserRole } from '../../../../shared/types/user'

// ── Tipos ─────────────────────────────────────────────────────────────────────

type UserModal = null | { mode: 'add' } | { mode: 'edit'; user: User }

// ── UserManager ───────────────────────────────────────────────────────────────

export function UserManager() {
  const [users,   setUsers]   = useState<User[]>([])
  const [loading, setLoading] = useState(true)
  const [error,   setError]   = useState<string | null>(null)
  const [modal,   setModal]   = useState<UserModal>(null)
  const [confirm, setConfirm] = useState<User | null>(null)
  const [busy,    setBusy]    = useState<string | null>(null)
  const [filter,  setFilter]  = useState('')

  const load = async () => {
    try {
      setUsers((await getUsers()) ?? [])
      setLoading(false)
    } catch (e: unknown) {
      setError((e instanceof Error ? e.message : null) ?? 'Error cargando usuarios')
      setLoading(false)
    }
  }

  useEffect(() => { load() }, []) // eslint-disable-line

  const handleDelete = async (u: User) => {
    setBusy(u.username)
    try { await deleteUser(u.username); await load() } catch {}
    setBusy(null); setConfirm(null)
  }

  const handleRevoke = async (u: User) => {
    setBusy('revoke:' + u.username)
    try { await revokeUserSessions(u.username) } catch {}
    setBusy(null)
  }

  const handleUnlock = async (u: User) => {
    setBusy('unlock:' + u.username)
    try { await updateUser(u.username, { role: u.role }); await load() } catch {}
    setBusy(null)
  }

  const filtered = users.filter(u =>
    u.username.toLowerCase().includes(filter.toLowerCase()) ||
    u.email.toLowerCase().includes(filter.toLowerCase())
  )

  return (
    <div style={s.root}>
      {/* Header */}
      <div style={s.header}>
        <div>
          <h2 style={s.title}>Usuarios</h2>
          {!loading && <p style={s.sub}>{users.length} usuario{users.length !== 1 ? 's' : ''}</p>}
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <input style={s.search} placeholder="Buscar…" value={filter}
            onChange={e => setFilter(e.target.value)} />
          <button style={s.btnNew} onClick={() => setModal({ mode: 'add' })}>+ Añadir</button>
        </div>
      </div>

      {loading && <p style={s.hint}>Cargando…</p>}
      {error   && <p style={{ ...s.hint, color: 'var(--err)' }}>{error}</p>}

      {/* Tabla */}
      {!loading && (
        <div style={s.tableWrap}>
          <table style={s.table}>
            <thead>
              <tr>
                {['Usuario', 'Email', 'Rol', '2FA', 'Estado', 'Workspaces', 'Creado', ''].map(h => (
                  <th key={h} style={s.th}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {filtered.map(u => (
                <UserRow
                  key={u.username}
                  user={u}
                  busy={busy}
                  onEdit={() => setModal({ mode: 'edit', user: u })}
                  onRevoke={() => handleRevoke(u)}
                  onDelete={() => setConfirm(u)}
                  onUnlock={() => handleUnlock(u)}
                />
              ))}
            </tbody>
          </table>
          {filtered.length === 0 && (
            <p style={{ ...s.hint, padding: '24px 16px' }}>
              {filter ? 'Sin resultados para "' + filter + '".' : 'No hay usuarios.'}
            </p>
          )}
        </div>
      )}

      {/* Add / Edit modal */}
      {modal && (
        <UserFormModal
          mode={modal.mode}
          user={modal.mode === 'edit' ? modal.user : undefined}
          onClose={() => setModal(null)}
          onSave={async (data) => {
            if (modal.mode === 'add') {
              await createUser(data as Parameters<typeof createUser>[0])
            } else if (modal.mode === 'edit') {
              await updateUser(modal.user.username, data)
            }
            await load()
            setModal(null)
          }}
        />
      )}

      {/* Delete confirm */}
      {confirm && (
        <ConfirmModal
          text={`¿Eliminar al usuario "${confirm.username}"? Esta acción es irreversible.`}
          confirmLabel="Eliminar"
          busy={busy === confirm.username}
          onCancel={() => setConfirm(null)}
          onConfirm={() => handleDelete(confirm)}
        />
      )}
    </div>
  )
}

// ── UserRow ───────────────────────────────────────────────────────────────────

function UserRow({
  user: u, busy, onEdit, onRevoke, onDelete, onUnlock,
}: {
  user:     User
  busy:     string | null
  onEdit:   () => void
  onRevoke: () => void
  onDelete: () => void
  onUnlock: () => void
}) {
  return (
    <tr style={s.tr}>
      {/* Usuario */}
      <td style={s.td}>
        <div style={s.userCell}>
          <Avatar username={u.username} avatar={u.avatar} />
          <div>
            <div style={s.username}>{u.username}</div>
            {u.locked && (
              <div style={{ fontSize: 10, color: 'var(--err)', display: 'flex', alignItems: 'center', gap: 3 }}>
                🔒 bloqueado
              </div>
            )}
          </div>
        </div>
      </td>
      {/* Email */}
      <td style={{ ...s.td, color: 'var(--fg-muted)', maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {u.email || '—'}
      </td>
      {/* Rol */}
      <td style={s.td}><RoleBadge role={u.role} /></td>
      {/* 2FA */}
      <td style={s.td}>
        <span style={{ fontSize: 11, color: u.totp_enabled ? 'var(--ok)' : 'var(--fg-faint)' }}>
          {u.totp_enabled ? '✓ activo' : '—'}
        </span>
      </td>
      {/* Estado */}
      <td style={s.td}>
        {u.locked ? (
          <span style={{ fontSize: 11, padding: '2px 6px', borderRadius: 4,
            background: 'color-mix(in srgb,var(--err) 10%,transparent)',
            color: 'var(--err)', fontFamily: 'IBM Plex Mono, monospace', fontWeight: 600 }}>
            locked
          </span>
        ) : (
          <span style={{ fontSize: 11, padding: '2px 6px', borderRadius: 4,
            background: 'color-mix(in srgb,var(--ok) 10%,transparent)',
            color: 'var(--ok)', fontFamily: 'IBM Plex Mono, monospace', fontWeight: 600 }}>
            active
          </span>
        )}
      </td>
      {/* Workspaces */}
      <td style={{ ...s.td, fontSize: 12, color: 'var(--fg-faint)' }}>
        {u.workspaces?.length > 0 ? u.workspaces.length : '—'}
      </td>
      {/* Creado */}
      <td style={{ ...s.td, color: 'var(--fg-faint)', fontSize: 12, whiteSpace: 'nowrap' }}>
        {fmtDate(u.created_at)}
      </td>
      {/* Acciones */}
      <td style={{ ...s.td, textAlign: 'right' }}>
        <div style={s.actions}>
          <ActBtn label="Editar" onClick={onEdit} />
          {u.locked && (
            <ActBtn label="Desbloquear" loading={busy === 'unlock:' + u.username} onClick={onUnlock} />
          )}
          <ActBtn label="Revocar sesiones" loading={busy === 'revoke:' + u.username} onClick={onRevoke} />
          <ActBtn label="Eliminar" danger onClick={onDelete} />
        </div>
      </td>
    </tr>
  )
}

// ── UserFormModal ─────────────────────────────────────────────────────────────

function UserFormModal({ mode, user, onClose, onSave }: {
  mode:    'add' | 'edit'
  user?:   User
  onClose: () => void
  onSave:  (data: Record<string, string>) => Promise<void>
}) {
  const [username, setUsername] = useState(user?.username ?? '')
  const [email,    setEmail]    = useState(user?.email    ?? '')
  const [password, setPassword] = useState('')
  const [role,     setRole]     = useState<UserRole>(user?.role ?? 'member')
  const [busy,     setBusy]     = useState(false)
  const [err,      setErr]      = useState<string | null>(null)

  const submit = async () => {
    if (mode === 'add' && (!username.trim() || !email.trim() || !password)) return
    setBusy(true); setErr(null)
    try {
      const data: Record<string, string> = { email: email.trim(), role }
      if (mode === 'add') { data.username = username.trim(); data.password = password }
      if (mode === 'edit' && password) data.password = password
      await onSave(data)
    } catch (e: unknown) {
      setErr((e instanceof Error ? e.message : null) ?? 'Error al guardar')
      setBusy(false)
    }
  }

  return (
    <Overlay onClose={onClose}>
      <div style={s.modal}>
        <h3 style={s.modalTitle}>{mode === 'add' ? 'Añadir usuario' : `Editar ${user?.username}`}</h3>
        {err && <ErrBox msg={err} />}

        {mode === 'add' && (
          <Field label="Nombre de usuario">
            <input style={s.input} value={username} autoFocus placeholder="alice"
              onChange={e => setUsername(e.target.value)} />
          </Field>
        )}
        <Field label="Email">
          <input style={s.input} type="email" value={email}
            placeholder="alice@empresa.com" autoFocus={mode === 'edit'}
            onChange={e => setEmail(e.target.value)} />
        </Field>
        <Field label={mode === 'add' ? 'Contraseña' : 'Nueva contraseña (vacío = sin cambio)'}>
          <input style={s.input} type="password" value={password}
            placeholder={mode === 'add' ? 'Mín. 12 caracteres' : '••••••••••••'}
            onChange={e => setPassword(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && submit()} />
        </Field>
        <Field label="Rol">
          <div style={{ display: 'flex', gap: 8 }}>
            {(['admin', 'member'] as UserRole[]).map(r => (
              <button key={r}
                style={{ ...s.roleBtn, ...(role === r ? s.roleBtnActive : {}) }}
                onClick={() => setRole(r)}>
                {r}
              </button>
            ))}
          </div>
        </Field>

        <div style={s.modalActions}>
          <button style={s.btnCancel} onClick={onClose}>Cancelar</button>
          <button style={{ ...s.btnNew, opacity: busy ? 0.5 : 1 }} onClick={submit} disabled={busy}>
            {busy ? 'Guardando…' : 'Guardar'}
          </button>
        </div>
      </div>
    </Overlay>
  )
}

// ── Primitives ────────────────────────────────────────────────────────────────

function Avatar({ username, avatar }: { username: string; avatar?: string }) {
  if (avatar && avatar.startsWith('data:')) {
    return <img src={avatar} alt={username}
      style={{ width: 26, height: 26, borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }} />
  }
  return (
    <div style={{ width: 26, height: 26, borderRadius: '50%', background: 'var(--surface-4)',
      border: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'center',
      fontSize: 11, fontWeight: 600, flexShrink: 0, color: 'var(--fg-muted)' }}>
      {username[0]?.toUpperCase() ?? '?'}
    </div>
  )
}

function RoleBadge({ role }: { role: UserRole }) {
  const colors: Record<UserRole, string> = { admin: 'var(--info)', member: 'var(--fg-muted)' }
  return (
    <span style={{ fontSize: 11, fontFamily: 'IBM Plex Mono, monospace', color: colors[role], fontWeight: 600 }}>
      {role}
    </span>
  )
}

function ActBtn({ label, onClick, danger, loading }: {
  label: string; onClick: () => void; danger?: boolean; loading?: boolean
}) {
  const [hover, setHover] = useState(false)
  return (
    <button
      style={{ ...s.actBtn, color: danger ? 'var(--err)' : hover ? 'var(--fg)' : 'var(--fg-muted)',
        background: hover
          ? danger ? 'color-mix(in srgb,var(--err) 10%,transparent)' : 'var(--hover)'
          : 'transparent',
        opacity: loading ? 0.5 : 1 }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={onClick} disabled={loading}>
      {loading ? '…' : label}
    </button>
  )
}

function ConfirmModal({ text, onCancel, onConfirm, busy, confirmLabel }: {
  text: string; onCancel: () => void; onConfirm: () => void; busy: boolean; confirmLabel: string
}) {
  return (
    <Overlay onClose={onCancel}>
      <div style={{ ...s.modal, maxWidth: 380 }}>
        <p style={{ margin: 0, fontSize: 14, lineHeight: 1.6 }}>{text}</p>
        <div style={s.modalActions}>
          <button style={s.btnCancel} onClick={onCancel}>Cancelar</button>
          <button style={{ ...s.btnDanger, opacity: busy ? 0.5 : 1 }} onClick={onConfirm} disabled={busy}>
            {busy ? '…' : confirmLabel}
          </button>
        </div>
      </div>
    </Overlay>
  )
}

function Overlay({ children, onClose }: { children: React.ReactNode; onClose: () => void }) {
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.65)', display: 'flex',
      alignItems: 'center', justifyContent: 'center', zIndex: 100 }}
      onClick={onClose}>
      <div onClick={e => e.stopPropagation()}>{children}</div>
    </div>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column' as const, gap: 6 }}>
      <label style={{ fontSize: 12, color: 'var(--fg-muted)', fontWeight: 500 }}>{label}</label>
      {children}
    </div>
  )
}

function ErrBox({ msg }: { msg: string }) {
  return (
    <div style={{ background: 'color-mix(in srgb,var(--err) 10%,transparent)',
      border: '1px solid color-mix(in srgb,var(--err) 25%,transparent)',
      borderRadius: 6, padding: '8px 12px', fontSize: 13, color: 'var(--err)' }}>
      {msg}
    </div>
  )
}

function fmtDate(iso: string) {
  if (!iso) return '—'
  return new Date(iso).toLocaleDateString('es-ES', { day: '2-digit', month: 'short', year: 'numeric' })
}

// ── Styles ────────────────────────────────────────────────────────────────────

const s: Record<string, React.CSSProperties> = {
  root:         { flex: 1, overflowY: 'auto', padding: '28px 32px' },
  header:       { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 24 },
  title:        { margin: 0, fontSize: 18, fontWeight: 600 },
  sub:          { margin: '3px 0 0', fontSize: 12, color: 'var(--fg-faint)' },
  hint:         { color: 'var(--fg-muted)', fontSize: 13 },
  search:       { background: 'var(--surface-1)', border: '1px solid var(--border)', borderRadius: 6,
                  padding: '7px 11px', color: 'var(--fg)', fontSize: 13, outline: 'none',
                  fontFamily: 'inherit', width: 200 },
  tableWrap:    { border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' },
  table:        { width: '100%', borderCollapse: 'collapse' },
  th:           { padding: '10px 14px', fontSize: 11, fontWeight: 600, color: 'var(--fg-faint)',
                  textAlign: 'left', textTransform: 'uppercase', letterSpacing: '0.05em',
                  borderBottom: '1px solid var(--border)', background: 'var(--surface-1)', whiteSpace: 'nowrap' },
  tr:           { borderBottom: '1px solid var(--border-subtle)', transition: 'background .12s' },
  td:           { padding: '11px 14px', fontSize: 13, verticalAlign: 'middle' },
  userCell:     { display: 'flex', alignItems: 'center', gap: 9 },
  username:     { fontWeight: 500 },
  actions:      { display: 'flex', gap: 2, justifyContent: 'flex-end' },
  actBtn:       { background: 'transparent', border: 'none', borderRadius: 5, padding: '4px 9px',
                  cursor: 'pointer', fontSize: 12, transition: 'background .1s, color .1s', whiteSpace: 'nowrap' },
  btnNew:       { background: 'var(--fg)', color: 'var(--surface)', border: 'none', borderRadius: 6,
                  padding: '7px 14px', cursor: 'pointer', fontWeight: 600, fontSize: 13, flexShrink: 0 },
  btnCancel:    { background: 'transparent', color: 'var(--fg-muted)', border: '1px solid var(--border)',
                  borderRadius: 6, padding: '7px 14px', cursor: 'pointer', fontSize: 13 },
  btnDanger:    { background: 'transparent', color: 'var(--err)', border: '1px solid var(--err)',
                  borderRadius: 6, padding: '7px 14px', cursor: 'pointer', fontSize: 13 },
  modal:        { background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 10,
                  padding: 24, width: 420, display: 'flex', flexDirection: 'column', gap: 14,
                  boxShadow: '0 24px 60px rgba(0,0,0,.6)' },
  modalTitle:   { margin: 0, fontSize: 16, fontWeight: 600 },
  modalActions: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 },
  input:        { background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 6,
                  padding: '8px 11px', color: 'var(--fg)', fontSize: 13, outline: 'none',
                  fontFamily: 'inherit', width: '100%', boxSizing: 'border-box' as const },
  roleBtn:      { background: 'transparent', border: '1px solid var(--border)', borderRadius: 6,
                  padding: '6px 14px', cursor: 'pointer', color: 'var(--fg-muted)', fontSize: 13 },
  roleBtnActive:{ background: 'var(--surface-3)', border: '1px solid var(--fg-muted)', color: 'var(--fg)' },
}