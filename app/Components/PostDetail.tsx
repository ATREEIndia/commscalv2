'use client'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Download, Mail, X } from 'lucide-react'
import {
  addDoc,
  arrayUnion,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
} from 'firebase/firestore'
import { equalTo, get, orderByChild, query as rtdbQuery, ref, update } from 'firebase/database'
import { auth, db, firestore } from '../firebase/firebase'
import { downloadPostMedia } from '../../lib/postMedia'
import type { SMPost, SMComment, HistoryEvent, PostActor, AppNotification } from '../smcal/types'
import { convertDriveUrl, getDriveDownloadUrl } from '../../lib/driveUrl'
import { useMediaType } from '../hooks/useMediaType'
import dayjs, { IST } from '../../lib/dayjs'
import { notify } from '../../lib/notifications'
import { emailToColor, getInitial } from '../../lib/assignColor'
import { SEED_EMAILS, useUsers } from '../constants'
import CommentThread from './CommentThread'
import HistoryLog from './HistoryLog'
import ImageSlotList from './ImageSlotList'
import PostDetailLightbox from './PostDetailLightbox'
import EmailChipInput, { isValidEmail } from './EmailChipInput'
import InstaLinksForm from './InstaLinksForm'
import { UserMyAppContext } from '../Context/MyAppContext'

// ── Status config ──────────────────────────────────────────────────────────────
const STATUS_CFG = {
  draft: { badge: 'bg-gray-100 text-gray-600 border-gray-200', icon: '✏️', label: 'Draft' },
  scheduled: { badge: 'bg-purple-100 text-purple-700 border-purple-200', icon: '🕐', label: 'Scheduled' },
  approved: { badge: 'bg-blue-100 text-blue-700 border-blue-200', icon: '✓', label: 'Approved' },
  posted: { badge: 'bg-green-100 text-green-700 border-green-200', icon: '📤', label: 'Posted' },
} as const

// ── Mail config ────────────────────────────────────────────────────────────────
// Starter suggestions shown before any mail has been sent — replace with your own
// const SEED_EMAILS: string[] = [
//   'communications@atree.org',
//   // 'someone@atree.org',
// ]

// Shared Firestore doc that remembers every address an approval mail was sent to
const RECIPIENTS_DOC_PATH = ['meta', 'mailRecipients'] as const

// ── Types ──────────────────────────────────────────────────────────────────────
interface CurrentUser {
  uid: string
  displayName: string | null
  photoURL: string | null
  email: string | null
}

interface Props {
  postId: string
  user: CurrentUser | null
  onClose: () => void
}

// ── Helpers ────────────────────────────────────────────────────────────────────
function formatIST(ts: Timestamp | null | undefined): string {
  if (!ts?.toDate) return '—'
  return dayjs(ts.toDate()).tz(IST).format('DD MMM YYYY, hh:mm A')
}

const HOOTSUITE_URL = 'https://hootsuite.com/dashboard#/home'

// Link to pre-fill in InstaLinks: the post's document URL, else the first URL in the body copy.
function postLink(post: SMPost): string {
  const doc = post.docUrl?.trim()
  if (doc && /^https?:\/\//i.test(doc)) return doc
  return post.bodyCopy?.match(/https?:\/\/[^\s)]+/i)?.[0] ?? ''
}

function shareText(post: SMPost, postId: string) {
  const url = `${window.location.origin}/smcal/${postId}`
  return `${post.title} — ${formatIST(post.scheduledAt)}\n${url}`
}

// Realtime DB mirror of the linked task. Failures are logged, never thrown,
// so a Realtime DB hiccup doesn't block the Firestore write that preceded it.
// Tasks created straight from SM Cal have no Database item — skip them rather
// than creating a partial item.
async function updateRtdbItem(taskId: string, data: Record<string, unknown>) {
  try {
    const itemRef = await findRtdbItemRef(taskId)
    if (!itemRef) return
    await update(itemRef, data)
  } catch (error) {
    console.error(error)
  }
}

// Finds the Database item for a task. Most tasks share the item's key; older
// tasks were keyed by title, so fall back to looking the item up by title.
async function findRtdbItemRef(taskId: string, title?: string) {
  const byId = ref(db, `items/${taskId}`)
  if ((await get(byId)).exists()) return byId
  if (!title) return null
  const snap = await get(rtdbQuery(ref(db, 'items'), orderByChild('title'), equalTo(title)))
  let key: string | null = null
  snap.forEach((child) => {
    key = child.key
    return true
  })
  return key ? ref(db, `items/${key}`) : null
}

// ── Media grid item ────────────────────────────────────────────────────────────
// Extracted so useMediaType (which resolves pasted-URL videos asynchronously via
// Drive metadata) can be called at this component's own top level, not inside the
// parent's .map() callback — hooks can't be called from a nested function.
function MediaGridItem({
  url, count, isSelected, onSelect, onLightbox, onEdit, index,
}: {
  url: string
  count: number
  isSelected: boolean
  onSelect: () => void
  onLightbox: () => void
  /** Opens this slide in the designer; registered users only */
  onEdit?: () => void
  index: number
}) {
  const isVideo = useMediaType(url) === 'video'
  const [previewFailed, setPreviewFailed] = useState(false)

  return (
    <div className="relative group">
      <div
        onClick={() => (isVideo ? window.open(url, '_blank', 'noopener,noreferrer') : onSelect())}
        className={`aspect-video rounded-xl overflow-hidden border-2 cursor-pointer relative transition-all
          ${isSelected
            ? 'border-blue-400 shadow-lg ring-2 ring-blue-200'
            : 'border-gray-200 hover:border-blue-300'
          }`}
      >
        {previewFailed ? (
          <div
            className={`w-full h-full flex flex-col items-center justify-center gap-1.5 p-3
              ${isVideo ? 'bg-gray-100 text-gray-400' : 'bg-gray-50'}`}
          >
            {isVideo ? (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm6 4v8l6-4-6-4z" />
              </svg>
            ) : (
              <p className="text-xs text-gray-400 text-center">Preview unavailable</p>
            )}
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              className="text-[10px] text-blue-400 underline text-center"
            >
              Open in Drive ↗
            </a>
          </div>
        ) : (
          <img
            src={convertDriveUrl(url)}
            alt={`Media ${index}`}
            className="w-full h-full object-cover"
            onError={() => setPreviewFailed(true)}
          />
        )}

        {isVideo && !previewFailed && (
          <span className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <span className="w-9 h-9 rounded-full bg-black/50 text-white flex items-center justify-center text-sm">
              ▶
            </span>
          </span>
        )}

        {/* View / Download overlay — images only; videos open in Drive on click */}
        {!isVideo && !previewFailed && (
          <div
            className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-2 px-2 py-2
              bg-gradient-to-t from-black/60 to-transparent
              md:opacity-0 md:group-hover:opacity-100 transition-opacity"
          >
            <button
              onClick={(e) => { e.stopPropagation(); onLightbox() }}
              className="text-white text-[11px] font-medium px-2.5 py-1 rounded-lg
                bg-white/20 hover:bg-white/35 backdrop-blur-sm transition-colors"
            >
              View
            </button>
            {onEdit && (
              <button
                onClick={(e) => { e.stopPropagation(); onEdit() }}
                className="hidden md:block text-white text-[11px] font-medium px-2.5 py-1 rounded-lg
                  bg-white/20 hover:bg-white/35 backdrop-blur-sm transition-colors"
                title="Edit this slide in the designer"
              >
                Edit
              </button>
            )}
            <a
              href={getDriveDownloadUrl(url)}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              className="hidden md:block text-white text-[11px] font-medium px-2.5 py-1 rounded-lg
                bg-white/20 hover:bg-white/35 backdrop-blur-sm transition-colors"
            >
              Download
            </a>
          </div>
        )}
      </div>

      {/* Comment count badge — click opens the comment panel for this slot */}
      <button
        onClick={(e) => { e.stopPropagation(); onSelect() }}
        title="Comments"
        className={`flex absolute -top-2 right-5 px-2 h-5 text-[10px] rounded-full
          items-center justify-center font-bold shadow-sm
          ${count > 0 ? 'bg-orange-500 text-white' : 'bg-gray-200 text-gray-500'}`}
      >
        Comments {count}
      </button>

      {/* Item order */}
      <div
        className="absolute -top-2 -left-2 w-5 h-5 text-[10px] rounded-full flex items-center
          justify-center font-bold shadow-sm bg-gray-200 text-gray-500"
      >
        {index}
      </div>
    </div>
  )
}

