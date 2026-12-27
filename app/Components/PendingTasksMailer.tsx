'use client'
// Admin-only: emails pending tasks from the dashboard through the mail Apps Script
// (NEXT_PUBLIC_MAIL_SCRIPT, the same one SM Cal notifications use).
//   individual: one email to each assignee listing only their own pending tasks
//   group:      one email to chosen addresses listing everyone's pending tasks
// Each task shows its deadline, the linked SM Cal post's schedule and the post's link.
// Nothing is sent until the admin has seen the preview and pressed Send.

import { useEffect, useMemo, useState } from 'react'
import {
  arrayUnion, collection, doc, documentId, getDoc, getDocs, query, setDoc, where, type Timestamp,
} from 'firebase/firestore'
import { Mail, Send, X } from 'lucide-react'
import { auth, firestore } from '../firebase/firebase'
import type { taskprobs } from '../constants'
import { stripFormatting } from '../../lib/richText'
import dayjs, { IST } from '../../lib/dayjs'
import EmailChipInput, { isValidEmail } from './EmailChipInput'

const APP_URL = 'https://commscal.atree.org'
const RECIPIENTS_DOC = doc(firestore, 'meta', 'mailRecipients')

type Mode = 'individual' | 'group'
type PostInfo = { id: string; scheduledAt?: Timestamp | null }
type Draft = { key: string; to: string; name: string; subject: string; message: string; count: number }
type SendState = 'pending' | 'sending' | 'sent' | 'failed'
type OverduePost = { id: string; title: string; status: string; scheduledAt: Timestamp | null; assignedTo: string }

/** Post statuses that still need posting */
const OPEN_STATUSES = ['draft', 'scheduled', 'approved']

/** A task is pending for a person who is assigned and hasn't marked it done. */
const pendingFor = (t: taskprobs) =>
  (t.assigned_to ?? []).filter((p) => p?.trim() && !(t.completed_by ?? []).includes(p))

const fmtDate = (d?: string) => (d ? dayjs(d).format('DD MMM YYYY') : '')

function dueText(deadline?: string) {
  if (!deadline) return 'No deadline'
  const days = Math.ceil((new Date(deadline).getTime() - Date.now()) / 86400000)
  const when = fmtDate(deadline)
  if (days < 0) return `${when} (${Math.abs(days)} day${days === -1 ? '' : 's'} overdue)`
  if (days === 0) return `${when} (due today)`
  if (days === 1) return `${when} (due tomorrow)`
  return when
}

/** " (3 days overdue)" once a post's scheduled time has passed, "" before then. */
function overdueText(at: Date) {
  const ms = Date.now() - at.getTime()
  if (ms <= 0) return ''
  const days = Math.floor(ms / 86400000)
  return days < 1 ? ' (overdue, earlier today)' : ` (${days} day${days === 1 ? '' : 's'} overdue)`
}

async function sendMail(body: { to: string; cc: string; subject: string; message: string }) {
  const url = process.env.NEXT_PUBLIC_MAIL_SCRIPT
  if (!url) throw new Error('NEXT_PUBLIC_MAIL_SCRIPT env var is not set')
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' }, // avoids the CORS preflight Apps Script can't answer
    body: JSON.stringify({ ...body, user: auth.currentUser?.email ?? '' }),
  })
  const raw = await res.text()
  let result: { success?: boolean; error?: string }
  try { result = JSON.parse(raw) } catch {
    throw new Error(`Mail script returned an HTML page instead of JSON (HTTP ${res.status}). Check the deployment URL and access.`)
  }
  if (!result.success) throw new Error(result.error || 'Mail script reported a failure')
}

