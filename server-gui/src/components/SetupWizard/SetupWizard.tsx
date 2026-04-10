import React, { useEffect, useRef, useState } from 'react'
import {
  login, loginTotp, getMe, updateConfig,
  activateLicenseOnline, createWorkspace,
  getSetupStatus, setupBootstrap, setupComplete, createUser,
} from '../../lib/api'
import { useStore } from '../../lib/store'
import type { LoginResult } from '../../lib/api'
import {
  getServiceStatus, readDaemonLogTail, getDaemonLogPath,
  startDaemon, stopDaemon, getDefaultDaemonPath, pathExists,
  isTauri,
} from '../../lib/tauri'
import type { ServiceStatus } from '../../lib/tauri'

// ── Inyectar keyframes una vez ─────────────────────────────────────────────────
const STYLE_ID = 'tsuki-wiz-keyframes'
if (typeof document !== 'undefined' && !document.getElementById(STYLE_ID)) {
  const el = document.createElement('style')
  el.id = STYLE_ID
  el.textContent = `
    @keyframes wiz-fade-up {
      from { opacity: 0; transform: translateY(14px); }
      to   { opacity: 1; transform: translateY(0); }
    }
    @keyframes wiz-fade-in {
      from { opacity: 0; }
      to   { opacity: 1; }
    }
    @keyframes wiz-pulse {
      0%, 100% { opacity: 1; }
      50%       { opacity: 0.35; }
    }
    @keyframes wiz-spin {
      to { transform: rotate(360deg); }
    }
    @keyframes wiz-shimmer {
      0%   { background-position: -200% center; }
      100% { background-position:  200% center; }
    }
    @keyframes wiz-orb1 {
      0%, 100% { transform: translate(-50%, -50%) scale(1)     rotate(0deg);   }
      33%       { transform: translate(-50%, -50%) scale(1.12)  rotate(120deg); }
      66%       { transform: translate(-50%, -50%) scale(0.92)  rotate(240deg); }
    }
    @keyframes wiz-orb2 {
      0%, 100% { transform: translate(-50%, -50%) scale(1)    rotate(0deg);   }
      50%       { transform: translate(-50%, -50%) scale(1.08) rotate(180deg); }
    }
    @keyframes wiz-orb3 {
      0%, 100% { transform: translate(-50%, -50%) scale(1)    rotate(0deg);   }
      40%       { transform: translate(-50%, -50%) scale(1.15) rotate(160deg); }
    }
    @keyframes wiz-grid-fade { from { opacity: 0; } to { opacity: 1; } }
    .wiz-step-enter { animation: wiz-fade-up 220ms cubic-bezier(.16,1,.3,1) both; }
    .wiz-bg-enter   { animation: wiz-fade-in 400ms ease both; }
    .wiz-pulsing    { animation: wiz-pulse 1.6s ease-in-out infinite; }
    .wiz-spinning   { animation: wiz-spin 0.9s linear infinite; display: inline-block; }
    .wiz-orb1       { animation: wiz-orb1 18s ease-in-out infinite; }
    .wiz-orb2       { animation: wiz-orb2 24s ease-in-out infinite; }
    .wiz-orb3       { animation: wiz-orb3 30s ease-in-out infinite; }
    .wiz-step-btn:hover { background: rgba(255,255,255,0.05) !important; color: var(--fg) !important; }
    .wiz-grid       { animation: wiz-grid-fade 600ms ease both; }
  `
  document.head.appendChild(el)
}

// ── Tipos ──────────────────────────────────────────────────────────────────────
type Mode    = 'detecting' | 'daemon-down' | 'login' | 'totp' | 'first-run'
type WizStep = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8
const TOTAL_STEPS = 8

// ── SetupWizard ────────────────────────────────────────────────────────────────
export function SetupWizard({ onComplete: onShellReady }: { onComplete?: () => void } = {}) {
  const { setSetupComplete, setCurrentUser } = useStore()
  const [mode,      setMode]      = useState<Mode>('detecting')
  const [tempToken, setTempToken] = useState('')

  useEffect(() => {
    const detect = async () => {
      for (let i = 0; i < 20; i++) {
        try {
          const { needs_setup } = await getSetupStatus()
          setMode(needs_setup ? 'first-run' : 'login')
          return
        } catch {
          if (i < 19) await new Promise(r => setTimeout(r, 500))
        }
      }
      setMode('daemon-down')
    }
    detect()
  }, [])

  if (mode === 'detecting') return <Splash />

  if (mode === 'daemon-down') {
    return (
      <DaemonDown onRetry={() => {
        setMode('detecting')
        const detect = async () => {
          for (let i = 0; i < 20; i++) {
            try {
              const { needs_setup } = await getSetupStatus()
              setMode(needs_setup ? 'first-run' : 'login')
              return
            } catch {
              if (i < 19) await new Promise(r => setTimeout(r, 500))
            }
          }
          setMode('daemon-down')
        }
        detect()
      }} />
    )
  }

  if (mode === 'first-run') {
    return (
      <FirstRunWizard
        onComplete={async (username, password) => {
          try {
            // setupBootstrap ya guardó el token; intentamos getMe() directamente.
            // Si falla (p.ej. carrera de red) hacemos login explícito.
            let user = await getMe().catch(async () => {
              await login(username, password)
              return getMe()
            })
            setCurrentUser(user)
            // Marcar setup como completado en disco (server.json) para que el
            // wizard no vuelva a aparecer tras reinstalar el servidor.
            await setupComplete().catch((e) =>
              console.warn('[setup] no se pudo marcar setup como completo:', e)
            )
          } catch (e) {
            console.error('[setup] onComplete error:', e)
            // Aunque getMe/login fallen, dejamos entrar al panel.
            // El usuario puede re-autenticarse desde ahí.
          } finally {
            // Siempre avanzar — nunca dejar la app en blanco.
            setSetupComplete(true)
            onShellReady?.()
          }
        }}
      />
    )
  }

  if (mode === 'totp') {
    return (
      <TotpScreen
        tempToken={tempToken}
        onSuccess={async () => {
          const u = await getMe()
          setCurrentUser(u)
          setSetupComplete(true)
          onShellReady?.()
        }}
        onBack={() => setMode('login')}
      />
    )
  }

  return (
    <LoginScreen
      onSuccess={async () => {
        const u = await getMe()
        setCurrentUser(u)
        setSetupComplete(true)
        onShellReady?.()
      }}
      onTotp={(tok) => { setTempToken(tok); setMode('totp') }}
    />
  )
}

// ── Splash ─────────────────────────────────────────────────────────────────────
function Splash() {
  const [progress, setProgress] = useState(0)
  useEffect(() => {
    const start = Date.now()
    const id = setInterval(() => setProgress(Math.min(92, ((Date.now() - start) / 10000) * 100)), 80)
    return () => clearInterval(id)
  }, [])
  return (
    <div style={s.root} className="wiz-bg-enter">
      <div className="wiz-orb1" style={s.bgOrb1} />
      <div className="wiz-orb2" style={s.bgOrb2} />
      <div className="wiz-orb3" style={s.bgOrb3} />
      <div className="wiz-grid" style={s.bgGrid} />
      <Logo showIllustration />
      <p style={{ margin: '16px 0 0', fontSize: 13, color: 'var(--fg-faint)' }} className="wiz-pulsing">
        Conectando al daemon…
      </p>
      <div style={{ width: 200, height: 2, background: 'var(--surface-3)', borderRadius: 1, marginTop: 18, overflow: 'hidden' }}>
        <div style={{ width: `${progress}%`, height: '100%', background: 'var(--fg)', borderRadius: 1, transition: 'width 0.08s linear' }} />
      </div>
    </div>
  )
}

