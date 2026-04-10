'use client'
/**
 * LoginScreen.tsx — pantalla de autenticación para modo web.
 * Muestra usuario + contraseña + TOTP opcional.
 * Al hacer login exitoso, guarda el token de sesión y llama a onSuccess.
 */

import { useState, useEffect } from 'react'
import { setSessionToken } from '@/lib/web-adapter'
import TsukiLogo from '@/components/shared/TsukiLogo'

interface LoginScreenProps {
  onSuccess: (username: string) => void
}

export default function LoginScreen({ onSuccess }: LoginScreenProps) {
  const [username,  setUsername]  = useState('')
  const [password,  setPassword]  = useState('')
  const [totp,      setTotp]      = useState('')
  const [totpReq,   setTotpReq]   = useState(false)
  const [error,     setError]     = useState('')
  const [loading,   setLoading]   = useState(false)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    setLoading(true)
    try {
      const res = await fetch('/api/auth/login', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ username, password, totp: totp || undefined }),
      })
      const body = await res.json() as { token?: string; totp_required?: boolean; error?: string }

      if (res.status === 200 && body.token) {
        setSessionToken(body.token)
        onSuccess(username)
        return
      }

      if (body.totp_required) {
        setTotpReq(true)
        setLoading(false)
        return
      }

      setError(body.error ?? 'Login failed')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div
      className="h-screen w-screen flex items-center justify-center select-none"
      style={{ background: 'var(--bg, #0a0b0c)', color: 'var(--fg, #c8ccd0)' }}
    >
      <div
        className="flex flex-col gap-6 w-full max-w-xs p-8 rounded-xl"
        style={{
          background: 'var(--surface, #111213)',
          border: '1px solid var(--border, #1e2022)',
          boxShadow: '0 24px 64px rgba(0,0,0,0.4)',
        }}
      >
        {/* Logo */}
        <div className="flex items-center gap-2.5 mb-2">
          <TsukiLogo size="sm" />
          <span className="text-sm font-semibold" style={{ color: 'var(--fg-muted, #6b6f72)' }}>
            workstation
          </span>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col gap-3">
          {/* Username */}
          <div className="flex flex-col gap-1.5">
            <label className="text-[11px] font-medium" style={{ color: 'var(--fg-muted, #6b6f72)' }}>
              Usuario
            </label>
            <input
              type="text"
              value={username}
              onChange={e => setUsername(e.target.value)}
              autoComplete="username"
              autoFocus
              required
              disabled={loading}
              className="h-8 px-3 rounded-md text-sm outline-none transition-colors"
              style={{
                background: 'var(--input-bg, #0e0f10)',
                border: '1px solid var(--input-border, #252729)',
                color: 'var(--fg, #c8ccd0)',
              }}
            />
          </div>

          {/* Password */}
          <div className="flex flex-col gap-1.5">
            <label className="text-[11px] font-medium" style={{ color: 'var(--fg-muted, #6b6f72)' }}>
              Contraseña
            </label>
            <input
              type="password"
              value={password}
              onChange={e => setPassword(e.target.value)}
              autoComplete="current-password"
              required
              disabled={loading}
              className="h-8 px-3 rounded-md text-sm outline-none transition-colors"
              style={{
                background: 'var(--input-bg, #0e0f10)',
                border: '1px solid var(--input-border, #252729)',
                color: 'var(--fg, #c8ccd0)',
              }}
            />
          </div>

          {/* TOTP (conditional) */}
          {totpReq && (
            <div className="flex flex-col gap-1.5">
              <label className="text-[11px] font-medium" style={{ color: 'var(--fg-muted, #6b6f72)' }}>
                Código de autenticación (TOTP)
              </label>
              <input
                type="text"
                value={totp}
                onChange={e => setTotp(e.target.value)}
                inputMode="numeric"
                pattern="[0-9]{6}"
                maxLength={6}
                autoFocus
                required
                disabled={loading}
                className="h-8 px-3 rounded-md text-sm font-mono outline-none"
                style={{
                  background: 'var(--input-bg, #0e0f10)',
                  border: '1px solid var(--input-border, #252729)',
                  color: 'var(--fg, #c8ccd0)',
                  letterSpacing: '0.25em',
                }}
              />
            </div>
          )}

          {/* Error */}
          {error && (
            <p className="text-[11px] text-red-400">{error}</p>
          )}

          {/* Submit */}
          <button
            type="submit"
            disabled={loading || !username || !password}
            className="h-8 rounded-md text-[12px] font-semibold transition-opacity disabled:opacity-40 mt-1"
            style={{ background: '#00b87a', color: '#001a10' }}
          >
            {loading ? 'Conectando…' : 'Entrar'}
          </button>
        </form>
      </div>
    </div>
  )
}
