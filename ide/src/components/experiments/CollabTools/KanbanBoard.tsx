'use client'
import { useState, useRef, useEffect, useCallback } from 'react'
import { Plus, X, Check, GripVertical } from 'lucide-react'
import { clsx } from 'clsx'
import { useStore } from '@/lib/store'
import type { KanbanCard } from '@/lib/store'
import { getCollabSocket } from '@/lib/collabSocket'
import { IS_WEB } from '@/lib/web-adapter'

// ── Column definitions ────────────────────────────────────────────────────────

type ColumnId = 'todo' | 'inprogress' | 'review' | 'done'

const COLUMNS: { id: ColumnId; label: string; color: string }[] = [
  { id: 'todo',       label: 'Todo',        color: '#6b7280' },
  { id: 'inprogress', label: 'In Progress', color: '#3b82f6' },
  { id: 'review',     label: 'Review',      color: '#f59e0b' },
  { id: 'done',       label: 'Done',        color: '#22c55e' },
]

// ── Label colors (cycling) ────────────────────────────────────────────────────

const LABEL_COLORS = [
  '#3b82f6', '#10b981', '#f59e0b', '#ef4444',
  '#8b5cf6', '#ec4899', '#14b8a6', '#f97316',
]

function labelColor(label: string): string {
  let h = 0
  for (let i = 0; i < label.length; i++) h = (h * 31 + label.charCodeAt(i)) & 0xffffffff
  return LABEL_COLORS[Math.abs(h) % LABEL_COLORS.length]
}

function avatarColor(name: string): string {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) & 0xffffffff
  return `hsl(${Math.abs(h) % 360},55%,50%)`
}

function uid() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
}

// ── Card component ────────────────────────────────────────────────────────────

interface CardProps {
  card:         KanbanCard
  onDelete:     (id: string) => void
  onTitleChange:(id: string, title: string) => void
  onDragStart:  (e: React.DragEvent, cardId: string) => void
  onDragOver:   (e: React.DragEvent, cardId: string) => void
  onDrop:       (e: React.DragEvent, targetCardId: string) => void
  dragOverId:   string | null
  draggingId:   string | null
}

function KanbanCard_({
  card, onDelete, onTitleChange,
  onDragStart, onDragOver, onDrop,
  dragOverId, draggingId,
}: CardProps) {
  const [editing, setEditing]     = useState(false)
  const [editVal, setEditVal]     = useState(card.title)
  const inputRef                  = useRef<HTMLInputElement>(null)

  function commitEdit() {
    const val = editVal.trim()
    if (val) onTitleChange(card.id, val)
    else setEditVal(card.title)
    setEditing(false)
  }

  return (
    <div
      draggable
      onDragStart={e => onDragStart(e, card.id)}
      onDragOver={e => onDragOver(e, card.id)}
      onDrop={e => onDrop(e, card.id)}
      className={clsx(
        'group rounded-lg px-3 py-2.5 flex flex-col gap-1.5 cursor-grab active:cursor-grabbing transition-all relative',
        dragOverId === card.id && draggingId !== card.id
          ? 'border border-dashed border-[var(--fg-muted)] bg-[var(--hover)]'
          : 'border border-[var(--border)] bg-[var(--surface-1)] hover:border-[var(--fg-faint)]',
        draggingId === card.id && 'opacity-40',
      )}
    >
      {/* Delete button */}
      <button
        onClick={() => onDelete(card.id)}
        className="absolute top-1.5 right-1.5 w-4 h-4 flex items-center justify-center rounded text-[var(--fg-faint)] hover:text-[var(--fg)] hover:bg-[var(--hover)] opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer border-0 bg-transparent"
      >
        <X size={10} />
      </button>

      {/* Title */}
      {editing ? (
        <input
          ref={inputRef}
          autoFocus
          value={editVal}
          onChange={e => setEditVal(e.target.value)}
          onBlur={commitEdit}
          onKeyDown={e => {
            if (e.key === 'Enter') commitEdit()
            if (e.key === 'Escape') { setEditVal(card.title); setEditing(false) }
          }}
          className="text-xs font-medium w-full bg-transparent outline-none border-b border-[var(--fg-muted)] text-[var(--fg)] pb-0.5"
        />
      ) : (
        <p
          className="text-xs font-medium text-[var(--fg)] leading-snug pr-4"
          onDoubleClick={() => { setEditing(true); setEditVal(card.title) }}
          title="Double-click to edit"
        >
          {card.title}
        </p>
      )}

      {/* Labels */}
      {card.labels && card.labels.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {card.labels.map(label => (
            <span
              key={label}
              className="text-[9px] font-semibold px-1.5 py-0.5 rounded-full uppercase tracking-wide"
              style={{ background: labelColor(label) + '33', color: labelColor(label) }}
            >
              {label}
            </span>
          ))}
        </div>
      )}

      {/* Assignee */}
      {card.assignee && (
        <div className="flex items-center gap-1.5 mt-0.5">
          <div
            className="w-4 h-4 rounded-full flex items-center justify-center text-[9px] font-bold text-white flex-shrink-0"
            style={{ background: avatarColor(card.assignee) }}
            title={card.assignee}
          >
            {card.assignee[0]?.toUpperCase() ?? '?'}
          </div>
          <span className="text-[10px] text-[var(--fg-muted)] truncate">{card.assignee}</span>
        </div>
      )}
    </div>
  )
}