// ── DaemonDown ─────────────────────────────────────────────────────────────────
const SERVICE_BADGE: Record<string, { label: string; color: string }> = {
  active:          { label: 'Activo',       color: 'var(--ok)'       },
  inactive:        { label: 'Inactivo',     color: 'var(--warn)'     },
  failed:          { label: 'Fallido',      color: 'var(--err)'      },
  'not-installed': { label: 'No instalado', color: 'var(--warn)'     },
  unknown:         { label: 'Desconocido',  color: 'var(--fg-faint)' },
}
interface HttpProbe { status: number | null; body: string; latencyMs: number }
async function probeHttp(url: string): Promise<HttpProbe> {
  const t0 = performance.now()
  try {
    const res  = await fetch(url, { signal: AbortSignal.timeout(3000) })
    const body = await res.text().catch(() => '')
    return { status: res.status, body: body.slice(0, 600), latencyMs: Math.round(performance.now() - t0) }
  } catch (e) {
    return { status: null, body: String(e), latencyMs: Math.round(performance.now() - t0) }
  }
}

function DaemonDown({ onRetry }: { onRetry: () => void }) {
  const [status,     setStatus]     = useState<ServiceStatus | null>(null)
  const [probe,      setProbe]      = useState<HttpProbe | null>(null)
  const [logText,    setLogText]    = useState('')
  const [logPath,    setLogPath]    = useState('')
  const [restarting, setRestarting] = useState(false)
  const [secsLeft,   setSecsLeft]   = useState(5)
  const logRef = useRef<HTMLPreElement>(null)

  const loadAll = async () => {
    const [st, path, log, p] = await Promise.all([
      isTauri ? getServiceStatus().catch(() => null)  : Promise.resolve(null),
      isTauri ? getDaemonLogPath().catch(() => '')    : Promise.resolve(''),
      isTauri ? readDaemonLogTail(80).catch(() => '') : Promise.resolve(''),
      probeHttp('http://127.0.0.1:7780/api/setup/status'),
    ])
    setStatus(st); setLogPath(path); setLogText(log); setProbe(p); setSecsLeft(5)
  }

  useEffect(() => { loadAll(); const t = setInterval(loadAll, 5000); return () => clearInterval(t) }, []) // eslint-disable-line

  useEffect(() => {
    if (secsLeft <= 0) return
    const id = setTimeout(() => setSecsLeft(s => s - 1), 1000)
    return () => clearTimeout(id)
  }, [secsLeft])

  useEffect(() => { if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight }, [logText])

  const handleRestart = async () => {
    if (!isTauri) return
    setRestarting(true)
    try {
      await stopDaemon().catch(() => {})
      await new Promise(r => setTimeout(r, 600))
      const bin = await getDefaultDaemonPath()
      if (await pathExists(bin)) await startDaemon(bin, 7780).catch(() => {})
      await new Promise(r => setTimeout(r, 1000))
      await loadAll()
    } finally { setRestarting(false) }
  }

  const badge     = SERVICE_BADGE[status?.system_service ?? 'unknown'] ?? SERVICE_BADGE.unknown
  const portUp    = status?.reachable ?? false
  const httpOk    = probe?.status === 200
  const httpErr   = probe !== null && !httpOk

  return (
    <div style={s.root} className="wiz-bg-enter">
      <div className="wiz-orb1" style={s.bgOrb1} />
      <div className="wiz-orb2" style={s.bgOrb2} />
      <div style={{ ...s.card, width: 500 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 14 }}>
          <div style={{ width: 40, height: 40, borderRadius: 10, background: 'color-mix(in srgb,var(--err) 12%,transparent)', border: '1px solid color-mix(in srgb,var(--err) 25%,transparent)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="var(--err)" strokeWidth="1.5" strokeLinecap="round">
              <circle cx="9" cy="9" r="7.5"/><path d="M9 5.5v4M9 12h.01"/>
            </svg>
          </div>
          <div>
            <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600, color: 'var(--fg)' }}>
              {portUp && httpErr ? 'API no responde correctamente' : 'Daemon no disponible'}
            </h3>
            <p style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--fg-muted)', lineHeight: 1.55 }}>
              {portUp && httpErr
                ? 'El puerto está abierto, pero la API HTTP devuelve un error.'
                : 'No se puede conectar con tsuki-server-daemon.'}
            </p>
          </div>
        </div>

        {/* Diagnóstico */}
        <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8, padding: '14px 16px', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <DiagRow label="Servicio sistema" value={badge.label}         color={badge.color} />
          <DiagRow label="Puerto 7780"      value={portUp ? 'Abierto' : 'Cerrado'} ok={portUp} />
          <DiagRow label="HTTP API"         value={httpOk ? `OK (${probe?.latencyMs}ms)` : probe ? `Error ${probe.status ?? 'red'}` : '—'} ok={httpOk} />
          <DiagRow label="Subprocess"       value={status?.subprocess_running ? `PID ${status.subprocess_pid}` : 'No activo'} ok={status?.subprocess_running} />
        </div>

        {logText && (
          <div>
            <p style={{ margin: '0 0 6px', fontSize: 11, color: 'var(--fg-faint)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.06em' }}>
              Log reciente {logPath && <span style={{ opacity: 0.6 }}>({logPath})</span>}
            </p>
            <pre ref={logRef} style={sLog}>{logText}</pre>
          </div>
        )}

        <div style={{ display: 'flex', gap: 8 }}>
          {isTauri && (
            <button style={{ ...s.btnPrimary, background: 'var(--surface-3)', color: 'var(--fg-muted)', border: '1px solid var(--border)', flex: 1 }}
              onClick={handleRestart} disabled={restarting}>
              {restarting ? <><span className="wiz-spinning">⟳</span> Reiniciando…</> : '⟳ Reiniciar daemon'}
            </button>
          )}
          <button style={{ ...s.btnPrimary, flex: 1 }} onClick={onRetry}>Reintentar conexión</button>
        </div>

        <div style={{ textAlign: 'center' as const }}>
          <div style={{ height: 2, background: 'var(--surface-3)', borderRadius: 1, overflow: 'hidden', marginBottom: 6 }}>
            <div style={{ width: `${((5 - secsLeft) / 5) * 100}%`, height: '100%', background: 'var(--fg-faint)', borderRadius: 1, transition: 'width 1s linear' }} />
          </div>
          <p style={{ margin: 0, fontSize: 11, color: 'var(--fg-faint)' }}>
            {secsLeft > 0 ? `Próxima comprobación en ${secsLeft}s` : 'Comprobando…'}
          </p>
        </div>
      </div>
    </div>
  )
}

function DiagRow({ label, value, ok, color }: { label: string; value: string; ok?: boolean; color?: string }) {
  const c = color ?? (ok === true ? 'var(--ok)' : ok === false ? 'var(--err)' : 'var(--fg-muted)')
  return (
    <div style={{ display: 'flex', flexDirection: 'column' as const, gap: 3 }}>
      <span style={{ fontSize: 10, color: 'var(--fg-faint)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em' }}>{label}</span>
      <span style={{ fontSize: 12, fontWeight: 600, color: c }}>{value}</span>
    </div>
  )
}

