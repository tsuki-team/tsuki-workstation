import React, { useEffect, useState, useRef } from 'react'
import {
  getLicense, getLicenseFingerprint,
  activateLicenseOnline, activateLicenseOffline, deactivateLicense
} from '../../lib/api'
import { useStore } from '../../lib/store'
import type { License as LicenseType, LicenseStatus } from '../../../../shared/types/license'

export function License() {
  const { license, setLicense } = useStore()
  const [fp,       setFp]       = useState<string | null>(null)
  const [loading,  setLoading]  = useState(true)
  const [error,    setError]    = useState<string | null>(null)
  const [activeTab,setActiveTab]= useState<'online' | 'offline'>('online')
  const [key,      setKey]      = useState('')
  const [busy,     setBusy]     = useState(false)
  const [msg,      setMsg]      = useState<{ text: string; ok: boolean } | null>(null)
  const [fpCopied, setFpCopied] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const load = async () => {
    try {
      const [lic, fingerprint] = await Promise.all([getLicense(), getLicenseFingerprint()])
      setLicense(lic); setFp(fingerprint); setLoading(false)
    } catch (e: unknown) {
      setError((e instanceof Error ? e.message : null) ?? 'Error cargando licencia')
      setLoading(false)
    }
  }

  useEffect(() => { load() }, []) // eslint-disable-line

  const activateOnline = async () => {
    if (!key.trim()) return
    setBusy(true); setMsg(null)
    try {
      await activateLicenseOnline(key.trim())
      await load()
      setMsg({ text: 'Licencia activada correctamente.', ok: true })
      setKey('')
    } catch (e: unknown) {
      setMsg({ text: (e instanceof Error ? e.message : null) ?? 'Error activando licencia', ok: false })
    } finally { setBusy(false) }
  }

  const activateOffline = async (file: File) => {
    setBusy(true); setMsg(null)
    try {
      const b64 = await fileToBase64(file)
      await activateLicenseOffline(b64)
      await load()
      setMsg({ text: 'Licencia importada correctamente.', ok: true })
    } catch (e: unknown) {
      setMsg({ text: (e instanceof Error ? e.message : null) ?? 'Error importando licencia', ok: false })
    } finally { setBusy(false) }
  }

  const handleDeactivate = async () => {
    if (!confirm('¿Desactivar la licencia de este servidor?')) return
    setBusy(true); setMsg(null)
    try {
      await deactivateLicense()
      await load()
      setMsg({ text: 'Licencia desactivada.', ok: true })
    } catch (e: unknown) {
      setMsg({ text: (e instanceof Error ? e.message : null) ?? 'Error desactivando', ok: false })
    } finally { setBusy(false) }
  }

  const copyFp = () => {
    if (!fp) return
    navigator.clipboard.writeText(fp)
    setFpCopied(true)
    setTimeout(() => setFpCopied(false), 2000)
  }

  if (loading) return <div style={s.root}><p style={s.hint}>Cargando…</p></div>
  if (error)   return <div style={s.root}><p style={{ ...s.hint, color: 'var(--err, #ef4444)' }}>{error}</p></div>

  return (
    <div style={s.root}>
      <div style={s.header}>
        <h2 style={s.title}>Licencia</h2>
      </div>

      {/* Status card */}
      {license && (
        <div style={s.card}>
          <div style={s.cardRow}>
            <span style={s.cardLabel}>Estado</span>
            <StatusBadge status={license.status} />
          </div>
          {/* FIX: license.key existe en el tipo (clave enmascarada) */}
          <div style={s.cardRow}>
            <span style={s.cardLabel}>Clave</span>
            <span style={s.mono}>{license.key || '—'}</span>
          </div>
          {/* FIX: usar max_workspaces / max_concurrent / max_registered en lugar de seats */}
          <div style={s.cardRow}>
            <span style={s.cardLabel}>Workspaces máx.</span>
            <span>{license.max_workspaces}</span>
          </div>
          <div style={s.cardRow}>
            <span style={s.cardLabel}>Concurrentes máx.</span>
            <span>{license.max_concurrent}</span>
          </div>
          <div style={s.cardRow}>
            <span style={s.cardLabel}>Usuarios registrados máx.</span>
            <span>{license.max_registered}</span>
          </div>
          <div style={s.cardRow}>
            <span style={s.cardLabel}>Cifrado E2E</span>
            <span style={{ color: license.e2e_enabled ? 'var(--ok, #22c55e)' : 'var(--fg-faint, #484848)' }}>
              {license.e2e_enabled ? 'habilitado' : 'deshabilitado (trial)'}
            </span>
          </div>
          {/* FIX: license.expires en lugar de license.expiresAt */}
          {license.expires && (
            <div style={s.cardRow}>
              <span style={s.cardLabel}>Expira</span>
              <span>{new Date(license.expires).toLocaleDateString('es-ES', { day: '2-digit', month: 'long', year: 'numeric' })}</span>
            </div>
          )}
          {license.grace_count > 0 && (
            <div style={s.cardRow}>
              <span style={s.cardLabel}>Fallos de revalidación</span>
              <span style={{ color: 'var(--warn, #f59e0b)' }}>{license.grace_count}/3</span>
            </div>
          )}
          {license.status !== 'trial' && (
            <div style={{ marginTop: 4 }}>
              <button style={s.btnDanger} onClick={handleDeactivate} disabled={busy}>
                Desactivar licencia
              </button>
            </div>
          )}
        </div>
      )}

      <div style={s.divider} />

      {/* Activate section */}
      <Section title="Activar licencia">
        {msg && (
          <div style={{
            ...s.msgBox,
            background:   msg.ok ? 'color-mix(in srgb, var(--ok, #22c55e) 10%, transparent)'   : 'color-mix(in srgb, var(--err, #ef4444) 10%, transparent)',
            borderColor:  msg.ok ? 'color-mix(in srgb, var(--ok, #22c55e) 25%, transparent)'   : 'color-mix(in srgb, var(--err, #ef4444) 25%, transparent)',
            color:        msg.ok ? 'var(--ok, #22c55e)' : 'var(--err, #ef4444)',
          }}>
            {msg.text}
          </div>
        )}

        {/* Tabs */}
        <div style={s.tabs}>
          {(['online', 'offline'] as const).map(t => (
            <button key={t} style={{ ...s.tab, ...(activeTab === t ? s.tabActive : {}) }}
              onClick={() => setActiveTab(t)}>
              {t === 'online' ? 'Activación online' : 'Activación offline (.lic)'}
            </button>
          ))}
        </div>

        {activeTab === 'online' ? (
          <div style={s.row}>
            <input
              style={{ ...s.input, flex: 1, fontFamily: 'IBM Plex Mono, monospace', letterSpacing: '0.02em' }}
              value={key}
              onChange={e => setKey(e.target.value)}
              placeholder="TSUKI-XXXX-XXXX-XXXX-XXXX"
              onKeyDown={e => e.key === 'Enter' && activateOnline()}
            />
            <button style={{ ...s.btnNew, opacity: busy || !key.trim() ? 0.5 : 1 }}
              onClick={activateOnline} disabled={busy || !key.trim()}>
              {busy ? 'Activando…' : 'Activar'}
            </button>
          </div>
        ) : (
          <div style={s.uploadArea}>
            <input ref={fileRef} type="file" accept=".lic" style={{ display: 'none' }}
              onChange={e => { const f = e.target.files?.[0]; if (f) activateOffline(f) }} />
            <button style={s.uploadBtn} onClick={() => fileRef.current?.click()} disabled={busy}>
              {busy ? 'Importando…' : '↑ Seleccionar archivo .lic'}
            </button>
            <p style={s.uploadHint}>
              Genera el fingerprint del servidor, envíalo a soporte tsuki y recibirás el .lic.
            </p>
          </div>
        )}
      </Section>

      <div style={s.divider} />

      {/* Fingerprint */}
      <Section title="Fingerprint del servidor">
        <p style={{ ...s.hint, marginBottom: 10 }}>
          Identifica de forma única este servidor para activación offline o migración de licencia.
        </p>
        <div style={s.fpRow}>
          <code style={s.fpCode}>{fp ?? '—'}</code>
          <button style={s.copyBtn} onClick={copyFp}>
            {fpCopied ? '✓ Copiado' : 'Copiar'}
          </button>
        </div>
      </Section>
    </div>
  )
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <h3 style={{ margin: 0, fontSize: 13, fontWeight: 600, color: 'var(--fg-muted, #8c8c8c)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>{title}</h3>
      {children}
    </div>
  )
}

function StatusBadge({ status }: { status: LicenseStatus }) {
  const map: Record<LicenseStatus, { color: string; bg: string }> = {
    active:  { color: 'var(--ok, #22c55e)',   bg: 'color-mix(in srgb, var(--ok, #22c55e) 10%, transparent)'   },
    trial:   { color: 'var(--info, #93c5fd)', bg: 'color-mix(in srgb, var(--info, #93c5fd) 10%, transparent)' },
    grace:   { color: 'var(--warn, #f59e0b)', bg: 'color-mix(in srgb, var(--warn, #f59e0b) 10%, transparent)' },
    expired: { color: 'var(--err, #ef4444)',  bg: 'color-mix(in srgb, var(--err, #ef4444) 10%, transparent)'  },
  }
  const { color, bg } = map[status]
  return (
    <span style={{ fontSize: 11, fontFamily: 'IBM Plex Mono, monospace', fontWeight: 600, color, background: bg, padding: '2px 8px', borderRadius: 4 }}>
      {status}
    </span>
  )
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader()
    r.onload  = () => res((r.result as string).split(',')[1])
    r.onerror = () => rej(new Error('Error leyendo archivo'))
    r.readAsDataURL(file)
  })
}

