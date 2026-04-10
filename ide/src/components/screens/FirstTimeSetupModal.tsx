'use client'
/**
 * FirstTimeSetupModal.tsx — mini-setup para el primer login en este workspace.
 *
 * Permite al usuario escoger:
 *   1. Tema del IDE (cards visuales con preview de colores)
 *   2. Color de cursor para el modo colaborativo
 *
 * Al confirmar, guarda en /internal/prefs/user-preset y aplica el tema.
 */

import { useState } from 'react'
import { applyTheme } from '@/lib/themes'
import { getSessionToken, idePath } from '@/lib/web-adapter'

// ── Temas ofrecidos en el setup (subconjunto de IDE_THEMES) ───────────────────

interface ThemeOption {
  id:      string
  name:    string
  bg:      string
  border:  string
  fg:      string
  accent:  string
}

const SETUP_THEMES: ThemeOption[] = [
  { id: 'dark',            name: 'Dark',        bg: '#111113', border: '#27272a', fg: '#e4e4e7', accent: '#6ba4e0' },
  { id: 'light',           name: 'Light',       bg: '#f8f8f9', border: '#e4e4e7', fg: '#18181b', accent: '#2563eb' },
  { id: 'midnight',        name: 'Midnight',    bg: '#0c0c1a', border: '#1e1e3a', fg: '#cdd6f4', accent: '#89b4fa' },
  { id: 'catppuccin-mocha',name: 'Catppuccin',  bg: '#1e1e2e', border: '#313244', fg: '#cdd6f4', accent: '#cba6f7' },
  { id: 'tokyo-night',     name: 'Tokyo Night', bg: '#1a1b26', border: '#2a2b3d', fg: '#c0caf5', accent: '#7aa2f7' },
  { id: 'rose-pine',       name: 'Rosé Pine',   bg: '#191724', border: '#26233a', fg: '#e0def4', accent: '#c4a7e7' },
  { id: 'gruvbox',         name: 'Gruvbox',     bg: '#1d2021', border: '#3c3836', fg: '#ebdbb2', accent: '#d79921' },
  { id: 'warm-dark',       name: 'Warm',        bg: '#1a1714', border: '#312d2a', fg: '#e8d5b7', accent: '#d4956a' },
]

// ── Paleta de colores para cursor colaborativo ─────────────────────────────────

const CURSOR_COLORS = [
  '#00b87a', // verde tsuki
  '#60a5fa', // azul
  '#a78bfa', // violeta
  '#fb923c', // naranja
  '#f472b6', // rosa
  '#34d399', // esmeralda
  '#facc15', // amarillo
  '#f87171', // rojo suave
  '#38bdf8', // celeste
  '#e879f9', // magenta
  '#4ade80', // verde lima
  '#c084fc', // púrpura
]

interface FirstTimeSetupModalProps {
  username:  string
  onDone:    () => void
}