// ── LoginScreen ────────────────────────────────────────────────────────────────
function LoginScreen({ onSuccess, onTotp }: { onSuccess: () => Promise<void>; onTotp: (t: string) => void }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy,     setBusy]     = useState(false)
  const [error,    setError]    = useState<string | null>(null)

  const handleLogin = async () => {
    if (!username.trim() || !password.trim()) return
    setBusy(true); setError(null)
    try {
      const r: LoginResult = await login(username.trim(), password.trim())
      if (r.totp_required && r.temp_token) onTotp(r.temp_token)
      else await onSuccess()
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Credenciales incorrectas')
    } finally { setBusy(false) }
  }

  return (
    <div style={s.root} className="wiz-bg-enter">
      <div className="wiz-orb1" style={s.bgOrb1} />
      <div className="wiz-orb2" style={s.bgOrb2} />
      <div style={s.card} className="wiz-step-enter">
        <Logo />
        <div style={{ height: 8 }} />
        <h2 style={s.cardTitle}>Iniciar sesión</h2>
        <p style={s.cardDesc}>Panel de administración del servidor.</p>
        {error && <ErrBox msg={error} />}
        <Field label="Usuario">
          <input style={s.input} value={username} autoFocus autoComplete="username"
            placeholder="admin" onChange={e => setUsername(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && handleLogin()} />
        </Field>
        <Field label="Contraseña">
          <input style={s.input} type="password" value={password} autoComplete="current-password"
            placeholder="••••••••••••" onChange={e => setPassword(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && handleLogin()} />
        </Field>
        <button style={{ ...s.btnPrimary, opacity: busy || !username || !password ? 0.5 : 1 }}
          onClick={handleLogin} disabled={busy || !username.trim() || !password.trim()}>
          {busy ? <><span className="wiz-spinning">⟳</span> Conectando…</> : 'Entrar'}
        </button>
      </div>
    </div>
  )
}

// ── TotpScreen ─────────────────────────────────────────────────────────────────
function TotpScreen({ tempToken, onSuccess, onBack }: { tempToken: string; onSuccess: () => Promise<void>; onBack: () => void }) {
  const [code,  setCode]  = useState('')
  const [busy,  setBusy]  = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleTotp = async () => {
    if (code.length !== 6) return
    setBusy(true); setError(null)
    try {
      await loginTotp(tempToken, code)
      await onSuccess()
    } catch {
      setError('Código incorrecto'); setCode('')
    } finally { setBusy(false) }
  }

  return (
    <div style={s.root} className="wiz-bg-enter">
      <div className="wiz-orb1" style={s.bgOrb1} />
      <div className="wiz-orb2" style={s.bgOrb2} />
      <div style={s.card} className="wiz-step-enter">
        <Logo />
        <div style={{ height: 8 }} />
        <h2 style={s.cardTitle}>Autenticación en dos pasos</h2>
        <p style={s.cardDesc}>Introduce el código de 6 dígitos de tu app TOTP.</p>
        {error && <ErrBox msg={error} />}
        <Field label="Código TOTP">
          <input style={{ ...s.input, fontFamily: 'IBM Plex Mono, monospace', letterSpacing: '0.3em', fontSize: 20, textAlign: 'center' }}
            value={code} autoFocus maxLength={6}
            placeholder="000000"
            onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            onKeyDown={e => e.key === 'Enter' && handleTotp()} />
        </Field>
        <button style={{ ...s.btnPrimary, opacity: busy || code.length !== 6 ? 0.5 : 1 }}
          onClick={handleTotp} disabled={busy || code.length !== 6}>
          {busy ? 'Verificando…' : 'Verificar'}
        </button>
        <button style={s.btnGhost} onClick={onBack}>← Volver</button>
      </div>
    </div>
  )
}

// ── FirstRunWizard ─────────────────────────────────────────────────────────────
function FirstRunWizard({ onComplete }: { onComplete: (u: string, p: string) => Promise<void> }) {
  const [step, setStep] = useState<WizStep>(1)
  const [adminUsername, setAdminUsername] = useState('')
  const [adminPassword, setAdminPassword] = useState('')
  const [prevStep, setPrevStep] = useState<WizStep>(1)

  const goTo = (n: WizStep) => { setPrevStep(step); setStep(n) }

  const STEP_LABELS: Record<WizStep, string> = {
    1: 'Admin',
    2: 'Servidor',
    3: 'Acceso remoto',
    4: 'Backend',
    5: 'Recursos',
    6: 'Licencia',
    7: 'Usuarios',
    8: 'Workspace',
  }

  return (
    <div style={s.root} className="wiz-bg-enter">
      {/* Animated background orbs */}
      <div className="wiz-orb1" style={s.bgOrb1} />
      <div className="wiz-orb2" style={s.bgOrb2} />
      <div className="wiz-orb3" style={s.bgOrb3} />
      {/* Subtle dot-grid pattern */}
      <div className="wiz-grid" style={s.bgGrid} />

      <div style={{ ...s.card, width: 500, position: 'relative' }}>
        <Logo showIllustration />
        <div style={{ height: 8 }} />

        {/* Progress */}
        <div style={s.progress}>
          {(Array.from({ length: TOTAL_STEPS }, (_, i) => (i + 1) as WizStep)).map(n => (
            <React.Fragment key={n}>
              <div style={{
                ...s.progressDot,
                background: n < step ? 'var(--fg)' : n === step ? 'var(--fg)' : 'var(--surface-4)',
                border: `1.5px solid ${n <= step ? 'var(--fg)' : 'var(--border)'}`,
                color: n < step ? 'var(--surface)' : n === step ? 'var(--surface)' : 'var(--fg-faint)',
                boxShadow: n === step ? '0 0 0 3px rgba(255,255,255,0.08)' : 'none',
                transform: n === step ? 'scale(1.1)' : 'scale(1)',
                transition: 'all .25s',
                cursor: n < step ? 'pointer' : 'default',
              }}
              title={STEP_LABELS[n]}
              onClick={() => n < step && goTo(n)}>
                {n < step ? (
                  <svg width="9" height="9" viewBox="0 0 9 9" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                    <path d="M1.5 4.5l2 2 4-4"/>
                  </svg>
                ) : n}
              </div>
              {n < TOTAL_STEPS && (
                <div style={{
                  flex: 1, height: 1.5,
                  background: n < step ? 'var(--fg)' : 'var(--border)',
                  transition: 'background .25s',
                }} />
              )}
            </React.Fragment>
          ))}
        </div>

        {/* Step label */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', margin: '4px 0 2px' }}>
          <span style={s.stepLabel}>Paso {step} de {TOTAL_STEPS} — {STEP_LABELS[step]}</span>
          <span style={{ fontSize: 11, color: 'var(--fg-faint)' }}>{Math.round((step - 1) / (TOTAL_STEPS - 1) * 100)}%</span>
        </div>

        {/* Thin progress bar */}
        <div style={{ height: 2, background: 'var(--surface-3)', borderRadius: 1, marginBottom: 20, overflow: 'hidden' }}>
          <div style={{
            width: `${((step - 1) / (TOTAL_STEPS - 1)) * 100}%`,
            height: '100%', background: 'var(--fg)', borderRadius: 1,
            transition: 'width .3s cubic-bezier(.16,1,.3,1)',
          }} />
        </div>

        {/* Step content with animation */}
        <div key={step} className="wiz-step-enter">
          {step === 1 && <WizStep1 onNext={(u, p) => { setAdminUsername(u); setAdminPassword(p); goTo(2) }} />}
          {step === 2 && <WizStep2 onNext={() => goTo(3)} onBack={() => goTo(1)} />}
          {step === 3 && <WizStep3 onNext={() => goTo(4)} onBack={() => goTo(2)} />}
          {step === 4 && <WizStep4 onNext={() => goTo(5)} onBack={() => goTo(3)} />}
          {step === 5 && <WizStep5Resources onNext={() => goTo(6)} onSkip={() => goTo(6)} onBack={() => goTo(4)} />}
          {step === 6 && <WizStep5 onNext={() => goTo(7)} onSkip={() => goTo(7)} onBack={() => goTo(5)} />}
          {step === 7 && <WizStep6 onNext={() => goTo(8)} onSkip={() => goTo(8)} onBack={() => goTo(6)} />}
          {step === 8 && <WizStep7 onFinish={() => onComplete(adminUsername, adminPassword)} onBack={() => goTo(7)} />}
        </div>
      </div>
    </div>
  )
}

// ── Paso 1: Admin ──────────────────────────────────────────────────────────────
function WizStep1({ onNext }: { onNext: (u: string, p: string) => void }) {
  const [username, setUsername] = useState('admin')
  const [email,    setEmail]    = useState('')
  const [password, setPassword] = useState('')
  const [confirm,  setConfirm]  = useState('')
  const [busy,     setBusy]     = useState(false)
  const [error,    setError]    = useState<string | null>(null)

  const pwStrength = (p: string) => {
    if (p.length < 12)           return { ok: false, msg: 'Mínimo 12 caracteres' }
    if (!/[A-Z]/.test(p))        return { ok: false, msg: 'Al menos una mayúscula' }
    if (!/[0-9]/.test(p))        return { ok: false, msg: 'Al menos un número' }
    if (!/[^A-Za-z0-9]/.test(p)) return { ok: false, msg: 'Al menos un símbolo' }
    return { ok: true, msg: '' }
  }
  const strength   = pwStrength(password)
  const canSubmit  = username.trim() && email.trim() && strength.ok && password === confirm && !busy

  const submit = async () => {
    if (!canSubmit) return
    setBusy(true); setError(null)
    try {
      await setupBootstrap(username.trim(), password, email.trim())
      onNext(username.trim(), password)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Error creando usuario')
    } finally { setBusy(false) }
  }

  // Iniciales para el avatar: hasta 2 chars del username
  const initials = username.trim()
    ? username.trim().slice(0, 2).toUpperCase()
    : '?'
  const avatarReady = username.trim().length > 0 && email.trim().length > 0

  return (
    <WizBody title="Crear usuario administrador" desc="Este usuario tendrá acceso completo. No puede eliminarse.">
      {error && <ErrBox msg={error} />}

      {/* Avatar preview + campos en fila */}
      <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start' }}>
        {/* Avatar */}
        <div style={{
          width: 72, height: 72, borderRadius: 16, flexShrink: 0,
          background: avatarReady
            ? 'linear-gradient(135deg, rgba(255,255,255,0.08) 0%, rgba(255,255,255,0.03) 100%)'
            : 'var(--surface-2)',
          border: `1.5px solid ${avatarReady ? 'rgba(255,255,255,0.14)' : 'var(--border)'}`,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          flexDirection: 'column', gap: 3,
          transition: 'border-color .25s, background .25s',
          boxShadow: avatarReady ? '0 4px 18px rgba(0,0,0,.35)' : 'none',
        }}>
          <span style={{
            fontSize: initials === '?' ? 22 : 20,
            fontWeight: 700,
            color: avatarReady ? 'var(--fg)' : 'var(--fg-faint)',
            fontFamily: 'IBM Plex Mono, monospace',
            letterSpacing: '-0.03em',
            transition: 'color .25s',
          }}>
            {initials}
          </span>
          {avatarReady && (
            <span style={{
              fontSize: 9, color: 'var(--fg-faint)', letterSpacing: '0.1em',
              textTransform: 'uppercase' as const, fontWeight: 600,
            }}>
              admin
            </span>
          )}
        </div>

        {/* Nombre + email */}
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <Field label="Nombre de usuario">
            <input style={s.input} value={username} autoFocus
              onChange={e => setUsername(e.target.value)} />
          </Field>
          <Field label="Email">
            <input style={s.input} type="email" value={email} placeholder="admin@empresa.com"
              onChange={e => setEmail(e.target.value)} />
          </Field>
        </div>
      </div>

      <Field label="Contraseña">
        <input style={s.input} type="password" value={password}
          placeholder="Mín. 12 caracteres, mayúscula, número, símbolo"
          onChange={e => setPassword(e.target.value)} />
        {password.length > 0 && <PasswordStrengthBar password={password} />}
        {password.length > 0 && (
          <span style={{ fontSize: 11, color: strength.ok ? 'var(--ok)' : 'var(--warn)' }}>
            {strength.ok ? '✓ Contraseña válida' : strength.msg}
          </span>
        )}
      </Field>
      <Field label="Confirmar contraseña">
        <input style={s.input} type="password" value={confirm} placeholder="Repite la contraseña"
          onChange={e => setConfirm(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && submit()} />
        {confirm.length > 0 && password !== confirm && (
          <span style={{ fontSize: 11, color: 'var(--err)' }}>Las contraseñas no coinciden</span>
        )}
      </Field>
      <WizActions>
        <button style={{ ...s.btnPrimary, opacity: canSubmit ? 1 : 0.5 }} onClick={submit} disabled={!canSubmit}>
          {busy ? <><span className="wiz-spinning">⟳</span> Creando…</> : 'Continuar →'}
        </button>
      </WizActions>
    </WizBody>
  )
}

// ── Paso 2: Servidor ───────────────────────────────────────────────────────────
function WizStep2({ onNext, onBack }: { onNext: () => void; onBack: () => void }) {
  const [port,     setPort]     = useState(7780)
  const [https,    setHttps]    = useState(false)
  const [busy,     setBusy]     = useState(false)
  const [error,    setError]    = useState<string | null>(null)

  const submit = async () => {
    setBusy(true); setError(null)
    try {
      await updateConfig({ port_http: port, enable_https: https } as Record<string, unknown>)
      onNext()
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Error guardando')
    } finally { setBusy(false) }
  }

  return (
    <WizBody title="Configurar servidor" desc="Configura el puerto y modo de conexión. Puedes cambiarlo después.">
      {error && <ErrBox msg={error} />}
      <Field label="Puerto HTTP">
        <input style={{ ...s.input, width: 140 }} type="number" value={port}
          onChange={e => setPort(Number(e.target.value))} />
      </Field>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '4px 0' }}>
        <div>
          <div style={{ fontSize: 13, fontWeight: 500 }}>Habilitar HTTPS</div>
          <div style={{ fontSize: 12, color: 'var(--fg-faint)', marginTop: 2 }}>Recomendado en producción</div>
        </div>
        <Toggle on={https} onToggle={() => setHttps(v => !v)} />
      </div>
      <WizActions>
        <button style={s.btnGhost} onClick={onBack}>← Atrás</button>
        <button style={{ ...s.btnPrimary, opacity: busy ? 0.5 : 1 }} onClick={submit} disabled={busy}>
          {busy ? 'Guardando…' : 'Continuar →'}
        </button>
      </WizActions>
    </WizBody>
  )
}

// ── Paso 3: Acceso remoto ──────────────────────────────────────────────────────
function WizStep3({ onNext, onBack }: { onNext: () => void; onBack: () => void }) {
  const [certPath,  setCertPath]  = useState('')
  const [keyPath,   setKeyPath]   = useState('')
  const [domain,    setDomain]    = useState('')
  const [corsOrig,  setCorsOrig]  = useState('')
  const [selfSigned, setSelfSigned] = useState(true)
  const [busy,      setBusy]      = useState(false)
  const [error,     setError]     = useState<string | null>(null)

  const submit = async () => {
    setBusy(true); setError(null)
    try {
      await updateConfig({
        ssl_cert:     certPath.trim() || undefined,
        ssl_key:      keyPath.trim()  || undefined,
        cors_origins: corsOrig.trim() || undefined,
      } as Record<string, unknown>)
      onNext()
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Error guardando')
    } finally { setBusy(false) }
  }

  return (
    <WizBody title="Acceso remoto" desc="Configura cómo se accederá al servidor desde la red. Puedes omitir si es solo local.">
      {error && <ErrBox msg={error} />}
      <Field label="Dominio o IP pública (opcional)">
        <input style={s.input} value={domain} placeholder="server.empresa.com o 192.168.1.50"
          onChange={e => setDomain(e.target.value)} />
      </Field>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '4px 0' }}>
        <div>
          <div style={{ fontSize: 13, fontWeight: 500 }}>Generar certificado self-signed</div>
          <div style={{ fontSize: 12, color: 'var(--fg-faint)', marginTop: 2 }}>Para desarrollo o uso interno</div>
        </div>
        <Toggle on={selfSigned} onToggle={() => setSelfSigned(v => !v)} />
      </div>
      {!selfSigned && (
        <>
          <Field label="Ruta del certificado SSL (.pem)">
            <input style={s.input} value={certPath} placeholder="/etc/tsuki/cert.pem"
              onChange={e => setCertPath(e.target.value)} />
          </Field>
          <Field label="Ruta de la clave privada (.pem)">
            <input style={s.input} value={keyPath} placeholder="/etc/tsuki/key.pem"
              onChange={e => setKeyPath(e.target.value)} />
          </Field>
        </>
      )}
      <Field label="Orígenes CORS permitidos (opcional)">
        <input style={s.input} value={corsOrig} placeholder="https://app.empresa.com (separar con coma)"
          onChange={e => setCorsOrig(e.target.value)} />
        <span style={{ fontSize: 11, color: 'var(--fg-faint)' }}>Deja vacío para solo localhost</span>
      </Field>
      <WizActions>
        <button style={s.btnGhost} onClick={onBack}>← Atrás</button>
        <div style={{ display: 'flex', gap: 8 }}>
          <button style={s.btnOutline} onClick={onNext}>Omitir</button>
          <button style={{ ...s.btnPrimary, opacity: busy ? 0.5 : 1 }} onClick={submit} disabled={busy}>
            {busy ? 'Guardando…' : 'Continuar →'}
          </button>
        </div>
      </WizActions>
    </WizBody>
  )
}