// ── Add card inline form ──────────────────────────────────────────────────────

function AddCardForm({ onAdd, onCancel }: { onAdd: (title: string) => void; onCancel: () => void }) {
  const [value, setValue] = useState('')

  function submit() {
    const t = value.trim()
    if (t) onAdd(t)
    else onCancel()
  }

  return (
    <div className="flex flex-col gap-1.5 mt-1">
      <input
        autoFocus
        value={value}
        onChange={e => setValue(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') submit()
          if (e.key === 'Escape') onCancel()
        }}
        placeholder="Card title…"
        className="w-full rounded-md px-2.5 py-1.5 text-xs outline-none border text-[var(--fg)] placeholder:text-[var(--fg-faint)]"
        style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}
      />
      <div className="flex items-center gap-1">
        <button
          onClick={submit}
          className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer border-0 transition-colors text-[var(--fg)]"
          style={{ background: 'var(--active)' }}
        >
          <Check size={11} />
          Add
        </button>
        <button
          onClick={onCancel}
          className="px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer border-0 text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--hover)] bg-transparent transition-colors"
        >
          Cancel
        </button>
      </div>
    </div>
  )
}

// ── Main board ────────────────────────────────────────────────────────────────

export default function KanbanBoard() {
  const cards        = useStore(s => s.kanbanCards)
  const setCards     = useStore(s => s.setKanbanCards)
  const cardsRef     = useRef(cards)
  cardsRef.current   = cards

  const [addingIn,   setAddingIn]   = useState<ColumnId | null>(null)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dragOverId, setDragOverId] = useState<string | null>(null)
  // Also track drag-over for empty columns
  const [dragOverCol, setDragOverCol] = useState<ColumnId | null>(null)

  const isRemoteUpdate = useRef(false)

  // ── Sync receive ────────────────────────────────────────────────────────────

  useEffect(() => {
    if (!IS_WEB) return
    const socket = getCollabSocket()
    if (!socket) return
    const unsub = socket.onE2E<{ cards: KanbanCard[] }>('collab:kanban:update', (payload) => {
      if (!payload?.cards) return
      isRemoteUpdate.current = true
      setCards(payload.cards)
    })
    return unsub
  }, [setCards])

  // ── Sync send ────────────────────────────────────────────────────────────────

  useEffect(() => {
    if (!IS_WEB) return
    if (isRemoteUpdate.current) { isRemoteUpdate.current = false; return }
    const socket = getCollabSocket()
    if (!socket) return
    const t = setTimeout(() => {
      socket.sendE2E('collab:kanban:update', { cards: cardsRef.current }).catch(() => {})
    }, 200)
    return () => clearTimeout(t)
  }, [cards])

  // ── Card mutations ───────────────────────────────────────────────────────────

  const addCard = useCallback((col: ColumnId, title: string) => {
    const colCards = cardsRef.current.filter(c => c.column === col)
    const order    = colCards.length > 0 ? Math.max(...colCards.map(c => c.order)) + 1 : 0
    const newCard: KanbanCard = {
      id:     uid(),
      column: col,
      title,
      order,
    }
    setCards([...cardsRef.current, newCard])
    setAddingIn(null)
  }, [setCards])

  const deleteCard = useCallback((id: string) => {
    setCards(cardsRef.current.filter(c => c.id !== id))
  }, [setCards])

  const changeTitle = useCallback((id: string, title: string) => {
    setCards(cardsRef.current.map(c => c.id === id ? { ...c, title } : c))
  }, [setCards])

  // ── Drag and drop ────────────────────────────────────────────────────────────

  function onDragStart(e: React.DragEvent, cardId: string) {
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', cardId)
    setDraggingId(cardId)
  }

  function onDragOver(e: React.DragEvent, targetId: string) {
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    setDragOverId(targetId)
    setDragOverCol(null)
  }

  function onDragOverCol(e: React.DragEvent, colId: ColumnId) {
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    setDragOverCol(colId)
    setDragOverId(null)
  }

  function onDrop(e: React.DragEvent, targetCardId: string) {
    e.preventDefault()
    const srcId = e.dataTransfer.getData('text/plain') || draggingId
    if (!srcId || srcId === targetCardId) { resetDrag(); return }

    const all      = [...cardsRef.current]
    const srcIdx   = all.findIndex(c => c.id === srcId)
    const tgtIdx   = all.findIndex(c => c.id === targetCardId)
    if (srcIdx === -1 || tgtIdx === -1) { resetDrag(); return }

    const srcCard  = all[srcIdx]
    const tgtCard  = all[tgtIdx]

    // Move src to target's column and position
    const newCol    = tgtCard.column
    const colCards  = all.filter(c => c.column === newCol && c.id !== srcId)
    const insertAt  = colCards.findIndex(c => c.id === targetCardId)

    // Build new order values
    const withoutSrc = all.filter(c => c.id !== srcId)
    const colWithout = withoutSrc.filter(c => c.column === newCol)
    const insertIdx  = colWithout.findIndex(c => c.id === targetCardId)
    const before     = insertIdx > 0 ? colWithout[insertIdx - 1].order : (colWithout[insertIdx]?.order ?? 0) - 1
    const after      = colWithout[insertIdx]?.order ?? before + 1
    const newOrder   = (before + after) / 2

    const updated = withoutSrc.map(c => c)
    updated.splice(
      withoutSrc.findIndex(c => c.id === targetCardId),
      0,
      { ...srcCard, column: newCol, order: newOrder },
    )
    setCards(updated)
    resetDrag()
  }

  function onDropToCol(e: React.DragEvent, colId: ColumnId) {
    e.preventDefault()
    const srcId = e.dataTransfer.getData('text/plain') || draggingId
    if (!srcId) { resetDrag(); return }
    const all      = [...cardsRef.current]
    const src      = all.find(c => c.id === srcId)
    if (!src) { resetDrag(); return }
    if (src.column === colId) { resetDrag(); return }
    const colCards  = all.filter(c => c.column === colId)
    const maxOrder  = colCards.length > 0 ? Math.max(...colCards.map(c => c.order)) + 1 : 0
    setCards(all.map(c => c.id === srcId ? { ...c, column: colId, order: maxOrder } : c))
    resetDrag()
  }

  function resetDrag() {
    setDraggingId(null)
    setDragOverId(null)
    setDragOverCol(null)
  }

  // ── Render ───────────────────────────────────────────────────────────────────

  return (
    <div
      className="flex h-full gap-3 p-4 overflow-x-auto"
      style={{ background: 'var(--bg)' }}
      onDragEnd={resetDrag}
    >
      {COLUMNS.map(col => {
        const colCards = cards
          .filter(c => c.column === col.id)
          .sort((a, b) => a.order - b.order)

        const isTargetCol = dragOverCol === col.id && colCards.length === 0

        return (
          <div
            key={col.id}
            className="flex flex-col flex-shrink-0 rounded-xl overflow-hidden"
            style={{
              width:      260,
              minWidth:   220,
              background: 'var(--surface-1)',
              border:     '1px solid var(--border)',
            }}
            onDragOver={e => onDragOverCol(e, col.id)}
            onDrop={e => onDropToCol(e, col.id)}
          >
            {/* Column header */}
            <div
              className="flex items-center gap-2 px-3 py-2.5 flex-shrink-0 border-b border-[var(--border)]"
              style={{ background: 'var(--surface-3)' }}
            >
              <div
                className="w-2 h-2 rounded-full flex-shrink-0"
                style={{ background: col.color }}
              />
              <span className="text-xs font-semibold text-[var(--fg)] flex-1">{col.label}</span>
              <span
                className="text-[10px] font-bold px-1.5 py-0.5 rounded-full min-w-[18px] text-center"
                style={{ background: col.color + '22', color: col.color }}
              >
                {colCards.length}
              </span>
            </div>

            {/* Cards */}
            <div
              className={clsx(
                'flex flex-col gap-2 p-2 flex-1 overflow-y-auto min-h-0 transition-colors',
                isTargetCol && 'bg-[var(--hover)]',
              )}
              style={{ minHeight: 80 }}
            >
              {colCards.map(card => (
                <KanbanCard_
                  key={card.id}
                  card={card}
                  onDelete={deleteCard}
                  onTitleChange={changeTitle}
                  onDragStart={onDragStart}
                  onDragOver={onDragOver}
                  onDrop={onDrop}
                  dragOverId={dragOverId}
                  draggingId={draggingId}
                />
              ))}

              {addingIn === col.id && (
                <AddCardForm
                  onAdd={title => addCard(col.id, title)}
                  onCancel={() => setAddingIn(null)}
                />
              )}
            </div>

            {/* Add card button */}
            {addingIn !== col.id && (
              <div className="flex-shrink-0 px-2 pb-2">
                <button
                  onClick={() => setAddingIn(col.id)}
                  className="w-full flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--hover)] cursor-pointer border border-dashed border-[var(--border)] bg-transparent transition-colors"
                >
                  <Plus size={12} />
                  Add card
                </button>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