// ── Component ──────────────────────────────────────────────────────────────────
export default function PostDetail({ postId, user, onClose }: Props) {
  const router = useRouter()
  const { users } = useUsers()

  // Data
  const [post, setPost] = useState<SMPost | null>(null)
  const [comments, setComments] = useState<SMComment[]>([])
  const [history, setHistory] = useState<HistoryEvent[]>([])
  const [loading, setLoading] = useState(true)
  const [remarks, setRemarks] = useState('')


  // Edit states
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [editingSchedule, setEditingSchedule] = useState(false)
  const [scheduleDraft, setScheduleDraft] = useState('')
  const [editingBody, setEditingBody] = useState(false)
  const [bodyDraft, setBodyDraft] = useState('')
  const [editingImages, setEditingImages] = useState(false)
  const [imagesDraft, setImagesDraft] = useState<string[]>([])
  const [editingDocUrl, setEditingDocUrl] = useState(false)
  const [docUrlDraft, setDocUrlDraft] = useState('')
  const [editingSource, setEditingSource] = useState(false)
  const [sourceDraft, setSourceDraft] = useState('')
  const [uploadingSource, setUploadingSource] = useState(false)
  const [sourceError, setSourceError] = useState('')
  const [sourceTooLarge, setSourceTooLarge] = useState(false)
  const [postFolderUrl, setPostFolderUrl] = useState('')
  const [openingFolder, setOpeningFolder] = useState(false)
  const sourceInputRef = useRef<HTMLInputElement>(null)
  const [saving, setSaving] = useState(false)
  const [approving, setApproving] = useState(false)
  const [statusSaving, setStatusSaving] = useState<SMPost['status'] | null>(null)
  const [statusError, setStatusError] = useState('')
  const [showInstaPrompt, setShowInstaPrompt] = useState(false)
  const [copyFallback, setCopyFallback] = useState(false)
  const [preparingMedia, setPreparingMedia] = useState(false)
  const [askDownload, setAskDownload] = useState(false)
  const [postingDone, setPostingDone] = useState<{ failed: string[]; tabBlocked: boolean } | null>(null)
  // Log/notification writes still running after a status change; awaited before leaving the page.
  const pendingAfterStatus = useRef<Promise<unknown>>(Promise.resolve())

  // UI
  const [selectedImg, setSelectedImg] = useState<number | null>(null)
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [showAssignMenu, setShowAssignMenu] = useState(false)
  const [copied, setCopied] = useState(false)

  // Mail
  const [showMailDraft, setShowMailDraft] = useState(false)
  const [mailTo, setMailTo] = useState<string[]>([])
  const [mailCc, setMailCc] = useState<string[]>([])
  const [mailMessage, setMailMessage] = useState('')
  const [sendingMail, setSendingMail] = useState(false)
  const [savedEmails, setSavedEmails] = useState<string[]>([])

  // ── Derived (safe before early returns) ──────────────────────────────────────
  const isMember = useMemo(
    () => users.some((u) => u.email === user?.email),
    [users, user?.email]
  )
  // Guests with view-only SM Cal access see the post but can't change or comment on it.
  const { isGuest, access } = UserMyAppContext()
  const readOnly = isGuest && access('smcal') !== 'edit'
  const isRegUser = isMember && !readOnly
  const commentUser = readOnly ? null : user
  const mailSent = useMemo(() => history.some((h) => h.type === 'mail_sent'), [history])

  // Seed + registered users + previously used, de-duplicated (case-insensitive)
  const emailSuggestions = useMemo(() => {
    const seen = new Map<string, string>()
    for (const e of [...savedEmails, ...users.map((u) => u.email), ...SEED_EMAILS]) {
      if (e && !seen.has(e.toLowerCase())) seen.set(e.toLowerCase(), e)
    }
    return [...seen.values()]
  }, [savedEmails, users])

  // ── Firestore listeners ──────────────────────────────────────────────────────
  useEffect(() => {
    const unsub = onSnapshot(doc(firestore, 'posts', postId), (snap) => {
      setPost(snap.exists() ? ({ id: snap.id, ...snap.data() } as SMPost) : null)
      setLoading(false)
    })
    return () => unsub()
  }, [postId])

  // Remarks live on the source task, not the post
  const sourceTaskId = post?.sourceTaskId
  useEffect(() => {
    if (!sourceTaskId) {
      setRemarks('')
      return
    }
    const unsub = onSnapshot(
      doc(firestore, 'tasks', sourceTaskId),
      (snap) => setRemarks((snap.data()?.remarks as string | undefined) ?? ''),
      (err) => console.error('task remarks listener:', err)
    )
    return () => unsub()
  }, [sourceTaskId])

  useEffect(() => {
    const q = query(collection(firestore, 'posts', postId, 'comments'), orderBy('createdAt', 'asc'))
    const unsub = onSnapshot(q, (snap) =>
      setComments(snap.docs.map((d) => ({ id: d.id, ...d.data() } as SMComment)))
    )
    return () => unsub()
  }, [postId])

  useEffect(() => {
    const q = query(collection(firestore, 'posts', postId, 'history'), orderBy('timestamp', 'desc'))
    const unsub = onSnapshot(q, (snap) =>
      setHistory(snap.docs.map((d) => ({ id: d.id, ...d.data() } as HistoryEvent)))
    )
    return () => unsub()
  }, [postId])

  // Slides made in the built-in designer: each design page records the slide
  // image it last exported, so only those slides get an Edit option.
  const [designedSlides, setDesignedSlides] = useState<Set<string>>(new Set())
  useEffect(() => {
    if (!isRegUser) return
    const unsub = onSnapshot(
      collection(firestore, 'posts', postId, 'designPages'),
      (snap) => setDesignedSlides(new Set(
        snap.docs.map((d) => d.data().imageUrl as string | undefined).filter((u): u is string => !!u)
      )),
      (err) => console.error('designPages listener:', err)
    )
    return () => unsub()
  }, [postId, isRegUser])
  const canEditSlide = (url: string | undefined) => isRegUser && !!url && designedSlides.has(url)

  useEffect(() => {
    const unsub = onSnapshot(
      doc(firestore, ...RECIPIENTS_DOC_PATH),
      (snap) => setSavedEmails((snap.data()?.emails as string[] | undefined) ?? []),
      (err) => console.error('mailRecipients listener:', err)
    )
    return () => unsub()
  }, [])

  // ── Loading / not found ──────────────────────────────────────────────────────
  if (loading) {
    return (
      <div className="fixed inset-0 z-50 bg-white flex items-center justify-center">
        <p className="text-gray-400 text-sm animate-pulse">Loading post…</p>
      </div>
    )
  }

  if (!post) {
    return (
      <div className="fixed inset-0 z-50 bg-white flex items-center justify-center">
        <div className="text-center">
          <p className="text-gray-500 text-sm mb-3">Post not found.</p>
          <button onClick={() => router.push('/')} className="text-sm text-blue-500 hover:underline">
            ← Back
          </button>
        </div>
      </div>
    )
  }

  // ── Derived values ───────────────────────────────────────────────────────────
  // Assignee acts as "creator" for permission purposes; falls back to createdBy for
  // legacy posts that predate the assignedTo field.
  const isAssignee = !readOnly && (post.assignedTo
    ? post.assignedTo === user?.email
    : post.createdBy?.uid === user?.uid)
  const isAdmin = users.find((u) => u.email === user?.email)?.role === 'admin'
  // Source file field: admins and editors.
  const myRole = String(users.find((u) => u.email === user?.email)?.role ?? '').toLowerCase()
  const canManageSource = !readOnly && (myRole === 'admin' || myRole === 'editor')
  const cfg = STATUS_CFG[post.status] ?? STATUS_CFG.draft
  const myApproval = (post.approvedBy || []).find((a) => a.uid === user?.uid)
  const hasApproval = (post.approvedBy?.length ?? 0) > 0
  // Assignee always; any registered user once the post has left draft
  // (approved, scheduled or posted).
  const canChangeStatus =
    !!user && isRegUser && (isAssignee || post.status !== 'draft')

  const actor: PostActor = {
    uid: user?.uid || '',
    name: user?.displayName || 'User',
    photoURL: user?.photoURL || '',
    email: user?.email || '',
  }

  const notifyActor = {
    email: user?.email || '',
    name: user?.displayName || 'User',
    photoURL: user?.photoURL || '',
  }

  // Recipients for post-level notifications: creator + current assignee
  const ownerRecipients = [post.createdBy?.email, post.assignedTo]

  const notifyOwners = (type: AppNotification['type'], message: string) =>
    notify({
      recipients: ownerRecipients,
      actor: notifyActor,
      type,
      postId,
      postTitle: post.title,
      message,
    })

  const unresolvedFor = (target: string) =>
    comments.filter((c) => c.target === target && !c.resolved).length

  const approvalLabel = () => {
    const approvers = post.approvedBy || []
    if (approvers.length === 0) return null
    if (approvers.length === 1) return `Approved by ${approvers[0].name}`
    if (approvers.length === 2) return `Approved by ${approvers[0].name} and ${approvers[1].name}`
    const rest = approvers.length - 2
    return `Approved by ${approvers[0].name}, ${approvers[1].name}, and ${rest} other${rest > 1 ? 's' : ''}`
  }

  // ── History logger ───────────────────────────────────────────────────────────
  const log = (type: HistoryEvent['type'], before?: string, after?: string) =>
    addDoc(collection(firestore, 'posts', postId, 'history'), {
      type,
      actor,
      timestamp: serverTimestamp(),
      ...(before !== undefined ? { before } : {}),
      ...(after !== undefined ? { after } : {}),
    })

  // ── Share link ───────────────────────────────────────────────────────────────
  const copyShareLink = () => {
    navigator.clipboard.writeText(shareText(post, postId)).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    })
  }

  // ── Mail ─────────────────────────────────────────────────────────────────────
  const toggleMailDraft = () => {
    if (!showMailDraft) {
      // Fresh default message each time the panel opens
      setMailMessage(
        `Hi\nThe Post is ready. Please find the schedule and review the post using the link.\n\n${shareText(post, postId)}`
      )
    }
    setShowMailDraft((v) => !v)
  }

  const handleSendMail = async () => {
    const toList = mailTo
    // If someone other than the assignee sends the request, cc the assignee
    // (unless they're already in To/Cc).
    const assignee = post.assignedTo?.trim()
    const alreadyIncluded = (email: string) =>
      [...toList, ...mailCc].some((e) => e.toLowerCase() === email.toLowerCase())
    const ccList =
      assignee &&
      assignee.toLowerCase() !== (user?.email || '').toLowerCase() &&
      !alreadyIncluded(assignee)
        ? [...mailCc, assignee]
        : mailCc

    const invalid = [...toList, ...ccList].filter((e) => !isValidEmail(e))

    if (toList.length === 0) { alert('Add at least one recipient.'); return }
    if (invalid.length) { alert(`Check these addresses: ${invalid.join(', ')}`); return }

    setSendingMail(true)
    try {
      const url = process.env.NEXT_PUBLIC_MAIL_SCRIPT
      if (!url) throw new Error('NEXT_PUBLIC_MAIL_SCRIPT env var is not set')

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' }, // avoids CORS preflight on Apps Script
        body: JSON.stringify({
          to: toList.join(','),
          user: user?.email,
          cc: ccList.join(','),
          subject: `SM Approval Request: ${post.title}`,
          message: mailMessage,
        }),
      })
      // Apps Script returns an HTML page (not JSON) when the deployment is private,
      // the URL is wrong, or the script throws — read as text so we can show why.
      const raw = await res.text()
      let result: { success?: boolean; error?: string }
      try {
        result = JSON.parse(raw)
      } catch {
        const title = raw.match(/<title>(.*?)<\/title>/i)?.[1]
        console.error('Mail script returned non-JSON:', res.status, raw.slice(0, 500))
        throw new Error(
          `Mail script returned an HTML page instead of JSON (HTTP ${res.status}${title ? `: ${title}` : ''}). ` +
          'Check the deployment URL and that access is set to "Anyone".'
        )
      }
      if (!result.success) throw new Error(result.error || 'Mail script reported a failure')

      // Remember these addresses for autocomplete (non-blocking)
      setDoc(
        doc(firestore, ...RECIPIENTS_DOC_PATH),
        { emails: arrayUnion(...toList, ...ccList) },
        { merge: true }
      ).catch(console.error)

      await log(
        'mail_sent',
        undefined,
        `To: ${toList.join(', ')}${ccList.length ? `, Cc: ${ccList.join(', ')}` : ''}`
      )
      await notifyOwners('post_edited', `${actor.name} sent an approval email for "${post.title}"`)

      setShowMailDraft(false)
    } catch (err) {
      console.error(err)
      alert(`Failed to send email.\n${err instanceof Error ? err.message : ''}`)
    } finally {
      setSendingMail(false)
    }
  }

  // ── Saves ────────────────────────────────────────────────────────────────────
  const saveTitle = async () => {
    const next = titleDraft.trim()
    if (!next || next === post.title) { setEditingTitle(false); return }
    setSaving(true)
    try {
      await updateDoc(doc(firestore, 'posts', postId), { title: next })
      await log('title_edit', post.title, next)
      await notifyOwners('post_edited', `${actor.name} changed the title of "${post.title}"`)
      // Rename the Drive subfolder to match the new title (fire-and-forget)
      fetch('/api/rename-sm-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ postId, newTitle: next }),
      }).catch(() => {})
      setEditingTitle(false)
    } finally {
      setSaving(false)
    }
  }

  const saveSchedule = async () => {
    setSaving(true)
    try {
      const newDate = dayjs.tz(scheduleDraft, IST).toDate()
      const before = formatIST(post.scheduledAt)
      const after = dayjs.tz(scheduleDraft, IST).format('DD MMM YYYY, hh:mm A')
      const deadline = dayjs.tz(newDate, IST).format('YYYY-MM-DD')

      await updateDoc(doc(firestore, 'posts', postId), { scheduledAt: Timestamp.fromDate(newDate) })
      if (post.sourceTaskId) {
        await updateDoc(doc(firestore, 'tasks', post.sourceTaskId), { deadline })
        await updateRtdbItem(post.sourceTaskId, { deadline })
      }

      await log('schedule_changed', before, after)
      await notifyOwners('post_edited', `${actor.name} rescheduled "${post.title}"\n${before} ➜ ${after}`)
      setEditingSchedule(false)
    } finally {
      setSaving(false)
    }
  }

  const saveBody = async () => {
    if (bodyDraft === post.bodyCopy) { setEditingBody(false); return }
    setSaving(true)
    try {
      await updateDoc(doc(firestore, 'posts', postId), { bodyCopy: bodyDraft })
      await log('body_edit', post.bodyCopy, bodyDraft)
      await notifyOwners('post_edited', `${actor.name} edited the body copy of "${post.title}"`)
      setEditingBody(false)
    } finally {
      setSaving(false)
    }
  }

  const saveImages = async (urls: string[] = imagesDraft) => {
    setSaving(true)
    try {
      const current = post.images || []
      const trimmed = urls.filter((u) => u.trim())
      const oldSet = new Set(current)
      const newSet = new Set(trimmed)
      const added = trimmed.filter((u) => !oldSet.has(u))
      const removed = current.filter((u) => !newSet.has(u))
      // Reorder = URLs present in both old and new, but in a different order
      const oldKept = current.filter((u) => newSet.has(u))
      const newKept = trimmed.filter((u) => oldSet.has(u))
      const reordered = oldKept.length === newKept.length && oldKept.some((u, i) => u !== newKept[i])

      await updateDoc(doc(firestore, 'posts', postId), { images: trimmed })
      for (const url of added) await log('image_added', undefined, url)
      for (const url of removed) await log('image_removed', url, undefined)
      if (reordered) await log('image_reordered', JSON.stringify(oldKept), JSON.stringify(newKept))
      if (added.length || removed.length || reordered) {
        await notifyOwners('post_edited', `${actor.name} updated the images of "${post.title}"`)
      }
      setEditingImages(false)
    } finally {
      setSaving(false)
    }
  }

  const saveDocUrl = async () => {
    const trimmed = docUrlDraft.trim()
    if (trimmed === (post.docUrl || '')) { setEditingDocUrl(false); return }
    setSaving(true)
    try {
      await updateDoc(doc(firestore, 'posts', postId), { docUrl: trimmed })
      await log('doc_url_edit', post.docUrl || '', trimmed)
      await notifyOwners('post_edited', `${actor.name} updated the document URL of "${post.title}"`)
      setEditingDocUrl(false)
    } finally {
      setSaving(false)
    }
  }

  // ── Designer ────────────────────────────────────────────────────────────────
  // Opens /smcal/{id}/design (optionally on one slide) in a new tab. The design
  // link becomes the post's source file if it doesn't have one yet.
  const openDesigner = (slide?: number) => {
    const path = `/smcal/${postId}/design${slide !== undefined ? `?slide=${slide}` : ''}`
    window.open(path, '_blank')
    if (!post.sourceFileUrl) {
      updateDoc(doc(firestore, 'posts', postId), { sourceFileUrl: `${window.location.origin}/smcal/${postId}/design` })
        .then(() => log('source_file_edit'))
        .catch((err) => console.error('Saving design link failed:', err))
    }
  }

  // ── Source file (admins only) ────────────────────────────────────────────────
  // The URL itself isn't written to history, which every viewer can read.
  const saveSourceUrl = async (url: string) => {
    const trimmed = url.trim()
    if (trimmed === (post.sourceFileUrl || '')) { setEditingSource(false); return }
    setSaving(true)
    setSourceError('')
    try {
      await updateDoc(doc(firestore, 'posts', postId), { sourceFileUrl: trimmed ? trimmed : deleteField() })
      await log('source_file_edit')
      setEditingSource(false)
    } catch (err) {
      console.error('Saving source file failed:', err)
      setSourceError('Could not save the source file link. Please try again.')
    } finally {
      setSaving(false)
    }
  }

  // Opens the post's Drive folder (created if needed), for files too large to upload here.
  // The tab is opened before the request so the browser doesn't block it as a popup.
  const openPostFolder = async () => {
    if (postFolderUrl) { window.open(postFolderUrl, '_blank', 'noopener'); return }
    const tab = window.open('', '_blank')
    setOpeningFolder(true)
    try {
      const idToken = await auth.currentUser?.getIdToken()
      const res = await fetch('/api/sm-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}) },
        body: JSON.stringify({ postId, postTitle: post.title || 'untitled' }),
      })
      const data = await res.json().catch(() => ({} as Record<string, unknown>))
      if (!res.ok || !data.url) throw new Error((data.error as string) || 'Could not open the Drive folder.')
      setPostFolderUrl(data.url as string)
      if (tab) { tab.opener = null; tab.location.href = data.url as string } else window.open(data.url as string, '_blank', 'noopener')
    } catch (err) {
      tab?.close()
      setSourceError(err instanceof Error ? err.message : 'Could not open the Drive folder.')
    } finally {
      setOpeningFolder(false)
    }
  }

  // Uploads into the post's Drive folder (same one as the images), then saves the link.
  const uploadSource = async (file: File) => {
    setSourceTooLarge(false)
    if (file.size > 25 * 1024 * 1024) {
      setSourceTooLarge(true)
      setSourceError(`This file is ${(file.size / (1024 * 1024)).toFixed(1)} MB, over the 25 MB upload limit. Put it in the post's Drive folder, then paste its link with ✎.`)
      return
    }
    setUploadingSource(true)
    setSourceError('')
    try {
      const idToken = await auth.currentUser?.getIdToken()
      const fd = new FormData()
      fd.append('file', file)
      fd.append('fileName', file.name)
      fd.append('postId', postId)
      fd.append('postTitle', post.title || 'untitled')
      fd.append('kind', 'source')
      const res = await fetch('/api/upload-sm', {
        method: 'POST',
        body: fd,
        headers: idToken ? { Authorization: `Bearer ${idToken}` } : {},
      })
      const data = await res.json().catch(() => ({} as Record<string, unknown>))
      if (!res.ok || !data.filelink) {
        // Too large for the server (its own limit, or the hosting request limit): point to the folder.
        if (res.status === 413 || data.folderUrl) {
          if (data.folderUrl) setPostFolderUrl(data.folderUrl as string)
          setSourceTooLarge(true)
          throw new Error("This file is too large to upload here. Put it in the post's Drive folder, then paste its link with ✎.")
        }
        throw new Error((data.error as string) || `Upload failed (HTTP ${res.status})`)
      }
      await saveSourceUrl(data.filelink as string)
    } catch (err) {
      setSourceError(err instanceof Error ? err.message : 'Upload failed. Please try again.')
    } finally {
      setUploadingSource(false)
    }
  }

  // ── Approve / revoke ─────────────────────────────────────────────────────────
  // Runs in a transaction on the latest approvedBy/status so concurrent approvals
  // don't overwrite each other.
  // The intent (approve vs revoke) is taken from what the user saw when clicking,
  // and the transaction is a no-op if the post is already in that state. Together
  // with the `approving` guard this stops rapid clicks from flip-flopping.
  const toggleApprove = async () => {
    if (!user || approving) return
    const wantApproved = !myApproval
    setApproving(true)
    try {
      await applyApproval(wantApproved)
    } finally {
      setApproving(false)
    }
  }

  const applyApproval = async (wantApproved: boolean) => {
    if (!user) return
    const postRef = doc(firestore, 'posts', postId)
    const result = await runTransaction(firestore, async (tx) => {
      const snap = await tx.get(postRef)
      if (!snap.exists()) return null
      const current = snap.data() as SMPost
      const approvedBy = current.approvedBy || []
      const prevStatus = current.status
      const alreadyApproved = approvedBy.some((a) => a.uid === user.uid)
      if (alreadyApproved === wantApproved) return null

      if (alreadyApproved) {
        const newApprovedBy = approvedBy.filter((a) => a.uid !== user.uid)
        // Without any approval the post can't stay approved/scheduled/posted.
        const newStatus: SMPost['status'] = newApprovedBy.length === 0 ? 'draft' : prevStatus
        tx.update(postRef, { approvedBy: newApprovedBy, status: newStatus })
        return { revoked: true, prevStatus, newStatus }
      }

      const approval = {
        uid: user.uid,
        name: user.displayName || 'User',
        photoURL: user.photoURL || '',
        approvedAt: Timestamp.now(),
      }
      // Only a draft moves forward to approved; never pull scheduled/posted back.
      const newStatus: SMPost['status'] = prevStatus === 'draft' ? 'approved' : prevStatus
      tx.update(postRef, { approvedBy: [...approvedBy, approval], status: newStatus })
      return { revoked: false, prevStatus, newStatus }
    })
    if (!result) return

    if (result.revoked) {
      await log('approval_reverted')
      await notifyOwners('approval_reverted', `${actor.name} revoked their approval on "${post.title}"`)
    } else {
      await log('approved')
      await notifyOwners('post_approved', `${actor.name} approved "${post.title}"`)
    }
    if (result.newStatus !== result.prevStatus) {
      await log('status_changed', result.prevStatus, result.newStatus)
      await syncTaskStatus(result.prevStatus, result.newStatus).catch(console.error)
    }
  }

  // ── Status change ────────────────────────────────────────────────────────────
  // The linked task and Database item are updated first; the post's status only
  // changes (and the UI only shows it) once both have succeeded.
  const setStatus = async (status: SMPost['status']) => {
    if (statusSaving) return
    if ((status === 'scheduled' || status === 'posted') && !hasApproval) return
    const prev = post.status
    setStatusSaving(status)
    setStatusError('')
    let linkedUpdated = false
    try {
      await syncTaskStatus(prev, status)
      linkedUpdated = true
      // A post sent back to draft needs to be approved again.
      await updateDoc(doc(firestore, 'posts', postId), {
        status,
        ...(status === 'draft' ? { approvedBy: [] } : {}),
      })
    } catch (error) {
      console.error('Status change failed:', error)
      // Post update failed after the task/Database changed: put them back.
      if (linkedUpdated) await syncTaskStatus(status, prev).catch(console.error)
      setStatusError(`Couldn't change the status to ${STATUS_CFG[status]?.label ?? status}. Nothing was changed. Please try again.`)
      return
    } finally {
      setStatusSaving(null)
    }

    // Database and task are updated: now offer InstaLinks.
    if (status === 'posted') setShowInstaPrompt(true)

    // Log and notifications are best effort; the status change itself is done.
    const after = (async () => {
      await log('status_changed', prev, status).catch(console.error)
      await notifyOwners('status_changed', `${actor.name} changed the status of "${post.title}" from ${prev} to ${status}`).catch(console.error)
    })()
    pendingAfterStatus.current = after
    await after
  }

  // Closing the InstaLinks prompt (added or skipped): copy the body copy, ask
  // whether to download the post's media, then open Hootsuite. The copy runs
  // first, while the click still allows it.
  const finishPosting = async () => {
    setShowInstaPrompt(false)
    try {
      await navigator.clipboard.writeText(post.bodyCopy || '')
    } catch (error) {
      console.error('Clipboard write failed:', error)
      setCopyFallback(true)
      return
    }
    setCopyFallback(false)

    if ((post.images || []).some((u) => u.trim())) setAskDownload(true)
    else await continuePosting(false)
  }

  // Called from the download dialog (or directly when there is no media).
  const continuePosting = async (download: boolean) => {
    setAskDownload(false)

    // Download the post's media (zip, plus a combined PDF when there are several images).
    let failed: string[] = []
    if (download) {
      setPreparingMedia(true)
      try {
        const urls = (post.images || []).filter((u) => u.trim())
        const idToken = (await auth.currentUser?.getIdToken()) ?? ''
        failed = await downloadPostMedia(post.title, urls, idToken)
      } catch (error) {
        console.error('Preparing media failed:', error)
        failed = post.images || []
      } finally {
        setPreparingMedia(false)
      }
    }

    await pendingAfterStatus.current.catch(() => {})

    // Opening a tab this long after the click may be blocked; then offer a button.
    const tab = window.open(HOOTSUITE_URL, '_blank')
    if (tab) tab.opener = null
    if (!tab || failed.length) setPostingDone({ failed, tabBlocked: !tab })
  }

  // Syncs the linked task and Database item when a post moves to or from posted.
  // Throws if a write fails. A missing task (deleted via the /database cleanup
  // flow) or a task without a Database item is a clean state — skipped.
  const syncTaskStatus = async (prev: SMPost['status'], status: SMPost['status']) => {
    if (!post.sourceTaskId) return
    if (status !== 'posted' && prev !== 'posted') return
    const taskRef = doc(firestore, 'tasks', post.sourceTaskId)
    const taskSnap = await getDoc(taskRef)
    if (!taskSnap.exists()) return

    const task = taskSnap.data()
    const completedBy: string[] = Array.isArray(task.completed_by) ? task.completed_by : []
    // Credit both the person who marked it and the assignee, so the task is
    // complete for the assignee even when someone else posts it.
    const doneBy = [actor.email, post.assignedTo].filter((e): e is string => !!e)
    const itemRef = await findRtdbItemRef(post.sourceTaskId, task.title || post.title)

    if (status === 'posted') {
      await updateDoc(taskRef, {
        current_status: 'Posted',
        completed_by: Array.from(new Set([...completedBy, ...doneBy])),
      })
      if (itemRef) await update(itemRef, { sm_status: 'Posted' })
    } else {
      await updateDoc(taskRef, {
        current_status: 'Working',
        completed_by: completedBy.filter((e) => !doneBy.includes(e)),
      })
      if (itemRef) await update(itemRef, { sm_status: 'Working' })
    }
  }

  // ── Delete ───────────────────────────────────────────────────────────────────
  const handleDelete = async () => {
    // Firestore doesn't cascade deletes, so clear the subcollections first.
    // Best effort: a failure here (e.g. security rules) must not block the delete.
    for (const sub of ['comments', 'history']) {
      try {
        const snap = await getDocs(collection(firestore, 'posts', postId, sub))
        await Promise.all(snap.docs.map((d) => deleteDoc(d.ref)))
      } catch (error) {
        console.error(`Error deleting ${sub}:`, error)
      }
    }
    await deleteDoc(doc(firestore, 'posts', postId))

    if (post.sourceTaskId) {
      const taskId = post.sourceTaskId
      const taskRef = doc(firestore, 'tasks', taskId)
      const taskSnap = await getDoc(taskRef).catch(() => null)

      if (taskSnap?.data()?.createdFromSmPost) {
        // Task was created along with this post on SM Cal, so nothing else refers to it.
        await deleteDoc(taskRef).catch(console.error)
      } else {
        if (taskSnap?.exists()) {
          await updateDoc(taskRef, {
            assigned_to: [],
            current_status: 'No Post',
            linkedSmPostId: deleteField(),
          }).catch(console.error)
        }
        const itemRef = ref(db, `items/${taskId}`)
        if ((await get(itemRef).catch(() => null))?.exists()) {
          // null removes smPostId in Realtime DB
          await update(itemRef, { assigned_to: '', sm_status: 'No Post', smPostId: null }).catch(console.error)
        }
      }
    }

    const adminEmails = users.filter((u) => u.role === 'admin').map((u) => u.email)
    await notify({
      recipients: [...ownerRecipients, ...adminEmails],
      actor: notifyActor,
      type: 'post_deleted',
      postId,
      postTitle: post.title,
      message: `${actor.name} deleted the post "${post.title}"`,
    }).catch(console.error)

    onClose()
  }

  // ── Reassign ─────────────────────────────────────────────────────────────────
  const reassign = async (newEmail: string) => {
    setShowAssignMenu(false)
    if (newEmail === post.assignedTo) return

    const newName = users.find((u) => u.email === newEmail)?.displayName || newEmail
    const before = JSON.stringify({ email: post.assignedTo || '', name: post.assignedToName || '' })
    const after = JSON.stringify({ email: newEmail, name: newName })

    await updateDoc(doc(firestore, 'posts', postId), { assignedTo: newEmail, assignedToName: newName })
    if (post.sourceTaskId) {
      await updateDoc(doc(firestore, 'tasks', post.sourceTaskId), { assigned_to: [newEmail] })
      await updateRtdbItem(post.sourceTaskId, { assigned_to: newEmail })
    }

    await log('assignment_changed', before, after)
    await notify({
      recipients: [newEmail],
      actor: notifyActor,
      type: 'post_assigned',
      postId,
      postTitle: post.title,
      message: `${actor.name} assigned you to "${post.title}"`,
    })
  }

  // ── Edit starters ────────────────────────────────────────────────────────────
  const startEditTitle = () => { setTitleDraft(post.title); setEditingTitle(true) }
  const startEditSchedule = () => {
    setScheduleDraft(
      post.scheduledAt?.toDate
        ? dayjs(post.scheduledAt.toDate()).tz(IST).format('YYYY-MM-DDTHH:mm')
        : dayjs().tz(IST).format('YYYY-MM-DDTHH:mm')
    )
    setEditingSchedule(true)
  }
  const startEditBody = () => { setBodyDraft(post.bodyCopy || ''); setEditingBody(true) }
  const startEditImages = () => { setImagesDraft([...(post.images || [])]); setEditingImages(true) }
  const startEditDocUrl = () => { setDocUrlDraft(post.docUrl || ''); setEditingDocUrl(true) }

  const mailInputClass =
    'w-full min-w-0 rounded-md border border-amber-200 px-2 py-1.5 text-sm ' +
    'focus:outline-none focus:ring-2 focus:ring-amber-300 bg-white'

  // ─────────────────────────────────────────────────────────────────────────────
  return (
    <div className="fixed inset-0 z-50 bg-white overflow-auto">
      {/* ── Sticky header ── */}
      <div className="sticky top-0 z-10 bg-white border-b border-gray-200 px-4 sm:px-6 py-3">
        <div className="max-w-5xl mx-auto flex flex-wrap items-center gap-2 sm:gap-4">
          <button
            onClick={() => (isMember ? onClose() : router.push('/'))}
            className="text-sm text-gray-500 hover:text-gray-800 transition-colors flex-shrink-0"
          >
            ← Back
          </button>

          {/* Title (editable) */}
          <div className="flex items-center gap-2 flex-1 min-w-0 justify-center">
            {editingTitle ? (
              <>
                <input
                  className="flex-1 border border-blue-300 rounded-lg px-3 py-1.5 text-base font-bold
                    focus:outline-none focus:ring-2 focus:ring-blue-300 max-w-lg"
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') saveTitle()
                    if (e.key === 'Escape') setEditingTitle(false)
                  }}
                  autoFocus
                />
                <button
                  onClick={saveTitle}
                  disabled={saving}
                  className="text-xs bg-blue-600 text-white px-3 py-1.5 rounded-lg hover:bg-blue-700 disabled:opacity-50"
                >
                  Save
                </button>
                <button onClick={() => setEditingTitle(false)} className="text-xs text-gray-400 hover:text-gray-600">
                  Cancel
                </button>
              </>
            ) : (
              <>
                <h1 className="text-lg font-bold text-gray-900 truncate">{post.title}</h1>
                {isRegUser && (
                  <button
                    onClick={startEditTitle}
                    className="text-gray-300 hover:text-gray-600 flex-shrink-0 text-base"
                    title="Edit title"
                  >
                    ✎
                  </button>
                )}
              </>
            )}
          </div>

          <span className={`px-3 py-1 text-xs rounded-full border font-medium flex-shrink-0 ${cfg.badge}`}>
            {cfg.icon} {cfg.label}
          </span>

          <button
            onClick={copyShareLink}
            title="Copy shareable link"
            className="flex-shrink-0 text-xs px-3 py-1.5 rounded-lg border border-gray-200 bg-gray-50
              hover:bg-gray-100 text-gray-500 hover:text-gray-700 transition-colors whitespace-nowrap"
          >
            {copied ? '✓ Copied' : '🔗 link'}
          </button>

          {/* Mail for approval */}
          {isRegUser && (
            <div className="flex flex-col relative w-full sm:w-auto">
              <button
                onClick={toggleMailDraft}
                title="Send Mail"
                className={`flex-shrink-0 flex items-center gap-1.5 text-xs px-2.5 sm:px-3 py-1.5 rounded-lg border
                  ${mailSent
                    ? 'border-green-200 bg-green-50 hover:bg-green-100'
                    : 'border-gray-200 bg-gray-50 hover:bg-gray-100 text-gray-500 hover:text-gray-700'
                  } transition-colors whitespace-nowrap w-fit max-w-full`}
              >
                <Mail className={`w-3.5 h-3.5 flex-shrink-0 ${mailSent ? 'text-green-600' : ''}`} />
                <span className="truncate">
                  <span className="hidden sm:inline">
                    {mailSent ? 'Resend Email for Approval' : 'Mail for Approval'}
                  </span>
                  <span className="inline sm:hidden">{mailSent ? 'Resend' : 'Mail'}</span>
                </span>
              </button>

              {showMailDraft && (
                <div
                  className="absolute left-0 right-0 sm:right-auto top-full mt-2 z-10
                    w-[calc(100vw-3rem)] sm:w-96 max-w-96 text-sm p-3 sm:p-4 flex flex-col gap-2
                    bg-amber-50 border border-amber-200 rounded-lg shadow-lg"
                >
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="font-medium text-gray-800 text-sm sm:text-base">Share mail for Approval</h2>
                    <button
                      onClick={() => setShowMailDraft(false)}
                      className="text-gray-400 hover:text-gray-600 flex-shrink-0"
                      title="Close"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>

                  <div className="flex items-center gap-2">
                    <p className="flex-shrink-0 w-6 pt-2 self-start text-xs sm:text-sm text-gray-600">To:</p>
                    <EmailChipInput
                      value={mailTo}
                      onChange={setMailTo}
                      suggestions={emailSuggestions}
                      placeholder="Recipient email(s)"
                      ariaLabel="To"
                    />
                  </div>

                  <div className="flex items-center gap-2">
                    <p className="flex-shrink-0 w-6 pt-2 self-start text-xs sm:text-sm text-gray-600">Cc:</p>
                    <EmailChipInput
                      value={mailCc}
                      onChange={setMailCc}
                      suggestions={emailSuggestions}
                      placeholder="optional"
                      ariaLabel="Cc"
                    />
                  </div>

                  <p className="text-[11px] sm:text-xs p-2 bg-amber-100 rounded-md break-words">
                    Press Enter or
                    comma after each address.
                  </p>

                  <textarea
                    value={mailMessage}
                    onChange={(e) => setMailMessage(e.target.value)}
                    placeholder="Message"
                    rows={4}
                    className={`${mailInputClass} resize-none`}
                  />

                  <button
                    onClick={handleSendMail}
                    disabled={sendingMail}
                    className="self-end text-xs px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600
                      text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {sendingMail ? 'Sending…' : 'Send'}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* ── Page content ── */}
      <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6 space-y-8 pb-16">
        {/* ── Meta card ── */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 bg-gray-50 rounded-2xl p-5 border border-gray-100">
          {/* Scheduled */}
          <div>
            <p className="text-[10px] font-semibold text-gray-400 uppercase tracking-widest mb-1">Scheduled (IST)</p>
            {editingSchedule ? (
              <div className="flex items-center gap-2 flex-wrap">
                <input
                  type="datetime-local"
                  className="border border-blue-300 rounded-lg px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-300"
                  value={scheduleDraft}
                  onChange={(e) => setScheduleDraft(e.target.value)}
                />
                <button
                  onClick={saveSchedule}
                  disabled={saving}
                  className="text-xs bg-blue-600 text-white px-3 py-1.5 rounded-lg hover:bg-blue-700 disabled:opacity-50"
                >
                  Save
                </button>
                <button onClick={() => setEditingSchedule(false)} className="text-xs text-gray-400 hover:text-gray-600">
                  Cancel
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <p className="text-sm font-medium text-gray-800">{formatIST(post.scheduledAt)}</p>
                {isRegUser && (
                  <button onClick={startEditSchedule} className="text-yellow-700 border w-6 h-6 border-blue-200 bg-blue-50  rounded-full cursor-pointer hover:text-gray-600 text-sm" title="Edit schedule">
                    ✎
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Creator */}
          <div>
            <p className="text-[10px] font-semibold text-gray-400 uppercase tracking-widest mb-1">Created by</p>
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-full bg-blue-100 flex items-center justify-center text-xs font-bold text-blue-600 flex-shrink-0">
                {post.createdBy?.name?.charAt(0)?.toUpperCase() ?? '?'}
              </div>
              <div>
                <p className="text-sm font-medium text-gray-800">{post.createdBy?.name}</p>
                {post.createdAt && <p className="text-[10px] text-gray-400">{formatIST(post.createdAt)}</p>}
              </div>
            </div>
          </div>

          {/* Assigned to */}
          <div className="relative">
            <p className="text-[10px] font-semibold text-gray-400 uppercase tracking-widest mb-1">Assigned to</p>
            <div
              className={`flex items-center gap-2 ${isAdmin ? 'cursor-pointer group' : ''}`}
              onClick={() => isAdmin && setShowAssignMenu((v) => !v)}
            >
              <div
                className="w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold text-white flex-shrink-0"
                style={{ backgroundColor: emailToColor(post.assignedTo || post.createdBy?.email || '') }}
                title={post.assignedToName || post.createdBy?.name}
              >
                {getInitial(post.assignedToName || post.createdBy?.name || '?')}
              </div>
              <p className="text-sm font-medium text-gray-800">{post.assignedToName || post.createdBy?.name}</p>
              {isAdmin && <span className="text-gray-300 text-xs group-hover:text-gray-500">▾</span>}
            </div>

            {showAssignMenu && (
              <div className="absolute z-20 mt-1 w-56 max-h-64 overflow-y-auto bg-white border border-gray-200 rounded-xl shadow-lg py-1">
                {users.map((u) => (
                  <button
                    key={u.email}
                    onClick={() => reassign(u.email)}
                    className={`w-full text-left px-3 py-2 text-sm hover:bg-gray-50 flex items-center gap-2
                      ${u.email === post.assignedTo ? 'bg-blue-50 text-blue-700 font-medium' : 'text-gray-700'}`}
                  >
                    <div
                      className="w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold text-white flex-shrink-0"
                      style={{ backgroundColor: emailToColor(u.email) }}
                    >
                      {getInitial(u.displayName || u.email)}
                    </div>
                    <span className="truncate">{u.displayName || u.email}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Approvals */}
          {hasApproval && (
            <div className="sm:col-span-2">
              <p className="text-[10px] font-semibold text-gray-400 uppercase tracking-widest mb-1">Approvals</p>
              <div className="flex items-center gap-3">
                <div className="flex -space-x-1.5">
                  {(post.approvedBy || []).slice(0, 4).map((a) => (
                    <div
                      key={a.uid}
                      title={a.name}
                      className="w-7 h-7 rounded-full bg-green-100 border-2 border-white flex items-center justify-center text-xs font-bold text-green-700"
                    >
                      {a.name.charAt(0).toUpperCase()}
                    </div>
                  ))}
                </div>
                <p className="text-sm text-gray-700">{approvalLabel()}</p>
              </div>
            </div>
          )}

          {/* Document URL */}
          <div className="sm:col-span-2">
            <p className="text-[10px] font-semibold text-gray-400 uppercase tracking-widest mb-1">Document URL</p>
            {editingDocUrl ? (
              <div className="flex items-center gap-2 flex-wrap">
                <input
                  className="flex-1 min-w-0 border border-blue-300 rounded-lg px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-300"
                  placeholder="https://docs.google.com/…"
                  value={docUrlDraft}
                  onChange={(e) => setDocUrlDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') saveDocUrl()
                    if (e.key === 'Escape') setEditingDocUrl(false)
                  }}
                  autoFocus
                />
                <button
                  onClick={saveDocUrl}
                  disabled={saving}
                  className="text-xs bg-blue-600 text-white px-3 py-1.5 rounded-lg hover:bg-blue-700 disabled:opacity-50"
                >
                  Save
                </button>
                <button onClick={() => setEditingDocUrl(false)} className="text-xs text-gray-400 hover:text-gray-600">
                  Cancel
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                {post.docUrl ? (
                  <a href={post.docUrl} target="_blank" rel="noopener noreferrer" className="text-sm text-blue-600 hover:underline break-all">
                    {post.docUrl}
                  </a>
                ) : (
                  <p className="text-sm text-gray-400 italic">No document linked.</p>
                )}
                {isRegUser && (
                  <button
                    onClick={startEditDocUrl}
                    className="text-gray-300 hover:text-gray-600 flex-shrink-0 text-base"
                    title="Edit document URL"
                  >
                    ✎
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Source file — admins and editors only */}
          {canManageSource && (
            <div className="sm:col-span-2">
              <p className="text-[10px] font-semibold text-gray-400 uppercase tracking-widest mb-1">
                Source file <span className="normal-case tracking-normal font-normal">(admins &amp; editors only)</span>
              </p>
              {editingSource ? (
                <div className="flex items-center gap-2 flex-wrap">
                  <input
                    className="flex-1 min-w-0 border border-blue-300 rounded-lg px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-300"
                    placeholder="Paste the source file link (Drive, Canva, Figma…)"
                    value={sourceDraft}
                    onChange={(e) => setSourceDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') saveSourceUrl(sourceDraft)
                      if (e.key === 'Escape') setEditingSource(false)
                    }}
                    autoFocus
                  />
                  <button
                    onClick={() => saveSourceUrl(sourceDraft)}
                    disabled={saving}
                    className="text-xs bg-blue-600 text-white px-3 py-1.5 rounded-lg hover:bg-blue-700 disabled:opacity-50"
                  >
                    Save
                  </button>
                  <button onClick={() => setEditingSource(false)} className="text-xs text-gray-400 hover:text-gray-600">
                    Cancel
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-2 flex-wrap">
                  {post.sourceFileUrl ? (
                    <a href={post.sourceFileUrl} target="_blank" rel="noopener noreferrer" className="text-sm text-blue-600 hover:underline break-all">
                      {post.sourceFileUrl}
                    </a>
                  ) : (
                    <p onClick={() => { setSourceDraft(post.sourceFileUrl || ''); setSourceError(''); setEditingSource(true) }}  className="text-sm text-gray-400 italic">No source file added.</p>
                  )}
                  <button
                    onClick={() => { setSourceDraft(post.sourceFileUrl || ''); setSourceError(''); setEditingSource(true) }}
                    disabled={uploadingSource}
                    className="text-red-800 cursor-pointer hover:text-gray-600 flex-shrink-0 text-base disabled:opacity-40"
                    title="Paste source file link"
                  >
                    ✎
                  </button>
                  <button
                    onClick={() => { if (sourceInputRef.current) { sourceInputRef.current.value = ''; sourceInputRef.current.click() } }}
                    disabled={uploadingSource || saving}
                    className="text-xs border border-gray-200 text-gray-600 px-2.5 py-1 rounded-lg hover:bg-gray-50 disabled:opacity-50 flex-shrink-0"
                  >
                    {uploadingSource ? 'Uploading…' : post.sourceFileUrl ? 'Replace' : 'Upload'}
                  </button>
                  <button
                    onClick={openPostFolder}
                    disabled={openingFolder}
                    className="text-xs text-blue-600 hover:underline disabled:opacity-50 flex-shrink-0"
                    title="Open this post's Drive folder, e.g. for files over 25 MB"
                  >
                    {openingFolder ? 'Opening…' : 'Drive folder ↗'}
                  </button>                  <input
                    ref={sourceInputRef}
                    type="file"
                    className="hidden"
                    onChange={(e) => { const f = e.target.files?.[0]; if (f) uploadSource(f) }}
                  />
                </div>
              )}
              {sourceError && (
                <p className="mt-1 text-xs text-red-600">
                  {sourceError}
                  {sourceTooLarge && (
                    <>
                      {' '}
                      <button onClick={openPostFolder} disabled={openingFolder} className="text-blue-600 hover:underline disabled:opacity-50">
                        Open Drive folder ↗
                      </button>
                    </>
                  )}
                </p>
              )}
            </div>
          )}
        </div>

        {/* ── Remarks ── */}
        {remarks.trim() && (
          <section className='bg-amber-100 p-2 px-4 border-l-2 border-amber-500'>
            <h2 className="text-base font-bold text-gray-800 mb-3">Remarks</h2>
            <p className="text-sm text-gray-700 whitespace-pre-wrap break-words">{remarks}</p>
          </section>
        )}


         {/* ── Actions ── */}
        <section className="border-t border-gray-100 pt-6">
          <h2 className="text-base font-bold text-gray-800 mb-3">Actions</h2>
          <div className="flex flex-wrap gap-3">
            {/* Approve / revoke — anyone signed in */}
            <button
              onClick={toggleApprove}
              disabled={!user || approving}
              className={`px-4 py-2 rounded-xl text-sm font-medium border transition-all
                ${myApproval
                  ? 'bg-green-50 text-green-700 border-green-200 hover:bg-green-100'
                  : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
                } disabled:opacity-40 disabled:cursor-not-allowed`}
            >
              {approving ? 'Saving…' : myApproval ? '✓ Approved — click to revoke' : 'Approve'}
            </button>

            {/* Mark as Posted: assignee always; any registered user once out of draft */}
            {canChangeStatus && post.status !== 'posted' && (
              <button
                onClick={() => setStatus('posted')}
                disabled={!hasApproval || !!statusSaving}
                title={!hasApproval ? 'Requires at least one approval' : undefined}
                className="px-4 py-2 rounded-xl text-sm font-medium border bg-green-50 text-green-700 border-green-200
                  hover:bg-green-100 transition-all disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-green-50"
              >
                {statusSaving === 'posted' ? 'Updating…' : 'Mark as Posted'}
              </button>
            )}

            {/* Set to Scheduled: same rule as above */}
            {/* {canChangeStatus && post.status !== 'scheduled' && (
              <button
                onClick={() => setStatus('scheduled')}
                disabled={!hasApproval || !!statusSaving}
                title={!hasApproval ? 'Requires at least one approval' : undefined}
                className="px-4 py-2 rounded-xl text-sm font-medium border bg-purple-50 text-purple-700 border-purple-200
                  hover:bg-purple-100 transition-all disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-purple-50"
              >
                {statusSaving === 'scheduled' ? 'Updating…' : 'Set to Scheduled'}
              </button>
            )} */}

            {statusError && (
              <p className="w-full text-xs text-red-600 bg-red-50 border border-red-200 rounded-xl px-3 py-2 mt-1">
                {statusError}
              </p>
            )}

            {canChangeStatus && !hasApproval && (
              <p className="w-full text-xs text-amber-600 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 mt-1">
                Scheduling and posting require at least one approval.
              </p>
            )}

            {/* Revert to draft: assignee, or an admin (even once posted) */}
            {(isAssignee || (isAdmin && !readOnly)) && post.status !== 'draft' && (
              <button
                onClick={() => {
                  if (post.status === 'posted' && !window.confirm('This post is marked as Posted. Move it back to Draft? Its approvals will be cleared.')) return
                  setStatus('draft')
                }}
                disabled={!!statusSaving}
                className="px-4 py-2 rounded-xl text-sm font-medium border bg-gray-50 text-gray-600 border-gray-200 hover:bg-gray-100 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {statusSaving === 'draft' ? 'Updating…' : 'Revert to Draft'}
              </button>
            )}

            {/* Assignee-only: delete */}
            {isAssignee && (
              <>
                <button
                  onClick={() => setShowDeleteConfirm(true)}
                  className="px-4 py-2 rounded-xl text-sm font-medium border bg-red-50 text-red-600 border-red-200 hover:bg-red-100 transition-all"
                >
                  Delete Post
                </button>
              </>
            )}
          </div>
        </section>





        {/* ── Images ── */}
        <section>
          <div className="flex items-center justify-between mb-3">
            <div className='flex gap-5 items-center'>
              <h2  className="text-base font-bold text-gray-800">Images</h2>
            {isRegUser && 
            <Download onClick={finishPosting} size={15} className='active:scale-90 hover:text-blue-600 hover:font-black cursor-pointer'/>}
            {isRegUser && (
              <button
                onClick={() => openDesigner()}
                className="text-xs border border-blue-200 cursor-pointer text-blue-700 bg-blue-50 px-2.5 py-1 rounded-lg hover:bg-blue-100"
                title="Open the designer in a new tab"
              >
                🎨 Design in CommSKetch
              </button>
            )}
            </div>
            
            {editingImages ? (
              <div className="flex gap-2">
                <button
                  onClick={() => saveImages()}
                  disabled={saving}
                  className="text-sm bg-blue-600 text-white px-3 py-1.5 rounded-lg hover:bg-blue-700 disabled:opacity-50"
                >
                  {saving ? 'Saving…' : 'Save'}
                </button>
                <button
                  onClick={() => setEditingImages(false)}
                  className="text-sm text-gray-400 hover:text-gray-600 border border-gray-200 px-3 py-1.5 rounded-lg"
                >
                  Cancel
                </button>
              </div>
            ) : (
              isRegUser && (
                <button onClick={startEditImages} className="text-sm text-blue-500 hover:text-blue-700">
                  Edit Images
                </button>
              )
            )}
          </div>

          {editingImages ? (
            <div>
              <p className="text-xs text-gray-400 mb-2">
                Paste a Google Drive link or click <strong>Upload</strong> to upload directly. Uploaded files are shared and saved automatically.
              </p>
              <ImageSlotList
                initialUrls={imagesDraft}
                postId={postId}
                postTitle={post.title}
                onChange={setImagesDraft}
                onUploadsComplete={(urls) => saveImages(urls)}
              />
            </div>
          ) : (post.images?.length ?? 0) > 0 ? (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
                {(post.images || []).map((url, i) => (
                  <MediaGridItem
                    key={`${i}-${url}`}
                    index={i + 1}
                    url={url}
                    count={unresolvedFor(`image:${i}`)}
                    isSelected={selectedImg === i}
                    onSelect={() => setSelectedImg(selectedImg === i ? null : i)}
                    onLightbox={() => setLightboxIndex(i)}
                    onEdit={canEditSlide(url) ? () => openDesigner(i) : undefined}
                  />
                ))}
              </div>

              {/* Inline comment panel for selected image */}
              {selectedImg !== null && (
                <div className="mt-4 border border-blue-200 rounded-2xl overflow-hidden bg-blue-50/30 min-h-[200px]">
                  <CommentThread
                    postId={postId}
                    target={`image:${selectedImg}`}
                    comments={comments.filter((c) => c.target === `image:${selectedImg}`)}
                    currentUser={commentUser}
                    isAssignee={isAssignee}
                    title={`Comments — Image ${selectedImg + 1}`}
                    onClose={() => setSelectedImg(null)}
                    postTitle={post.title}
                    creatorEmail={post.createdBy?.email}
                    assigneeEmail={post.assignedTo}
                  />
                </div>
              )}
            </>
          ) : (
            <p className="text-sm text-gray-400 italic">
              No images added.{' '}
              {isRegUser && (
                <button onClick={startEditImages} className="text-blue-400 hover:underline not-italic">
                  Add one?
                </button>
              )}
            </p>
          )}
        </section>

        {/* ── Body + comment thread ── */}
        <section>
          <h2 className="text-base font-bold text-gray-800 mb-3">Body Copy</h2>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div>
              {editingBody ? (
                <div>
                  <textarea
                    className="w-full border border-blue-300 rounded-2xl px-4 py-3 text-sm
                      focus:outline-none focus:ring-2 focus:ring-blue-300 resize-y min-h-[180px]"
                    value={bodyDraft}
                    onChange={(e) => setBodyDraft(e.target.value)}
                    autoFocus
                  />
                  <div className="flex gap-2 mt-2">
                    <button
                      onClick={saveBody}
                      disabled={saving}
                      className="text-sm bg-blue-600 text-white px-4 py-2 rounded-xl hover:bg-blue-700 disabled:opacity-50"
                    >
                      Save
                    </button>
                    <button
                      onClick={() => setEditingBody(false)}
                      className="text-sm text-gray-400 hover:text-gray-600 border border-gray-200 px-4 py-2 rounded-xl"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <div>
                  <div
                    onClick={startEditBody}
                    className="min-h-[180px] border border-gray-200 rounded-2xl px-4 py-3 text-sm text-gray-700
                      cursor-pointer hover:border-blue-300 hover:bg-gray-50/50 transition-all break-words whitespace-pre-wrap"
                  >
                    {post.bodyCopy || <span className="text-gray-300">Click to add body copy…</span>}
                  </div>
                  <p className="text-[10px] text-gray-300 mt-1">Click to edit</p>
                </div>
              )}
            </div>

            <div className="border border-gray-200 rounded-2xl overflow-hidden bg-white min-h-[200px]">
              <CommentThread
                postId={postId}
                target="body"
                comments={comments.filter((c) => c.target === 'body')}
                currentUser={commentUser}
                isAssignee={isAssignee}
                title="Comments on body copy"
                postTitle={post.title}
                creatorEmail={post.createdBy?.email}
                assigneeEmail={post.assignedTo}
              />
            </div>
          </div>
        </section>

        {/* ── Actions ── */}
        <section className="border-t border-gray-100 pt-6">
          <h2 className="text-base font-bold text-gray-800 mb-3">Actions</h2>
          <div className="flex flex-wrap gap-3">
            {/* Approve / revoke — anyone signed in */}
            <button
              onClick={toggleApprove}
              disabled={!user || approving}
              className={`px-4 py-2 rounded-xl text-sm font-medium border transition-all
                ${myApproval
                  ? 'bg-green-50 text-green-700 border-green-200 hover:bg-green-100'
                  : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
                } disabled:opacity-40 disabled:cursor-not-allowed`}
            >
              {approving ? 'Saving…' : myApproval ? '✓ Approved — click to revoke' : 'Approve'}
            </button>

            {/* Mark as Posted: assignee always; any registered user once out of draft */}
            {canChangeStatus && post.status !== 'posted' && (
              <button
                onClick={() => setStatus('posted')}
                disabled={!hasApproval || !!statusSaving}
                title={!hasApproval ? 'Requires at least one approval' : undefined}
                className="px-4 py-2 rounded-xl text-sm font-medium border bg-green-50 text-green-700 border-green-200
                  hover:bg-green-100 transition-all disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-green-50"
              >
                {statusSaving === 'posted' ? 'Updating…' : 'Mark as Posted'}
              </button>
            )}

            {/* Set to Scheduled: same rule as above */}
            {/* {canChangeStatus && post.status !== 'scheduled' && (
              <button
                onClick={() => setStatus('scheduled')}
                disabled={!hasApproval || !!statusSaving}
                title={!hasApproval ? 'Requires at least one approval' : undefined}
                className="px-4 py-2 rounded-xl text-sm font-medium border bg-purple-50 text-purple-700 border-purple-200
                  hover:bg-purple-100 transition-all disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-purple-50"
              >
                {statusSaving === 'scheduled' ? 'Updating…' : 'Set to Scheduled'}
              </button>
            )} */}

            {statusError && (
              <p className="w-full text-xs text-red-600 bg-red-50 border border-red-200 rounded-xl px-3 py-2 mt-1">
                {statusError}
              </p>
            )}

            {canChangeStatus && !hasApproval && (
              <p className="w-full text-xs text-amber-600 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 mt-1">
                Scheduling and posting require at least one approval.
              </p>
            )}

            {/* Revert to draft: assignee, or an admin (even once posted) */}
            {(isAssignee || (isAdmin && !readOnly)) && post.status !== 'draft' && (
              <button
                onClick={() => {
                  if (post.status === 'posted' && !window.confirm('This post is marked as Posted. Move it back to Draft? Its approvals will be cleared.')) return
                  setStatus('draft')
                }}
                disabled={!!statusSaving}
                className="px-4 py-2 rounded-xl text-sm font-medium border bg-gray-50 text-gray-600 border-gray-200 hover:bg-gray-100 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {statusSaving === 'draft' ? 'Updating…' : 'Revert to Draft'}
              </button>
            )}

            {/* Assignee-only: delete */}
            {isAssignee && (
              <>
                <button
                  onClick={() => setShowDeleteConfirm(true)}
                  className="px-4 py-2 rounded-xl text-sm font-medium border bg-red-50 text-red-600 border-red-200 hover:bg-red-100 transition-all"
                >
                  Delete Post
                </button>
              </>
            )}
          </div>
        </section>

        {/* ── History ── */}
        <section className="border-t border-gray-100 pt-6">
          <h2 className="text-base font-bold text-gray-800 mb-4">History</h2>
          <HistoryLog history={history} />
        </section>
      </div>

      {/* ── Delete confirmation modal ── */}
      {showDeleteConfirm && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 backdrop-blur-sm p-4">
          <div className="bg-white rounded-2xl shadow-2xl p-6 max-w-sm w-full">
            <h3 className="font-bold text-gray-800 text-lg mb-2">Delete Post?</h3>
            <p className="text-sm text-gray-500 mb-6">
              This will permanently delete <strong>&quot;{post.title}&quot;</strong>. This action cannot be undone.
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setShowDeleteConfirm(false)}
                className="flex-1 px-4 py-2 border border-gray-200 rounded-xl text-sm text-gray-600 hover:bg-gray-50 transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleDelete}
                className="flex-1 px-4 py-2 bg-red-600 text-white rounded-xl text-sm font-medium hover:bg-red-700 transition-colors"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Image/video lightbox with slide navigation ── */}
      {lightboxIndex !== null && (
        <PostDetailLightbox
          images={post.images || []}
          initialIndex={lightboxIndex}
          postId={postId}
          postTitle={post.title}
          comments={comments}
          currentUser={commentUser}
          isAssignee={isAssignee}
          creatorEmail={post.createdBy?.email}
          assigneeEmail={post.assignedTo}
          onEditSlide={isRegUser ? (i) => openDesigner(i) : undefined}
          canEditSlide={(i) => canEditSlide(post.images?.[i])}
          onClose={() => setLightboxIndex(null)}
        />
      )}

      {/* ── After "Mark as Posted": offer to add the post to InstaLinks ── */}
      {showInstaPrompt && (
        <InstaLinksForm
          addedByEmail={user?.email ?? ''}
          initialLink={postLink(post)}
          suggestedTitle={post.title}
          suggestedTitleLabel='Use post title'
          heading='Add to InstaLinks?'
          message='The post is marked as posted. Add it to InstaLinks, or skip. Afterwards the body copy is copied, you can download the media, and Hootsuite opens.'
          cancelLabel='Skip'
          onClose={finishPosting}
          onSuccess={finishPosting}
        />
      )}

      {/* Clipboard was blocked: one more click copies and continues */}
      {copyFallback && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-2xl shadow-2xl p-6 max-w-sm w-full flex flex-col gap-4">
            <p className="text-sm text-gray-600">Click below to copy the body copy and continue.</p>
            <button
              onClick={finishPosting}
              className="px-4 py-2 bg-blue-600 text-white rounded-xl text-sm font-medium hover:bg-blue-700"
            >
              Copy body copy &amp; continue
            </button>
          </div>
        </div>
      )}

      {/* Ask before downloading the post's media */}
      {askDownload && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-labelledby="ask-download-title">
          <div className="bg-white rounded-2xl shadow-2xl p-6 max-w-sm w-full flex flex-col gap-3">
            <p id="ask-download-title" className="text-sm font-semibold text-gray-800">Download the media?</p>
            <p className="text-xs text-gray-500">
              The body copy is copied. Download this post&apos;s {(post.images || []).filter((u) => u.trim()).length > 1 ? 'files' : 'file'} before opening Hootsuite?
            </p>
            <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 mt-1">
              <button
                onClick={() => continuePosting(false)}
                className="px-4 py-2 text-sm text-gray-600 border border-gray-200 rounded-xl hover:bg-gray-50"
              >
                Skip
              </button>
              <button
                autoFocus
                onClick={() => continuePosting(true)}
                className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-xl hover:bg-blue-700"
              >
                Download
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Building the media zip/PDF */}
      {preparingMedia && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4" role="status" aria-live="polite">
          <div className="bg-white rounded-2xl shadow-2xl p-6 max-w-sm w-full flex items-center gap-3">
            <span className="w-5 h-5 rounded-full border-2 border-blue-600 border-t-transparent animate-spin flex-shrink-0" />
            <div>
              <p className="text-sm font-semibold text-gray-800">Preparing media to post</p>
              <p className="text-xs text-gray-500">Downloading the images; your download will start shortly.</p>
            </div>
          </div>
        </div>
      )}

      {/* Media couldn't all be included, or the Hootsuite tab was blocked */}
      {postingDone && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-2xl shadow-2xl p-6 max-w-sm w-full flex flex-col gap-3">
            <p className="text-sm font-semibold text-gray-800">Body copy copied</p>
            {postingDone.failed.length > 0 && (
              <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                {postingDone.failed.length} file{postingDone.failed.length > 1 ? 's' : ''} couldn&apos;t be downloaded and {postingDone.failed.length > 1 ? 'are' : 'is'} missing from the zip. Download {postingDone.failed.length > 1 ? 'them' : 'it'} from the post&apos;s images.
              </p>
            )}
            <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 mt-1">
              <button
                onClick={() => setPostingDone(null)}
                className="px-4 py-2 text-sm text-gray-600 border border-gray-200 rounded-xl hover:bg-gray-50"
              >
                Close
              </button>
              {postingDone.tabBlocked && (
                <a
                  href={HOOTSUITE_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => setPostingDone(null)}
                  className="px-4 py-2 text-sm text-center font-medium text-white bg-blue-600 rounded-xl hover:bg-blue-700"
                >
                  Open Hootsuite
                </a>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}