// ── Paso 4: Backend ────────────────────────────────────────────────────────────
type BackendType = 'docker' | 'firecracker' | 'wsl'

const BACKEND_OPTIONS: { id: BackendType; label: string; desc: string; icon: string; statusColor: string; statusLabel: string }[] = [
  {
    id: 'docker', label: 'Docker',
    desc: 'Workspaces como contenedores Docker. Recomendado en Windows/macOS.',
    icon: '🐳',
    statusColor: 'var(--ok, #22c55e)', statusLabel: 'Disponible',
  },
  {
    id: 'firecracker', label: 'Firecracker',
    desc: 'microVMs de alta velocidad (Linux). Máximo aislamiento.',
    icon: '🔥',
    statusColor: 'var(--err, #ef4444)', statusLabel: 'Requiere Linux',
  },
  {
    id: 'wsl', label: 'WSL2',
    desc: 'Windows Subsystem for Linux 2. Solo disponible en Windows.',
    icon: '🪟',
    statusColor: 'var(--warn, #f59e0b)', statusLabel: 'Requiere WSL2',
  },
]

function BackendCard({
  opt, selected, onSelect,
}: { opt: typeof BACKEND_OPTIONS[0]; selected: boolean; onSelect: () => void }) {
  const [hover, setHover] = useState(false)
  return (
    <div
      style={{
        display: 'flex', gap: 12, padding: '12px 14px', borderRadius: 8, cursor: 'pointer',
        border: `1px solid ${selected ? 'rgba(255,255,255,0.18)' : hover ? 'rgba(255,255,255,0.08)' : 'var(--border)'}`,
        background: selected ? 'rgba(255,255,255,0.05)' : hover ? 'rgba(255,255,255,0.02)' : 'transparent',
        transition: 'border-color .15s, background .15s',
      }}
      onClick={onSelect}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {/* Radio indicator */}
      <div style={{
        width: 16, height: 16, borderRadius: '50%', flexShrink: 0, marginTop: 1,
        border: `1.5px solid ${selected ? 'var(--fg)' : 'var(--border)'}`,
        background: selected ? 'var(--fg)' : 'transparent',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        transition: 'border-color .15s, background .15s',
      }}>
        {selected && <div style={{ width: 5, height: 5, borderRadius: '50%', background: 'var(--surface)' }} />}
      </div>

      {/* Icon */}
      <span style={{ fontSize: 20, flexShrink: 0, lineHeight: 1.2 }}>{opt.icon}</span>

      {/* Text */}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 3 }}>
          <span style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--fg)' }}>{opt.label}</span>
          {/* Status dot */}
          <span style={{
            display: 'inline-flex', alignItems: 'center', gap: 4,
            fontSize: 10.5, color: opt.statusColor,
            background: `color-mix(in srgb, ${opt.statusColor} 12%, transparent)`,
            border: `1px solid color-mix(in srgb, ${opt.statusColor} 25%, transparent)`,
            borderRadius: 4, padding: '1px 6px',
          }}>
            <span style={{ width: 5, height: 5, borderRadius: '50%', background: opt.statusColor, flexShrink: 0 }} />
            {opt.statusLabel}
          </span>
        </div>
        <div style={{ fontSize: 12, color: 'var(--fg-faint)', lineHeight: 1.4 }}>{opt.desc}</div>
      </div>
    </div>
  )
}

