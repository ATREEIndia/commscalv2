'use client'
// A Database item's change history: who changed which fields, from what to what, and when.
// Entries are written by lib/itemHistory.ts whenever the item is saved anywhere in the app.

import { useEffect, useState } from 'react'
import { History, X } from 'lucide-react'
import dayjs, { IST } from '../../lib/dayjs'
import { fieldLabel, loadItemHistory, type ItemHistoryEntry } from '../../lib/itemHistory'
import { renderFormatted, stripFormatting } from '../../lib/richText'

const LONG = 160 // characters shown before "Show all"

/** A stored value as people read it. */
function show(field: string, v: unknown): string {
  if (v === null || v === undefined || v === '') return '—'
  if (typeof v === 'boolean') return v ? 'Yes' : 'No'
  if (field === 'addedAt' && typeof v === 'number') return dayjs(v).tz(IST).format('DD MMM YYYY, hh:mm A')
  if (Array.isArray(v)) return v.length ? v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', ') : '—'
  if (typeof v === 'object') return JSON.stringify(v)
  return stripFormatting(String(v))
}

function Value({ field, v, tone }: { field: string; v: unknown; tone: 'from' | 'to' }) {
  const [open, setOpen] = useState(false)
  const text = show(field, v)
  const long = text.length > LONG
  const cls = tone === 'from' ? 'bg-red-50 text-red-800 line-through decoration-red-300' : 'bg-emerald-50 text-emerald-800'
  return (
    <span className={`inline rounded px-1 py-0.5 whitespace-pre-wrap break-words ${cls}`}>
      {long && !open ? `${text.slice(0, LONG)}…` : text}
      {long && (
        <button type="button" onClick={() => setOpen((o) => !o)} className="ml-1 text-[10px] text-blue-600 hover:underline no-underline">
          {open ? 'Show less' : 'Show all'}
        </button>
      )}
    </span>
  )
}

export default function ItemHistoryPopup({ itemId, itemTitle, nameOf, onClose }: {
  itemId: string
  itemTitle?: string
  nameOf: (email: string) => string
  onClose: () => void
}) {
  const [entries, setEntries] = useState<ItemHistoryEntry[] | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    loadItemHistory(itemId)
      .then((list) => { if (!cancelled) setEntries(list) })
      .catch((e) => {
        console.error('Loading item history failed:', e)
        if (!cancelled) { setError('Could not load the history.'); setEntries([]) }
      })
    return () => { cancelled = true }
  }, [itemId])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Item history">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose} />
      <div className="relative z-10 w-full max-w-2xl max-h-[85vh] bg-white rounded-2xl shadow-2xl flex flex-col">
        <div className="flex items-center justify-between gap-3 p-4 border-b border-gray-100">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-gray-100 flex items-center justify-center flex-shrink-0">
              <History className="w-4 h-4 text-gray-600" />
            </div>
            <div className="min-w-0">
              <h2 className="font-bold text-gray-800">History</h2>
              {itemTitle && <p className="text-xs text-gray-500 truncate">{renderFormatted(itemTitle)}</p>}
            </div>
          </div>
          <button onClick={onClose} className="w-8 h-8 rounded-full bg-gray-100 hover:bg-gray-200 flex items-center justify-center" aria-label="Close">
            <X className="w-4 h-4 text-gray-500" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4">
          {error && <p className="mb-3 text-xs text-red-600">{error}</p>}
          {!entries ? (
            <p className="py-10 text-center text-sm text-gray-400">Loading…</p>
          ) : entries.length === 0 ? (
            <p className="py-10 text-center text-sm text-gray-400">No changes recorded yet. Changes are recorded from now on.</p>
          ) : (
            <ol className="relative border-l border-gray-200 ml-2 space-y-4">
              {entries.map((h) => (
                <li key={h.id} className="ml-4">
                  <span className="absolute -left-1.5 mt-1.5 w-3 h-3 rounded-full bg-white border-2 border-indigo-400" />
                  <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
                    <span className="font-semibold text-gray-800">{h.by?.email ? nameOf(h.by.email) : h.by?.name || 'Unknown'}</span>
                    <span className={`text-[11px] px-1.5 py-0.5 rounded-full font-medium ${
                      h.action === 'Created' ? 'bg-emerald-100 text-emerald-700'
                        : h.action === 'Deleted' ? 'bg-red-100 text-red-700' : 'bg-indigo-50 text-indigo-700'}`}>
                      {h.action}
                    </span>
                    <span className="text-xs text-gray-400" title={h.by?.email}>
                      {h.at?.toDate ? dayjs(h.at.toDate()).tz(IST).format('DD MMM YYYY, hh:mm A') : 'just now'}
                    </span>
                  </div>
                  {h.changes?.length > 0 && h.action !== 'Created' && (
                    <ul className="mt-1.5 space-y-1 text-xs">
                      {h.changes.map((c, i) => (
                        <li key={i} className="flex flex-wrap items-baseline gap-1 leading-relaxed">
                          <span className="font-medium text-gray-700">{fieldLabel(c.field)}:</span>
                          <Value field={c.field} v={c.from} tone="from" />
                          <span className="text-gray-400">→</span>
                          <Value field={c.field} v={c.to} tone="to" />
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ol>
          )}
        </div>

        <div className="p-3 border-t border-gray-100 text-[11px] text-gray-400">
          Every save is recorded: edits here, status changes, WTW changes and updates made from SM Cal.
        </div>
      </div>
    </div>
  )
}
