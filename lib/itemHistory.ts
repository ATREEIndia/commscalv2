// Change history for Database items (Realtime Database /items/{id}).
//
// Every write to an item goes through trackItems(): it reads the item(s) before
// and after the write and stores what changed, field by field, in the Firestore
// collection `itemHistory` (one doc per change: itemId, action, changes, who, when).
// Logging never blocks or breaks the write itself: failures are only logged to the console.

import { get, ref } from 'firebase/database'
import { addDoc, collection, getDocs, query, serverTimestamp, where, type Timestamp } from 'firebase/firestore'
import { auth, db, firestore } from '../app/firebase/firebase'

export type FieldChange = { field: string; from: unknown; to: unknown }
export type ItemHistoryEntry = {
  id: string
  itemId: string
  action: string
  changes: FieldChange[]
  by: { email: string; name: string }
  at: Timestamp | null
}

const COLLECTION = 'itemHistory'

/** Bookkeeping fields that change with every save and would only be noise. */
const IGNORED = new Set([
  'updatedAt', 'updatedBy', 'descriptionOriginal', 'descriptionAi', 'descriptionAiMax',
])

/** How fields are named in the history popup. */
export const FIELD_LABELS: Record<string, string> = {
  date: 'Date', createdon: 'Created on', title: 'Title', smdoc: 'SM doc', description: 'Description',
  Description: 'Description', category: 'Category', platform: 'Platform', url: 'URL', img_url: 'Image URL',
  sm_status: 'SM status', mention: 'Mentions', remarks: 'Remarks', website_status: 'Website status',
  assigned_to: 'Assigned to', deadline: 'Deadline', tags: 'Tags', wtw_status: 'WTW status',
  wtwWeight: 'WTW order', wtwSingle: 'WTW single column', wtwBanner: 'WTW banner', wtwBannerUrl: 'WTW banner image',
  smPostId: 'SM Cal post', linkedSmPostId: 'SM Cal post', addedBy: 'Added by', addedAt: 'Added at',
}
export const fieldLabel = (f: string) => FIELD_LABELS[f] ?? f

/** null, undefined and '' all mean "empty"; values compare by content. */
const norm = (v: unknown) => (v === undefined || v === null || v === '' ? null : JSON.stringify(v))

function diff(before: Record<string, unknown> | null, after: Record<string, unknown> | null): FieldChange[] {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])
  const out: FieldChange[] = []
  for (const k of keys) {
    if (IGNORED.has(k)) continue
    const from = before?.[k] ?? null
    const to = after?.[k] ?? null
    if (norm(from) !== norm(to)) out.push({ field: k, from, to })
  }
  return out
}

const readItem = async (id: string) => {
  const snap = await get(ref(db, `items/${id}`))
  return snap.exists() ? (snap.val() as Record<string, unknown>) : null
}

function actor() {
  const u = auth.currentUser
  return { email: u?.email ?? '', name: u?.displayName || u?.email || 'Unknown' }
}

async function save(itemId: string, action: string, changes: FieldChange[]) {
  // Firestore can't store undefined
  const clean = changes.map((c) => ({ field: c.field, from: c.from ?? null, to: c.to ?? null }))
  await addDoc(collection(firestore, COLLECTION), {
    itemId, action, changes: clean, by: actor(), at: serverTimestamp(),
  })
}

/**
 * Runs a write to one or more items and records what it changed.
 * `action` is a short description, e.g. "Edited", "Skipped from WTW".
 * The write's own result (or error) is passed straight through.
 */
export async function trackItems<T>(ids: (string | null | undefined)[], action: string, write: () => Promise<T>): Promise<T> {
  const list = [...new Set(ids.filter((x): x is string => !!x))]
  let before: (Record<string, unknown> | null)[] = []
  try { before = await Promise.all(list.map(readItem)) } catch (e) { console.warn('Item history: read before failed', e) }
  const result = await write()
  if (before.length === list.length) {
    // after the write succeeded; never let history break the caller
    void (async () => {
      try {
        const after = await Promise.all(list.map(readItem))
        await Promise.all(list.map((id, i) => {
          const changes = diff(before[i], after[i])
          if (!changes.length) return null
          const a = !before[i] && after[i] ? 'Created' : before[i] && !after[i] ? 'Deleted' : action
          return save(id, a, a === 'Deleted' ? [] : changes)
        }))
      } catch (e) {
        console.warn('Item history: logging failed', e)
      }
    })()
  }
  return result
}

/** Records a newly created item (its id is only known after push()). */
export function logItemCreated(itemId: string | null | undefined, data: Record<string, unknown>) {
  if (!itemId) return
  save(itemId, 'Created', diff(null, data)).catch((e) => console.warn('Item history: logging failed', e))
}

/** Item ids touched by a multi-path update on the database root ("items/{id}/field" keys). */
export const itemIdsOf = (updates: Record<string, unknown>) =>
  Object.keys(updates).map((k) => k.match(/^\/?items\/([^/]+)/)?.[1]).filter((x): x is string => !!x)

/** One item's history, newest first. */
export async function loadItemHistory(itemId: string): Promise<ItemHistoryEntry[]> {
  // a single equality filter needs no composite index; sorted here
  const snap = await getDocs(query(collection(firestore, COLLECTION), where('itemId', '==', itemId)))
  return snap.docs
    .map((d) => ({ id: d.id, ...(d.data() as Omit<ItemHistoryEntry, 'id'>) }))
    .sort((a, b) => (b.at?.toMillis() ?? Date.now()) - (a.at?.toMillis() ?? Date.now()))
}