function WizStep4({ onNext, onBack }: { onNext: () => void; onBack: () => void }) {
  const [backend,     setBackend]     = useState<BackendType>('docker')
  const [redisUrl,    setRedisUrl]    = useState('redis://localhost:6379')
  const [redisPwd,    setRedisPwd]    = useState('')
  const [fcBin,       setFcBin]       = useState('/usr/bin/firecracker')
  const [workDir,     setWorkDir]     = useState('/var/tsuki/workspaces/')
  const [suspTimeout, setSuspTimeout] = useState(300)
  const [busy,        setBusy]        = useState(false)
  const [error,       setError]       = useState<string | null>(null)

  const submit = async () => {
    setBusy(true); setError(null)
    try {
      await updateConfig({
        vm_backend:          backend,
        redis_url:           redisUrl.trim(),
        redis_password:      redisPwd.trim() || undefined,
        firecracker_bin:     fcBin.trim(),
        workspace_base_dir:  workDir.trim(),
        suspension_timeout:  suspTimeout,
      } as Record<string, unknown>)
      onNext()
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Error guardando')
    } finally { setBusy(false) }
  }

  return (
    <WizBody title="Elegir backend" desc="Selecciona cómo se ejecutarán los workspaces. Puedes cambiarlo después.">
      {error && <ErrBox msg={error} />}

      {/* Backend selection */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
        {BACKEND_OPTIONS.map(opt => (
          <BackendCard key={opt.id} opt={opt} selected={backend === opt.id} onSelect={() => setBackend(opt.id)} />
        ))}
      </div>

      {/* Ruta binario — solo Firecracker */}
      {backend === 'firecracker' && (
        <Field label="Ruta del binario Firecracker">
          <input style={s.input} value={fcBin} placeholder="/usr/bin/firecracker"
            onChange={e => setFcBin(e.target.value)} />
        </Field>
      )}

      {/* Directorio workspaces */}
      <Field label="Directorio de workspaces">
        <input style={s.input} value={workDir} placeholder="/var/tsuki/workspaces/"
          onChange={e => setWorkDir(e.target.value)} />
      </Field>

      {/* Redis — desplegable */}
      <details style={{ fontSize: 12, color: 'var(--fg-faint)' }}>
        <summary style={{ cursor: 'pointer', userSelect: 'none', padding: '4px 0', color: 'var(--fg-muted)', fontWeight: 500 }}>
          Configuración avanzada de Redis
        </summary>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
          <Field label="Redis URL">
            <input style={s.input} value={redisUrl} placeholder="redis://localhost:6379"
              onChange={e => setRedisUrl(e.target.value)} />
          </Field>
          <Field label="Redis password (si aplica)">
            <input style={s.input} type="password" value={redisPwd} placeholder="Vacío si sin auth"
              onChange={e => setRedisPwd(e.target.value)} />
          </Field>
          <Field label={`Timeout suspensión — ${suspTimeout}s`}>
            <input type="range" min={60} max={3600} step={60} value={suspTimeout}
              onChange={e => setSuspTimeout(Number(e.target.value))}
              style={{ width: '100%', accentColor: 'var(--fg)' }} />
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--fg-faint)', marginTop: 2 }}>
              <span>1 min</span><span>60 min</span>
            </div>
          </Field>
        </div>
      </details>

      <WizActions>
        <button style={s.btnGhost} onClick={onBack}>← Atrás</button>
        <button style={{ ...s.btnPrimary, opacity: busy ? 0.5 : 1 }} onClick={submit} disabled={busy}>
          {busy ? 'Guardando…' : 'Continuar →'}
        </button>
      </WizActions>
    </WizBody>
  )
}

