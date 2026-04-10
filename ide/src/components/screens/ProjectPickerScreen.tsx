'use client'
/**
 * ProjectPickerScreen.tsx — selector de proyectos para modo multi-proyecto.
 * Se muestra al conectar al workspace cuando project.mode = 'multi'.
 */

import { useState, useEffect } from 'react'
import { getSessionToken } from '@/lib/web-adapter'
import TsukiLogo from '@/components/shared/TsukiLogo'
import { FolderOpen, Plus, Trash2, Cpu } from 'lucide-react'

interface ProjectInfo {
  name:      string
  path:      string
  board?:    string
  language?: string
  lastOpened?: number
}

interface ProjectPickerScreenProps {
  workspaceName: string
  onSelect:      (project: ProjectInfo) => void
}

export default function ProjectPickerScreen({ workspaceName, onSelect }: ProjectPickerScreenProps) {
  const [projects, setProjects] = useState<ProjectInfo[]>([])
  const [loading,  setLoading]  = useState(true)
  const [creating, setCreating] = useState(false)
  const [newName,  setNewName]  = useState('')
  const [error,    setError]    = useState('')

  useEffect(() => { fetchProjects() }, [])

  async function fetchProjects() {
    setLoading(true)
    try {
      const headers: Record<string, string> = {}
      const tok = getSessionToken()
      if (tok) headers['X-Session-Token'] = tok
      const res = await fetch('/internal/projects', { headers })
      if (res.ok) {
        const data = await res.json() as ProjectInfo[]
        setProjects(data)
      }
    } catch { /* ignore */ }
    setLoading(false)
  }

  async function createProject() {
    if (!newName.trim()) return
    setError('')
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      const tok = getSessionToken()
      if (tok) headers['X-Session-Token'] = tok
      const res = await fetch('/internal/projects', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: newName.trim() }),
      })
      if (!res.ok) {
        const body = await res.json() as { error?: string }
        setError(body.error ?? 'Error al crear el proyecto')
        return
      }
      const proj = await res.json() as ProjectInfo
      setCreating(false)
      setNewName('')
      onSelect(proj)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error de red')
    }
  }

  async function deleteProject(name: string, e: React.MouseEvent) {
    e.stopPropagation()
    if (!confirm(`¿Eliminar el proyecto "${name}"? Esta acción no se puede deshacer.`)) return
    try {
      const headers: Record<string, string> = {}
      const tok = getSessionToken()
      if (tok) headers['X-Session-Token'] = tok
      await fetch(`/internal/projects/${encodeURIComponent(name)}`, { method: 'DELETE', headers })
      setProjects(prev => prev.filter(p => p.name !== name))
    } catch { /* ignore */ }
  }

  return (
    <div
      className="h-screen w-screen flex items-center justify-center select-none"
      style={{ background: 'var(--bg, #0a0b0c)', color: 'var(--fg, #c8ccd0)' }}
    >
      <div
        className="flex flex-col gap-4 w-full max-w-md p-6 rounded-xl"
        style={{
          background: 'var(--surface, #111213)',
          border: '1px solid var(--border, #1e2022)',
          boxShadow: '0 24px 64px rgba(0,0,0,0.4)',
        }}
      >
        {/* Header */}
        <div className="flex items-center gap-2.5 mb-1">
          <TsukiLogo size="xs" />
          <div>
            <div className="text-sm font-semibold">{workspaceName}</div>
            <div className="text-[10px]" style={{ color: 'var(--fg-muted, #6b6f72)' }}>
              Selecciona un proyecto
            </div>
          </div>
        </div>

        {/* Project list */}
        {loading ? (
          <div className="text-[12px] text-center py-4" style={{ color: 'var(--fg-muted, #6b6f72)' }}>
            Cargando proyectos…
          </div>
        ) : projects.length === 0 ? (
          <div className="text-[12px] text-center py-4" style={{ color: 'var(--fg-muted, #6b6f72)' }}>
            No hay proyectos. Crea el primero.
          </div>
        ) : (
          <div className="flex flex-col gap-1.5 max-h-64 overflow-y-auto">
            {projects.map(p => (
              <button
                key={p.name}
                onClick={() => onSelect(p)}
                className="flex items-center gap-3 px-3 py-2.5 rounded-lg text-left transition-colors group"
                style={{ background: 'var(--item-bg, #0e0f10)', border: '1px solid var(--border, #1e2022)' }}
              >
                <FolderOpen size={14} style={{ color: '#00b87a', flexShrink: 0 }} />
                <div className="flex-1 min-w-0">
                  <div className="text-[13px] font-medium truncate">{p.name}</div>
                  {p.board && (
                    <div className="text-[10px] flex items-center gap-1 mt-0.5" style={{ color: 'var(--fg-muted, #6b6f72)' }}>
                      <Cpu size={9} />
                      {p.board}
                      {p.language && <span>· {p.language}</span>}
                    </div>
                  )}
                </div>
                <button
                  onClick={e => deleteProject(p.name, e)}
                  className="opacity-0 group-hover:opacity-100 transition-opacity p-1 rounded"
                  style={{ color: '#e05555' }}
                >
                  <Trash2 size={12} />
                </button>
              </button>
            ))}
          </div>
        )}

        {/* Create new */}
        {creating ? (
          <div className="flex flex-col gap-2">
            <input
              type="text"
              value={newName}
              onChange={e => setNewName(e.target.value)}
              placeholder="Nombre del proyecto…"
              autoFocus
              onKeyDown={e => { if (e.key === 'Enter') createProject(); if (e.key === 'Escape') setCreating(false) }}
              className="h-8 px-3 rounded-md text-sm outline-none"
              style={{
                background: 'var(--input-bg, #0e0f10)',
                border: '1px solid var(--input-border, #252729)',
                color: 'var(--fg, #c8ccd0)',
              }}
            />
            {error && <p className="text-[11px] text-red-400">{error}</p>}
            <div className="flex gap-2">
              <button
                onClick={createProject}
                disabled={!newName.trim()}
                className="flex-1 h-7 rounded-md text-[11px] font-semibold disabled:opacity-40"
                style={{ background: '#00b87a', color: '#001a10' }}
              >
                Crear
              </button>
              <button
                onClick={() => { setCreating(false); setNewName(''); setError('') }}
                className="flex-1 h-7 rounded-md text-[11px]"
                style={{ background: 'var(--surface2, #1a1c1e)', color: 'var(--fg-muted, #6b6f72)' }}
              >
                Cancelar
              </button>
            </div>
          </div>
        ) : (
          <button
            onClick={() => setCreating(true)}
            className="flex items-center justify-center gap-2 h-8 rounded-lg text-[12px] transition-colors"
            style={{
              background: 'transparent',
              border: '1px dashed var(--border, #252729)',
              color: 'var(--fg-muted, #6b6f72)',
            }}
          >
            <Plus size={13} />
            Nuevo proyecto
          </button>
        )}
      </div>
    </div>
  )
}
