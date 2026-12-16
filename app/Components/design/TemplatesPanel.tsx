'use client'
// Ready-made templates saved from earlier post designs.

import { useEffect, useState } from 'react'
import { collection, deleteDoc, doc, onSnapshot, orderBy, query } from 'firebase/firestore'
import { BookmarkPlus, Search, Trash2 } from 'lucide-react'
import { firestore } from '../../firebase/firebase'
import type { DesignTemplate } from '../../../lib/design'

type Props = {
  me: { email: string; name: string }
  isAdmin: boolean
  pageCount: number
  /** Saves the current page or all pages as a template. Resolves when saved. */
  onSave: (name: string, scope: 'page' | 'all') => Promise<void>
  onUse: (t: DesignTemplate) => void
  onError: (msg: string) => void
  /** Template currently being imported (shows a spinner on its card) */
  importingId?: string
}

export default function TemplatesPanel({ me, isAdmin, pageCount, onSave, onUse, onError, importingId }: Props) {
  const [templates, setTemplates] = useState<DesignTemplate[]>([])
  const [loaded, setLoaded] = useState(false)
  const [search, setSearch] = useState('')
  const [form, setForm] = useState<{ name: string; scope: 'page' | 'all' } | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    const q = query(collection(firestore, 'designTemplates'), orderBy('createdAt', 'desc'))
    return onSnapshot(
      q,
      (s) => {
        setTemplates(s.docs.map((d) => ({ id: d.id, ...d.data() } as DesignTemplate)))
        setLoaded(true)
      },
      (err) => {
        console.error('designTemplates listener:', err)
        onError('Could not load templates.')
        setLoaded(true)
      },
    )
  }, [onError])

  const submit = async () => {
    if (!form || !form.name.trim()) return
    setSaving(true)
    try {
      await onSave(form.name.trim(), form.scope)
      setForm(null)
    } catch (e) {
      onError(e instanceof Error ? e.message : 'Could not save the template')
    } finally {
      setSaving(false)
    }
  }

  const remove = async (t: DesignTemplate) => {
    if (!t.id || !window.confirm(`Delete the template "${t.name}"? Posts already made from it are not affected.`)) return
    try {
      await deleteDoc(doc(firestore, 'designTemplates', t.id))
    } catch (e) {
      onError(e instanceof Error ? e.message : 'Could not delete the template')
    }
  }

  const term = search.trim().toLowerCase()
  const shown = term
    ? templates.filter((t) => t.name.toLowerCase().includes(term) || t.sourcePostTitle?.toLowerCase().includes(term))
    : templates

  return (
    <div className="space-y-3">
      {form ? (
        <div className="border border-blue-200 bg-blue-50/40 rounded-lg p-2.5 space-y-2">
          <input
            autoFocus
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            onKeyDown={(e) => { if (e.key === 'Enter') submit(); if (e.key === 'Escape') setForm(null) }}
            placeholder="Template name"
            className="w-full text-xs border border-gray-200 rounded-lg px-2 py-1.5"
          />
          <div className="flex flex-col gap-1 text-[11px] text-gray-600">
            <label className="flex items-center gap-1.5">
              <input type="radio" checked={form.scope === 'page'} onChange={() => setForm({ ...form, scope: 'page' })} />
              This page only
            </label>
            <label className={`flex items-center gap-1.5 ${pageCount < 2 ? 'opacity-40' : ''}`}>
              <input type="radio" disabled={pageCount < 2} checked={form.scope === 'all'} onChange={() => setForm({ ...form, scope: 'all' })} />
              All {pageCount} pages
            </label>
          </div>
          <div className="flex justify-end gap-2">
            <button onClick={() => setForm(null)} className="text-xs text-gray-400 hover:text-gray-600">Cancel</button>
            <button
              onClick={submit}
              disabled={saving || !form.name.trim()}
              className="text-xs bg-blue-600 text-white px-3 py-1 rounded-lg hover:bg-blue-700 disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Save template'}
            </button>
          </div>
        </div>
      ) : (
        <button
          onClick={() => setForm({ name: '', scope: 'page' })}
          className="w-full flex items-center justify-center gap-1.5 text-xs border border-blue-300 text-blue-700 px-3 py-2 rounded-lg hover:bg-blue-50"
        >
          <BookmarkPlus size={13} /> Save as template
        </button>
      )}

      <div className="relative">
        <Search size={12} className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400" />
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search templates"
          className="w-full text-xs border border-gray-200 rounded-lg pl-7 pr-2 py-1.5"
        />
      </div>

      {!loaded ? (
        <p className="text-[11px] text-gray-400 animate-pulse">Loading…</p>
      ) : shown.length === 0 ? (
        <p className="text-[11px] text-gray-400 leading-relaxed">
          {templates.length === 0
            ? 'No templates yet. Design a post, then use "Save as template" to reuse its layout.'
            : 'No templates match.'}
        </p>
      ) : (
        <div className="space-y-2.5">
          {shown.map((t) => {
            const canDelete = isAdmin || t.createdBy?.email === me.email
            const first = t.pages?.[0]
            return (
              <div key={t.id} className="group relative">
                <button
                  onClick={() => onUse(t)}
                  disabled={!!importingId}
                  className="relative w-full rounded-lg disabled:cursor-wait border border-gray-200 bg-gray-50 overflow-hidden hover:border-blue-400 flex items-center justify-center"
                  style={{ aspectRatio: first ? `${first.width} / ${first.height}` : '1 / 1', maxHeight: 220 }}
                  title={`Add pages from "${t.name}"`}
                >
                  {t.thumb ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={t.thumb} alt={t.name} className="w-full h-full object-contain" />
                  ) : (
                    <span className="text-[10px] text-gray-400">{t.name}</span>
                  )}
                  {importingId === t.id && (
                    <span className="absolute inset-0 bg-white/75 flex flex-col items-center justify-center gap-1">
                      <span className="w-7 h-7 rounded-full border-[3px] border-blue-100 border-t-blue-600 animate-spin" />
                      <span className="text-[11px] font-medium text-blue-700">Importing…</span>
                    </span>
                  )}
                </button>
                <div className="flex items-baseline gap-1 mt-0.5">
                  <p className="text-[11px] text-gray-700 truncate flex-1" title={t.name}>{t.name}</p>
                  <span className="text-[10px] text-gray-400 flex-shrink-0">
                    {t.pages?.length ?? 0} page{(t.pages?.length ?? 0) === 1 ? '' : 's'}
                  </span>
                </div>
                {t.sourcePostTitle && (
                  <p className="text-[10px] text-gray-400 truncate" title={`From "${t.sourcePostTitle}"`}>From {t.sourcePostTitle}</p>
                )}
                {canDelete && (
                  <button
                    onClick={() => remove(t)}
                    className="absolute top-1 right-1 p-1 rounded bg-white/90 text-red-500 opacity-0 group-hover:opacity-100 shadow-sm"
                    title="Delete template"
                  >
                    <Trash2 size={11} />
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