// ── Paso 5: Recursos ───────────────────────────────────────────────────────────
function WizStep5Resources({ onNext, onSkip, onBack }: { onNext: () => void; onSkip: () => void; onBack: () => void }) {
  const [maxRunning,  setMaxRunning]  = useState(0)        // 0 = sin límite
  const [defMemMb,    setDefMemMb]    = useState(512)
  const [defVcpus,    setDefVcpus]    = useState(2)
  const [defDiskGb,   setDefDiskGb]   = useState(5)
  const [busy,        setBusy]        = useState(false)
  const [error,       setError]       = useState<string | null>(null)

  const submit = async () => {
    setBusy(true); setError(null)
    try {
      await updateConfig({
        default_workspace_memory_mb: defMemMb,
        default_workspace_vcpus:     defVcpus,
        default_workspace_disk_gb:   defDiskGb,
        max_running_workspaces:      maxRunning,
      } as Record<string, unknown>)
      onNext()
    } catch {
      // Ignore config errors for optional fields — just advance
      onNext()
    } finally { setBusy(false) }
  }

  return (
    <WizBody
      title="Límites de recursos"
      desc="Define cuántos recursos puede usar cada workspace y cuántos pueden ejecutarse a la vez. Puedes cambiarlo después."
    >
      {error && <ErrBox msg={error} />}

      {/* Default RAM */}
      <Field label={`RAM por defecto — ${defMemMb >= 1024 ? (defMemMb / 1024).toFixed(1) + ' GB' : defMemMb + ' MB'}`}>
        <input type="range" min={128} max={4096} step={128} value={defMemMb}
          onChange={e => setDefMemMb(Number(e.target.value))}
          style={{ width: '100%', accentColor: 'var(--fg)' }} />
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--fg-faint)', marginTop: 2 }}>
          <span>128 MB</span><span>4 GB</span>
        </div>
      </Field>

      {/* Default vCPUs */}
      <Field label="vCPUs por defecto">
        <div style={{ display: 'flex', border: '1px solid var(--border)', borderRadius: 6, overflow: 'hidden' }}>
          {[1, 2, 4, 8].map(n => (
            <button key={n}
              style={{
                flex: 1, background: defVcpus === n ? 'var(--surface-3)' : 'transparent',
                border: 'none', borderRight: '1px solid var(--border)',
                padding: '7px 0', cursor: 'pointer', fontSize: 13,
                color: defVcpus === n ? 'var(--fg)' : 'var(--fg-muted)',
                transition: 'background .12s, color .12s', fontFamily: 'inherit',
              }}
              onClick={() => setDefVcpus(n)}>
              {n}
            </button>
          ))}
        </div>
      </Field>

      {/* Default disk */}
      <Field label={`Disco por defecto — ${defDiskGb} GB`}>
        <input type="range" min={1} max={50} step={1} value={defDiskGb}
          onChange={e => setDefDiskGb(Number(e.target.value))}
          style={{ width: '100%', accentColor: 'var(--fg)' }} />
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--fg-faint)', marginTop: 2 }}>
          <span>1 GB</span><span>50 GB</span>
        </div>
      </Field>

      {/* Max concurrent */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 16, padding: '4px 0' }}>
        <div>
          <div style={{ fontSize: 13, fontWeight: 500 }}>Workspaces simultáneos máximos</div>
          <div style={{ fontSize: 12, color: 'var(--fg-faint)', marginTop: 2 }}>
            {maxRunning === 0 ? 'Sin límite — todos pueden ejecutarse a la vez.' : `Máximo ${maxRunning} workspace${maxRunning !== 1 ? 's' : ''} activo${maxRunning !== 1 ? 's' : ''} simultáneamente.`}
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          <button style={{ ...s.btnOutline, padding: '5px 9px', fontSize: 12 }}
            onClick={() => setMaxRunning(v => Math.max(0, v - 1))}>−</button>
          <span style={{ fontSize: 14, fontWeight: 600, fontFamily: 'IBM Plex Mono, monospace', minWidth: 24, textAlign: 'center' as const }}>
            {maxRunning === 0 ? '∞' : maxRunning}
          </span>
          <button style={{ ...s.btnOutline, padding: '5px 9px', fontSize: 12 }}
            onClick={() => setMaxRunning(v => v + 1)}>＋</button>
        </div>
      </div>

      <WizActions>
        <button style={s.btnGhost} onClick={onBack}>← Atrás</button>
        <div style={{ display: 'flex', gap: 8 }}>
          <button style={s.btnOutline} onClick={onSkip}>Usar valores por defecto</button>
          <button style={{ ...s.btnPrimary, opacity: busy ? 0.5 : 1 }} onClick={submit} disabled={busy}>
            {busy ? 'Guardando…' : 'Continuar →'}
          </button>
        </div>
      </WizActions>
    </WizBody>
  )
}

