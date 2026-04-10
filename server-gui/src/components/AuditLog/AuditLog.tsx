import React, { useEffect, useState, useCallback } from 'react'
import { getAuditLog } from '../../lib/api'
import type { AuditEntry } from '../../lib/api'
import { saveTextFile, FILTERS } from '../../lib/tauri'

const PAGE_SIZE = 25

const EVENT_TYPES = [
  'login_success', 'login_failed', 'workspace_created', 'workspace_deleted',
  'user_created', 'user_deleted', 'upload_started', 'license_changed',
  'config_changed', 'session_revoked',
]

export function AuditLog() {
  const [entries,  setEntries]  = useState<AuditEntry[]>([])
  const [loading,  setLoading]  = useState(true)
  const [error,    setError]    = useState<string | null>(null)
  const [page,     setPage]     = useState(1)
  const [hasMore,  setHasMore]  = useState(false)
  const [username, setUsername] = useState('')
  const [event,    setEvent]    = useState('')

  const load = useCallback(async (pg = 1) => {
    setLoading(true); setError(null)
    try {
      const data = await getAuditLog({
        page: pg,
        page_size: PAGE_SIZE,
        username: username || undefined,
        event:    event    || undefined,
      })
      setEntries(data)
      setHasMore(data.length === PAGE_SIZE)
      setPage(pg)
    } catch (e: any) {
      setError(e.message ?? 'Error cargando auditoría')
    } finally {
      setLoading(false)
    }
  }, [username, event])

  useEffect(() => { load(1) }, [load])

  const exportAudit = async (format: 'csv' | 'json') => {
    try {
      // Obtener todos los registros para exportar (sin paginación)
      const all = await getAuditLog({ page: 1, page_size: 10000, username: username || undefined, event: event || undefined })
      let content: string
      let filename: string
      let filters: typeof FILTERS.csv

      if (format === 'json') {
        content  = JSON.stringify(all, null, 2)
        filename = `audit-${new Date().toISOString().slice(0, 10)}.json`
        filters  = FILTERS.json
      } else {
        const header = 'timestamp,event,username,ip,workspace,details\n'
        const rows = all.map(e =>
          [e.timestamp, e.event, e.username, e.ip, e.workspace ?? '', JSON.stringify(e.details)]
            .map(v => `"${String(v).replace(/"/g, '""')}"`)
            .join(',')
        ).join('\n')
        content  = header + rows
        filename = `audit-${new Date().toISOString().slice(0, 10)}.csv`
        filters  = FILTERS.csv
      }

      await saveTextFile(content, filename, filters)
    } catch (e: any) {
      console.error('Error exportando auditoría:', e)
    }
  }

  return (
    <div style={s.root}>
      {/* Header */}
      <div style={s.header}>
        <div>
          <h2 style={s.title}>Auditoría</h2>
          <p style={s.sub}>Registro de eventos de seguridad del servidor</p>
        </div>
        <div style={s.exportBtns}>
          <button style={s.exportBtn} onClick={() => exportAudit('csv')}>↓ CSV</button>
          <button style={s.exportBtn} onClick={() => exportAudit('json')}>↓ JSON</button>
        </div>
      </div>

      {/* Filters */}
      <div style={s.filters}>
        <input
          style={s.input}
          placeholder="Filtrar por usuario…"
          value={username}
          onChange={e => setUsername(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && load(1)}
        />
        <select style={s.select} value={event} onChange={e => setEvent(e.target.value)}>
          <option value="">Todos los eventos</option>
          {EVENT_TYPES.map(ev => <option key={ev} value={ev}>{ev}</option>)}
        </select>
        <button style={s.btnSearch} onClick={() => load(1)}>Buscar</button>
        {(username || event) && (
          <button style={s.btnClear} onClick={() => { setUsername(''); setEvent('') }}>
            × Limpiar
          </button>
        )}
      </div>

      {/* Error */}
      {error && <p style={{ ...s.hint, color: 'var(--err, #ef4444)' }}>{error}</p>}

      {/* Table */}
      <div style={s.tableWrap}>
        <table style={s.table}>
          <thead>
            <tr>
              {['Fecha', 'Evento', 'Usuario', 'IP', 'Workspace', 'Detalles'].map(h => (
                <th key={h} style={s.th}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={6} style={{ ...s.td, textAlign: 'center', color: 'var(--fg-faint, #484848)', padding: 32 }}>Cargando…</td></tr>
            ) : entries.length === 0 ? (
              <tr><td colSpan={6} style={{ ...s.td, textAlign: 'center', color: 'var(--fg-faint, #484848)', padding: 32 }}>Sin resultados.</td></tr>
            ) : entries.map((e, i) => (
              <tr key={i} style={s.tr}>
                <td style={{ ...s.td, ...s.mono, fontSize: 11, color: 'var(--fg-faint, #484848)', whiteSpace: 'nowrap' }}>
                  {fmtDate(e.timestamp)}
                </td>
                <td style={s.td}><EventBadge event={e.event} /></td>
                <td style={{ ...s.td, fontWeight: 500 }}>{e.username || '—'}</td>
                <td style={{ ...s.td, ...s.mono, fontSize: 11, color: 'var(--fg-muted, #8c8c8c)' }}>{e.ip || '—'}</td>
                <td style={{ ...s.td, color: 'var(--fg-muted, #8c8c8c)', fontSize: 12 }}>{e.workspace || '—'}</td>
                <td style={{ ...s.td, fontSize: 11, color: 'var(--fg-faint, #484848)', maxWidth: 200 }}>
                  {Object.keys(e.details).length > 0
                    ? <code style={{ fontFamily: 'IBM Plex Mono, monospace' }}>{JSON.stringify(e.details)}</code>
                    : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      {!loading && (
        <div style={s.pagination}>
          <button style={{ ...s.pageBtn, opacity: page <= 1 ? 0.3 : 1 }}
            disabled={page <= 1} onClick={() => load(page - 1)}>
            ← Anterior
          </button>
          <span style={s.pageInfo}>Página {page}</span>
          <button style={{ ...s.pageBtn, opacity: !hasMore ? 0.3 : 1 }}
            disabled={!hasMore} onClick={() => load(page + 1)}>
            Siguiente →
          </button>
        </div>
      )}
    </div>
  )
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function EventBadge({ event }: { event: string }) {
  const isErr  = event.includes('failed') || event.includes('deleted')
  const isWarn = event.includes('revoke') || event.includes('deactivate')
  const isOk   = event.includes('success') || event.includes('created')
  const color  = isErr  ? 'var(--err, #ef4444)'
               : isWarn ? 'var(--warn, #f59e0b)'
               : isOk   ? 'var(--ok, #22c55e)'
               : 'var(--fg-muted, #8c8c8c)'
  return (
    <span style={{ fontFamily: 'IBM Plex Mono, monospace', fontSize: 11, color }}>
      {event}
    </span>
  )
}

function fmtDate(iso: string) {
  const d = new Date(iso)
  return `${d.toLocaleDateString('es-ES')} ${d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
}

const s: Record<string, React.CSSProperties> = {
  root:       { flex: 1, overflowY: 'auto', padding: '28px 32px', display: 'flex', flexDirection: 'column', gap: 20 },
  header:     { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' },
  title:      { margin: 0, fontSize: 18, fontWeight: 600 },
  sub:        { margin: '3px 0 0', fontSize: 12, color: 'var(--fg-faint, #484848)' },
  hint:       { margin: 0, fontSize: 13, color: 'var(--fg-muted, #8c8c8c)' },
  exportBtns: { display: 'flex', gap: 8 },
  exportBtn:  { background: 'transparent', border: '1px solid var(--border, #242424)', borderRadius: 6, padding: '6px 12px', cursor: 'pointer', fontSize: 12, color: 'var(--fg-muted, #8c8c8c)', display: 'flex', alignItems: 'center' },
  filters:    { display: 'flex', gap: 8, flexWrap: 'wrap' },
  input:      { background: 'var(--surface-1, #111111)', border: '1px solid var(--border, #242424)', borderRadius: 6, padding: '7px 11px', color: 'var(--fg, #ededed)', fontSize: 13, outline: 'none', fontFamily: 'inherit', minWidth: 180 },
  select:     { background: 'var(--surface-1, #111111)', border: '1px solid var(--border, #242424)', borderRadius: 6, padding: '7px 11px', color: 'var(--fg, #ededed)', fontSize: 13, outline: 'none', cursor: 'pointer', minWidth: 180 },
  btnSearch:  { background: 'var(--fg, #ededed)', color: 'var(--surface, #0a0a0a)', border: 'none', borderRadius: 6, padding: '7px 16px', cursor: 'pointer', fontWeight: 600, fontSize: 13 },
  btnClear:   { background: 'transparent', color: 'var(--fg-muted, #8c8c8c)', border: '1px solid var(--border, #242424)', borderRadius: 6, padding: '7px 14px', cursor: 'pointer', fontSize: 13 },
  tableWrap:  { border: '1px solid var(--border, #242424)', borderRadius: 8, overflow: 'auto' },
  table:      { width: '100%', borderCollapse: 'collapse' },
  th:         { padding: '10px 14px', fontSize: 11, fontWeight: 600, color: 'var(--fg-faint, #484848)', textAlign: 'left', textTransform: 'uppercase', letterSpacing: '0.05em', borderBottom: '1px solid var(--border, #242424)', background: 'var(--surface-1, #111111)', whiteSpace: 'nowrap' },
  tr:         { borderBottom: '1px solid var(--border-subtle, #1c1c1c)' },
  td:         { padding: '9px 14px', fontSize: 13 },
  mono:       { fontFamily: 'IBM Plex Mono, monospace' },
  pagination: { display: 'flex', alignItems: 'center', gap: 16, justifyContent: 'flex-end', paddingTop: 4 },
  pageBtn:    { background: 'transparent', border: '1px solid var(--border, #242424)', borderRadius: 6, padding: '6px 14px', cursor: 'pointer', fontSize: 13, color: 'var(--fg-muted, #8c8c8c)', transition: 'opacity .12s' },
  pageInfo:   { fontSize: 13, color: 'var(--fg-faint, #484848)' },
}