const s: Record<string, React.CSSProperties> = {
  root:       { flex: 1, overflowY: 'auto', padding: '28px 32px', display: 'flex', flexDirection: 'column', gap: 28, maxWidth: 640 },
  header:     { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' },
  title:      { margin: 0, fontSize: 18, fontWeight: 600 },
  hint:       { margin: 0, fontSize: 13, color: 'var(--fg-muted, #8c8c8c)', lineHeight: 1.5 },
  divider:    { height: 1, background: 'var(--border, #242424)' },
  card:       { background: 'var(--surface-1, #111111)', border: '1px solid var(--border, #242424)', borderRadius: 8, padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 10 },
  cardRow:    { display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 13 },
  cardLabel:  { color: 'var(--fg-muted, #8c8c8c)' },
  mono:       { fontFamily: 'IBM Plex Mono, monospace', fontSize: 12 },
  tabs:       { display: 'flex', gap: 0, border: '1px solid var(--border, #242424)', borderRadius: 6, overflow: 'hidden', alignSelf: 'flex-start' },
  tab:        { background: 'transparent', border: 'none', borderRight: '1px solid var(--border, #242424)', padding: '7px 16px', cursor: 'pointer', fontSize: 13, color: 'var(--fg-muted, #8c8c8c)', transition: 'background .12s, color .12s' },
  tabActive:  { background: 'var(--surface-3, #1f1f1f)', color: 'var(--fg, #ededed)' },
  row:        { display: 'flex', gap: 8 },
  input:      { background: 'var(--surface, #0a0a0a)', border: '1px solid var(--border, #242424)', borderRadius: 6, padding: '8px 11px', color: 'var(--fg, #ededed)', fontSize: 13, outline: 'none', fontFamily: 'inherit' },
  btnNew:     { background: 'var(--fg, #ededed)', color: 'var(--surface, #0a0a0a)', border: 'none', borderRadius: 6, padding: '7px 16px', cursor: 'pointer', fontWeight: 600, fontSize: 13, flexShrink: 0 },
  btnDanger:  { background: 'transparent', color: 'var(--err, #ef4444)', border: '1px solid color-mix(in srgb, var(--err, #ef4444) 40%, transparent)', borderRadius: 6, padding: '6px 14px', cursor: 'pointer', fontSize: 13 },
  uploadArea: { display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'flex-start' },
  uploadBtn:  { background: 'var(--surface-3, #1f1f1f)', border: '1px solid var(--border, #242424)', borderRadius: 6, padding: '9px 18px', color: 'var(--fg, #ededed)', cursor: 'pointer', fontSize: 13 },
  uploadHint: { margin: 0, fontSize: 12, color: 'var(--fg-faint, #484848)', lineHeight: 1.5 },
  fpRow:      { display: 'flex', gap: 8, alignItems: 'center' },
  fpCode:     { background: 'var(--surface-1, #111111)', border: '1px solid var(--border, #242424)', borderRadius: 6, padding: '8px 12px', fontSize: 11, fontFamily: 'IBM Plex Mono, monospace', color: 'var(--fg-muted, #8c8c8c)', flex: 1, wordBreak: 'break-all' },
  copyBtn:    { background: 'transparent', border: '1px solid var(--border, #242424)', borderRadius: 6, padding: '7px 14px', cursor: 'pointer', fontSize: 13, color: 'var(--fg-muted, #8c8c8c)', flexShrink: 0, transition: 'color .12s' },
  msgBox:     { border: '1px solid', borderRadius: 6, padding: '9px 13px', fontSize: 13 },
}