// ── Paso 6: Licencia ───────────────────────────────────────────────────────────
function WizStep5({ onNext, onSkip, onBack }: { onNext: () => void; onSkip: () => void; onBack: () => void }) {
  const [key,  setKey]  = useState('')
  const [busy, setBusy] = useState(false)
  const [msg,  setMsg]  = useState<{ text: string; ok: boolean } | null>(null)

  const activate = async () => {
    if (!key.trim()) return
    setBusy(true); setMsg(null)
    try {
      await activateLicenseOnline(key.trim())
      setMsg({ text: '✓ Licencia activada correctamente.', ok: true })
      setTimeout(onNext, 1400)
    } catch (e: unknown) {
      setMsg({ text: e instanceof Error ? e.message : 'Error activando licencia', ok: false })
    } finally { setBusy(false) }
  }

  return (
    <WizBody title="Activar licencia" desc="Sin licencia, el servidor funciona en modo trial (1 workspace, 2 simultáneos, sin E2E).">
      {msg && (
        <div style={{ padding: '9px 13px', borderRadius: 6, fontSize: 13, border: '1px solid',
          color: msg.ok ? 'var(--ok)' : 'var(--err)',
          background: msg.ok ? 'color-mix(in srgb,var(--ok) 10%,transparent)' : 'color-mix(in srgb,var(--err) 10%,transparent)',
          borderColor: msg.ok ? 'color-mix(in srgb,var(--ok) 25%,transparent)' : 'color-mix(in srgb,var(--err) 25%,transparent)',
        }}>
          {msg.text}
        </div>
      )}
      <div style={{ padding: '10px 14px', background: 'color-mix(in srgb,var(--warn) 8%,var(--surface-2))', border: '1px solid color-mix(in srgb,var(--warn) 20%,transparent)', borderRadius: 8, fontSize: 12, color: 'var(--fg-muted)' }}>
        <strong style={{ color: 'var(--warn)' }}>Trial:</strong> 1 workspace · 2 simultáneos · sin cifrado E2E
      </div>
      <Field label="Clave de licencia">
        <input style={{ ...s.input, fontFamily: 'IBM Plex Mono, monospace', letterSpacing: '0.04em' }}
          value={key} autoFocus placeholder="TSUKI-XXXX-XXXX-XXXX-XXXX"
          onChange={e => setKey(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && activate()} />
      </Field>
      <WizActions>
        <button style={s.btnGhost} onClick={onBack}>← Atrás</button>
        <div style={{ display: 'flex', gap: 8 }}>
          <button style={s.btnOutline} onClick={onSkip}>Usar trial</button>
          <button style={{ ...s.btnPrimary, opacity: busy || !key.trim() ? 0.5 : 1 }}
            onClick={activate} disabled={busy || !key.trim()}>
            {busy ? 'Activando…' : 'Activar'}
          </button>
        </div>
      </WizActions>
    </WizBody>
  )
}

// ── Paso 6: Invitar usuarios ───────────────────────────────────────────────────
interface NewUser { username: string; email: string; password: string; role: 'admin' | 'member' }

function WizStep6({ onNext, onSkip, onBack }: { onNext: () => void; onSkip: () => void; onBack: () => void }) {
  const [users,   setUsers]   = useState<NewUser[]>([])
  const [form,    setForm]    = useState<NewUser>({ username: '', email: '', password: '', role: 'member' })
  const [busy,    setBusy]    = useState(false)
  const [error,   setError]   = useState<string | null>(null)

  const addUser = () => {
    if (!form.username.trim() || !form.email.trim() || !form.password) return
    setUsers(prev => [...prev, { ...form }])
    setForm({ username: '', email: '', password: '', role: 'member' })
  }

  const removeUser = (i: number) => setUsers(prev => prev.filter((_, idx) => idx !== i))

  const submit = async () => {
    if (users.length === 0) { onNext(); return }
    setBusy(true); setError(null)
    try {
      await Promise.all(users.map(u => createUser({ username: u.username, password: u.password, email: u.email, role: u.role })))
      onNext()
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Error creando usuarios')
    } finally { setBusy(false) }
  }

  return (
    <WizBody title="Añadir usuarios" desc="Opcional. Puedes añadir más usuarios después desde el panel de administración.">
      {error && <ErrBox msg={error} />}

      {/* Form añadir */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
        <input style={s.input} value={form.username} placeholder="Username"
          onChange={e => setForm(f => ({ ...f, username: e.target.value }))} />
        <input style={s.input} type="email" value={form.email} placeholder="Email"
          onChange={e => setForm(f => ({ ...f, email: e.target.value }))} />
        <input style={s.input} type="password" value={form.password} placeholder="Contraseña"
          onChange={e => setForm(f => ({ ...f, password: e.target.value }))} />
        <select style={s.input} value={form.role} onChange={e => setForm(f => ({ ...f, role: e.target.value as 'admin' | 'member' }))}>
          <option value="member">member</option>
          <option value="admin">admin</option>
        </select>
      </div>
      <button style={{ ...s.btnOutline, marginTop: 0 }}
        onClick={addUser} disabled={!form.username.trim() || !form.email.trim() || !form.password}>
        + Añadir a la lista
      </button>

      {/* User list */}
      {users.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {users.map((u, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '7px 10px', background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 6 }}>
              <div style={{ width: 24, height: 24, borderRadius: 5, background: 'var(--surface-3)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 700, color: 'var(--fg-muted)' }}>
                {u.username[0].toUpperCase()}
              </div>
              <span style={{ flex: 1, fontSize: 12.5 }}>{u.username}</span>
              <span style={{ fontSize: 11, color: 'var(--fg-faint)', fontFamily: 'IBM Plex Mono, monospace' }}>{u.role}</span>
              <button style={{ background: 'transparent', border: 'none', color: 'var(--fg-faint)', cursor: 'pointer', padding: '0 4px', fontSize: 14 }} onClick={() => removeUser(i)}>✕</button>
            </div>
          ))}
        </div>
      )}

      <WizActions>
        <button style={s.btnGhost} onClick={onBack}>← Atrás</button>
        <div style={{ display: 'flex', gap: 8 }}>
          <button style={s.btnOutline} onClick={onSkip}>Omitir</button>
          <button style={{ ...s.btnPrimary, opacity: busy ? 0.5 : 1 }} onClick={submit} disabled={busy}>
            {busy ? 'Creando…' : users.length > 0 ? `Crear ${users.length} usuario${users.length !== 1 ? 's' : ''}` : 'Continuar →'}
          </button>
        </div>
      </WizActions>
    </WizBody>
  )
}

// ── Paso 7: Primer workspace ───────────────────────────────────────────────────
function WizStep7({ onFinish, onBack }: { onFinish: () => void; onBack: () => void }) {
  const [name,  setName]  = useState('')
  const [busy,  setBusy]  = useState(false)
  const [error, setError] = useState<string | null>(null)

  const create = async () => {
    if (!name.trim()) { onFinish(); return }
    setBusy(true); setError(null)
    try {
      await createWorkspace({ name: name.trim() })
      onFinish()
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Error creando workspace')
    } finally { setBusy(false) }
  }

  return (
    <WizBody title="Crear primer workspace" desc="Opcional. El wizard ya está completo; esto es solo un atajo para empezar rápido.">
      {error && <ErrBox msg={error} />}
      <div style={{ padding: '12px 14px', background: 'color-mix(in srgb,var(--ok) 6%,var(--surface-2))', border: '1px solid color-mix(in srgb,var(--ok) 20%,transparent)', borderRadius: 8 }}>
        <div style={{ fontSize: 12, color: 'var(--ok)', fontWeight: 600, marginBottom: 4 }}>✓ Configuración completada</div>
        <div style={{ fontSize: 12, color: 'var(--fg-muted)' }}>El servidor está listo. Puedes crear tu primer workspace aquí o hacerlo después.</div>
      </div>
      <Field label="Nombre del workspace (opcional)">
        <input style={s.input} value={name} autoFocus placeholder="firmware-equipo-a"
          onChange={e => setName(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && create()} />
      </Field>
      <WizActions>
        <button style={s.btnGhost} onClick={onBack}>← Atrás</button>
        <div style={{ display: 'flex', gap: 8 }}>
          <button style={s.btnOutline} onClick={onFinish}>Omitir</button>
          <button style={{ ...s.btnPrimary, opacity: busy ? 0.5 : 1 }} onClick={create} disabled={busy}>
            {busy ? 'Creando…' : name.trim() ? 'Crear y entrar' : 'Entrar al panel'}
          </button>
        </div>
      </WizActions>
    </WizBody>
  )
}

// ── Primitivos ─────────────────────────────────────────────────────────────────

function Logo({ showIllustration }: { showIllustration?: boolean } = {}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, marginBottom: showIllustration ? 4 : 0 }}>
      {showIllustration && (
        <div style={{
          width: 64, height: 64, borderRadius: 16,
          background: 'linear-gradient(135deg, rgba(34,197,94,0.10) 0%, rgba(99,102,241,0.08) 100%)',
          border: '1px solid rgba(255,255,255,0.07)',
          boxShadow: '0 8px 32px rgba(0,0,0,0.4), inset 0 1px 0 rgba(255,255,255,0.05)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}>
          {/* Server / workstation SVG illustration */}
          <svg width="34" height="34" viewBox="0 0 34 34" fill="none" stroke="rgba(255,255,255,0.6)" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            {/* Server rack */}
            <rect x="4" y="5" width="26" height="7" rx="1.5"/>
            <rect x="4" y="14" width="26" height="7" rx="1.5"/>
            <rect x="4" y="23" width="26" height="6" rx="1.5"/>
            {/* Indicator dots */}
            <circle cx="27" cy="8.5" r="1.5" fill="rgba(34,197,94,0.8)" stroke="none"/>
            <circle cx="23" cy="8.5" r="1.5" fill="rgba(34,197,94,0.4)" stroke="none"/>
            <circle cx="27" cy="17.5" r="1.5" fill="rgba(34,197,94,0.8)" stroke="none"/>
            <circle cx="23" cy="17.5" r="1.5" fill="rgba(245,158,11,0.5)" stroke="none"/>
            <circle cx="27" cy="26" r="1.5" fill="rgba(72,72,72,0.8)" stroke="none"/>
            {/* Drive bays */}
            <rect x="7" y="7" width="11" height="3" rx="0.8" opacity="0.4"/>
            <rect x="7" y="16" width="11" height="3" rx="0.8" opacity="0.4"/>
          </svg>
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
        <span style={{ fontSize: showIllustration ? 22 : 26, fontWeight: 900, color: 'var(--fg)', lineHeight: 1 }}>·</span>
        <span style={{ fontSize: showIllustration ? 20 : 18, fontWeight: 700, color: 'var(--fg)', letterSpacing: '-0.02em' }}>tsuki</span>
        <span style={{ fontSize: 11.5, color: 'var(--fg-muted)', letterSpacing: '0.06em', textTransform: 'uppercase' as const, fontWeight: 500 }}>
          Workstation
        </span>
      </div>
    </div>
  )
}

function WizBody({ title, desc, children }: { title: string; desc: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div>
        <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600, letterSpacing: '-0.01em' }}>{title}</h3>
        <p style={{ margin: '5px 0 0', fontSize: 13, color: 'var(--fg-muted)', lineHeight: 1.55 }}>{desc}</p>
      </div>
      {children}
    </div>
  )
}

function WizActions({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 6 }}>
      {children}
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
    <div style={{ background: 'color-mix(in srgb,var(--err) 10%,transparent)', border: '1px solid color-mix(in srgb,var(--err) 25%,transparent)', borderRadius: 6, padding: '9px 13px', fontSize: 13, color: 'var(--err)' }}>
      {msg}
    </div>
  )
}