export default function FirstTimeSetupModal({ username, onDone }: FirstTimeSetupModalProps) {
  const [step,        setStep]        = useState<'theme' | 'color'>('theme')
  const [ideTheme,    setIdeTheme]    = useState('dark')
  const [cursorColor, setCursorColor] = useState('#00b87a')
  const [saving,      setSaving]      = useState(false)

  function pickTheme(id: string) {
    setIdeTheme(id)
    // Preview inmediato
    applyTheme(id, 'material')
  }

  async function finish() {
    setSaving(true)
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      const tok = getSessionToken()
      if (tok) headers['Authorization'] = `Bearer ${tok}`

      const preset = {
        ideTheme,
        syntaxTheme: 'material',
        cursorColor,
        showPresence: true,
        fontSize: 13,
        language: 'es',
        sidebarWidth: 224,
        compactMode: false,
        fontRendering: 'auto',
        iconPack: 'minimal',
      }

      await fetch(idePath('/internal/prefs/user-preset'), {
        method:  'PUT',
        headers,
        body:    JSON.stringify({ value: preset }),
      })
    } catch {
      /* non-critical — el IDE puede funcionar sin esto */
    } finally {
      setSaving(false)
      onDone()
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ background: 'rgba(0,0,0,0.7)', backdropFilter: 'blur(4px)' }}
    >
      <div
        className="flex flex-col w-full max-w-lg rounded-2xl overflow-hidden select-none"
        style={{
          background: 'var(--surface-1, #111113)',
          border:     '1px solid var(--border, #27272a)',
          boxShadow:  '0 32px 80px rgba(0,0,0,0.5)',
          maxHeight:  '90vh',
        }}
      >
        {/* Header */}
        <div className="px-7 pt-7 pb-5" style={{ borderBottom: '1px solid var(--border, #27272a)' }}>
          <div className="flex items-center gap-2 mb-1">
            <span className="text-lg" style={{ fontSize: 20 }}>👋</span>
            <h2 className="text-base font-semibold" style={{ color: 'var(--fg, #e4e4e7)' }}>
              Bienvenido, {username}
            </h2>
          </div>
          <p className="text-xs" style={{ color: 'var(--fg-muted, #a1a1aa)' }}>
            Configura tu entorno en dos pasos rápidos.
          </p>
        </div>

        {/* Steps indicator */}
        <div className="flex items-center gap-2 px-7 pt-4">
          <StepDot n={1} label="Tema" active={step === 'theme'} done={step === 'color'} />
          <div className="flex-1 h-px" style={{ background: 'var(--border, #27272a)' }} />
          <StepDot n={2} label="Color" active={step === 'color'} done={false} />
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto px-7 py-5">
          {step === 'theme' && (
            <div>
              <p className="text-xs font-medium mb-4" style={{ color: 'var(--fg-muted, #a1a1aa)' }}>
                Elige el tema del IDE
              </p>
              <div className="grid grid-cols-4 gap-2.5">
                {SETUP_THEMES.map(t => (
                  <button
                    key={t.id}
                    onClick={() => pickTheme(t.id)}
                    className="flex flex-col rounded-lg overflow-hidden cursor-pointer border-0 transition-all"
                    style={{
                      outline:    ideTheme === t.id ? `2px solid ${t.accent}` : '2px solid transparent',
                      outlineOffset: '2px',
                      transform:  ideTheme === t.id ? 'scale(1.03)' : 'scale(1)',
                    }}
                  >
                    {/* Theme preview */}
                    <div
                      className="h-12 w-full flex flex-col gap-1 p-1.5"
                      style={{ background: t.bg, border: `1px solid ${t.border}`, borderBottom: 'none' }}
                    >
                      {/* Fake topbar */}
                      <div className="flex gap-1 items-center">
                        <div className="w-2 h-1 rounded-sm" style={{ background: t.accent, opacity: 0.9 }} />
                        <div className="flex-1 h-1 rounded-sm" style={{ background: t.fg, opacity: 0.15 }} />
                      </div>
                      {/* Fake code lines */}
                      <div className="flex gap-1">
                        <div className="w-3 h-0.5 rounded-sm" style={{ background: t.accent, opacity: 0.7 }} />
                        <div className="flex-1 h-0.5 rounded-sm" style={{ background: t.fg, opacity: 0.2 }} />
                      </div>
                      <div className="flex gap-1">
                        <div className="w-5 h-0.5 rounded-sm" style={{ background: t.fg, opacity: 0.25 }} />
                      </div>
                    </div>
                    {/* Name */}
                    <div
                      className="text-center py-1.5"
                      style={{
                        fontSize:   10,
                        fontWeight: ideTheme === t.id ? 600 : 400,
                        color:      ideTheme === t.id ? 'var(--fg, #e4e4e7)' : 'var(--fg-muted, #a1a1aa)',
                        background: 'var(--surface-2, #161618)',
                        border:     `1px solid ${t.border}`,
                        borderTop:  'none',
                      }}
                    >
                      {t.name}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {step === 'color' && (
            <div>
              <p className="text-xs font-medium mb-1" style={{ color: 'var(--fg-muted, #a1a1aa)' }}>
                Color de tu cursor en modo colaborativo
              </p>
              <p className="text-[11px] mb-4" style={{ color: 'var(--fg-faint, #52525b)' }}>
                Los demás usuarios te verán con este color cuando editéis juntos.
              </p>

              <div className="flex flex-wrap gap-2.5 mb-6">
                {CURSOR_COLORS.map(c => (
                  <button
                    key={c}
                    onClick={() => setCursorColor(c)}
                    className="w-8 h-8 rounded-full cursor-pointer border-0 transition-transform hover:scale-110"
                    style={{
                      background:    c,
                      outline:       cursorColor === c ? `3px solid ${c}` : '3px solid transparent',
                      outlineOffset: '2px',
                      transform:     cursorColor === c ? 'scale(1.15)' : 'scale(1)',
                    }}
                  />
                ))}
              </div>

              {/* Preview */}
              <div
                className="flex items-center gap-2 px-3 py-2 rounded-lg"
                style={{ background: 'var(--surface-2, #161618)', border: '1px solid var(--border, #27272a)' }}
              >
                <div className="w-2 h-4 rounded-sm" style={{ background: cursorColor }} />
                <div className="flex flex-col gap-0.5">
                  <div className="flex items-center gap-1.5">
                    <span
                      className="text-[10px] px-1.5 py-0.5 rounded font-medium"
                      style={{ background: cursorColor, color: '#fff', fontSize: 9 }}
                    >
                      {username}
                    </span>
                  </div>
                  <div className="h-1 w-20 rounded" style={{ background: 'var(--fg-faint, #52525b)' }} />
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className="flex items-center justify-between px-7 py-4"
          style={{ borderTop: '1px solid var(--border, #27272a)' }}
        >
          {step === 'color' ? (
            <button
              onClick={() => setStep('theme')}
              className="text-xs cursor-pointer border-0 bg-transparent transition-opacity hover:opacity-70"
              style={{ color: 'var(--fg-muted, #a1a1aa)' }}
            >
              ← Atrás
            </button>
          ) : (
            <span />
          )}

          {step === 'theme' ? (
            <button
              onClick={() => setStep('color')}
              className="h-8 px-5 rounded-lg text-[12px] font-semibold cursor-pointer border-0 transition-opacity hover:opacity-90"
              style={{ background: '#00b87a', color: '#001a10' }}
            >
              Siguiente →
            </button>
          ) : (
            <button
              onClick={finish}
              disabled={saving}
              className="h-8 px-5 rounded-lg text-[12px] font-semibold cursor-pointer border-0 transition-opacity hover:opacity-90 disabled:opacity-50"
              style={{ background: '#00b87a', color: '#001a10' }}
            >
              {saving ? 'Guardando…' : 'Empezar a programar →'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

// ── Step dot ──────────────────────────────────────────────────────────────────

function StepDot({ n, label, active, done }: { n: number; label: string; active: boolean; done: boolean }) {
  return (
    <div className="flex items-center gap-1.5 flex-shrink-0">
      <div
        className="w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold transition-colors"
        style={{
          background: done ? '#00b87a' : active ? '#00b87a' : 'var(--surface-3, #1e1e21)',
          color:      done || active ? '#001a10' : 'var(--fg-muted, #a1a1aa)',
        }}
      >
        {done ? '✓' : n}
      </div>
      <span className="text-[11px]" style={{ color: active ? 'var(--fg, #e4e4e7)' : 'var(--fg-muted, #a1a1aa)' }}>
        {label}
      </span>
    </div>
  )
}
