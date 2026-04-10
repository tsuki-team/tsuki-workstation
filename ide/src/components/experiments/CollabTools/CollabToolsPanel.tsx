'use client'
import { useState } from 'react'
import { PenLine, Columns } from 'lucide-react'
import { clsx } from 'clsx'
import Whiteboard from './Whiteboard'
import KanbanBoard from './KanbanBoard'

type CollabTab = 'whiteboard' | 'kanban'

const TABS: { id: CollabTab; label: string; Icon: React.ElementType }[] = [
  { id: 'whiteboard', label: 'Whiteboard', Icon: PenLine },
  { id: 'kanban',     label: 'Kanban',     Icon: Columns },
]

export default function CollabToolsPanel() {
  const [activeTab, setActiveTab] = useState<CollabTab>('whiteboard')

  return (
    <div className="flex flex-col h-full bg-[var(--bg)] overflow-hidden">
      {/* Tab bar */}
      <div className="flex items-center gap-0.5 px-3 pt-2 pb-0 border-b border-[var(--border)] bg-[var(--surface-1)] flex-shrink-0">
        {TABS.map(({ id, label, Icon }) => (
          <button
            key={id}
            onClick={() => setActiveTab(id)}
            className={clsx(
              'flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-t transition-colors cursor-pointer border-0 select-none',
              activeTab === id
                ? 'bg-[var(--bg)] text-[var(--fg)] border border-b-0 border-[var(--border)] -mb-px pb-[7px]'
                : 'text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--hover)]',
            )}
          >
            <Icon size={13} />
            <span>{label}</span>
          </button>
        ))}
      </div>

      {/* Content */}
      <div className="flex-1 overflow-hidden min-h-0">
        {activeTab === 'whiteboard' && <Whiteboard />}
        {activeTab === 'kanban'     && <KanbanBoard />}
      </div>
    </div>
  )
}