export default function PendingTasksMailer({
  mode, tasks, nameOf, suggestions, title, onClose,
}: {
  mode: Mode
  /** The tasks shown in the dashboard popup (Pending or Overdue) */
  tasks: taskprobs[]
  nameOf: (email: string) => string
  suggestions: string[]
  /** "Pending" or "Overdue", used in the subject */
  title: string
  onClose: () => void
}) {
  const [posts, setPosts] = useState<Map<string, PostInfo> | null>(null)
  const [loadError, setLoadError] = useState('')
  const [to, setTo] = useState<string[]>([])
  const [cc, setCc] = useState<string[]>([])
  const [note, setNote] = useState('')
  const [subject, setSubject] = useState(
    mode === 'individual' ? `Your ${title.toLowerCase()} tasks` : `${title} tasks: whole team`,
  )
  const [skip, setSkip] = useState<Set<string>>(new Set())
  const [status, setStatus] = useState<Record<string, { state: SendState; error?: string }>>({})
  const [sending, setSending] = useState(false)
  const [savedSuggestions, setSavedSuggestions] = useState<string[]>([])
  // SM Cal posts past their scheduled time but not marked Posted
  const [overduePosts, setOverduePosts] = useState<OverduePost[] | null>(null)
  const [includePosts, setIncludePosts] = useState(true)

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        // status alone needs no composite index; the date is checked here
        const snap = await getDocs(query(collection(firestore, 'posts'), where('status', 'in', OPEN_STATUSES)))
        const now = Date.now()
        const list = snap.docs
          .map((d) => {
            const data = d.data()
            return {
              id: d.id, title: String(data.title ?? ''), status: String(data.status ?? ''),
              scheduledAt: (data.scheduledAt ?? null) as Timestamp | null, assignedTo: String(data.assignedTo ?? '').trim(),
            }
          })
          .filter((p) => p.assignedTo && p.scheduledAt?.toDate && p.scheduledAt.toDate().getTime() < now)
          .sort((a, b) => a.scheduledAt!.toMillis() - b.scheduledAt!.toMillis())
        if (!cancelled) setOverduePosts(list)
      } catch (e) {
        console.error('Loading overdue posts failed:', e)
        if (!cancelled) { setOverduePosts([]); setLoadError('Could not load overdue SM Cal posts; they are left out.') }
      }
    })()
    return () => { cancelled = true }
  }, [])

  // ── linked SM Cal posts, for each task's schedule and link ──
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const found = new Map<string, PostInfo>() // task key → post
        const byPostId = tasks.filter((t) => t.linkedSmPostId)
        const keys = new Map<string, string>() // sourceTaskId value → task key
        tasks.forEach((t) => {
          const k = t.id || t.title
          if (t.id) keys.set(t.id, k)
          if (t.title) keys.set(t.title, k)
        })
        // posts named on the task
        for (let i = 0; i < byPostId.length; i += 30) {
          const chunk = byPostId.slice(i, i + 30)
          const snap = await getDocs(query(collection(firestore, 'posts'), where(documentId(), 'in', chunk.map((t) => t.linkedSmPostId!))))
          snap.docs.forEach((d) => {
            const t = chunk.find((x) => x.linkedSmPostId === d.id)
            if (t) found.set(t.id || t.title, { id: d.id, scheduledAt: d.data().scheduledAt ?? null })
          })
        }
        // posts made from the task (sourceTaskId holds the task's id or title)
        const ids = [...keys.keys()]
        for (let i = 0; i < ids.length; i += 30) {
          const snap = await getDocs(query(collection(firestore, 'posts'), where('sourceTaskId', 'in', ids.slice(i, i + 30))))
          snap.docs.forEach((d) => {
            const k = keys.get(d.data().sourceTaskId)
            if (k && !found.has(k)) found.set(k, { id: d.id, scheduledAt: d.data().scheduledAt ?? null })
          })
        }
        if (!cancelled) setPosts(found)
      } catch (e) {
        console.error('Loading posts for the task email failed:', e)
        if (!cancelled) { setLoadError('Could not load the linked posts; schedules and post links are left out.'); setPosts(new Map()) }
      }
    })()
    getDoc(RECIPIENTS_DOC).then((s) => setSavedSuggestions((s.data()?.emails as string[] | undefined) ?? [])).catch(() => {})
    return () => { cancelled = true }
  }, [tasks])

  const allSuggestions = useMemo(
    () => [...new Set([...suggestions, ...savedSuggestions].filter(Boolean))].sort(),
    [suggestions, savedSuggestions],
  )

  const taskBlock = (t: taskprobs, n: number) => {
    const post = posts?.get(t.id || t.title)
    const lines = [`${n}. ${stripFormatting(t.title) || 'Untitled task'}`, `   Deadline: ${dueText(t.deadline)}`]
    if (post?.scheduledAt?.toDate) {
      const at = post.scheduledAt.toDate()
      lines.push(`   Scheduled: ${dayjs(at).tz(IST).format('DD MMM YYYY, hh:mm A')}${overdueText(at)}`)
    }
    if (post) lines.push(`   Post: ${APP_URL}/smcal/${post.id}`)
    else if (t.url?.trim()) lines.push(`   Link: ${t.url.trim()}`)
    return lines.join('\n')
  }

  const postBlock = (p: OverduePost, n: number) => {
    const at = p.scheduledAt!.toDate()
    return [
      `${n}. ${stripFormatting(p.title) || 'Untitled post'}`,
      `   Was scheduled: ${dayjs(at).tz(IST).format('DD MMM YYYY, hh:mm A')}${overdueText(at)}`,
      `   Status: ${p.status.charAt(0).toUpperCase()}${p.status.slice(1)}, not posted yet`,
      `   Post: ${APP_URL}/smcal/${p.id}`,
    ].join('\n')
  }

  const byDeadline = (a: taskprobs, b: taskprobs) =>
    (a.deadline ? new Date(a.deadline).getTime() : Infinity) - (b.deadline ? new Date(b.deadline).getTime() : Infinity)

  /** Each person's pending tasks and overdue posts (a post already shown with one of their tasks isn't repeated). */
  const people = useMemo(() => {
    const map = new Map<string, { tasks: taskprobs[]; posts: OverduePost[] }>()
    const entry = (email: string) => {
      if (!map.has(email)) map.set(email, { tasks: [], posts: [] })
      return map.get(email)!
    }
    tasks.forEach((t) => pendingFor(t).forEach((p) => entry(p).tasks.push(t)))
    if (includePosts) {
      for (const p of overduePosts ?? []) {
        const e = entry(p.assignedTo)
        const shown = e.tasks.some((t) => posts?.get(t.id || t.title)?.id === p.id)
        if (!shown) e.posts.push(p)
      }
    }
    return [...map.entries()]
      .filter(([, v]) => v.tasks.length || v.posts.length)
      .map(([email, v]) => ({ email, tasks: [...v.tasks].sort(byDeadline), posts: v.posts }))
      .sort((a, b) => nameOf(a.email).localeCompare(nameOf(b.email)))
  }, [tasks, nameOf, overduePosts, includePosts, posts])

  const intro = note.trim() ? `${note.trim()}\n\n` : ''
  const footer = `\n\nOpen CommsCal: ${APP_URL}`
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

  /** Past its deadline, or its SM Cal post is past its scheduled time. */
  const isOverdue = (t: taskprobs) => {
    if (t.deadline && new Date(t.deadline).getTime() < Date.now()) return true
    const at = posts?.get(t.id || t.title)?.scheduledAt
    return !!at?.toDate && at.toDate().getTime() < Date.now()
  }

  /** One person's items, overdue first (tasks, then posts), then the still-pending tasks. */
  const split = (who: { tasks: taskprobs[]; posts: OverduePost[] }) => {
    const late = who.tasks.filter(isOverdue)
    return { lateTasks: late, posts: who.posts, pending: who.tasks.filter((t) => !late.includes(t)) }
  }

  // plain-text emails: a coloured marker and a rule keep the sections apart
  const heading = (mark: string, label: string, n: number) => `${mark} ${label} (${n})\n${'━'.repeat(28)}`

  /** When an overdue task fell due: its deadline, else its post's scheduled time. */
  const dueAt = (t: taskprobs) =>
    t.deadline ? new Date(t.deadline).getTime() : posts?.get(t.id || t.title)?.scheduledAt?.toMillis() ?? Infinity

  const body = (who: { tasks: taskprobs[]; posts: OverduePost[] }) => {
    const { lateTasks, posts: latePosts, pending } = split(who)
    // overdue tasks and posts in one list, longest overdue first
    const late = [
      ...lateTasks.map((t) => ({ at: dueAt(t), text: (n: number) => taskBlock(t, n) })),
      ...latePosts.map((p) => ({ at: p.scheduledAt!.toMillis(), text: (n: number) => postBlock(p, n) })),
    ].sort((a, b) => a.at - b.at)
    const parts: string[] = []
    if (late.length) {
      parts.push(`${heading('🔴', 'OVERDUE', late.length)}\n\n` + late.map((x, i) => x.text(i + 1)).join('\n\n'))
    }
    if (pending.length) {
      parts.push(`${heading('🟡', 'PENDING', pending.length)}\n\n` + pending.map((t, i) => taskBlock(t, i + 1)).join('\n\n'))
    }
    return parts.join('\n\n\n')
  }

  /** "2 overdue, 3 pending" */
  const countsOf = (who: { tasks: taskprobs[]; posts: OverduePost[] }) => {
    const { lateTasks, posts: latePosts, pending } = split(who)
    const late = lateTasks.length + latePosts.length
    return { late, pending: pending.length, text: [late && `${late} overdue`, pending.length && `${pending.length} pending`].filter(Boolean).join(', ') }
  }

  const drafts: Draft[] = useMemo(() => {
    if (!posts || !overduePosts) return []
    if (mode === 'individual') {
      return people.map((who) => {
        const count = who.tasks.length + who.posts.length
        return {
          key: who.email, to: who.email, name: nameOf(who.email), subject: `${subject} (${countsOf(who).text})`, count,
          message: `Hi ${nameOf(who.email)},\n\n${intro}${body(who)}${footer}`,
        }
      })
    }
    const nLate = people.reduce((n, p) => n + countsOf(p).late, 0)
    const nPending = people.reduce((n, p) => n + countsOf(p).pending, 0)
    const sections = people.map((who) =>
      `👤 ${nameOf(who.email)} <${who.email}>: ${countsOf(who).text}\n\n${body(who)}`)
    const counts = [nLate && `${nLate} overdue`, nPending && `${nPending} pending`].filter(Boolean).join(', ')
    const summary = [nLate && `${nLate} overdue`, nPending && `${nPending} pending`].filter(Boolean).join(' and ') + ' items'
    return [{
      key: 'group', to: to.join(','), name: 'Group', subject: `${subject} (${counts})`, count: nLate + nPending,
      message: `Hi all,\nPlease find commscal's pending report summery.
      \n${intro}${summary} across ${people.length} ${people.length === 1 ? 'person' : 'people'}: Pleae attend them and mark as posted if already posted \n\n`
      
        + sections.join(`\n\n\n${'═'.repeat(28)}\n\n`) + footer,
    }]
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [posts, overduePosts, mode, people, subject, note, to, title])

  const toSend = drafts.filter((d) => !skip.has(d.key))
  const badCc = cc.filter((e) => !isValidEmail(e))
  const badTo = mode === 'group' ? to.filter((e) => !isValidEmail(e)) : []
  const loaded = !!posts && !!overduePosts
  const toggleSkip = (key: string) =>
    setSkip((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n })
  const canSend = !sending && loaded && toSend.length > 0 && !badCc.length && !badTo.length
    && (mode === 'individual' || to.length > 0) && !!subject.trim()
  const done = Object.values(status).filter((s) => s.state === 'sent').length
  const failed = Object.values(status).filter((s) => s.state === 'failed').length
  const finished = !sending && done + failed > 0

  const send = async () => {
    if (!canSend) return
    const list = toSend.filter((d) => status[d.key]?.state !== 'sent') // a retry skips those already sent
    setSending(true)
    for (const d of list) {
      setStatus((s) => ({ ...s, [d.key]: { state: 'sending' } }))
      try {
        await sendMail({ to: d.to, cc: cc.join(','), subject: d.subject, message: d.message })
        setStatus((s) => ({ ...s, [d.key]: { state: 'sent' } }))
      } catch (e) {
        setStatus((s) => ({ ...s, [d.key]: { state: 'failed', error: e instanceof Error ? e.message : 'Failed' } }))
      }
    }
    setSending(false)
    // remember typed addresses for autocomplete next time
    const typed = [...cc, ...(mode === 'group' ? to : [])]
    if (typed.length) setDoc(RECIPIENTS_DOC, { emails: arrayUnion(...typed) }, { merge: true }).catch(console.error)
  }

  const badge = (key: string) => {
    const s = status[key]
    if (!s) return null
    const cls = { pending: 'bg-gray-100 text-gray-500', sending: 'bg-blue-100 text-blue-700', sent: 'bg-emerald-100 text-emerald-700', failed: 'bg-red-100 text-red-700' }[s.state]
    return <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${cls}`} title={s.error}>{s.state === 'sending' ? 'Sending…' : s.state === 'sent' ? 'Sent' : s.state === 'failed' ? 'Failed' : ''}</span>
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-3 sm:p-6" role="dialog" aria-modal="true" aria-label="Email pending tasks">
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={() => !sending && onClose()} />
      <div className="relative z-10 w-full max-w-3xl max-h-[92vh] bg-white rounded-2xl shadow-2xl flex flex-col">
        {/* header */}
        <div className="flex items-center justify-between p-4 border-b border-gray-100">
          <div className="flex items-center gap-2">
            <div className="w-9 h-9 rounded-xl bg-indigo-100 flex items-center justify-center"><Mail className="w-4 h-4 text-indigo-600" /></div>
            <div>
              <h2 className="font-bold text-gray-800">{mode === 'individual' ? 'Email each person' : 'Group email'}</h2>
              <p className="text-xs text-gray-400">
                {mode === 'individual'
                  ? `${people.length} ${people.length === 1 ? 'person' : 'people'}, each gets only their own ${title.toLowerCase()} tasks${includePosts ? ' and overdue posts' : ''}`
                  : `Everyone's ${title.toLowerCase()} tasks in one email`}
              </p>
            </div>
          </div>
          <button onClick={onClose} disabled={sending} className="w-8 h-8 rounded-full bg-gray-100 hover:bg-gray-200 flex items-center justify-center disabled:opacity-40" aria-label="Close">
            <X className="w-4 h-4 text-gray-500" />
          </button>
        </div>

        {/* compose */}
        <div className="p-4 space-y-2.5 border-b border-gray-100 text-sm">
          {mode === 'group' ? (
            <label className="flex items-start gap-2">
              <span className="w-14 pt-1.5 text-xs font-medium text-gray-500">To</span>
              <EmailChipInput value={to} onChange={setTo} suggestions={allSuggestions} placeholder="Email address(es)" ariaLabel="To" />
            </label>
          ) : (
            // every recipient, one email each; untick to leave someone out
            <div className="flex items-start gap-2">
              <span className="w-14 pt-1 text-xs font-medium text-gray-500">To</span>
              <div className="flex-1 flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
                {!loaded ? <span className="text-xs text-gray-400 pt-1">Loading…</span>
                  : drafts.length === 0 ? <span className="text-xs text-gray-400 pt-1">No one to email</span>
                    : drafts.map((d) => {
                      const off = skip.has(d.key)
                      return (
                        <label key={d.key} title={`${d.name}: ${plural(d.count, 'item')}`}
                          className={`inline-flex items-center gap-1 rounded-full border pl-1.5 pr-2 py-0.5 text-xs cursor-pointer select-none
                            ${off ? 'bg-gray-50 border-gray-200 text-gray-400 line-through' : 'bg-indigo-50 border-indigo-200 text-gray-800'}`}>
                          <input type="checkbox" checked={!off} disabled={sending} onChange={() => toggleSkip(d.key)} className="accent-indigo-600" />
                          {d.to}
                          <span className="text-[10px] text-gray-400">({d.count})</span>
                        </label>
                      )
                    })}
              </div>
            </div>
          )}
          <label className="flex items-start gap-2">
            <span className="w-14 pt-1.5 text-xs font-medium text-gray-500">Cc</span>
            <EmailChipInput value={cc} onChange={setCc} suggestions={allSuggestions}
              placeholder={mode === 'individual' ? 'Copied on every email (optional)' : 'Optional'} ariaLabel="Cc" />
          </label>
          <label className="flex items-center gap-2">
            <span className="w-14 text-xs font-medium text-gray-500">Subject</span>
            <input value={subject} onChange={(e) => setSubject(e.target.value)} className="flex-1 rounded-md border border-gray-200 px-2 py-1.5 text-sm outline-none focus:ring-2 focus:ring-indigo-200" />
          </label>
          <label className="flex items-start gap-2">
            <span className="w-14 pt-1.5 text-xs font-medium text-gray-500">Note</span>
            <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} placeholder="Optional message above the task list"
              className="flex-1 rounded-md border border-gray-200 px-2 py-1.5 text-sm outline-none focus:ring-2 focus:ring-indigo-200 resize-y" />
          </label>
          <label className="flex items-center gap-2 pl-16 text-xs text-gray-600 cursor-pointer select-none">
            <input type="checkbox" checked={includePosts} disabled={sending} onChange={(e) => setIncludePosts(e.target.checked)} className="accent-indigo-600" />
            Include overdue SM Cal posts (past their schedule, not posted yet)
            {overduePosts && <span className="text-gray-400">· {overduePosts.length} found</span>}
          </label>
          {(badCc.length > 0 || badTo.length > 0) && (
            <p className="text-xs text-red-600">Check these addresses: {[...badTo, ...badCc].join(', ')}</p>
          )}
        </div>

        {/* preview */}
        <div className="flex-1 overflow-y-auto p-4 bg-gray-50 space-y-3">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-400">Preview</p>
          {loadError && <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">{loadError}</p>}
          {!loaded ? (
            <p className="text-sm text-gray-400 py-8 text-center">Loading tasks and posts…</p>
          ) : drafts.length === 0 || (mode === 'group' && people.length === 0) ? (
            <p className="text-sm text-gray-400 py-8 text-center">No pending tasks to send.</p>
          ) : drafts.map((d) => {
            const off = skip.has(d.key)
            return (
              <div key={d.key} className={`bg-white rounded-xl border border-gray-200 shadow-sm ${off ? 'opacity-50' : ''}`}>
                <div className="flex items-start gap-2 px-3 py-2 border-b border-gray-100 text-xs">
                  {mode === 'individual' && (
                    <input type="checkbox" checked={!off} disabled={sending}
                      onChange={() => toggleSkip(d.key)}
                      className="mt-0.5 accent-indigo-600" aria-label={`Send to ${d.to}`} />
                  )}
                  <div className="flex-1 min-w-0 space-y-0.5">
                    <p className="truncate"><span className="text-gray-400">To:</span> <span className="text-gray-800">{d.to || <em className="text-red-500">add an address above</em>}</span></p>
                    {cc.length > 0 && <p className="truncate"><span className="text-gray-400">Cc:</span> <span className="text-gray-700">{cc.join(', ')}</span></p>}
                    <p className="truncate"><span className="text-gray-400">Subject:</span> <span className="font-medium text-gray-800">{d.subject}</span></p>
                  </div>
                  {badge(d.key)}
                </div>
                <pre className="px-3 py-2 text-xs text-gray-700 whitespace-pre-wrap font-sans leading-relaxed max-h-72 overflow-y-auto">{d.message}</pre>
                {status[d.key]?.error && <p className="px-3 pb-2 text-xs text-red-600">{status[d.key].error}</p>}
              </div>
            )
          })}
        </div>

        {/* footer */}
        <div className="flex items-center gap-3 p-4 border-t border-gray-100 bg-white rounded-b-2xl">
          <p className="text-xs text-gray-500 flex-1">
            {sending ? `Sending… ${done + failed} of ${toSend.length}`
              : finished ? `${done} sent${failed ? `, ${failed} failed` : ''}.`
                : `${toSend.length} email${toSend.length === 1 ? '' : 's'} will be sent.`}
          </p>
          <button onClick={onClose} disabled={sending} className="px-4 py-2 rounded-xl border border-gray-200 text-sm text-gray-600 hover:bg-gray-50 disabled:opacity-40">
            {finished && !failed ? 'Done' : 'Cancel'}
          </button>
          {!(finished && !failed) && (
            <button onClick={send} disabled={!canSend}
              className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-600 text-white text-sm font-medium hover:bg-indigo-700 disabled:opacity-40">
              <Send className="w-4 h-4" /> {failed ? 'Retry failed' : 'Send'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