function Toggle({ on, onToggle }: { on: boolean; onToggle: () => void }) {
  return (
    <button role="switch" aria-checked={on} onClick={onToggle}
      style={{ width: 34, height: 19, borderRadius: 100, border: 'none', cursor: 'pointer', padding: 0,
               flexShrink: 0, background: on ? 'var(--fg)' : 'var(--surface-4)', position: 'relative', transition: 'background .18s' }}>
      <span style={{ position: 'absolute', top: 2.5, left: on ? 17 : 2.5, width: 14, height: 14,
                     borderRadius: '50%', background: on ? 'var(--surface)' : 'var(--fg-faint)', transition: 'left .18s' }} />
    </button>
  )
}

function PasswordStrengthBar({ password }: { password: string }) {
  const checks = [
    password.length >= 12,
    /[A-Z]/.test(password),
    /[0-9]/.test(password),
    /[^A-Za-z0-9]/.test(password),
  ]
  const score = checks.filter(Boolean).length
  const colors = ['var(--err)', 'var(--err)', 'var(--warn)', 'var(--warn)', 'var(--ok)']
  const labels = ['', 'Débil', 'Débil', 'Regular', 'Fuerte']
  return (
    <div>
      <div style={{ display: 'flex', gap: 3, marginBottom: 4 }}>
        {[1,2,3,4].map(i => (
          <div key={i} style={{ flex: 1, height: 3, borderRadius: 1.5, background: i <= score ? colors[score] : 'var(--surface-3)', transition: 'background .2s' }} />
        ))}
      </div>
      {score > 0 && <span style={{ fontSize: 11, color: colors[score] }}>{labels[score]}</span>}
    </div>
  )
}

// ── Styles ─────────────────────────────────────────────────────────────────────

const s: Record<string, React.CSSProperties> = {
  root: {
    height: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center',
    background: 'var(--surface)', fontFamily: 'IBM Plex Sans, system-ui, sans-serif',
    flexDirection: 'column', gap: 16, position: 'relative', overflow: 'hidden',
  },
  bgOrb1: {
    position: 'absolute',
    width: 700, height: 700, borderRadius: '50%',
    background: 'radial-gradient(circle at center, rgba(34,197,94,0.045) 0%, transparent 65%)',
    top: '30%', left: '60%',
    transform: 'translate(-50%, -50%)',
    pointerEvents: 'none' as const,
    zIndex: 0,
  },
  bgOrb2: {
    position: 'absolute',
    width: 500, height: 500, borderRadius: '50%',
    background: 'radial-gradient(circle at center, rgba(99,102,241,0.05) 0%, transparent 65%)',
    top: '70%', left: '30%',
    transform: 'translate(-50%, -50%)',
    pointerEvents: 'none' as const,
    zIndex: 0,
  },
  bgOrb3: {
    position: 'absolute',
    width: 400, height: 400, borderRadius: '50%',
    background: 'radial-gradient(circle at center, rgba(245,158,11,0.03) 0%, transparent 65%)',
    top: '15%', left: '20%',
    transform: 'translate(-50%, -50%)',
    pointerEvents: 'none' as const,
    zIndex: 0,
  },
  bgGrid: {
    position: 'absolute', inset: 0,
    backgroundImage: 'radial-gradient(circle, rgba(255,255,255,0.04) 1px, transparent 1px)',
    backgroundSize: '28px 28px',
    pointerEvents: 'none' as const,
    zIndex: 0,
    maskImage: 'radial-gradient(ellipse 80% 80% at 50% 50%, black 0%, transparent 100%)',
  },
  card: {
    width: 420, display: 'flex', flexDirection: 'column', gap: 16,
    padding: '32px 32px',
    background: 'var(--surface-1)', border: '1px solid var(--border)',
    borderRadius: 14,
    boxShadow: '0 0 0 1px rgba(255,255,255,0.03), 0 28px 70px rgba(0,0,0,.75), 0 0 0 1px rgba(255,255,255,.02) inset',
    position: 'relative' as const, zIndex: 1,
  },
  cardTitle:  { margin: 0, fontSize: 17, fontWeight: 600 },
  cardDesc:   { margin: 0, fontSize: 13, color: 'var(--fg-muted)', lineHeight: 1.5 },

  // Progress
  progress:     { display: 'flex', alignItems: 'center' },
  progressDot:  {
    width: 26, height: 26, borderRadius: '50%',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    fontSize: 11, fontWeight: 700, flexShrink: 0, userSelect: 'none',
  },
  stepLabel:    { margin: 0, fontSize: 11, color: 'var(--fg-faint)', textTransform: 'uppercase' as const, letterSpacing: '0.06em' },

  // Inputs
  input: {
    background: 'var(--surface)', border: '1px solid var(--border)',
    borderRadius: 7, padding: '9px 12px', color: 'var(--fg)', fontSize: 13,
    outline: 'none', fontFamily: 'inherit', width: '100%',
    boxSizing: 'border-box' as const, transition: 'border-color .15s',
  },

  // Buttons
  btnPrimary: {
    background: 'var(--fg)', color: 'var(--accent-inv)', border: 'none',
    borderRadius: 7, padding: '10px 22px', cursor: 'pointer',
    fontWeight: 600, fontSize: 13, transition: 'opacity .15s',
    fontFamily: 'inherit', display: 'inline-flex', alignItems: 'center', gap: 7,
  },
  btnOutline: {
    background: 'transparent', color: 'var(--fg-muted)',
    border: '1px solid var(--border)', borderRadius: 7,
    padding: '9px 16px', cursor: 'pointer', fontSize: 13, fontFamily: 'inherit',
  },
  btnGhost: {
    background: 'transparent', color: 'var(--fg-muted)', border: 'none',
    cursor: 'pointer', fontSize: 13, padding: 0, fontFamily: 'inherit',
  },
}

const sLog: React.CSSProperties = {
  margin: 0, padding: '10px 12px',
  background: 'var(--surface)', border: '1px solid var(--border)',
  borderRadius: 6, fontFamily: 'IBM Plex Mono, monospace',
  fontSize: 10.5, lineHeight: 1.6, color: 'var(--fg-muted)',
  whiteSpace: 'pre-wrap', wordBreak: 'break-all',
  maxHeight: 180, overflowY: 'auto', overflowX: 'hidden',
}