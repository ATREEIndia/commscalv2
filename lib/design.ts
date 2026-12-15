// Shared helpers for the fabric.js post designer (app/smcal/[postId]/design).
//
// A post's design lives in Firestore as posts/{postId}/designPages/{pageId}.
// Each page holds the fabric canvas JSON and the slide image (post.images[i])
// it last produced, so a slide can be traced back to the page that made it.
//
// Images placed on a page are uploaded to the post's Drive folder and kept in
// the JSON only by Drive file id (`driveId`). That keeps page docs small and
// lets the canvas load them same-origin through /api/drive-file, so the canvas
// is never "tainted" and can still be exported to PNG.

import type { Timestamp } from 'firebase/firestore'
import { extractDriveFileId } from './driveUrl'

export type DesignPageDoc = {
  order: number
  width: number
  height: number
  /** fabric canvas JSON (stringified), image srcs stripped to driveId */
  json: string
  /** The slide (post.images entry) this page last exported to */
  imageUrl?: string
  updatedAt?: Timestamp
  updatedBy?: string
}

export const PAGE_SIZES = [
  { label: 'Square 1080×1080', width: 1080, height: 1080 },
  { label: 'Portrait 1080×1440', width: 1080, height: 1440 },
  { label: 'Story 1080×1920', width: 1080, height: 1920 },
  { label: 'Landscape 1920×1080', width: 1920, height: 1080 },
  { label: 'LinkedIn 1200×627', width: 1200, height: 627 },
] as const

export const FONTS = [
  'Arial', 'Helvetica', 'Georgia', 'Times New Roman', 'Verdana', 'Trebuchet MS',
  'Tahoma', 'Courier New', 'Impact', 'Comic Sans MS',
]

/** Extra object properties kept when serializing a canvas. */
export const SERIAL_PROPS = [
  'driveId', 'isBackground', 'layerName', 'selectable', 'evented', 'hasControls',
  'lockMovementX', 'lockMovementY', 'lockScalingX', 'lockScalingY', 'lockRotation',
]

/** Longest side, in px, when a page is made from an existing slide image */
export const MAX_IMPORT_SIDE = 2160

export const designUrl = (origin: string, postId: string) => `${origin}/smcal/${postId}/design`

type JsonObj = { type?: string; src?: string; driveId?: string; objects?: JsonObj[]; [k: string]: unknown }

const walk = (objs: JsonObj[] | undefined, fn: (o: JsonObj) => void) => {
  for (const o of objs ?? []) {
    fn(o)
    if (Array.isArray(o.objects)) walk(o.objects, fn)
  }
}

/** Canvas JSON → string for Firestore, with Drive-backed image srcs removed. */
export function toStoredJson(canvasJson: object): string {
  const copy = JSON.parse(JSON.stringify(canvasJson)) as { objects?: JsonObj[] }
  walk(copy.objects, (o) => { if (o.driveId) o.src = '' })
  return JSON.stringify(copy)
}

/** Drive file id → same-origin object URL, fetched once per session. */
const blobCache = new Map<string, string>()

export function cacheDriveBlob(driveId: string, objectUrl: string) {
  blobCache.set(driveId, objectUrl)
}

export async function resolveDriveBlob(driveId: string, idToken: string): Promise<string> {
  const hit = blobCache.get(driveId)
  if (hit) return hit
  const res = await fetch(`/api/drive-file/${driveId}`, { headers: { Authorization: `Bearer ${idToken}` } })
  if (!res.ok) throw new Error(`Could not load image from Drive (HTTP ${res.status})`)
  const url = URL.createObjectURL(await res.blob())
  blobCache.set(driveId, url)
  return url
}

/** Stored string → canvas JSON with every Drive image pointed at a loadable URL. */
export async function fromStoredJson(stored: string, idToken: string): Promise<{ objects?: JsonObj[] }> {
  const json = JSON.parse(stored || '{}') as { objects?: JsonObj[] }
  const pending: Promise<void>[] = []
  walk(json.objects, (o) => {
    if (o.driveId) {
      pending.push(resolveDriveBlob(o.driveId, idToken).then((u) => { o.src = u }))
    }
  })
  await Promise.all(pending)
  return json
}

/** Uploads a file to the post's Drive folder; returns the public Drive link. */
export async function uploadToPostFolder(file: File, postId: string, postTitle: string): Promise<string> {
  const fd = new FormData()
  fd.append('file', file)
  fd.append('fileName', file.name)
  fd.append('postId', postId)
  fd.append('postTitle', postTitle || 'untitled')
  const res = await fetch('/api/upload-sm', { method: 'POST', body: fd })
  let data: Record<string, unknown> = {}
  try { data = await res.json() } catch {
    throw new Error(res.status === 413 ? 'File is too large' : `Upload failed (HTTP ${res.status})`)
  }
  if (!res.ok || typeof data.filelink !== 'string') throw new Error((data.error as string) || 'Upload failed')
  return data.filelink
}

export const driveIdOf = (url: string | undefined) => (url ? extractDriveFileId(url) : null)

export const slugify = (s: string) =>
  s.trim().replace(/[^\w\- ]+/g, '').replace(/\s+/g, '_').slice(0, 50) || 'post'
