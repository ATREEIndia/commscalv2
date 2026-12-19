'use client'
// Post designer built on fabric.js. Route: /smcal/[postId]/design[?slide=N]
// See lib/design.ts for how pages are stored and how slides are linked.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import Link from 'next/link'
import {
  ActiveSelection, Canvas, Circle, Control, Ellipse, FabricImage, FabricObject, Gradient, Line, Point, Rect, StaticCanvas, Textbox,
  controlsUtils, util,
} from 'fabric'
import type { TPointerEvent, Transform, TransformActionHandler } from 'fabric'
import {
  collection, doc, getDoc, getDocs, onSnapshot, orderBy, query, runTransaction,
  serverTimestamp, writeBatch, addDoc,
} from 'firebase/firestore'
import {
  AlignCenter, AlignLeft, AlignRight, ArrowDown, ArrowUp, Bold, ChevronLeft, Circle as CircleIcon,
  Blend, Copy, Image as ImageIcon, Italic, MessageSquare, Minus, Plus, Redo2, Square, Trash2, Type,
  Underline, Undo2, ChevronsUp, ChevronsDown,
  AlignStartVertical, AlignCenterVertical, AlignEndVertical, AlignStartHorizontal, AlignCenterHorizontal,
  AlignEndHorizontal, AlignHorizontalSpaceAround, AlignVerticalSpaceAround, Eye, EyeOff, Lock, Unlock, GripVertical, Layers,
  Crop, SlidersHorizontal, Palette, Move, RefreshCw, Shapes, Check, X, Droplet, PenLine, ALargeSmall, RotateCw, Link2, Unlink2,
} from 'lucide-react'
import { auth, firestore } from '../../firebase/firebase'
import { UserMyAppContext } from '../../Context/MyAppContext'
import type { SMComment, SMPost } from '../../smcal/types'
import { convertDriveUrl } from '../../../lib/driveUrl'
import { notify } from '../../../lib/notifications'
import {
  FONTS, MAX_IMPORT_SIDE, PAGE_SIZES, SERIAL_PROPS, cacheDriveBlob, designUrl, driveIdOf,
  fromStoredJson, resolveDriveBlob, MAX_TEMPLATE_BYTES, type DesignAsset, type DesignTemplate, slugify, toStoredJson, uploadToPostFolder,
} from '../../../lib/design'
import CommentThread from '../CommentThread'
import AssetsPanel from './AssetsPanel'
import ColorInput from './ColorInput'
import GradientInput, { DEFAULT_GRADIENT, makeGradient, readGradient, type GradientSpec } from './GradientInput'
// registers the PhotoAdjust filter, so saved adjustments load with their pages
import './photoAdjust'
// lets boxes have a radius per corner and a border width per side (saved as `radii` / `borders`)
import type { Borders, Radii } from './cornerRadii'
import './cornerRadii'
// outline stroke around an image's visible pixels (saved as `outlineWidth` / `outlineColor`)
import './imageOutline'
import ImageAdjustPanel, { objectKey } from './ImageAdjustPanel'
import TemplatesPanel from './TemplatesPanel'

type DObj = FabricObject & { driveId?: string; isBackground?: boolean; layerName?: string }
type CanvasJson = Record<string, unknown> & { objects?: unknown[] }

type PageState = {
  id: string
  width: number
  height: number
  /** Live canvas JSON (image srcs resolved); null until the page is first opened */
  json: CanvasJson | null
  /** JSON as stored in Firestore (srcs stripped) */
  stored: string
  imageUrl?: string | null
  /** Changed since its slide image was last exported */
  dirtySlide: boolean
  /** Changed since its page doc was last written */
  dirtyDoc: boolean
  /** Bumped on every edit, so a save only clears flags for pages unchanged since it began */
  rev?: number
  /** Order last written to Firestore (undefined = never saved) */
  savedOrder?: number
  thumb?: string
}

const HISTORY_LIMIT = 60
const THUMB_W = 120
const MIN_ZOOM = 0.05
const MAX_ZOOM = 8
const ZOOM_STEP = 1.25

async function idToken(): Promise<string> {
  const u = auth.currentUser
  if (!u) throw new Error('Please sign in again.')
  return u.getIdToken()
}

const newPageId = (postId: string) => doc(collection(firestore, 'posts', postId, 'designPages')).id

function blankPage(postId: string, width = 1080, height = 1080): PageState {
  return {
    id: newPageId(postId), width, height,
    json: { objects: [], background: '#ffffff' }, stored: '',
    imageUrl: null, dirtySlide: true, dirtyDoc: true,
  }
}

/** A page whose background is an existing slide image, so it can be edited on top. */
async function pageFromSlide(postId: string, url: string, token: string): Promise<PageState> {
  const driveId = driveIdOf(url)
  if (!driveId) throw new Error('Only slides stored in Google Drive can be opened in the designer.')
  const src = await resolveDriveBlob(driveId, token)
  const img = await FabricImage.fromURL(src)
  const w = img.width || 1080
  const h = img.height || 1080
  const scale = Math.min(1, MAX_IMPORT_SIDE / Math.max(w, h))
  const W = Math.round(w * scale)
  const H = Math.round(h * scale)
  img.set({
    left: 0, top: 0, originX: 'left', originY: 'top', scaleX: W / w, scaleY: H / h,
    selectable: false, evented: false, hasControls: false,
  })
  Object.assign(img, { driveId, isBackground: true })
  const sc = new StaticCanvas(document.createElement('canvas'), { width: W, height: H })
  sc.add(img)
  const json = sc.toObject(SERIAL_PROPS) as CanvasJson
  sc.dispose()
  return {
    id: newPageId(postId), width: W, height: H, json, stored: '',
    imageUrl: url, dirtySlide: false, dirtyDoc: true,
  }
}

/** Renders a page off-screen at full size. */
async function renderPage(p: PageState): Promise<Blob> {
  const sc = new StaticCanvas(document.createElement('canvas'), {
    width: p.width, height: p.height, enableRetinaScaling: false,
  })
  await sc.loadFromJSON(p.json ?? {})
  sc.renderAll()
  const blob = await sc.toBlob({ format: 'png', multiplier: 1 })
  sc.dispose()
  if (!blob) throw new Error('Could not export the page')
  return blob
}

/** Small JPEG data URL of a page (for template cards). */
async function renderThumb(width: number, height: number, json: CanvasJson, maxW = 320): Promise<string> {
  const sc = new StaticCanvas(document.createElement('canvas'), { width, height, enableRetinaScaling: false })
  await sc.loadFromJSON(json)
  sc.renderAll()
  const url = sc.toDataURL({ format: 'jpeg', quality: 0.75, multiplier: Math.min(1, maxW / width) })
  sc.dispose()
  return url
}

const isEmptyPage = (p: PageState) =>
  !p.imageUrl && !!p.json && (p.json.objects?.length ?? 0) === 0

const AUTOSAVE_MS = 4000
const AUTOSAVE_RETRY_MS = 15000
const AUTOSAVE_KEY = 'design.autosave'

/** Canvas JSON without the editor-only page clip or temporary click-through. */
function serialize(c: Canvas): CanvasJson {
  const clip = c.clipPath
  const passThrough = c.getObjects().filter((o) => (o as Linkable)._tempNoEvent)
  c.clipPath = undefined
  passThrough.forEach((o) => { o.evented = true })
  const json = c.toObject(SERIAL_PROPS) as CanvasJson
  passThrough.forEach((o) => { o.evented = false })
  c.clipPath = clip
  return json
}

// ── Frames (clip to shape) ───────────────────────────────────────────────────
// A clipped image keeps its shape on the page as an invisible "frame" placed
// just above it. The image's clipPath is a page-positioned copy of the frame,
// re-synced whenever the frame changes, so the frame (the crop window) and the
// image (its content) move, resize and rotate independently.
// Links survive saving through ids: image.clipFrame = frame.uid, frame.frameFor = image.uid.
type Linkable = FabricObject & {
  uid?: string; clipFrame?: string; frameFor?: string; frameFill?: unknown; _tempNoEvent?: boolean
}
const newUid = () => Math.random().toString(36).slice(2, 10)
const ensureUid = (o: FabricObject) => ((o as Linkable).uid ??= newUid())
const byUid = (c: Canvas, uid?: string) =>
  uid ? c.getObjects().find((o) => (o as Linkable).uid === uid) : undefined
const frameOfImage = (c: Canvas, img: FabricObject) => byUid(c, (img as Linkable).clipFrame)
const imageOfFrame = (c: Canvas, frame: FabricObject) => byUid(c, (frame as Linkable).frameFor)
const isFrame = (o: FabricObject) => !!(o as Linkable).frameFor

function syncClip(frame: FabricObject, img: FabricObject) {
  const clip = img.clipPath as FabricObject | undefined
  if (!clip) return
  if (frame instanceof Circle) clip.set({ radius: frame.radius })
  else if (frame instanceof Ellipse) clip.set({ rx: frame.rx, ry: frame.ry })
  else if (frame instanceof Rect) {
    clip.set({ width: frame.width, height: frame.height, rx: frame.rx, ry: frame.ry, radii: frame.radii ? [...frame.radii] : undefined })
  }
  clip.set({ strokeWidth: frame.strokeWidth })
  // calcTransformMatrix includes any group selection the frame is in
  util.applyTransformToObject(clip, frame.calcTransformMatrix())
  img.set({ dirty: true })
}

function syncAllClips(c: Canvas) {
  for (const o of c.getObjects()) {
    if (!isFrame(o)) continue
    const img = imageOfFrame(c, o)
    if (img) syncClip(o, img)
  }
}

/** While a framed image is selected its frame lets clicks through, so the image can be dragged. */
function updateFramePassThrough(c: Canvas) {
  const act = c.getActiveObjects()
  for (const o of c.getObjects()) {
    if (!isFrame(o)) continue
    const l = o as Linkable
    const img = imageOfFrame(c, o)
    const through = !!img && act.length === 1 && act[0] === img
    if (through && !l._tempNoEvent) { l._tempNoEvent = true; o.evented = false }
    else if (!through && l._tempNoEvent) { l._tempNoEvent = false; o.evented = true }
  }
}

// ── Crop ─────────────────────────────────────────────────────────────────────
// While cropping, a temporary box (never saved: excludeFromExport) sits over the
// image with the image's rotation and scale, so its own units match the image's.
// All maths happens in the image's local space (origin at its centre), where the
// whole picture spans fullBounds() and the visible part is width × height.
type CropBox = Rect & { _cropBox?: boolean; _sideReady?: boolean }
type Region = { cx: number; cy: number; w: number; h: number }

const CROP_RATIOS: { key: string; label: string; ratio?: number }[] = [
  { key: 'free', label: 'Free' },
  { key: 'original', label: 'Original' },
  { key: 'page', label: 'Page' },
  { key: '1:1', label: '1:1', ratio: 1 },
  { key: '4:5', label: '4:5', ratio: 4 / 5 },
  { key: '3:4', label: '3:4', ratio: 3 / 4 },
  { key: '2:3', label: '2:3', ratio: 2 / 3 },
  { key: '3:2', label: '3:2', ratio: 3 / 2 },
  { key: '16:9', label: '16:9', ratio: 16 / 9 },
  { key: '9:16', label: '9:16', ratio: 9 / 16 },
]

/** The whole picture's bounds in the image's local coordinates. */
function fullBounds(img: FabricImage) {
  const el = img.getElement() as HTMLImageElement | HTMLCanvasElement
  const f = img as unknown as { _filterScalingX?: number; _filterScalingY?: number }
  const ew = (el as HTMLImageElement).naturalWidth || el.width
  const eh = (el as HTMLImageElement).naturalHeight || el.height
  const w = ew / (f._filterScalingX || 1)
  const h = eh / (f._filterScalingY || 1)
  const x0 = -img.width / 2 - Math.max(0, img.cropX || 0)
  const y0 = -img.height / 2 - Math.max(0, img.cropY || 0)
  return { x0, y0, x1: x0 + w, y1: y0 + h, w, h }
}

/** The crop box as a region of the image's local space. */
function cropRegion(img: FabricImage, box: Rect): Region {
  const q = box.getCenterPoint().transform(util.invertTransform(img.calcTransformMatrix()))
  return {
    cx: q.x, cy: q.y,
    w: (box.width * box.scaleX) / img.scaleX,
    h: (box.height * box.scaleY) / img.scaleY,
  }
}

/** Puts the crop box over a local region, kept inside the picture. */
function placeCropBox(img: FabricImage, box: Rect, r: Region, keepRatio: boolean, resetSize = false) {
  const b = fullBounds(img)
  let { w, h } = r
  if (keepRatio) {
    const k = Math.min(1, b.w / w, b.h / h)
    w *= k; h *= k
  } else {
    w = Math.min(w, b.w); h = Math.min(h, b.h)
  }
  w = Math.max(w, 4); h = Math.max(h, 4)
  const cx = Math.min(Math.max(r.cx, b.x0 + w / 2), b.x1 - w / 2)
  const cy = Math.min(Math.max(r.cy, b.y0 + h / 2), b.y1 - h / 2)
  if (resetSize) box.set({ width: w, height: h })
  box.set({
    scaleX: (w * img.scaleX) / box.width, scaleY: (h * img.scaleY) / box.height,
    angle: img.angle ?? 0, flipX: img.flipX, flipY: img.flipY,
  })
  box.setPositionByOrigin(new Point(cx, cy).transform(img.calcTransformMatrix()), 'center', 'center')
  box.setCoords()
}

/** Makes the image show only the crop box's region. */
function applyCropBox(img: FabricImage, box: Rect) {
  const r = cropRegion(img, box)
  const b = fullBounds(img)
  const center = new Point(r.cx, r.cy).transform(img.calcTransformMatrix())
  img.set({
    cropX: Math.max(0, r.cx - r.w / 2 - b.x0),
    cropY: Math.max(0, r.cy - r.h / 2 - b.y0),
    width: r.w, height: r.h, dirty: true,
  })
  img.setPositionByOrigin(center, 'center', 'center')
  img.setCoords()
}

/** An angle as shown to people: 0–359.9°, to one decimal. */
const normAngle = (a: number) => Math.round((((a % 360) + 360) % 360) * 10) / 10 % 360

// ── Side handles: proportional by default, stretch with Ctrl ─────────────────
// Dragging a side handle (left/right/top/bottom middle point) resizes the object
// keeping its aspect ratio. Holding Ctrl (Cmd on Mac) uses the handle's own
// behaviour instead: a one-axis stretch, or for a text box's left/right
// handles, changing the wrap width. Corners always keep the ratio (uniScaleKey: null).
const { wrapWithFixedAnchor, wrapWithFireEvent, getLocalPoint, scaleCursorStyleHandler } = controlsUtils

function proportionalSide(axis: 'x' | 'y'): TransformActionHandler<Transform> {
  return (_e, t, x, y) => {
    const target = t.target
    const local = getLocalPoint(t, t.originX, t.originY, x, y)
    const dim = target._getTransformedDimensions()
    const centered = t.originX === 'center' && t.originY === 'center'
    let next = axis === 'x'
      ? Math.abs((local.x * target.scaleX) / dim.x)
      : Math.abs((local.y * target.scaleY) / dim.y)
    if (centered) next *= 2
    if (!isFinite(next) || next < 0.01) return false
    // keep the proportions the object had when the drag started
    const ratio = t.original.scaleY / t.original.scaleX
    const sx = axis === 'x' ? next : next / ratio
    const sy = axis === 'x' ? next * ratio : next
    if (sx === target.scaleX && sy === target.scaleY) return false
    target.set({ scaleX: sx, scaleY: sy })
    return true
  }
}

const PROPORTIONAL = {
  x: wrapWithFireEvent('scaling', wrapWithFixedAnchor(proportionalSide('x'))),
  y: wrapWithFireEvent('scaling', wrapWithFixedAnchor(proportionalSide('y'))),
}

function sideHandler(axis: 'x' | 'y', ctrlHandler: TransformActionHandler<Transform>): TransformActionHandler<Transform> {
  return (e: TPointerEvent, t, x, y) =>
    e.ctrlKey || e.metaKey ? ctrlHandler(e, t, x, y) : PROPORTIONAL[axis](e, t, x, y)
}

// ── Text boxes: Photoshop-style paragraph text ───────────────────────────────
// Every handle changes the box's wrap width; the text re-flows but keeps its
// font size. The box's top edge stays put (height follows the text). Holding
// Ctrl (Cmd) scales the text instead; the scale is folded into fontSize on release.
const changeTextWidth = wrapWithFireEvent('resizing', wrapWithFixedAnchor(controlsUtils.changeObjectWidth))
// the drag keeps the opposite side fixed horizontally and the top edge fixed vertically
const textWidth: TransformActionHandler<Transform> = (e, t, x, y) =>
  changeTextWidth(e, { ...t, originY: 'top' } as Transform, x, y)

function prepareText(o: Textbox) {
  const c = o.controls
  const make = (key: 'ml' | 'mr' | 'tl' | 'tr' | 'bl' | 'br') => {
    const base = c[key]
    if (!base) return
    const scale = key === 'ml' || key === 'mr' ? PROPORTIONAL.x : base.actionHandler
    c[key] = new Control({
      ...base,
      actionHandler: (e, t, x, y) => (e.ctrlKey || e.metaKey ? scale(e, t, x, y) : textWidth(e, t, x, y)),
      actionName: 'resizing',
      cursorStyleHandler: scaleCursorStyleHandler,
    })
  }
  o.controls = { ...c }
  make('ml'); make('mr'); make('tl'); make('tr'); make('bl'); make('br')
  // height always follows the text, so the top/bottom handles have nothing to do
  o.setControlsVisibility({ mt: false, mb: false })
  // boxes saved by the older hug-the-text behaviour keep their width and wrap from now on
  Object.assign(o, { autoWidth: false })
}

/** Folds a Ctrl-drag scale on a text box into its font size and wrap width. */
function bakeTextScale(o: FabricObject | undefined) {
  if (!(o instanceof Textbox)) return
  const sx = o.scaleX ?? 1
  const sy = o.scaleY ?? 1
  if (sx === 1 && sy === 1) return
  o.set({
    fontSize: Math.max(1, Math.round((o.fontSize ?? 20) * sy * 10) / 10),
    width: (o.width ?? 0) * sx,
    scaleX: 1, scaleY: 1,
  })
  o.initDimensions()
  o.setCoords()
}

/**
 * Folds a resize of a box, ellipse or circle into its real size (scale back to 1),
 * so a stretch doesn't stretch its border or corners with it. The outer size,
 * border included, stays exactly what the drag made it.
 */
function bakeShapeScale(o: FabricObject | undefined): boolean {
  if (!(o instanceof Rect || o instanceof Ellipse || o instanceof Circle)) return false
  const sx = o.scaleX ?? 1
  const sy = o.scaleY ?? 1
  if (Math.abs(sx) === 1 && Math.abs(sy) === 1) return false
  const s = o.strokeUniform ? 0 : (o.strokeWidth ?? 0) // fabric's outer size includes the border
  const size = (v: number, k: number) => Math.max(1, (v + s) * Math.abs(k) - s)
  if (o instanceof Circle) {
    // a circle can only grow evenly; an uneven stretch stays a scale
    if (Math.abs(Math.abs(sx) - Math.abs(sy)) > 1e-6) return false
    o.set({ radius: size(o.radius * 2, sx) / 2 })
  } else if (o instanceof Ellipse) {
    o.set({ rx: size(o.rx * 2, sx) / 2, ry: size(o.ry * 2, sy) / 2 })
  } else {
    o.set({ width: size(o.width, sx), height: size(o.height, sy) })
  }
  o.set({ scaleX: Math.sign(sx) || 1, scaleY: Math.sign(sy) || 1 })
  o.setCoords()
  return true
}

function prepareObject(o: FabricObject) {
  if ((o as DObj & { _sideReady?: boolean })._sideReady) return
  if (o instanceof Textbox) {
    prepareText(o)
    Object.assign(o, { _sideReady: true })
    return
  }
  const side = (key: 'ml' | 'mr' | 'mt' | 'mb', axis: 'x' | 'y') => {
    const base = o.controls[key]
    if (!base) return
    o.controls[key] = new Control({
      ...base,
      // the handle's original action (stretch / text wrap width) moves behind Ctrl
      actionHandler: sideHandler(axis, base.actionHandler),
      actionName: 'scale',
      cursorStyleHandler: scaleCursorStyleHandler,
    })
  }
  o.controls = { ...o.controls }
  side('ml', 'x'); side('mr', 'x'); side('mt', 'y'); side('mb', 'y')
  Object.assign(o, { _sideReady: true })
}

/**
 * Older text boxes may hug their text (autoWidth): the box is as wide as the
 * longest line and grows or shrinks as the text changes. Resizing such a box by
 * hand switches this off. New boxes have a fixed width and wrap (see prepareText).
 * `force` fits the box to its text once, without turning autoWidth on.
 */
type AutoText = Textbox & { autoWidth?: boolean }
function fitTextWidth(tb: FabricObject, force = false) {
  const t = tb as AutoText
  if (!(tb instanceof Textbox) || (!t.autoWidth && !force)) return
  // measure with no wrapping, then shrink the box to the longest line
  t.set({ width: 100000 })
  t.initDimensions()
  const natural = Math.ceil(t.calcTextWidth())
  t.set({ width: Math.max(natural + 2, Math.round((t.fontSize ?? 20) * 0.6)) })
  t.initDimensions()
  t.setCoords()
}

const isTypingTarget = (t: EventTarget | null) => {
  const el = t as HTMLElement | null
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)
}

export default function DesignEditor({ postId, slide }: { postId: string; slide?: number }) {
  const { user, isRegUser, role, loading: authLoading } = UserMyAppContext()

  const [post, setPost] = useState<SMPost | null>(null)
  const [comments, setComments] = useState<SMComment[]>([])
  const [pages, setPagesState] = useState<PageState[]>([])
  const [currentId, setCurrentId] = useState<string | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState('')
  const [showComments, setShowComments] = useState(true)
  const [alignTo, setAlignTo] = useState<'selection' | 'page'>('selection')
  const [leftTab, setLeftTab] = useState<'design' | 'assets' | 'templates'>('design')
  const showError = useCallback((m: string) => setNotice(m), [])
  const [customSize, setCustomSize] = useState<{ w: string; h: string } | null>(null)
  const [renaming, setRenaming] = useState<{ obj: FabricObject; value: string } | null>(null)
  const dragLayer = useRef<FabricObject | null>(null)
  /** Open tab of the toolbar above the canvas */
  const [ctxTab, setCtxTab] = useState<string | null>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  /** Image being cropped and its temporary crop box */
  const cropRef = useRef<{ img: FabricImage; box: CropBox; ratio: string } | null>(null)
  const [cropRatio, setCropRatio] = useState<string | null>(null)
  /** Ends crop mode (set each render, so canvas handlers see the latest closure) */
  const endCropRef = useRef<(apply: boolean, reselect?: boolean) => void>(() => {})
  const startCropRef = useRef<(img: FabricImage) => void>(() => {})
  /** Object being rotated by its handle, and the pointer (screen px) for the angle badge */
  const rotatingRef = useRef<{ obj: FabricObject; x: number; y: number } | null>(null)
  const [, setTick] = useState(0)
  const rerender = () => setTick((t) => t + 1)

  const hostRef = useRef<HTMLDivElement>(null)
  const areaRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<Canvas | null>(null)
  const pagesRef = useRef<PageState[]>([])
  const currentRef = useRef<string | null>(null)
  const zoomRef = useRef(1)
  const offsetRef = useRef({ x: 0, y: 0 })
  const [zoomPct, setZoomPct] = useState(100)
  // the view follows the work area's size until the user zooms or pans
  const fittedRef = useRef(true)
  const suppressRef = useRef(false)
  const historyRef = useRef<{ stack: string[]; idx: number }>({ stack: [], idx: -1 })
  const deletedRef = useRef<string[]>([])
  const openSeq = useRef(0)
  const fileRef = useRef<HTMLInputElement>(null)
  const replaceFileRef = useRef<HTMLInputElement>(null)
  /** Image waiting for a replacement picked from the asset library */
  const [replaceTarget, setReplaceTarget] = useState<FabricImage | null>(null)
  /** Image import in progress: shown on the canvas (and on the asset tile) */
  const [importing, setImporting] = useState<{
    label: string; progress?: number; detail?: string; assetId?: string; templateId?: string
  } | null>(null)
  // ── Auto-save state ──
  const [autoSave, setAutoSave] = useState(() => {
    try { return localStorage.getItem(AUTOSAVE_KEY) !== 'off' } catch { return true }
  })
  const [saveState, setSaveState] = useState<{ state: 'idle' | 'saving' | 'saved' | 'error'; at?: Date }>({ state: 'idle' })
  const saveChain = useRef<Promise<void>>(Promise.resolve())
  /** Slide export progress, shown in the middle of the screen */
  const [progress, setProgress] = useState<{ done: number; total: number; label: string } | null>(null)
  /** Page to open once the canvas exists */
  const pendingOpen = useRef<string | null>(null)

  const setPages = useCallback((fn: (p: PageState[]) => PageState[]) => {
    pagesRef.current = fn(pagesRef.current)
    setPagesState(pagesRef.current)
  }, [])

  const current = pages.find((p) => p.id === currentId) ?? null

  // ── Live post + comments ────────────────────────────────────────────────────
  useEffect(() => {
    const u1 = onSnapshot(doc(firestore, 'posts', postId), (s) =>
      setPost(s.exists() ? ({ id: s.id, ...s.data() } as SMPost) : null))
    const u2 = onSnapshot(
      query(collection(firestore, 'posts', postId, 'comments'), orderBy('createdAt', 'asc')),
      (s) => setComments(s.docs.map((d) => ({ id: d.id, ...d.data() } as SMComment))),
    )
    return () => { u1(); u2() }
  }, [postId])

  // ── Initial load of pages ───────────────────────────────────────────────────
  useEffect(() => {
    if (authLoading || !user || !isRegUser) return
    let cancelled = false
    ;(async () => {
      try {
        const token = await idToken()
        const [postSnap, pageSnap] = await Promise.all([
          getDoc(doc(firestore, 'posts', postId)),
          getDocs(query(collection(firestore, 'posts', postId, 'designPages'), orderBy('order', 'asc'))),
        ])
        if (!postSnap.exists()) throw new Error('Post not found.')
        const images = (postSnap.data().images as string[] | undefined) ?? []
        const list: PageState[] = pageSnap.docs.map((d, i) => {
          const data = d.data()
          return {
            id: d.id, width: data.width, height: data.height, json: null, stored: data.json ?? '',
            imageUrl: data.imageUrl ?? null, dirtySlide: false, dirtyDoc: false,
            savedOrder: data.order === i ? i : undefined,
          }
        })
        let startId: string | undefined
        if (slide !== undefined && images[slide]) {
          const url = images[slide]
          const hit = list.find((p) => p.imageUrl === url)
          if (hit) startId = hit.id
          else {
            const np = await pageFromSlide(postId, url, token)
            list.push(np)
            startId = np.id
          }
        }
        // a brand-new design starts on the Templates tab
        if (list.length === 0) { list.push(blankPage(postId)); setLeftTab('templates') }
        if (cancelled) return
        pagesRef.current = list
        setPagesState(list)
        setStatus('ready')
        // canvas is created in the effect below; open the page once it exists
        pendingOpen.current = startId ?? list[0].id
      } catch (e) {
        if (cancelled) return
        setError(e instanceof Error ? e.message : 'Could not load the design.')
        setStatus('error')
      }
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading, user, isRegUser, postId, slide])


  // ── Canvas helpers ──────────────────────────────────────────────────────────
  const snapshot = useCallback(() => {
    const c = canvasRef.current
    return c ? JSON.stringify(serialize(c)) : ''
  }, [])

  const resetHistory = useCallback(() => {
    historyRef.current = { stack: [snapshot()], idx: 0 }
  }, [snapshot])

  const markDirty = useCallback(() => {
    const id = currentRef.current
    if (!id) return
    setPages((ps) => ps.map((p) => (p.id === id ? { ...p, dirtySlide: true, dirtyDoc: true, rev: (p.rev ?? 0) + 1 } : p)))
  }, [setPages])

  const changed = useCallback(() => {
    if (suppressRef.current) return
    // frames may have moved (align, nudge, property change): keep crops in step
    if (canvasRef.current) syncAllClips(canvasRef.current)
    const h = historyRef.current
    const s = snapshot()
    if (s === h.stack[h.idx]) return
    h.stack = [...h.stack.slice(0, h.idx + 1), s].slice(-HISTORY_LIMIT)
    h.idx = h.stack.length - 1
    markDirty()
    rerender()
  }, [snapshot, markDirty])

  /** Sets the on-screen zoom and the page's top-left position in the work area. */
  const setView = useCallback((z: number, x: number, y: number) => {
    const c = canvasRef.current
    if (!c) return
    zoomRef.current = z
    offsetRef.current = { x, y }
    c.setViewportTransform([z, 0, 0, z, x, y])
    c.requestRenderAll()
    setZoomPct(Math.round(z * 100))
  }, [])

  /** Zooms keeping the work-area point (sx, sy) where it is. */
  const zoomAt = useCallback((next: number, sx: number, sy: number) => {
    const z = zoomRef.current
    const nz = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next))
    if (nz === z) return
    const { x, y } = offsetRef.current
    fittedRef.current = false
    setView(nz, sx - ((sx - x) * nz) / z, sy - ((sy - y) * nz) / z)
  }, [setView])

  const zoomBy = useCallback((factor: number) => {
    const area = areaRef.current
    if (area) zoomAt(zoomRef.current * factor, area.clientWidth / 2, area.clientHeight / 2)
  }, [zoomAt])

  const panBy = useCallback((dx: number, dy: number) => {
    fittedRef.current = false
    setView(zoomRef.current, offsetRef.current.x + dx, offsetRef.current.y + dy)
  }, [setView])

  /**
   * Sizes the canvas to the work area. Unless keepView is set (the user has
   * zoomed or panned), the page is fitted and centred.
   */
  const fit = useCallback((keepView = false) => {
    const c = canvasRef.current
    const area = areaRef.current
    const p = pagesRef.current.find((x) => x.id === currentRef.current)
    if (!c || !area || !p) return
    // The canvas fills the whole work area so selection handles stay visible
    // past the page edge; the page sits in the middle and is clipped to its size.
    const W = area.clientWidth
    const H = area.clientHeight
    c.setDimensions({ width: W, height: H })
    if (!keepView) {
      const zoom = Math.min((W - 80) / p.width, (H - 80) / p.height, 1)
      const z = zoom > 0 ? zoom : 0.1
      fittedRef.current = true
      setView(z, Math.round((W - p.width * z) / 2), Math.round((H - p.height * z) / 2))
    }
    c.clipPath = new Rect({
      left: 0, top: 0, width: p.width, height: p.height,
      originX: 'left', originY: 'top', absolutePositioned: true,
    })
    c.getObjects().forEach(prepareObject)
    c.requestRenderAll()
  }, [setView])

  const thumbOf = useCallback((p: PageState) => {
    const c = canvasRef.current
    if (!c) return undefined
    try {
      const z = zoomRef.current
      return c.toDataURL({
        format: 'jpeg', quality: 0.7, multiplier: THUMB_W / (p.width * z),
        left: offsetRef.current.x, top: offsetRef.current.y, width: p.width * z, height: p.height * z,
      })
    } catch { return undefined }
  }, [])

  /** Copies the canvas into the current page's state. */
  const stashCurrent = useCallback(() => {
    const c = canvasRef.current
    const id = currentRef.current
    if (!c || !id) return
    const json = serialize(c)
    setPages((ps) => ps.map((p) => (p.id === id ? { ...p, json, thumb: thumbOf(p) ?? p.thumb } : p)))
  }, [setPages, thumbOf])

  /** Leaves crop mode without changing the image. */
  const dropCrop = useCallback(() => {
    const c = canvasRef.current
    const cr = cropRef.current
    if (!cr) return
    cropRef.current = null
    setCropRatio(null)
    if (!c) return
    c.uniformScaling = true
    suppressRef.current = true
    c.remove(cr.box)
    suppressRef.current = false
  }, [])

  /** One load per page, shared by opening it and the background loader. */
  const loadingRef = useRef(new Map<string, Promise<CanvasJson | null>>())
  const loadPageJson = useCallback((id: string): Promise<CanvasJson | null> => {
    const page = pagesRef.current.find((p) => p.id === id)
    if (!page) return Promise.resolve(null)
    if (page.json) return Promise.resolve(page.json)
    let job = loadingRef.current.get(id)
    if (!job) {
      job = (async () => {
        const json = await fromStoredJson(page.stored, await idToken())
        // keep whatever got there first (the page may have been opened and edited meanwhile)
        setPages((ps) => ps.map((p) => (p.id === id && !p.json ? { ...p, json } : p)))
        return pagesRef.current.find((p) => p.id === id)?.json ?? json
      })()
      loadingRef.current.set(id, job)
      job.catch(() => loadingRef.current.delete(id))
    }
    return job
  }, [setPages])

  /**
   * Loads every page and draws thumbnails for those without one, in page order.
   * Pages that fail are left to load when opened. Resolves when all are done.
   */
  const allLoadedRef = useRef<Promise<void> | null>(null)
  const loadAllPages = useCallback(() => {
    allLoadedRef.current ??= (async () => {
      for (const { id } of [...pagesRef.current]) {
        try {
          const json = await loadPageJson(id)
          const p = pagesRef.current.find((x) => x.id === id)
          if (!json || !p || p.thumb || id === currentRef.current) continue
          const thumb = await renderThumb(p.width, p.height, json, THUMB_W)
          setPages((ps) => ps.map((x) => (x.id === id && !x.thumb ? { ...x, thumb } : x)))
        } catch (e) {
          console.warn('Background page load failed:', id, e)
        }
      }
    })().finally(() => { allLoadedRef.current = null })
    return allLoadedRef.current
  }, [loadPageJson, setPages])

  const openPage = useCallback(async (id: string, { stash = true } = {}) => {
    const c = canvasRef.current
    if (!c || id === currentRef.current) return
    dropCrop()
    if (stash) stashCurrent()
    const seq = ++openSeq.current
    let page = pagesRef.current.find((p) => p.id === id)
    if (!page) return
    try {
      if (!page.json) {
        setBusy('Loading page…Please wait.')
        const json = await loadPageJson(id)
        if (!json) return
        page = { ...page, json }
      }
      if (seq !== openSeq.current) return
      suppressRef.current = true
      c.discardActiveObject()
      c.clear()
      await c.loadFromJSON(page.json!)
      if (!c.backgroundColor) c.backgroundColor = '#ffffff'
      suppressRef.current = false
      currentRef.current = id
      setCurrentId(id)
      fit()
      resetHistory()
    } catch (e) {
      suppressRef.current = false
      setNotice(e instanceof Error ? e.message : 'Could not open the page.')
    } finally {
      setBusy('')
    }
  }, [fit, resetHistory, loadPageJson, stashCurrent, dropCrop])

  // ── Create the fabric canvas ────────────────────────────────────────────────
  useEffect(() => {
    if (status !== 'ready' || !hostRef.current || canvasRef.current) return
    // fabric wraps its <canvas> in its own div, so it's created outside React's tree
    const el = document.createElement('canvas')
    const host = hostRef.current
    host.appendChild(el)
    const c = new Canvas(el, {
      preserveObjectStacking: true, backgroundColor: '#ffffff',
      // draw selection handles after the page clip, so they show past the page edge
      controlsAboveOverlay: true,
      // corner drags always keep proportions; Shift doesn't switch that off
      uniformScaling: true, uniScaleKey: null,
    })
    // faint page outline, drawn on screen only (exports use their own canvas)
    c.on('after:render', ({ ctx }) => {
      const pg = pagesRef.current.find((x) => x.id === currentRef.current)
      if (!pg || ctx !== c.getContext()) return
      const z = zoomRef.current
      ctx.save()
      ctx.strokeStyle = 'rgba(0,0,0,0.15)'
      ctx.lineWidth = 1
      ctx.strokeRect(offsetRef.current.x - 0.5, offsetRef.current.y - 0.5, pg.width * z + 1, pg.height * z + 1)
      ctx.restore()

      // crop mode: the whole picture, dimmed outside the crop box, with a rule-of-thirds grid
      const cr = cropRef.current
      if (cr) {
        const { img, box } = cr
        const v = c.viewportTransform
        const m = img.calcTransformMatrix()
        const b = fullBounds(img)
        const r = cropRegion(img, box)
        const px = 1 / (z * Math.max(Math.hypot(m[0], m[1]), 0.0001)) // one screen pixel
        ctx.save()
        ctx.transform(v[0], v[1], v[2], v[3], v[4], v[5])
        ctx.transform(m[0], m[1], m[2], m[3], m[4], m[5])
        ctx.globalAlpha = img.opacity ?? 1
        ctx.drawImage(img.getElement(), b.x0, b.y0, b.w, b.h)
        ctx.globalAlpha = 1
        const x = r.cx - r.w / 2
        const y = r.cy - r.h / 2
        ctx.beginPath()
        ctx.rect(b.x0, b.y0, b.w, b.h)
        ctx.rect(x, y, r.w, r.h)
        ctx.fillStyle = 'rgba(17,24,39,0.6)'
        ctx.fill('evenodd')
        ctx.strokeStyle = 'rgba(255,255,255,0.6)'
        ctx.lineWidth = px
        ctx.beginPath()
        for (const t of [1 / 3, 2 / 3]) {
          ctx.moveTo(x + r.w * t, y); ctx.lineTo(x + r.w * t, y + r.h)
          ctx.moveTo(x, y + r.h * t); ctx.lineTo(x + r.w, y + r.h * t)
        }
        ctx.stroke()
        ctx.strokeStyle = '#ffffff'
        ctx.lineWidth = 2 * px
        ctx.strokeRect(x, y, r.w, r.h)
        ctx.restore()
        // the overlay covered the handles: draw them again on top
        c.drawControls(ctx)
        return
      }

      // a selected clipped image shows its hidden parts faintly, and its frame's outline,
      // so it can be positioned inside the frame
      const act = c.getActiveObjects()
      const a = act.length === 1 ? act[0] : undefined
      // any other selected object shows its parts past the page edge faintly
      if (a && !(a instanceof FabricImage && a.clipPath) && !(a as DObj).isBackground) {
        const v = c.viewportTransform
        ctx.save()
        ctx.beginPath()
        ctx.rect(0, 0, ctx.canvas.width, ctx.canvas.height)
        ctx.rect(offsetRef.current.x, offsetRef.current.y, pg.width * z, pg.height * z)
        ctx.clip('evenodd')
        ctx.transform(v[0], v[1], v[2], v[3], v[4], v[5])
        ctx.globalAlpha = 0.3
        a.render(ctx)
        ctx.restore()
      }
      if (a instanceof FabricImage && a.clipPath) {
        const v = c.viewportTransform
        ctx.save()
        ctx.transform(v[0], v[1], v[2], v[3], v[4], v[5])
        ctx.save()
        const m = a.calcTransformMatrix()
        ctx.transform(m[0], m[1], m[2], m[3], m[4], m[5])
        ctx.globalAlpha = 0.3
        const fb = fullBounds(a)
        ctx.drawImage(a.getElement(), fb.x0, fb.y0, fb.w, fb.h)
        ctx.restore()
        const frame = frameOfImage(c, a)
        if (frame) {
          const r = frame.getBoundingRect()
          ctx.setLineDash([6 / z, 4 / z])
          ctx.lineWidth = 1.5 / z
          ctx.strokeStyle = '#7c3aed'
          if (frame instanceof Rect && !frame.angle) ctx.strokeRect(r.left, r.top, r.width, r.height)
          else {
            const fm = frame.calcTransformMatrix()
            ctx.transform(fm[0], fm[1], fm[2], fm[3], fm[4], fm[5])
            ctx.beginPath()
            if (frame instanceof Circle) ctx.arc(0, 0, frame.radius, 0, Math.PI * 2)
            else if (frame instanceof Ellipse) ctx.ellipse(0, 0, frame.rx, frame.ry, 0, 0, Math.PI * 2)
            else ctx.rect(-frame.width / 2, -frame.height / 2, frame.width, frame.height)
            ctx.lineWidth = 1.5 / (z * Math.max(Math.abs(fm[0]), 0.0001))
            ctx.stroke()
          }
        }
        ctx.restore()
      }

      // while rotating, the angle shows in a badge under the pointer
      const rot = rotatingRef.current
      if (rot) {
        const deg = `${normAngle(rot.obj.angle ?? 0)}°`
        ctx.save()
        ctx.font = '600 12px system-ui, sans-serif'
        const tw = ctx.measureText(deg).width
        const x = rot.x + 16
        const y = rot.y + 16
        ctx.fillStyle = 'rgba(17,24,39,0.85)'
        ctx.beginPath()
        ctx.roundRect(x, y, tw + 14, 22, 6)
        ctx.fill()
        ctx.fillStyle = '#ffffff'
        ctx.textBaseline = 'middle'
        ctx.fillText(deg, x + 7, y + 11)
        ctx.restore()
      }
    })
    canvasRef.current = c
    const onChange = () => changed()
    c.on('object:added', onChange)
    c.on('object:removed', onChange)
    c.on('object:modified', (e) => { bakeTextScale(e.target); onChange() })
    c.on('text:changed', (e) => { fitTextWidth(e.target); c.requestRenderAll(); onChange() })
    // a hand-set wrap width stops auto-fitting (older hug-the-text boxes)
    c.on('object:resizing', (e) => { if (e.target instanceof Textbox) Object.assign(e.target, { autoWidth: false }) })
    const onSelect = () => {
      // selecting anything other than the crop box finishes the crop
      const cr = cropRef.current
      if (cr && c.getActiveObject() !== cr.box) endCropRef.current(true, false)
      updateFramePassThrough(c)
      rerender()
    }
    c.on('selection:created', onSelect)
    c.on('selection:updated', onSelect)
    c.on('selection:cleared', onSelect)
    // the crop box stays inside the picture
    const keepCropInside = (e: { target: FabricObject }) => {
      const cr = cropRef.current
      if (!cr || e.target !== cr.box) return
      placeCropBox(cr.img, cr.box, cropRegion(cr.img, cr.box), cr.ratio !== 'free')
    }
    c.on('object:moving', keepCropInside)
    c.on('object:scaling', keepCropInside)
    // shapes take the new size itself, so borders and corners keep their thickness
    c.on('object:scaling', (e) => {
      const o = e.target
      if (o === cropRef.current?.box || !bakeShapeScale(o)) return
      // the drag measures from its starting scale, which is now the shape's size
      if (e.transform) Object.assign(e.transform.original, { scaleX: o.scaleX, scaleY: o.scaleY })
    })
    // keep crops following their frames live while dragging
    const live = () => syncAllClips(c)
    c.on('object:moving', live)
    c.on('object:scaling', live)
    c.on('object:rotating', live)
    c.on('object:rotating', (e) => {
      // Shift snaps to 15° steps
      if (e.e.shiftKey) {
        e.target.rotate(Math.round((e.target.angle ?? 0) / 15) * 15)
        e.target.setCoords()
        syncAllClips(c)
      }
      const p = c.getViewportPoint(e.e)
      rotatingRef.current = { obj: e.target, x: p.x, y: p.y }
    })
    c.on('mouse:up', () => {
      if (!rotatingRef.current) return
      rotatingRef.current = null
      c.requestRenderAll()
    })
    c.on('object:skewing', live)
    c.on('object:resizing', live)
    // double-click a frame to adjust its image; double-click the image to go back to the frame
    c.on('mouse:dblclick', (e) => {
      const t = e.target
      if (!t) return
      // double-click the crop box to apply it; a plain image to start cropping
      if (cropRef.current?.box === t) { endCropRef.current(true); return }
      if (t instanceof FabricImage && !(t as Linkable).clipFrame && !(t as DObj).isBackground) {
        startCropRef.current(t)
        return
      }
      const other = isFrame(t) ? imageOfFrame(c, t) : (t as Linkable).clipFrame ? frameOfImage(c, t) : undefined
      if (!other) return
      c.setActiveObject(other)
      updateFramePassThrough(c)
      c.requestRenderAll()
      rerender()
    })

    // ── Zoom and pan ──
    // Ctrl/Cmd + wheel (or trackpad pinch) zooms at the pointer; the wheel pans
    // (Shift + wheel pans sideways); Space + drag pans.
    c.on('mouse:wheel', ({ e }) => {
      e.preventDefault()
      e.stopPropagation()
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1
      const dx = e.deltaX * unit
      const dy = e.deltaY * unit
      if (e.ctrlKey || e.metaKey) {
        const r = c.upperCanvasEl.getBoundingClientRect()
        zoomAt(zoomRef.current * Math.pow(0.998, dy), e.clientX - r.left, e.clientY - r.top)
      } else if (e.shiftKey && !dx) panBy(-dy, 0)
      else panBy(-dx, -dy)
    })
    let spaceDown = false
    let panFrom: { x: number; y: number } | null = null
    const setPanMode = (on: boolean) => {
      spaceDown = on
      c.skipTargetFind = on
      c.selection = !on
      c.defaultCursor = on ? 'grab' : 'default'
      c.setCursor(c.defaultCursor)
      if (!on) panFrom = null
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || isTypingTarget(e.target)) return
      if ((c.getActiveObject() as { isEditing?: boolean } | undefined)?.isEditing) return
      e.preventDefault() // no page scroll
      if (!spaceDown) setPanMode(true)
    }
    const onKeyUp = (e: KeyboardEvent) => { if (e.code === 'Space' && spaceDown) setPanMode(false) }
    const onBlur = () => { if (spaceDown) setPanMode(false) }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    const pointOf = (e: TPointerEvent) => ('touches' in e ? e.touches[0] ?? e.changedTouches[0] : e)
    c.on('mouse:down', ({ e }) => {
      if (!spaceDown) return
      const p = pointOf(e)
      panFrom = { x: p.clientX, y: p.clientY }
      c.setCursor('grabbing')
    })
    c.on('mouse:move', ({ e }) => {
      if (!panFrom) return
      const p = pointOf(e)
      panBy(p.clientX - panFrom.x, p.clientY - panFrom.y)
      panFrom = { x: p.clientX, y: p.clientY }
      c.setCursor('grabbing')
    })
    c.on('mouse:up', () => { if (panFrom) { panFrom = null; c.setCursor(spaceDown ? 'grab' : 'default') } })

    // a zoomed or panned view stays put when the work area resizes
    const ro = new ResizeObserver(() => fit(!fittedRef.current))
    if (areaRef.current) ro.observe(areaRef.current)

    if (pendingOpen.current) {
      const id = pendingOpen.current
      pendingOpen.current = null
      // the first page opens first; the rest load behind it, so switching pages is instant
      openPage(id, { stash: false }).then(() => loadAllPages())
    }
    return () => {
      ro.disconnect()
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
      c.dispose()
      canvasRef.current = null
      currentRef.current = null
      host.innerHTML = ''
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status])

  // ── Warn before leaving with unsaved work ───────────────────────────────────
  useEffect(() => {
    const dirty = pages.some((p) => p.dirtyDoc || p.dirtySlide) || deletedRef.current.length > 0
    if (!dirty) return
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', h)
    return () => window.removeEventListener('beforeunload', h)
  }, [pages])

  // ── Editing actions ─────────────────────────────────────────────────────────
  const c = canvasRef.current
  const active = c?.getActiveObject() as DObj | undefined
  const page = current

  const add = (o: FabricObject) => {
    if (!c) return
    prepareObject(o)
    c.add(o)
    c.setActiveObject(o)
    c.requestRenderAll()
  }

  const addText = (heading: boolean) => {
    if (!page) return
    // paragraph text: a fixed-width box (80% of the page, centred) that the text wraps inside
    const tb = new Textbox(heading ? 'Heading' : 'Your text here', {
      left: Math.round(page.width * 0.1), top: page.height * (heading ? 0.1 : 0.3),
      width: Math.round(page.width * 0.8),
      originX: 'left', originY: 'top',
      fontSize: Math.round(page.width * (heading ? 0.08 : 0.04)),
      fontWeight: heading ? 'bold' : 'normal', fontFamily: 'Arial', fill: '#111827',
    })
    Object.assign(tb, { autoWidth: false })
    add(tb)
  }

  const addRect = () => page && add(new Rect({
    left: page.width * 0.3, top: page.height * 0.35, width: page.width * 0.4, height: page.height * 0.25,
    originX: 'left', originY: 'top', fill: '#3b82f6',
  }))

  const addCircle = () => page && add(new Circle({
    left: page.width * 0.35, top: page.height * 0.35, radius: Math.min(page.width, page.height) * 0.15,
    originX: 'left', originY: 'top', fill: '#f59e0b',
  }))

  /** A full-page box filled with a two-colour gradient. */
  const addGradient = () => page && add(new Rect({
    left: 0, top: 0, width: page.width, height: page.height,
    originX: 'left', originY: 'top', fill: makeGradient(DEFAULT_GRADIENT), strokeWidth: 0,
  }))

  const addLine = () => page && add(new Line(
    [page.width * 0.2, page.height * 0.5, page.width * 0.8, page.height * 0.5],
    { stroke: '#111827', strokeWidth: Math.max(4, Math.round(page.width / 150)) },
  ))

  /** Adds an image centred on the page at up to 60% of its size. */
  const placeImage = async (src: string, driveId: string) => {
    if (!page) return
    const img = await FabricImage.fromURL(src)
    const s = Math.min((page.width * 0.6) / (img.width || 1), (page.height * 0.6) / (img.height || 1), 1)
    img.set({
      originX: 'left', originY: 'top', scaleX: s, scaleY: s,
      left: (page.width - (img.width || 0) * s) / 2, top: (page.height - (img.height || 0) * s) / 2,
    })
    Object.assign(img, { driveId })
    add(img)
  }

  // ── Replace image ───────────────────────────────────────────────────────────
  // Swaps the picture inside the existing image object, so its position,
  // rotation, opacity, layer, name and frame are all kept. The new picture fits
  // the old one's box; in a frame (or as a slide background) it fills it instead.
  const replaceImageSrc = async (img: FabricImage, src: string, driveId: string) => {
    if (!c) return
    const frame = frameOfImage(c, img)
    let center = img.getCenterPoint()
    const prevW = img.getScaledWidth()
    const prevH = img.getScaledHeight()
    await img.setSrc(src)
    const el = img.getElement() as HTMLImageElement
    const w = el.naturalWidth || el.width || 1
    const h = el.naturalHeight || el.height || 1
    img.set({ width: w, height: h, cropX: 0, cropY: 0 })
    let scale: number
    if (frame) {
      const r = frame.getBoundingRect()
      scale = Math.max(r.width / w, r.height / h)
      center = frame.getCenterPoint()
    } else if ((img as DObj).isBackground) {
      scale = Math.max(prevW / w, prevH / h)
    } else {
      scale = Math.min(prevW / w, prevH / h)
    }
    img.set({ scaleX: scale, scaleY: scale, dirty: true })
    img.setPositionByOrigin(center, 'center', 'center')
    img.setCoords()
    Object.assign(img, { driveId })
    if (frame) syncClip(frame, img)
    c.requestRenderAll()
    changed()
  }

  const replaceFromFile = async (file: File) => {
    const img = active
    if (!(img instanceof FabricImage) || !post) return
    const label = 'Uploading replacement image'
    setImporting({ label, progress: 0 })
    try {
      const ext = file.name.split('.').pop() || 'png'
      const named = new File([file], `${slugify(post.title)}_asset_${Date.now()}.${ext}`, { type: file.type })
      const driveId = driveIdOf(await uploadToPostFolder(named, postId, post.title, (f) => setImporting({ label, progress: f })))
      setImporting({ label: 'Placing image' })
      if (!driveId) throw new Error('Upload did not return a Drive file')
      const local = URL.createObjectURL(file)
      cacheDriveBlob(driveId, local)
      await replaceImageSrc(img, local, driveId)
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Could not replace the image')
    } finally {
      setImporting(null)
    }
  }

  const insertAsset = async (a: DesignAsset) => {
    const target = replaceTarget && c?.getObjects().includes(replaceTarget) ? replaceTarget : null
    if (importing) return
    setImporting({ label: `${target ? 'Replacing with' : 'Importing'} ${a.name}`, assetId: a.id })
    try {
      const src = await resolveDriveBlob(a.driveId, await idToken())
      if (target) {
        await replaceImageSrc(target, src, a.driveId)
        setReplaceTarget(null)
        setLeftTab('design')
        c?.setActiveObject(target)
        c?.requestRenderAll()
        return
      }
      await placeImage(src, a.driveId)
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Could not add the asset')
    } finally {
      setImporting(null)
    }
  }

  /** Puts the selected image into the shared asset library. */
  const addSelectedToAssets = async () => {
    const img = active as (FabricImage & DObj) | undefined
    if (!img?.driveId || !user) return
    const name = window.prompt('Name for this asset', 'Image')?.trim()
    if (!name) return
    try {
      await addDoc(collection(firestore, 'designAssets'), {
        name, driveId: img.driveId, url: `https://drive.google.com/file/d/${img.driveId}/view`,
        width: img.width, height: img.height,
        uploadedBy: { email: user.email ?? '', name: user.displayName || 'User' },
        createdAt: serverTimestamp(),
      })
      setNotice(`Added "${name}" to the asset library.`)
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Could not add to the library')
    }
  }

  // ── Templates ───────────────────────────────────────────────────────────────
  const saveTemplate = async (name: string, scope: 'page' | 'all') => {
    if (!user || !c) return
    stashCurrent()
    const list = scope === 'all' ? pagesRef.current : pagesRef.current.filter((p) => p.id === currentRef.current)
    const token = await idToken()
    const pagesOut = list.map((p) => ({
      width: p.width, height: p.height, json: p.json ? toStoredJson(p.json) : p.stored,
    }))
    const firstJson = list[0].json ?? await fromStoredJson(list[0].stored, token)
    const thumb = await renderThumb(list[0].width, list[0].height, firstJson)
    const size = pagesOut.reduce((n, x) => n + x.json.length, 0) + thumb.length
    if (size > MAX_TEMPLATE_BYTES) throw new Error('This design is too large to save as one template. Try saving a single page.')
    await addDoc(collection(firestore, 'designTemplates'), {
      name, pages: pagesOut, thumb,
      sourcePostId: postId, sourcePostTitle: post?.title ?? '',
      createdBy: { email: user.email ?? '', name: user.displayName || 'User' },
      createdAt: serverTimestamp(),
    })
    setNotice(`Saved template "${name}".`)
  }

  /** Adds a template's pages after the current page (or replaces an empty design). */
  const applyTemplate = async (t: DesignTemplate) => {
    if (!t.pages?.length || importing) return
    const n = t.pages.length
    const label = `Importing template "${t.name}"`
    const step = (i: number) => setImporting({
      label, templateId: t.id, progress: i / n, detail: n > 1 ? `Page ${Math.min(i + 1, n)} of ${n}` : 'Loading images',
    })
    step(0)
    try {
      stashCurrent()
      const token = await idToken()
      const fresh: PageState[] = []
      for (const [i, tp] of t.pages.entries()) {
        step(i)
        fresh.push({
          id: newPageId(postId), width: tp.width, height: tp.height,
          json: await fromStoredJson(tp.json, token), stored: '',
          imageUrl: null, dirtySlide: true, dirtyDoc: true,
        })
      }
      setImporting({ label, templateId: t.id, progress: 1, detail: 'Placing pages' })
      const list = pagesRef.current
      const replaceEmpty = list.length === 1 && isEmptyPage(list[0])
      // the empty page may already have been auto-saved: remove its saved copy too
      if (replaceEmpty && (list[0].stored || list[0].savedOrder !== undefined)) deletedRef.current.push(list[0].id)
      setPages((ps) => {
        if (replaceEmpty) return fresh
        const i = ps.findIndex((x) => x.id === currentRef.current)
        return [...ps.slice(0, i + 1), ...fresh, ...ps.slice(i + 1)]
      })
      if (replaceEmpty) currentRef.current = null
      await openPage(fresh[0].id, { stash: false })
      setLeftTab('design')
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Could not use the template')
    } finally {
      setImporting(null)
    }
  }

  const addImage = async (file: File) => {
    if (!page || !post) return
    const label = 'Uploading image'
    setImporting({ label, progress: 0 })
    try {
      const ext = file.name.split('.').pop() || 'png'
      const named = new File([file], `${slugify(post.title)}_asset_${Date.now()}.${ext}`, { type: file.type })
      const link = await uploadToPostFolder(named, postId, post.title, (f) => setImporting({ label, progress: f }))
      setImporting({ label: 'Placing image' })
      const driveId = driveIdOf(link)
      if (!driveId) throw new Error('Upload did not return a Drive file')
      const local = URL.createObjectURL(file)
      cacheDriveBlob(driveId, local)
      await placeImage(local, driveId)
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Image upload failed')
    } finally {
      setImporting(null)
    }
  }

  const setProp = (key: string, value: unknown) => setProps({ [key]: value })
  const setProps = (props: Record<string, unknown>) => {
    if (!c) return
    const objs = c.getActiveObjects()
    objs.forEach((o) => { o.set(props as Partial<FabricObject>); fitTextWidth(o); o.setCoords() })
    c.requestRenderAll()
    changed()
  }

  /** Gives every selected object its own gradient fill (each needs its own instance). */
  const setGradient = (spec: GradientSpec) => {
    if (!c) return
    c.getActiveObjects().forEach((o) => o.set({ fill: makeGradient(spec) }))
    c.requestRenderAll()
    changed()
  }

  /** Rotates the selection (several items turn together) around its centre. */
  const setAngle = (deg: number) => {
    const o = c?.getActiveObject()
    if (!c || !o || !isFinite(deg)) return
    o.rotate(((deg % 360) + 360) % 360)
    o.setCoords()
    c.requestRenderAll()
    changed()
    rerender()
  }

  // ── Align & distribute ──────────────────────────────────────────────────────
  // One item: relative to the page. Several: relative to the selection's
  // outer edges, or to the page when "Page" is chosen.
  type Box = { o: FabricObject; l: number; t: number; w: number; h: number }

  const arrange = (fn: (boxes: Box[]) => void) => {
    if (!c) return
    const objs = c.getActiveObjects()
    if (!objs.length) return
    // leave the group selection first so every object has page coordinates
    c.discardActiveObject()
    const boxes = objs.map((o) => {
      const r = o.getBoundingRect()
      return { o, l: r.left, t: r.top, w: r.width, h: r.height }
    })
    fn(boxes)
    objs.forEach((o) => o.setCoords())
    c.setActiveObject(objs.length > 1 ? new ActiveSelection(objs, { canvas: c }) : objs[0])
    c.requestRenderAll()
    changed()
  }

  const moveBy = (o: FabricObject, dx: number, dy: number) =>
    o.set({ left: (o.left ?? 0) + dx, top: (o.top ?? 0) + dy })

  const align = (edge: 'left' | 'hcenter' | 'right' | 'top' | 'vcenter' | 'bottom') => arrange((boxes) => {
    if (!page) return
    const toPage = boxes.length === 1 || alignTo === 'page'
    const L = toPage ? 0 : Math.min(...boxes.map((b) => b.l))
    const R = toPage ? page.width : Math.max(...boxes.map((b) => b.l + b.w))
    const T = toPage ? 0 : Math.min(...boxes.map((b) => b.t))
    const B = toPage ? page.height : Math.max(...boxes.map((b) => b.t + b.h))
    for (const b of boxes) {
      if (edge === 'left') moveBy(b.o, L - b.l, 0)
      else if (edge === 'hcenter') moveBy(b.o, (L + R) / 2 - (b.l + b.w / 2), 0)
      else if (edge === 'right') moveBy(b.o, R - (b.l + b.w), 0)
      else if (edge === 'top') moveBy(b.o, 0, T - b.t)
      else if (edge === 'vcenter') moveBy(b.o, 0, (T + B) / 2 - (b.t + b.h / 2))
      else moveBy(b.o, 0, B - (b.t + b.h))
    }
  })

  /**
   * Equal gaps between items. With 3+ items (relative to the selection) the
   * outermost items stay put; otherwise the items are spread across the page
   * with equal space before, between and after them.
   */
  const distribute = (axis: 'h' | 'v') => arrange((boxes) => {
    if (!page) return
    const pos = (b: Box) => (axis === 'h' ? b.l : b.t)
    const size = (b: Box) => (axis === 'h' ? b.w : b.h)
    const sorted = [...boxes].sort((a, b) => pos(a) - pos(b))
    const total = sorted.reduce((n, b) => n + size(b), 0)
    let cur: number
    let gap: number
    if (sorted.length >= 3 && alignTo === 'selection') {
      const start = pos(sorted[0])
      const end = pos(sorted[sorted.length - 1]) + size(sorted[sorted.length - 1])
      gap = (end - start - total) / (sorted.length - 1)
      cur = start
    } else {
      const span = axis === 'h' ? page.width : page.height
      gap = (span - total) / (sorted.length + 1)
      cur = gap
    }
    for (const b of sorted) {
      const d = cur - pos(b)
      moveBy(b.o, axis === 'h' ? d : 0, axis === 'v' ? d : 0)
      cur += size(b) + gap
    }
  })

  // ── Clip to shape (frames) ──────────────────────────────────────────────────
  // See the Frames notes at the top: the shape stays on the page as an
  // invisible frame and the image is clipped to a page-positioned copy of it.
  const isShape = (o: FabricObject) => o instanceof Rect || o instanceof Circle || o instanceof Ellipse

  /** An image plus one plain shape selected together. */
  const clipPair = () => {
    const objs = c?.getActiveObjects() ?? []
    if (objs.length !== 2) return null
    const img = objs.find((o) => o instanceof FabricImage)
    const shape = objs.find((o) => o !== img && isShape(o) && !isFrame(o))
    return img && shape ? { img, shape } : null
  }

  /** Detaches an image from its frame. The frame becomes a normal, visible shape again. */
  const unlink = (img: FabricObject, frame?: FabricObject) => {
    img.set({ clipPath: undefined, dirty: true })
    delete (img as Linkable).clipFrame
    if (frame) {
      const f = frame as Linkable
      frame.set({
        fill: typeof f.frameFill === 'string' || f.frameFill instanceof Gradient ? f.frameFill : '#3b82f6',
        opacity: 0.5,
      })
      if (f._tempNoEvent) { f._tempNoEvent = false; frame.evented = true }
      delete f.frameFor
      delete f.frameFill
    }
  }

  /** Makes `frame` the crop window of `img`, stacked just above it. */
  const linkFrame = async (img: FabricObject, frame: FabricObject) => {
    if (!c) return
    const oldFrame = frameOfImage(c, img)
    if (oldFrame && oldFrame !== frame) {
      unlink(img, oldFrame)
      suppressRef.current = true
      c.remove(oldFrame)
      suppressRef.current = false
    }
    const clip = await frame.clone()
    clip.set({ absolutePositioned: true, fill: '#000000', stroke: null, opacity: 1 })
    const f = frame as Linkable
    Object.assign(img, { clipFrame: ensureUid(frame) })
    ensureUid(img)
    f.frameFor = (img as Linkable).uid
    f.frameFill = frame.fill
    frame.set({ fill: 'rgba(0,0,0,0)', opacity: 1, selectable: true, evented: true })
    img.set({ clipPath: clip, dirty: true })
    suppressRef.current = true
    c.remove(frame)
    c.insertAt(c.getObjects().indexOf(img) + 1, frame)
    suppressRef.current = false
    syncClip(frame, img)
  }

  const clipToSelectedShape = async () => {
    const pair = clipPair()
    if (!c || !pair) return
    c.discardActiveObject() // back to page coordinates
    await linkFrame(pair.img, pair.shape)
    c.setActiveObject(pair.shape)
    updateFramePassThrough(c)
    c.requestRenderAll()
    changed()
  }

  /** Frames the selected image (or the image of the selected frame) with a ready-made shape. */
  const clipToPreset = async (kind: 'circle' | 'rounded' | 'ellipse') => {
    if (!c || !active) return
    const img = active instanceof FabricImage ? active : isFrame(active) ? imageOfFrame(c, active) : undefined
    if (!img) return
    const center = img.getCenterPoint()
    const w = img.getScaledWidth()
    const h = img.getScaledHeight()
    const m = Math.min(w, h)
    const base = {
      left: center.x, top: center.y, originX: 'center' as const, originY: 'center' as const,
      angle: img.angle ?? 0, fill: '#3b82f6', strokeWidth: 0,
    }
    const frame = kind === 'circle' ? new Circle({ ...base, radius: m / 2 })
      : kind === 'ellipse' ? new Ellipse({ ...base, rx: w / 2, ry: h / 2 })
      : new Rect({ ...base, width: w, height: h, rx: m * 0.12, ry: m * 0.12 })
    prepareObject(frame)
    c.discardActiveObject()
    suppressRef.current = true
    c.add(frame)
    suppressRef.current = false
    await linkFrame(img, frame)
    c.setActiveObject(frame)
    updateFramePassThrough(c)
    c.requestRenderAll()
    changed()
  }

  /** Removes the clip; the frame comes back as a half-transparent shape above the image. */
  const releaseClip = () => {
    if (!c || !active) return
    const img = active instanceof FabricImage ? active : isFrame(active) ? imageOfFrame(c, active) : undefined
    if (!img?.clipPath) return
    const frame = frameOfImage(c, img)
    if (frame) {
      unlink(img, frame)
      c.setActiveObject(frame)
    } else {
      // older designs: clip stored inside the image, in its own coordinates
      const clip = img.clipPath as FabricObject
      const m = util.multiplyTransformMatrices(img.calcTransformMatrix(), clip.calcTransformMatrix())
      img.set({ clipPath: undefined, dirty: true })
      util.applyTransformToObject(clip, m)
      clip.set({ opacity: 0.5, selectable: true, evented: true, absolutePositioned: false })
      prepareObject(clip)
      suppressRef.current = true
      c.insertAt(c.getObjects().indexOf(img) + 1, clip)
      suppressRef.current = false
      c.setActiveObject(clip)
    }
    updateFramePassThrough(c)
    c.requestRenderAll()
    changed()
  }

  // ── Crop ────────────────────────────────────────────────────────────────────
  const startCrop = (img: FabricImage) => {
    if (!c || cropRef.current) return
    c.discardActiveObject()
    const r: Region = { cx: 0, cy: 0, w: img.width, h: img.height } // the part showing now
    const box = new Rect({
      width: r.w, height: r.h, originX: 'center', originY: 'center',
      fill: 'rgba(0,0,0,0)', strokeWidth: 0, lockRotation: true, lockSkewingX: true, lockSkewingY: true,
      borderColor: '#ffffff', cornerColor: '#ffffff', cornerStrokeColor: '#7c3aed',
      transparentCorners: false, cornerSize: 12, excludeFromExport: true,
    }) as CropBox
    box._cropBox = true
    box._sideReady = true // keep the plain stretch handles (see prepareObject)
    box.setControlsVisibility({ mtr: false })
    placeCropBox(img, box, r, false, true)
    cropRef.current = { img, box, ratio: 'free' }
    setCropRatio('free')
    setCtxTab(null)
    c.uniformScaling = false
    suppressRef.current = true
    c.add(box)
    suppressRef.current = false
    c.setActiveObject(box)
    c.requestRenderAll()
    rerender()
  }
  startCropRef.current = startCrop

  const endCrop = (apply: boolean, reselect = true) => {
    const cr = cropRef.current
    if (!c || !cr) return
    if (apply) applyCropBox(cr.img, cr.box)
    dropCrop()
    if (reselect && c.getObjects().includes(cr.img)) c.setActiveObject(cr.img)
    updateFramePassThrough(c)
    c.requestRenderAll()
    if (apply) changed()
    rerender()
  }
  endCropRef.current = endCrop

  const chooseCropRatio = (key: string) => {
    const cr = cropRef.current
    if (!c || !cr || !page) return
    const { img, box } = cr
    cr.ratio = key
    setCropRatio(key)
    const free = key === 'free'
    c.uniformScaling = !free
    // fixed shapes resize from the corners only
    box.setControlsVisibility({ ml: free, mr: free, mt: free, mb: free, mtr: false })
    if (!free) {
      const b = fullBounds(img)
      const target = key === 'original' ? b.w / b.h
        : key === 'page' ? page.width / page.height
        : CROP_RATIOS.find((x) => x.key === key)?.ratio ?? 1
      // the largest box of that shape the picture holds, around the current crop
      const a = (target * img.scaleY) / img.scaleX
      const w = Math.min(b.w, b.h * a)
      const cur = cropRegion(img, box)
      placeCropBox(img, box, { cx: cur.cx, cy: cur.cy, w, h: w / a }, true, true)
    }
    c.requestRenderAll()
  }

  /** Crop box back to the whole picture. */
  const resetCrop = () => {
    const cr = cropRef.current
    if (!c || !cr) return
    const b = fullBounds(cr.img)
    cr.ratio = 'free'
    setCropRatio('free')
    c.uniformScaling = false
    cr.box.setControlsVisibility({ ml: true, mr: true, mt: true, mb: true, mtr: false })
    placeCropBox(cr.img, cr.box, { cx: (b.x0 + b.x1) / 2, cy: (b.y0 + b.y1) / 2, w: b.w, h: b.h }, false, true)
    c.requestRenderAll()
  }

  /** Selects the image and its frame together, to move them as one. */
  const selectWithPartner = () => {
    if (!c || !active) return
    const partner = isFrame(active) ? imageOfFrame(c, active) : frameOfImage(c, active)
    if (!partner) return
    c.setActiveObject(new ActiveSelection([active, partner], { canvas: c }))
    updateFramePassThrough(c)
    c.requestRenderAll()
    rerender()
  }

  /** Images and frames are deleted / duplicated together with their partner. */
  const withPartners = (objs: FabricObject[]) => {
    if (!c) return objs
    const out = new Set(objs)
    for (const o of objs) {
      const p = isFrame(o) ? imageOfFrame(c, o) : frameOfImage(c, o)
      if (p) out.add(p)
    }
    return [...out]
  }

  const removeSelected = () => {
    if (!c) return
    const objs = c.getActiveObjects()
    if (!objs.length) return
    c.discardActiveObject()
    suppressRef.current = true
    for (const o of objs) {
      if (isFrame(o)) {
        // deleting just the frame un-crops its image
        const img = imageOfFrame(c, o)
        if (img && !objs.includes(img)) unlink(img)
      } else if ((o as Linkable).clipFrame) {
        // deleting the image takes its (invisible) frame with it
        const frame = frameOfImage(c, o)
        if (frame && !objs.includes(frame)) c.remove(frame)
      }
    }
    objs.forEach((o) => c.remove(o))
    suppressRef.current = false
    c.requestRenderAll()
    changed()
  }

  const duplicate = async () => {
    if (!c) return
    const selected = c.getActiveObjects()
    if (!selected.length) return
    c.discardActiveObject()
    const objs = withPartners(selected)
      .sort((a, b) => c.getObjects().indexOf(a) - c.getObjects().indexOf(b))
    suppressRef.current = true
    const clones: FabricObject[] = []
    const idMap = new Map<string, string>()
    for (const o of objs) {
      const k = await o.clone(SERIAL_PROPS)
      k.set({ left: (o.left ?? 0) + 30, top: (o.top ?? 0) + 30 })
      const oldId = (o as Linkable).uid
      const nid = newUid()
      Object.assign(k, { uid: nid })
      if (oldId) idMap.set(oldId, nid)
      prepareObject(k)
      c.add(k)
      clones.push(k)
    }
    // point the copies' links at each other
    for (const k of clones) {
      const l = k as Linkable
      if (l.clipFrame) l.clipFrame = idMap.get(l.clipFrame)
      if (l.frameFor) l.frameFor = idMap.get(l.frameFor)
    }
    syncAllClips(c)
    suppressRef.current = false
    // select the copies of what was selected (a partner tags along unselected)
    const picked = clones.filter((_, i) => selected.includes(objs[i]))
    const pick = picked.length ? picked : clones
    c.setActiveObject(pick.length === 1 ? pick[0] : new ActiveSelection(pick, { canvas: c }))
    updateFramePassThrough(c)
    c.requestRenderAll()
    changed()
  }

  const layer = (dir: 'up' | 'down' | 'top' | 'bottom') => {
    if (!c || !active) return
    if (dir === 'up') c.bringObjectForward(active)
    else if (dir === 'down') c.sendObjectBackwards(active)
    else if (dir === 'top') c.bringObjectToFront(active)
    else {
      c.sendObjectToBack(active)
      // keep a slide's background image underneath everything
      const bg = c.getObjects().find((o) => (o as DObj).isBackground)
      if (bg && bg !== active) c.sendObjectToBack(bg)
    }
    c.requestRenderAll()
    changed()
  }

  const restore = async (s: string) => {
    if (!c) return
    dropCrop()
    suppressRef.current = true
    c.discardActiveObject()
    await c.loadFromJSON(JSON.parse(s))
    suppressRef.current = false
    fit() // loadFromJSON drops the page clip
    markDirty()
    rerender()
  }
  const undo = () => {
    const h = historyRef.current
    if (h.idx > 0) { h.idx--; restore(h.stack[h.idx]) }
  }
  const redo = () => {
    const h = historyRef.current
    if (h.idx < h.stack.length - 1) { h.idx++; restore(h.stack[h.idx]) }
  }

  const setBackground = (color: string) => {
    if (!c) return
    c.backgroundColor = color
    c.requestRenderAll()
    changed()
  }

  const MIN_SIDE = 50
  const MAX_SIDE = 5000
  const applyCustomSize = () => {
    if (!customSize) return
    const w = Math.round(Number(customSize.w))
    const h = Math.round(Number(customSize.h))
    if (!(w >= MIN_SIDE && w <= MAX_SIDE && h >= MIN_SIDE && h <= MAX_SIDE)) {
      setNotice(`Width and height must be between ${MIN_SIDE} and ${MAX_SIDE} px.`)
      return
    }
    resize(w, h)
    setCustomSize(null)
  }

  const resize = (w: number, h: number) => {
    const id = currentRef.current
    if (!id) return
    setPages((ps) => ps.map((p) => (p.id === id ? { ...p, width: w, height: h, dirtySlide: true, dirtyDoc: true, rev: (p.rev ?? 0) + 1 } : p)))
    requestAnimationFrame(() => fit())
  }

  const unlockBackground = () => {
    if (!c) return
    const bg = c.getObjects().find((o) => (o as DObj).isBackground)
    if (!bg) return
    bg.set({ selectable: true, evented: true, hasControls: true })
    Object.assign(bg, { isBackground: false })
    c.setActiveObject(bg)
    c.requestRenderAll()
    changed()
  }

  // ── Layers ──────────────────────────────────────────────────────────────────
  const isLocked = (o: FabricObject) => o.selectable === false

  const layerLabel = (o: FabricObject) => {
    const d = o as DObj
    if (d.layerName) return d.layerName
    if (d.isBackground) return 'Slide image (background)'
    if (o instanceof Textbox) return (o.text || 'Text').replace(/\s+/g, ' ').slice(0, 28) || 'Text'
    if (o instanceof FabricImage) return o.clipPath ? 'Image (in frame)' : 'Image'
    if (isFrame(o)) return o instanceof Circle ? 'Frame (circle)' : o instanceof Ellipse ? 'Frame (oval)' : 'Frame (box)'
    if (o instanceof Rect) return 'Box'
    if (o instanceof Circle) return 'Circle'
    if (o instanceof Ellipse) return 'Oval'
    if (o instanceof Line) return 'Line'
    return 'Object'
  }

  const layerIcon = (o: FabricObject) =>
    o instanceof Textbox ? <Type size={12} />
      : o instanceof FabricImage ? <ImageIcon size={12} />
      : o instanceof Circle ? <CircleIcon size={12} />
      : o instanceof Line ? <Minus size={12} />
      : <Square size={12} />

  /** Selects a layer; with `add` (Shift / Ctrl / Cmd) it's added to or taken out of the selection. */
  const selectLayer = (o: FabricObject, add = false) => {
    if (!c || isLocked(o) || !o.visible) return
    if (add) {
      const cur = c.getActiveObjects()
      const next = (cur.includes(o) ? cur.filter((x) => x !== o) : [...cur, o])
        .sort((a, b) => c.getObjects().indexOf(a) - c.getObjects().indexOf(b))
      c.discardActiveObject()
      if (next.length === 1) c.setActiveObject(next[0])
      else if (next.length > 1) c.setActiveObject(new ActiveSelection(next, { canvas: c }))
    } else {
      c.setActiveObject(o)
    }
    updateFramePassThrough(c)
    c.requestRenderAll()
    rerender()
  }

  const toggleVisible = (o: FabricObject) => {
    if (!c) return
    if (o.visible && c.getActiveObjects().includes(o)) c.discardActiveObject()
    o.set({ visible: !o.visible })
    c.requestRenderAll()
    changed()
  }

  const toggleLock = (o: FabricObject) => {
    if (!c) return
    if (isLocked(o)) {
      o.set({ selectable: true, evented: true, hasControls: true })
      Object.assign(o, { isBackground: false })
    } else {
      if (c.getActiveObjects().includes(o)) c.discardActiveObject()
      o.set({ selectable: false, evented: false })
    }
    c.requestRenderAll()
    changed()
  }

  /** Moves a layer to a stack index (0 = bottom). */
  const moveLayerTo = (o: FabricObject, index: number) => {
    if (!c) return
    const max = c.getObjects().length - 1
    c.moveObjectTo(o, Math.max(0, Math.min(max, index)))
    c.requestRenderAll()
    changed()
  }

  const finishRename = () => {
    if (!renaming) return
    const name = renaming.value.trim()
    Object.assign(renaming.obj, { layerName: name || undefined })
    setRenaming(null)
    changed()
  }

  // ── Pages ───────────────────────────────────────────────────────────────────
  const addPage = () => {
    const p = blankPage(postId, page?.width, page?.height)
    stashCurrent()
    setPages((ps) => [...ps, p])
    openPage(p.id, { stash: false })
  }

  const duplicatePage = () => {
    if (!c || !page) return
    stashCurrent()
    const p: PageState = {
      ...blankPage(postId, page.width, page.height),
      json: serialize(c),
    }
    setPages((ps) => {
      const i = ps.findIndex((x) => x.id === page.id)
      return [...ps.slice(0, i + 1), p, ...ps.slice(i + 1)]
    })
    openPage(p.id, { stash: false })
  }

  const deletePage = (id: string) => {
    const list = pagesRef.current
    if (list.length <= 1) return
    const target = list.find((p) => p.id === id)
    const msg = target?.imageUrl
      ? 'Delete this page? Its slide stays on the post, but it will no longer be linked to a design.'
      : 'Delete this page?'
    if (!window.confirm(msg)) return
    const i = list.findIndex((p) => p.id === id)
    if (target?.stored || target?.imageUrl) deletedRef.current.push(id)
    setPages((ps) => ps.filter((p) => p.id !== id))
    if (currentRef.current === id) {
      currentRef.current = null
      const next = pagesRef.current[Math.min(i, pagesRef.current.length - 1)]
      openPage(next.id, { stash: false })
    }
  }

  const movePage = (id: string, d: -1 | 1) => {
    setPages((ps) => {
      const i = ps.findIndex((p) => p.id === id)
      const j = i + d
      if (j < 0 || j >= ps.length) return ps
      const next = [...ps]
      ;[next[i], next[j]] = [next[j], next[i]]
      return next.map((p) => (p.id === id || p.id === ps[j].id ? { ...p, dirtyDoc: true } : p))
    })
  }

  // ── Save ────────────────────────────────────────────────────────────────────
  /**
   * Saves run one after another (auto-save and the buttons never overlap).
   * silent = auto-save: draft only, no notices, shown in the top-bar status.
   */
  /** updateSlides: false = draft only; 'current' / 'all' = also export the edited page(s) as slides. */
  const save = (updateSlides: false | 'current' | 'all', silent = false) => {
    const run = saveChain.current.then(() => doSave(updateSlides, silent))
    saveChain.current = run.catch(() => {})
    return run
  }

  const doSave = async (updateSlides: false | 'current' | 'all', silent: boolean) => {
    if (!post || !user) return
    stashCurrent()
    const before = pagesRef.current
    const orderChanged = before.some((p, i) => p.savedOrder !== undefined && p.savedOrder !== i)
    if (silent && !updateSlides && !before.some((p) => p.dirtyDoc) && !deletedRef.current.length && !orderChanged) return
    // what each page looked like when this save began
    const revAtStart = new Map(before.map((p) => [p.id, p.rev ?? 0]))
    if (!silent) setNotice('')
    setSaveState({ state: 'saving' })
    try {
      const list = pagesRef.current
      // only edited pages are exported (a page that hasn't loaded can't have been edited)
      const toExport = !updateSlides ? []
        : list.filter((p) => p.dirtySlide && p.json && (updateSlides === 'all' || p.id === currentRef.current))
      const exported = new Map<string, string>()
      const slug = slugify(post.title)
      // each slide is two steps (draw, upload), then one for saving
      const steps = toExport.length * 2 + 1
      const showProgress = !silent && toExport.length > 0
      for (let n = 0; n < toExport.length; n++) {
        const p = toExport[n]
        const what = `slide ${list.indexOf(p) + 1}${toExport.length > 1 ? ` (${n + 1} of ${toExport.length})` : ''}`
        setBusy(`Exporting ${what}…`)
        if (showProgress) setProgress({ done: n * 2, total: steps, label: `Drawing ${what}…` })
        const blob = await renderPage(p)
        const file = new File([blob], `${slug}_design_p${list.indexOf(p) + 1}_${Date.now()}.png`, { type: 'image/png' })
        if (showProgress) setProgress({ done: n * 2 + 1, total: steps, label: `Uploading ${what}…` })
        exported.set(p.id, await uploadToPostFolder(file, postId, post.title))
      }

      if (showProgress) setProgress({ done: steps - 1, total: steps, label: 'Saving to the post…' })
      if (!silent) setBusy('Saving…')
      const replacedSlides: number[] = []
      let reordered = false
      if (updateSlides || exported.size || !post.sourceFileUrl) {
        await runTransaction(firestore, async (tx) => {
          const ref = doc(firestore, 'posts', postId)
          const snap = await tx.get(ref)
          const data = snap.data() ?? {}
          const images = [...((data.images as string[] | undefined) ?? [])]
          replacedSlides.length = 0
          reordered = false
          if (updateSlides || exported.size) {
            // The designer's slides take the positions they hold in the post, filled
            // in page order, so the post follows the designer. Slides added outside
            // the designer keep their places; new pages' slides go after the rest.
            const used = new Set<number>()
            const slots: number[] = []
            const placed: { id: string; url: string; old: number }[] = []
            for (const p of list) {
              const old = p.imageUrl ? images.findIndex((u, k) => u === p.imageUrl && !used.has(k)) : -1
              const url = exported.get(p.id) ?? (old >= 0 ? images[old] : undefined)
              if (!url) continue
              if (old >= 0) { used.add(old); slots.push(old) }
              placed.push({ id: p.id, url, old })
            }
            slots.sort((a, b) => a - b)
            let next = images.length
            while (slots.length < placed.length) slots.push(next++)
            placed.forEach(({ id, url, old }, j) => {
              const at = slots[j]
              images[at] = url
              if (exported.has(id)) replacedSlides.push(at + 1)
              else if (at !== old) reordered = true
            })
          }
          const update: Record<string, unknown> = {}
          if (exported.size || reordered) update.images = images
          if (!data.sourceFileUrl) update.sourceFileUrl = designUrl(window.location.origin, postId)
          if (Object.keys(update).length) tx.update(ref, update)
        })
      }

      const batch = writeBatch(firestore)
      const storedById = new Map<string, string>()
      list.forEach((p, i) => {
        const url = exported.get(p.id)
        if (!p.dirtyDoc && !url) return
        const stored = p.json ? toStoredJson(p.json) : p.stored
        if (stored.length > 900_000) throw new Error(`Page ${i + 1} is too large to save. Remove some objects and try again.`)
        storedById.set(p.id, stored)
        batch.set(doc(firestore, 'posts', postId, 'designPages', p.id), {
          order: i, width: p.width, height: p.height, json: stored,
          imageUrl: url ?? p.imageUrl ?? null,
          updatedAt: serverTimestamp(), updatedBy: user.email ?? '',
        })
      })
      // order may have shifted for pages that weren't otherwise touched
      list.forEach((p, i) => {
        if (!storedById.has(p.id) && p.stored && p.savedOrder !== i) {
          batch.set(doc(firestore, 'posts', postId, 'designPages', p.id), { order: i }, { merge: true })
        }
      })
      const deleting = [...deletedRef.current]
      for (const id of deleting) batch.delete(doc(firestore, 'posts', postId, 'designPages', id))
      await batch.commit()
      deletedRef.current = deletedRef.current.filter((id) => !deleting.includes(id))

      const orderById = new Map(list.map((p, i) => [p.id, i]))
      setPages((ps) => ps.map((p) => {
        const url = exported.get(p.id)
        const stored = storedById.get(p.id) ?? p.stored
        // edited again while saving? keep it marked so the next save picks it up
        const untouched = (p.rev ?? 0) === revAtStart.get(p.id)
        const savedOrder = storedById.has(p.id) || p.stored ? orderById.get(p.id) : p.savedOrder
        return {
          ...p, stored, savedOrder,
          dirtyDoc: untouched ? false : p.dirtyDoc,
          ...(url ? { imageUrl: url, dirtySlide: untouched ? false : p.dirtySlide } : {}),
        }
      }))
      setSaveState({ state: 'saved', at: new Date() })

      if (replacedSlides.length || reordered) {
        const actor = { uid: user.uid, name: user.displayName || 'User', photoURL: user.photoURL || '', email: user.email || '' }
        const parts: string[] = []
        if (replacedSlides.length) parts.push(`slide${replacedSlides.length > 1 ? 's' : ''} ${replacedSlides.sort((a, b) => a - b).join(', ')}`)
        if (reordered) parts.push('the slide order')
        const label = parts.join(' and ')
        await addDoc(collection(firestore, 'posts', postId, 'history'), {
          type: 'design_saved', actor, timestamp: serverTimestamp(), after: label,
        })
        await notify({
          recipients: [post.createdBy?.email, post.assignedTo],
          actor: { email: actor.email, name: actor.name, photoURL: actor.photoURL },
          type: 'post_edited', postId, postTitle: post.title,
          message: `${actor.name} updated ${label} of "${post.title}" in the designer`,
        })
        setNotice(`Saved. Updated ${label} on the post.`)
      } else if (updateSlides) {
        setNotice(updateSlides === 'current'
          ? 'Saved. This page has no changes, so its slide was not updated.'
          : 'Saved. No slides needed updating.')
      }
    } catch (e) {
      console.error('design save failed:', e)
      setSaveState({ state: 'error' })
      if (!silent) setNotice(e instanceof Error ? e.message : 'Save failed')
    } finally {
      if (!silent) setBusy('')
      setProgress(null)
    }
  }

  // ── Auto-save: a draft save a few seconds after editing stops ───────────────
  const saveRef = useRef(save)
  saveRef.current = save
  const hasUnsaved = pages.some((p) => p.dirtyDoc || (p.savedOrder !== undefined && p.savedOrder !== pages.indexOf(p)))
    || deletedRef.current.length > 0

  useEffect(() => {
    if (!autoSave || status !== 'ready' || !hasUnsaved || importing) return
    const t = setTimeout(() => { saveRef.current(false, true) }, AUTOSAVE_MS)
    return () => clearTimeout(t)
  }, [pages, autoSave, status, hasUnsaved, importing])

  // retry after a failed auto-save (e.g. offline)
  useEffect(() => {
    if (!autoSave || saveState.state !== 'error') return
    const t = setTimeout(() => { saveRef.current(false, true) }, AUTOSAVE_RETRY_MS)
    return () => clearTimeout(t)
  }, [autoSave, saveState])

  const toggleAutoSave = () => {
    setAutoSave((v) => {
      try { localStorage.setItem(AUTOSAVE_KEY, v ? 'off' : 'on') } catch { /* private mode */ }
      return !v
    })
  }

  // ── Keyboard ────────────────────────────────────────────────────────────────
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const cv = canvasRef.current
      if (!cv || isTypingTarget(e.target)) return
      const obj = cv.getActiveObject() as (FabricObject & { isEditing?: boolean }) | undefined
      const mod = e.ctrlKey || e.metaKey
      // zoom the design rather than the browser page
      if (mod && (e.key === '=' || e.key === '+')) { e.preventDefault(); zoomBy(ZOOM_STEP); return }
      if (mod && (e.key === '-' || e.key === '_')) { e.preventDefault(); zoomBy(1 / ZOOM_STEP); return }
      if (mod && e.key === '0') { e.preventDefault(); fit(); return }
      if (cropRef.current) {
        // while cropping: Enter applies, Escape cancels, arrows move the crop box
        if (e.key === 'Enter') { e.preventDefault(); endCrop(true) }
        else if (e.key === 'Escape') { e.preventDefault(); endCrop(false) }
        else if (e.key.startsWith('Arrow')) {
          e.preventDefault()
          const { img, box, ratio } = cropRef.current
          const step = (e.shiftKey ? 10 : 1) / (img.scaleX || 1)
          const r = cropRegion(img, box)
          r.cx += e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0
          r.cy += e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0
          placeCropBox(img, box, r, ratio !== 'free')
          cv.requestRenderAll()
        }
        return
      }
      if (e.key === 'Escape' && ctxTab) { setCtxTab(null); return }
      if (obj?.isEditing) return
      if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo() }
      else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo() }
      else if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); duplicate() }
      else if (obj && (e.key === 'Delete' || e.key === 'Backspace')) { e.preventDefault(); removeSelected() }
      else if (obj && e.key.startsWith('Arrow')) {
        e.preventDefault()
        const step = e.shiftKey ? 10 : 1
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0
        const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0
        obj.set({ left: (obj.left ?? 0) + dx, top: (obj.top ?? 0) + dy })
        obj.setCoords()
        cv.requestRenderAll()
        changed()
      }
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  })

  // an open toolbar panel closes on a click anywhere else
  useEffect(() => {
    if (!ctxTab) return
    const h = (e: PointerEvent) => {
      if (!toolbarRef.current?.contains(e.target as Node)) setCtxTab(null)
    }
    window.addEventListener('pointerdown', h)
    return () => window.removeEventListener('pointerdown', h)
  }, [ctxTab])

  // ── Render ──────────────────────────────────────────────────────────────────
  if (authLoading) return <Centered>Loading…</Centered>
  if (!user) return <Centered>Please sign in to use the designer.</Centered>
  if (!isRegUser) return <Centered>You don&apos;t have permission to design posts.</Centered>
  if (status === 'error') return <Centered>{error} <Link className="text-blue-600 underline" href={`/smcal/${postId}`}>Back to post</Link></Centered>

  const slideIndex = page?.imageUrl && post ? (post.images || []).indexOf(page.imageUrl) : -1
  const isAssignee = !!post && (post.assignedTo ? post.assignedTo === user.email : post.createdBy?.uid === user.uid)
  const anyDirty = pages.some((p) => p.dirtySlide)
  const selCount = c?.getActiveObjects().length ?? 0
  const isText = active instanceof Textbox
  const text = isText ? (active as Textbox) : null
  const hasBg = !!c?.getObjects().some((o) => (o as DObj).isBackground)
  // the temporary crop box (always on top) isn't a layer
  const stack = (c?.getObjects() ?? []).filter((o) => !(o as CropBox)._cropBox)
  const layers = [...stack].reverse()
  const activeObjs = c?.getActiveObjects() ?? []
  const sizeKey = page ? `${page.width}x${page.height}` : ''
  const h = historyRef.current

  const iconBtn = 'p-1.5 rounded-md text-gray-600 hover:bg-gray-100 disabled:opacity-30 disabled:hover:bg-transparent'
  const toolBtn = 'flex flex-col items-center gap-1 p-2 rounded-lg text-[11px] text-gray-600 hover:bg-blue-50 hover:text-blue-700 border border-gray-100'
  const label = 'block text-[10px] font-semibold uppercase tracking-wide text-gray-400 mb-1'
  const toggle = (on: boolean) => `${iconBtn} ${on ? 'bg-blue-100 text-blue-700' : ''}`
  const chip = 'text-[11px] border border-gray-200 rounded-md px-2 py-1 hover:bg-gray-50'

  // ── Toolbar above the canvas: tabs for what is selected ──
  const isImage = active instanceof FabricImage
  const isFrameSel = !!active && isFrame(active)
  const kind: 'none' | 'multi' | 'text' | 'image' | 'frame' | 'line' | 'shape' =
    !active ? 'none' : selCount > 1 ? 'multi' : isText ? 'text' : isImage ? 'image'
      : isFrameSel ? 'frame' : active instanceof Line ? 'line' : 'shape'
  const kindLabel = {
    none: 'Page', multi: `${selCount} items`, text: 'Text', image: 'Image', frame: 'Frame', line: 'Line', shape: 'Shape',
  }[kind]
  /** The image a crop or clip acts on: the selected image, or the image in the selected frame */
  const framedImage = c && active
    ? (isImage ? active : isFrameSel ? imageOfFrame(c, active) : undefined) as FabricImage | undefined
    : undefined

  const pageBgPanel = () => (
    <div className="space-y-2 text-xs text-gray-600">
      <ColorInput label="Background" value={c?.backgroundColor} fallback="#ffffff" onChange={setBackground} />
      {hasBg && (
        <button onClick={unlockBackground} className="text-[11px] text-blue-600 hover:underline">
          Unlock slide image to move or resize it
        </button>
      )}
    </div>
  )

  const fontPanel = () => text && (
    <div className="space-y-2">
      <select
        value={text.fontFamily}
        onChange={(e) => setProp('fontFamily', e.target.value)}
        className="w-full text-xs border border-gray-200 rounded-lg px-2 py-1.5"
      >
        {FONTS.map((f) => <option key={f} value={f} style={{ fontFamily: f }}>{f}</option>)}
      </select>
      <div className="flex items-center gap-1">
        <input
          type="number" min={6} max={600}
          value={Math.round(text.fontSize ?? 40)}
          onChange={(e) => setProp('fontSize', Math.max(6, Number(e.target.value) || 6))}
          className="w-16 text-xs border border-gray-200 rounded-lg px-2 py-1"
          title="Font size"
        />
        <button className={toggle(text.fontWeight === 'bold')} onClick={() => setProp('fontWeight', text.fontWeight === 'bold' ? 'normal' : 'bold')} title="Bold"><Bold size={14} /></button>
        <button className={toggle(text.fontStyle === 'italic')} onClick={() => setProp('fontStyle', text.fontStyle === 'italic' ? 'normal' : 'italic')} title="Italic"><Italic size={14} /></button>
        <button className={toggle(!!text.underline)} onClick={() => setProp('underline', !text.underline)} title="Underline"><Underline size={14} /></button>
      </div>
      <div className="flex items-center gap-1">
        <button className={toggle(text.textAlign === 'left')} onClick={() => setProp('textAlign', 'left')} title="Align left"><AlignLeft size={14} /></button>
        <button className={toggle(text.textAlign === 'center')} onClick={() => setProp('textAlign', 'center')} title="Align center"><AlignCenter size={14} /></button>
        <button className={toggle(text.textAlign === 'right')} onClick={() => setProp('textAlign', 'right')} title="Align right"><AlignRight size={14} /></button>
        {!(text as AutoText).autoWidth && (
          <button
            className="ml-auto text-[10px] text-blue-600 hover:underline"
            onClick={() => { fitTextWidth(text, true); c?.requestRenderAll(); changed() }}
            title="Shrink the box to the width of the text"
          >
            Fit box to text
          </button>
        )}
      </div>
      <label className="flex items-center justify-between gap-2 text-xs text-gray-600">
        Line height
        <span className="flex items-center gap-1">
          <input
            type="range" min={0.5} max={3} step={0.05}
            value={text.lineHeight ?? 1.16}
            onChange={(e) => setProp('lineHeight', Number(e.target.value))}
            className="w-20"
          />
          <input
            type="number" min={0.5} max={3} step={0.05}
            value={Math.round((text.lineHeight ?? 1.16) * 100) / 100}
            onChange={(e) => {
              const v = Number(e.target.value)
              if (isFinite(v) && v > 0) setProp('lineHeight', Math.min(5, Math.max(0.3, v)))
            }}
            className="w-14 text-xs border border-gray-200 rounded-lg px-1.5 py-0.5"
            title="Line height"
          />
        </span>
      </label>
    </div>
  )

  const fillPanel = () => {
    if (!active) return null
    const grad = readGradient(active.fill)
    return (
      <div className="space-y-2 text-xs text-gray-600">
        {!isText && (
          <div className="flex rounded-md bg-gray-100 p-0.5 text-[10px] w-fit">
            <button
              onClick={() => grad && setProp('fill', grad.from)}
              className={`px-2 py-0.5 rounded ${!grad ? 'bg-white shadow-sm text-gray-800' : 'text-gray-500'}`}
            >
              Solid
            </button>
            <button
              onClick={() => !grad && setGradient({
                ...DEFAULT_GRADIENT,
                from: typeof active.fill === 'string' && active.fill ? active.fill : DEFAULT_GRADIENT.from,
              })}
              className={`px-2 py-0.5 rounded ${grad ? 'bg-white shadow-sm text-gray-800' : 'text-gray-500'}`}
            >
              Gradient
            </button>
          </div>
        )}
        {grad && !isText
          ? <GradientInput value={grad} onChange={setGradient} />
          : <ColorInput label={isText ? 'Text colour' : 'Fill'} value={active.fill} onChange={(v) => setProp('fill', v)} />}
      </div>
    )
  }

  const borderPanel = () => active && (
    <div className="space-y-2 text-xs text-gray-600">
      <ColorInput label={active instanceof Line ? 'Colour' : 'Border'} value={active.stroke} onChange={(v) => setProp('stroke', v)} />
      {active instanceof Rect ? borderWidthControls(active) : (
        <label className="flex items-center justify-between gap-2">
          {active instanceof Line ? 'Thickness' : 'Border width'}
          <input type="range" min={0} max={60} value={active.strokeWidth ?? 0}
            onChange={(e) => setProp('strokeWidth', Number(e.target.value))} className="w-28" />
        </label>
      )}
      {active instanceof Rect && cornerControls(active)}
    </div>
  )

  /** "All same" / "Separate" switch for the corner and border controls. */
  const linkToggle = (linked: boolean, onClick: () => void, what: string) => (
    <button
      onClick={onClick}
      className={`flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] ${linked ? 'bg-violet-100 text-violet-700' : 'bg-gray-100 text-gray-500 hover:bg-gray-200'}`}
      title={linked ? `Set each ${what} separately` : `Use the same value for every ${what}`}
    >
      {linked ? <Link2 size={12} /> : <Unlink2 size={12} />}
      {linked ? 'All same' : 'Separate'}
    </button>
  )

  /** One border width for the whole box, or (unlinked) a width per side. */
  const borderWidthControls = (rect: Rect) => {
    const borders = rect.borders
    const linked = !borders
    const all = Math.round(rect.strokeWidth ?? 0)
    const toggle = () => linked
      ? setProps({ borders: [all, all, all, all] as Borders })
      : setProps({ borders: undefined, strokeWidth: Math.max(...borders) })
    const setSide = (i: number, v: number) => {
      if (!borders) return
      const next = [...borders] as Borders
      next[i] = Math.max(0, v || 0)
      // fabric's bounds allow for strokeWidth, so it follows the widest side
      setProps({ borders: next, strokeWidth: Math.max(...next) })
    }
    const sides: [string, number][] = [['Top', 0], ['Right', 1], ['Bottom', 2], ['Left', 3]]
    return (
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          Border width
          {linkToggle(linked, toggle, 'side')}
        </div>
        {linked ? (
          <div className="flex items-center gap-2">
            <input type="range" min={0} max={60} value={all}
              onChange={(e) => setProp('strokeWidth', Number(e.target.value))} className="flex-1" />
            <input type="number" min={0} value={all}
              onChange={(e) => setProp('strokeWidth', Math.max(0, Number(e.target.value) || 0))}
              className="w-12 rounded border border-gray-200 px-1 py-0.5 text-right tabular-nums" />
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-1.5">
            {sides.map(([label, i]) => (
              <label key={i} className="flex items-center gap-1 rounded border border-gray-200 px-1.5 py-0.5" title={`${label} border`}>
                {/* a small square with this side drawn solid */}
                <span className="h-2.5 w-2.5 shrink-0 border border-dashed border-gray-300"
                  style={{ [`border${label}`]: '2px solid #6b7280' }} />
                <input type="number" min={0} value={Math.round(borders[i])}
                  onChange={(e) => setSide(i, Number(e.target.value))}
                  className="w-full min-w-0 bg-transparent text-right tabular-nums outline-none" />
              </label>
            ))}
          </div>
        )}
      </div>
    )
  }

  /** One radius for all corners, or (unlinked) a radius per corner. */
  const cornerControls = (rect: Rect) => {
    const radii = rect.radii
    const linked = !radii
    const all = Math.round(rect.rx ?? 0)
    const toggle = () => linked
      ? setProps({ radii: [all, all, all, all] as Radii })
      : setProps({ radii: undefined, rx: radii[0], ry: radii[0] })
    const setCorner = (i: number, v: number) => {
      if (!radii) return
      const next = [...radii] as Radii
      next[i] = Math.max(0, v || 0)
      setProps({ radii: next })
    }
    const corners: [string, number][] = [['Top left', 0], ['Top right', 1], ['Bottom left', 3], ['Bottom right', 2]]
    return (
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          Corner radius
          {linkToggle(linked, toggle, 'corner')}
        </div>
        {linked ? (
          <div className="flex items-center gap-2">
            <input type="range" min={0} max={200} value={all}
              onChange={(e) => setProps({ rx: Number(e.target.value), ry: Number(e.target.value) })}
              className="flex-1" />
            <input type="number" min={0} value={all}
              onChange={(e) => setProps({ rx: Math.max(0, Number(e.target.value) || 0), ry: Math.max(0, Number(e.target.value) || 0) })}
              className="w-12 rounded border border-gray-200 px-1 py-0.5 text-right tabular-nums" />
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-1.5">
            {corners.map(([label, i]) => (
              <label key={i} className="flex items-center gap-1 rounded border border-gray-200 px-1.5 py-0.5" title={label}>
                <span
                  className={`h-2.5 w-2.5 shrink-0 border-gray-400 ${
                    i === 0 ? 'border-t-2 border-l-2 rounded-tl' : i === 1 ? 'border-t-2 border-r-2 rounded-tr'
                      : i === 2 ? 'border-b-2 border-r-2 rounded-br' : 'border-b-2 border-l-2 rounded-bl'}`}
                />
                <input type="number" min={0} value={Math.round(radii[i])}
                  onChange={(e) => setCorner(i, Number(e.target.value))}
                  className="w-full min-w-0 bg-transparent text-right tabular-nums outline-none" />
              </label>
            ))}
          </div>
        )}
      </div>
    )
  }

  const opacityPanel = () => active && (
    <label className="flex items-center justify-between gap-2 text-xs text-gray-600">
      Opacity
      <input type="range" min={0.05} max={1} step={0.05} value={active.opacity ?? 1}
        onChange={(e) => setProp('opacity', Number(e.target.value))} className="w-32" />
      <span className="w-8 text-right tabular-nums text-gray-500">{Math.round((active.opacity ?? 1) * 100)}%</span>
    </label>
  )

  const positionPanel = () => (
    <div className="space-y-2">
      {selCount > 1 && (
        <div className="flex items-center gap-1 text-[10px] text-gray-500">
          Align to
          <div className="flex rounded-md bg-gray-100 p-0.5 ml-auto">
            {(['selection', 'page'] as const).map((k) => (
              <button
                key={k}
                onClick={() => setAlignTo(k)}
                className={`px-1.5 py-0.5 rounded capitalize ${alignTo === k ? 'bg-white shadow-sm text-gray-800' : ''}`}
              >
                {k}
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="flex items-center justify-between">
        <button className={iconBtn} onClick={() => align('left')} title="Align left"><AlignStartVertical size={15} /></button>
        <button className={iconBtn} onClick={() => align('hcenter')} title="Centre horizontally"><AlignCenterVertical size={15} /></button>
        <button className={iconBtn} onClick={() => align('right')} title="Align right"><AlignEndVertical size={15} /></button>
        <button className={iconBtn} onClick={() => align('top')} title="Align top"><AlignStartHorizontal size={15} /></button>
        <button className={iconBtn} onClick={() => align('vcenter')} title="Centre vertically"><AlignCenterHorizontal size={15} /></button>
        <button className={iconBtn} onClick={() => align('bottom')} title="Align bottom"><AlignEndHorizontal size={15} /></button>
      </div>
      <div className="flex items-center gap-1 text-[10px] text-gray-500">
        Space evenly
        <button className={`${iconBtn} ml-auto`} onClick={() => distribute('h')} title="Space evenly horizontally"><AlignHorizontalSpaceAround size={15} /></button>
        <button className={iconBtn} onClick={() => distribute('v')} title="Space evenly vertically"><AlignVerticalSpaceAround size={15} /></button>
      </div>
      {selCount === 1 && (
        <div className="flex items-center gap-1 text-[10px] text-gray-500 pt-2 border-t border-gray-100">
          Layer
          <button className={`${iconBtn} ml-auto`} onClick={() => layer('top')} title="Bring to front"><ChevronsUp size={15} /></button>
          <button className={iconBtn} onClick={() => layer('up')} title="Bring forward"><ArrowUp size={15} /></button>
          <button className={iconBtn} onClick={() => layer('down')} title="Send backward"><ArrowDown size={15} /></button>
          <button className={iconBtn} onClick={() => layer('bottom')} title="Send to back"><ChevronsDown size={15} /></button>
        </div>
      )}
    </div>
  )

  const clipPanel = () => {
    if (!c || !active) return null
    const framed = isFrameSel || !!active.clipPath
    const partner = isFrameSel ? imageOfFrame(c, active) : frameOfImage(c, active)
    return (
      <div className="space-y-2">
        <p className="text-[10px] text-gray-500">
          {isFrameSel ? 'Frame — moving it changes the crop' : framed ? 'Image in frame — moving it changes what shows' : 'Clip the image to a shape'}
        </p>
        <div className="flex gap-1">
          <button className={`flex-1 ${chip}`} onClick={() => clipToPreset('circle')} title="Clip to a circle">◯ Circle</button>
          <button className={`flex-1 ${chip}`} onClick={() => clipToPreset('rounded')} title="Clip to a rounded rectangle">▢ Rounded</button>
          <button className={`flex-1 ${chip}`} onClick={() => clipToPreset('ellipse')} title="Clip to an ellipse">⬭ Oval</button>
        </div>
        {framed ? (
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            {partner && (
              <button
                onClick={() => { c.setActiveObject(partner); updateFramePassThrough(c); c.requestRenderAll(); rerender() }}
                className="text-[11px] text-blue-600 hover:underline"
              >
                {isFrameSel ? 'Adjust image' : 'Select frame'}
              </button>
            )}
            {partner && (
              <button onClick={selectWithPartner} className="text-[11px] text-blue-600 hover:underline" title="Select both to move them together">
                Move together
              </button>
            )}
            <button onClick={releaseClip} className="text-[11px] text-red-500 hover:underline">Release clip</button>
            <p className="w-full text-[10px] text-gray-400 leading-snug">Double-click to switch between the frame and its image.</p>
          </div>
        ) : (
          <p className="text-[10px] text-gray-400 leading-snug">
            Or draw a box or circle over the image, Shift-click to select both, and clip to it.
          </p>
        )}
      </div>
    )
  }

  const replacePanel = () => isImage && (
    <div className="space-y-2">
      <div className="flex gap-1.5">
        <button onClick={() => { setCtxTab(null); replaceFileRef.current?.click() }} className={`flex-1 ${chip}`}>Upload…</button>
        <button
          onClick={() => { setCtxTab(null); setReplaceTarget(active as FabricImage); setLeftTab('assets') }}
          className={`flex-1 ${chip}`}
        >
          From library
        </button>
      </div>
      <p className="text-[10px] text-gray-400 leading-snug">Keeps the position, size, frame and adjustments.</p>
      {(active as DObj).driveId && (
        <button onClick={() => { setCtxTab(null); addSelectedToAssets() }} className="text-[11px] text-blue-600 hover:underline">
          + Add this image to the asset library
        </button>
      )}
    </div>
  )

  const adjustPanel = () => isImage && c && (
    <ImageAdjustPanel
      key={objectKey(active)} image={active as FabricImage} canvas={c} onChange={changed}
      // a clipped image's stroke follows its frame's shape (the image itself is clipped away there)
      strokeTarget={(active.clipPath && frameOfImage(c, active)) || active}
    />
  )

  const angle = normAngle(active?.angle ?? 0)
  const rotatePanel = () => (
    <div className="space-y-2 text-xs text-gray-600">
      <div className="flex items-center gap-2">
        <label className="flex items-center gap-1.5">
          Angle
          <span className="relative">
            <input
              key={angle} // shows the new angle after a drag on the canvas
              type="number" step={1} defaultValue={angle}
              onKeyDown={(e) => {
                if (e.key === 'Enter') setAngle(Number((e.target as HTMLInputElement).value))
                if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                  e.preventDefault()
                  setAngle(angle + (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 15 : 1))
                }
              }}
              onBlur={(e) => { const n = Number(e.target.value); if (n !== angle) setAngle(n) }}
              className="w-20 border border-gray-200 rounded-lg pl-2 pr-5 py-1 tabular-nums"
              aria-label="Rotation angle in degrees"
            />
            <span className="absolute right-2 top-1/2 -translate-y-1/2 text-[10px] text-gray-400 pointer-events-none">°</span>
          </span>
        </label>
        {angle !== 0 && (
          <button onClick={() => setAngle(0)} className="ml-auto text-[11px] text-blue-600 hover:underline">Reset</button>
        )}
      </div>
      <input
        type="range" min={0} max={359} step={1} value={angle}
        onChange={(e) => setAngle(Number(e.target.value))}
        className="w-full accent-blue-600"
        aria-label="Rotation"
      />
      <div className="flex gap-1">
        <button className={`flex-1 ${chip}`} onClick={() => setAngle(angle - 90)} title="Rotate 90° anticlockwise">↺ 90°</button>
        <button className={`flex-1 ${chip}`} onClick={() => setAngle(angle + 90)} title="Rotate 90° clockwise">↻ 90°</button>
        <button className={`flex-1 ${chip}`} onClick={() => setAngle(angle + 180)} title="Rotate 180°">180°</button>
      </div>
      <p className="text-[10px] text-gray-400 leading-snug">
        Type an angle and press Enter, or drag the round handle on the canvas (hold Shift for 15° steps).
      </p>
    </div>
  )

  type CtxTab = { key: string; label: string; icon: ReactNode; panel?: () => ReactNode; action?: () => void; wide?: boolean }
  const tabs: CtxTab[] = []
  const pair = clipPair()
  if (kind === 'none') tabs.push({ key: 'bg', label: 'Background', icon: <Palette size={14} />, panel: pageBgPanel })
  if (kind === 'text') {
    tabs.push({ key: 'font', label: 'Font', icon: <ALargeSmall size={14} />, panel: fontPanel })
    tabs.push({ key: 'fill', label: 'Colour', icon: <Palette size={14} />, panel: fillPanel })
  }
  if (kind === 'shape') {
    tabs.push({ key: 'fill', label: 'Fill', icon: <Palette size={14} />, panel: fillPanel })
    tabs.push({ key: 'border', label: 'Border', icon: <PenLine size={14} />, panel: borderPanel })
  }
  if (kind === 'line') tabs.push({ key: 'border', label: 'Line', icon: <PenLine size={14} />, panel: borderPanel })
  if (framedImage) tabs.push({ key: 'crop', label: 'Crop', icon: <Crop size={14} />, action: () => startCrop(framedImage) })
  if (kind === 'image' || kind === 'frame') tabs.push({ key: 'clip', label: kind === 'frame' ? 'Frame' : 'Shape', icon: <Shapes size={14} />, panel: clipPanel })
  if (kind === 'image') {
    tabs.push({ key: 'adjust', label: 'Adjust', icon: <SlidersHorizontal size={14} />, panel: adjustPanel, wide: true })
    tabs.push({ key: 'replace', label: 'Replace', icon: <RefreshCw size={14} />, panel: replacePanel })
  }
  if (pair) tabs.push({ key: 'clipPair', label: 'Clip image to shape', icon: <Shapes size={14} />, action: clipToSelectedShape })
  if (kind === 'text' || kind === 'image' || kind === 'shape' || kind === 'line') {
    tabs.push({ key: 'opacity', label: 'Transparency', icon: <Droplet size={14} />, panel: opacityPanel })
  }
  if (active) tabs.push({ key: 'rotate', label: `Rotate ${angle}°`, icon: <RotateCw size={14} />, panel: rotatePanel })
  if (active) tabs.push({ key: 'position', label: selCount > 1 ? 'Align' : 'Position', icon: <Move size={14} />, panel: positionPanel })
  const openTab = tabs.find((t) => t.key === ctxTab && t.panel)

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-gray-100">
      {/* ── Top bar ── */}
      <header className="h-14 bg-white border-b border-gray-200 flex items-center gap-2 px-3 flex-shrink-0">
        <Link href={`/smcal/${postId}`} className="flex items-center gap-1 text-sm text-gray-500 hover:text-gray-800">
          <ChevronLeft size={16} /> Post
        </Link>
        <div className="h-6 w-px bg-gray-200 mx-1" />
        <p className="text-sm font-semibold text-gray-800 truncate max-w-[30vw]">
          Design · {post?.title ?? '…'}
        </p>
        <div className="flex-1" />
        <button onClick={undo} disabled={h.idx <= 0} className={iconBtn} title="Undo (Ctrl+Z)"><Undo2 size={16} /></button>
        <button onClick={redo} disabled={h.idx >= h.stack.length - 1} className={iconBtn} title="Redo (Ctrl+Shift+Z)"><Redo2 size={16} /></button>
        <div className="relative">
          <select
            value={PAGE_SIZES.some((s) => `${s.width}x${s.height}` === sizeKey) ? sizeKey : 'current'}
            onChange={(e) => {
              if (e.target.value === '__custom') {
                setCustomSize({ w: String(page?.width ?? 1080), h: String(page?.height ?? 1080) })
                return
              }
              const s = PAGE_SIZES.find((x) => `${x.width}x${x.height}` === e.target.value)
              if (s) resize(s.width, s.height)
            }}
            className="text-xs border border-gray-200 rounded-lg px-2 py-1.5 bg-white"
            title="Page size"
          >
            {PAGE_SIZES.map((s) => <option key={s.label} value={`${s.width}x${s.height}`}>{s.label}</option>)}
            {!PAGE_SIZES.some((s) => `${s.width}x${s.height}` === sizeKey) && page && (
              <option value="current">Custom {page.width}×{page.height}</option>
            )}
            <option value="__custom">Custom size…</option>
          </select>

          {customSize && (
            <div className="absolute right-0 top-full mt-2 z-20 w-56 bg-white border border-gray-200 rounded-xl shadow-lg p-3">
              <p className="text-xs font-semibold text-gray-700 mb-2">Custom size (px)</p>
              <div className="flex items-center gap-1.5">
                <input
                  type="number" min={MIN_SIDE} max={MAX_SIDE} value={customSize.w} autoFocus
                  onChange={(e) => setCustomSize({ ...customSize, w: e.target.value })}
                  onKeyDown={(e) => { if (e.key === 'Enter') applyCustomSize(); if (e.key === 'Escape') setCustomSize(null) }}
                  className="w-20 text-xs border border-gray-200 rounded-lg px-2 py-1.5"
                  aria-label="Width"
                />
                <span className="text-xs text-gray-400">×</span>
                <input
                  type="number" min={MIN_SIDE} max={MAX_SIDE} value={customSize.h}
                  onChange={(e) => setCustomSize({ ...customSize, h: e.target.value })}
                  onKeyDown={(e) => { if (e.key === 'Enter') applyCustomSize(); if (e.key === 'Escape') setCustomSize(null) }}
                  className="w-20 text-xs border border-gray-200 rounded-lg px-2 py-1.5"
                  aria-label="Height"
                />
              </div>
              <p className="text-[10px] text-gray-400 mt-1.5">Width × height, {MIN_SIDE}–{MAX_SIDE} px.</p>
              <div className="flex justify-end gap-2 mt-2">
                <button onClick={() => setCustomSize(null)} className="text-xs text-gray-400 hover:text-gray-600">Cancel</button>
                <button onClick={applyCustomSize} className="text-xs bg-blue-600 text-white px-3 py-1 rounded-lg hover:bg-blue-700">Apply</button>
              </div>
            </div>
          )}
        </div>
        <SaveStatus state={saveState} unsaved={hasUnsaved} autoSave={autoSave} />
        <label className="flex items-center gap-1 text-[11px] text-gray-500 cursor-pointer select-none" title="Save the design as a draft automatically while you work">
          <input type="checkbox" checked={autoSave} onChange={toggleAutoSave} className="accent-blue-600" />
          Auto-save
        </label>
        <button
          onClick={() => save(false)}
          disabled={!!busy}
          className="text-xs border border-gray-200 text-gray-700 px-3 py-1.5 rounded-lg hover:bg-gray-50 disabled:opacity-50"
        >
          Save draft
        </button>
        <div className="flex rounded-lg overflow-hidden">
          {/* <button
            onClick={() => save('current')}
            disabled={!!busy}
            className="text-xs bg-blue-600 text-white px-3 py-1.5 hover:bg-blue-700 disabled:opacity-50"
            title="Save, and export this page as its slide if it has been edited"
          >
            Update this slide{current?.dirtySlide ? ' •' : ''}
          </button> */}
          <button
            onClick={() => save('all')}
            disabled={!!busy}
            className="text-xs bg-blue-700 text-white px-3 py-1.5 border-l border-blue-500 hover:bg-blue-800 disabled:opacity-50"
            title="Save, and export every edited page as its slide"
          >
            Update slides{anyDirty ? ` (${pages.filter((p) => p.dirtySlide).length})` : ''}
          </button>
        </div>
        <button
          onClick={() => setShowComments((v) => !v)}
          className={toggle(showComments)}
          title={showComments ? 'Hide comments' : 'Show comments'}
        >
          <MessageSquare size={16} />
        </button>
      </header>

      {progress && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/30" role="dialog" aria-modal="true" aria-label="Exporting slides">
          <div className="w-80 rounded-xl bg-white p-5 shadow-xl space-y-3">
            <div className="flex items-baseline justify-between text-sm">
              <span className="font-medium text-gray-800">Updating slides</span>
              <span className="tabular-nums text-xs text-gray-500">{Math.round((progress.done / progress.total) * 100)}%</span>
            </div>
            <div
              className="h-2 w-full overflow-hidden rounded-full bg-gray-100"
              role="progressbar" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done}
            >
              <div
                className="h-full rounded-full bg-blue-600 transition-[width] duration-300"
                style={{ width: `${Math.max(4, (progress.done / progress.total) * 100)}%` }}
              />
            </div>
            <p className="text-xs text-gray-500">{progress.label}</p>
          </div>
        </div>
      )}

      {(busy || notice) && (
        <div className={`px-4 py-1.5 text-xs flex items-center gap-3 flex-shrink-0
          ${busy ? 'bg-blue-50 text-blue-700' : 'bg-amber-50 text-amber-800'}`}>
          <span>{busy || notice}</span>
          {!busy && <button onClick={() => setNotice('')} className="ml-auto text-amber-600 hover:text-amber-900">Dismiss</button>}
        </div>
      )}

      <div className="flex-1 flex min-h-0">
        {/* ── Left: tools + properties ── */}
        <aside className="w-60 bg-white border-r border-gray-200 overflow-y-auto p-3 space-y-5 flex-shrink-0">
          <div className="flex rounded-lg bg-gray-100 p-0.5 text-[11px] font-medium">
            {([['design', 'Design'], ['assets', 'Assets'], ['templates', 'Templates']] as const).map(([k, l]) => (
              <button
                key={k}
                onClick={() => { setLeftTab(k); if (k !== 'assets') setReplaceTarget(null) }}
                className={`flex-1 py-1 rounded-md ${leftTab === k ? 'bg-white shadow-sm text-gray-800' : 'text-gray-500 hover:text-gray-700'}`}
              >
                {l}
              </button>
            ))}
          </div>

          {leftTab === 'assets' && replaceTarget && (
            <div className="text-[11px] bg-purple-50 text-purple-800 border border-purple-200 rounded-lg px-2 py-1.5 flex items-start gap-2">
              <span className="flex-1">Pick an image to replace the selected one.</span>
              <button onClick={() => { setReplaceTarget(null); setLeftTab('design') }} className="text-purple-500 hover:text-purple-800">Cancel</button>
            </div>
          )}

          {leftTab === 'assets' && user && (
            <AssetsPanel
              me={{ email: user.email ?? '', name: user.displayName || 'User' }}
              isAdmin={role === 'admin'}
              onInsert={insertAsset}
              importingId={importing?.assetId}
              onError={showError}
            />
          )}

          {leftTab === 'templates' && user && (
            <TemplatesPanel
              me={{ email: user.email ?? '', name: user.displayName || 'User' }}
              isAdmin={role === 'admin'}
              pageCount={pages.length}
              onSave={saveTemplate}
              onUse={applyTemplate}
              importingId={importing?.templateId}
              onError={showError}
            />
          )}

          {leftTab === 'design' && (<>
          <div>
            <span className={label}>Add</span>
            <div className="grid grid-cols-3 gap-1.5">
              <button className={toolBtn} onClick={() => addText(true)}><Type size={18} className="font-bold" />Heading</button>
              <button className={toolBtn} onClick={() => addText(false)}><Type size={14} />Text</button>
              <button className={toolBtn} onClick={() => fileRef.current?.click()}><ImageIcon size={16} />Image</button>
              <button className={toolBtn} onClick={addRect}><Square size={16} />Box</button>
              <button className={toolBtn} onClick={addCircle}><CircleIcon size={16} />Circle</button>
              <button className={toolBtn} onClick={addLine}><Minus size={16} />Line</button>
              <button className={toolBtn} onClick={addGradient}><Blend size={16} />Gradient</button>
            </div>
            <input
              ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden"
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) addImage(f) }}
            />
            <input
              ref={replaceFileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden"
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) replaceFromFile(f) }}
            />
          </div>

          <p className="text-[11px] text-gray-400 leading-relaxed">
            Select something on the page and its options appear in the bar above the canvas.
            Double-click text to edit it, or an image to crop it. Arrow keys nudge (Shift for 10px),
            Delete removes, Ctrl+D duplicates.
          </p>

          {/* ── Layers: top of the stack first ── */}
          <div>
            <span className={`${label} flex items-center gap-1`}><Layers size={11} /> Layers</span>
            {layers.length === 0 ? (
              <p className="text-[11px] text-gray-400">Nothing on this page yet.</p>
            ) : (
              <ul className="space-y-0.5">
                {layers.map((o) => {
                  const stackIdx = stack.indexOf(o)
                  const selected = activeObjs.includes(o)
                  const locked = isLocked(o)
                  return (
                    <li
                      key={stackIdx + '-' + layerLabel(o)}
                      draggable={!renaming}
                      onDragStart={() => { dragLayer.current = o }}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={(e) => {
                        e.preventDefault()
                        const from = dragLayer.current
                        dragLayer.current = null
                        if (from && from !== o) moveLayerTo(from, stackIdx)
                      }}
                      onClick={(e) => selectLayer(o, e.shiftKey || e.ctrlKey || e.metaKey)}
                      className={`group flex items-center gap-1.5 px-1.5 py-1 rounded-md text-xs cursor-pointer select-none
                        ${selected ? 'bg-blue-100 text-blue-800' : 'hover:bg-gray-50 text-gray-700'}
                        ${o.visible ? '' : 'opacity-50'}`}
                      title="Click to select (Shift-click to add more), drag to reorder, double-click to rename"
                    >
                      <GripVertical size={12} className="text-gray-300 flex-shrink-0 cursor-grab" />
                      <span className="text-gray-400 flex-shrink-0">{layerIcon(o)}</span>
                      {renaming?.obj === o ? (
                        <input
                          autoFocus
                          value={renaming.value}
                          onChange={(e) => setRenaming({ obj: o, value: e.target.value })}
                          onBlur={finishRename}
                          onKeyDown={(e) => { if (e.key === 'Enter') finishRename(); if (e.key === 'Escape') setRenaming(null) }}
                          onClick={(e) => e.stopPropagation()}
                          className="flex-1 min-w-0 text-xs border border-blue-300 rounded px-1 py-0.5"
                        />
                      ) : (
                        <span
                          className="flex-1 min-w-0 truncate"
                          onDoubleClick={(e) => { e.stopPropagation(); setRenaming({ obj: o, value: (o as DObj).layerName ?? layerLabel(o) }) }}
                        >
                          {layerLabel(o)}
                        </span>
                      )}
                      <button
                        onClick={(e) => { e.stopPropagation(); toggleVisible(o) }}
                        className={`p-0.5 rounded hover:bg-white ${o.visible ? 'text-gray-400 opacity-0 group-hover:opacity-100' : 'text-gray-500'}`}
                        title={o.visible ? 'Hide' : 'Show'}
                      >
                        {o.visible ? <Eye size={12} /> : <EyeOff size={12} />}
                      </button>
                      <button
                        onClick={(e) => { e.stopPropagation(); toggleLock(o) }}
                        className={`p-0.5 rounded hover:bg-white ${locked ? 'text-gray-500' : 'text-gray-400 opacity-0 group-hover:opacity-100'}`}
                        title={locked ? 'Unlock' : 'Lock'}
                      >
                        {locked ? <Lock size={12} /> : <Unlock size={12} />}
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
          </>)}
        </aside>

        {/* ── Centre: canvas + page strip ── */}
        <main className="flex-1 flex flex-col min-w-0">
          {/* ── Options for the selection, as tabs that open a panel ── */}
          {status === 'ready' && (
            <div ref={toolbarRef} className="relative z-20 h-11 bg-white border-b border-gray-200 flex items-center gap-1 px-3 flex-shrink-0">
              {cropRatio ? (
                <div className="flex-1 flex items-center gap-1 min-w-0 overflow-x-auto">
                  <span className="flex items-center gap-1 text-xs font-semibold text-gray-700 mr-2 flex-shrink-0">
                    <Crop size={14} /> Crop
                  </span>
                  {CROP_RATIOS.map((r) => (
                    <button
                      key={r.key}
                      onClick={() => chooseCropRatio(r.key)}
                      className={`flex-shrink-0 text-[11px] rounded-md px-2 py-1 border
                        ${cropRatio === r.key ? 'bg-purple-600 border-purple-600 text-white' : 'border-gray-200 text-gray-600 hover:bg-gray-50'}`}
                      title={r.key === 'page' ? 'Same shape as the page' : r.key === 'original' ? 'Shape of the original picture' : undefined}
                    >
                      {r.label}
                    </button>
                  ))}
                  <div className="flex-1" />
                  <button onClick={resetCrop} className={`flex-shrink-0 ${chip}`} title="Show the whole picture">Reset</button>
                  <button onClick={() => endCrop(false)} className={`flex-shrink-0 ${chip} flex items-center gap-1`} title="Cancel (Esc)">
                    <X size={12} /> Cancel
                  </button>
                  <button
                    onClick={() => endCrop(true)}
                    className="flex-shrink-0 text-[11px] bg-blue-600 text-white rounded-md px-3 py-1 hover:bg-blue-700 flex items-center gap-1"
                    title="Apply (Enter)"
                  >
                    <Check size={12} /> Done
                  </button>
                </div>
              ) : (
                <>
                  <span className="text-[10px] font-semibold uppercase tracking-wide text-gray-400 mr-2 flex-shrink-0">{kindLabel}</span>
                  {tabs.map((t) => (
                    <div key={t.key} className="relative flex-shrink-0">
                      <button
                        onClick={() => {
                          if (t.action) { setCtxTab(null); t.action() }
                          else setCtxTab(ctxTab === t.key ? null : t.key)
                        }}
                        className={`flex items-center gap-1.5 text-xs rounded-md px-2.5 py-1.5
                          ${openTab?.key === t.key ? 'bg-blue-100 text-blue-700' : 'text-gray-600 hover:bg-gray-100'}
                          ${t.key === 'clipPair' ? 'bg-purple-50 text-purple-700 hover:bg-purple-100' : ''}`}
                      >
                        {t.icon}{t.label}
                      </button>
                      {openTab?.key === t.key && (
                        <div
                          className={`absolute left-0 top-full mt-1.5 ${t.wide ? 'w-72' : 'w-64'} max-h-[calc(100vh-14rem)] overflow-y-auto
                            bg-white border border-gray-200 rounded-xl shadow-lg p-3`}
                        >
                          <div className="flex items-center justify-between mb-2">
                            <span className="text-[10px] font-semibold uppercase tracking-wide text-gray-400">{t.label}</span>
                            <button onClick={() => setCtxTab(null)} className="text-gray-400 hover:text-gray-700" title="Close (Esc)"><X size={13} /></button>
                          </div>
                          {t.panel!()}
                        </div>
                      )}
                    </div>
                  ))}
                  {kind === 'none' && (
                    <span className="text-[11px] text-gray-400 ml-2 truncate">Select something on the page to see its options.</span>
                  )}
                  <div className="flex-1" />
                  {active && (
                    <>
                      <button className={iconBtn} onClick={duplicate} title="Duplicate (Ctrl+D)"><Copy size={15} /></button>
                      <button className={`${iconBtn} text-red-500`} onClick={removeSelected} title="Delete (Del)"><Trash2 size={15} /></button>
                    </>
                  )}
                </>
              )}
            </div>
          )}
          <div ref={areaRef} className="flex-1 min-h-0 flex items-center justify-center overflow-hidden relative">
            <div ref={hostRef} className="absolute inset-0" />
            {status === 'ready' && (
              <div
                className="absolute bottom-3 right-3 flex items-center gap-0.5 bg-white/95 border border-gray-200 rounded-lg shadow-sm px-1 py-0.5"
                title="Ctrl + scroll to zoom · scroll or Space + drag to move around"
              >
                <button className={iconBtn} onClick={() => zoomBy(1 / ZOOM_STEP)} title="Zoom out (Ctrl −)"><Minus size={14} /></button>
                <button
                  className="w-12 text-xs tabular-nums text-gray-600 rounded-md py-1 hover:bg-gray-100"
                  onClick={() => fit()}
                  title="Fit page to screen (Ctrl 0)"
                >
                  {zoomPct}%
                </button>
                <button className={iconBtn} onClick={() => zoomBy(ZOOM_STEP)} title="Zoom in (Ctrl +)"><Plus size={14} /></button>
              </div>
            )}
            {status === 'loading' && (
              <p className="absolute text-sm text-gray-400 animate-pulse">Loading design…</p>
            )}
            {importing && (
              <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                <div className="bg-white/95 backdrop-blur-sm shadow-xl border border-gray-200 rounded-2xl px-5 py-4 w-64 text-center">
                  <div className="mx-auto mb-2 w-8 h-8 rounded-full border-[3px] border-blue-100 border-t-blue-600 animate-spin" />
                  <p className="text-sm font-medium text-gray-800 truncate">{importing.label}…</p>
                  {importing.progress !== undefined ? (
                    <>
                      <div className="mt-2 h-1.5 rounded-full bg-gray-100 overflow-hidden">
                        <div className="h-full bg-blue-600 transition-[width] duration-150" style={{ width: `${Math.round(importing.progress * 100)}%` }} />
                      </div>
                      <p className="mt-1 text-[11px] text-gray-500 tabular-nums">{importing.detail ?? `${Math.round(importing.progress * 100)}%`}</p>
                    </>
                  ) : (
                    <p className="mt-1 text-[11px] text-gray-500">This may take a few seconds</p>
                  )}
                </div>
              </div>
            )}
          </div>
           {(busy) && (
        <div className={`px-4 py-1.5 text-xs flex items-center gap-3 flex-shrink-0
          ${busy ? 'bg-blue-50 text-blue-700' : 'bg-amber-50 text-amber-800'}`}>
          <span>{busy || notice}</span>
          {!busy && <button onClick={() => setNotice('')} className="ml-auto text-amber-600 hover:text-amber-900">Dismiss</button>}
        </div>
      )}

          <div className="h-32 bg-white border-t border-gray-200 flex items-center gap-3 px-4 overflow-x-auto flex-shrink-0">
            {pages.map((p, i) => {
              const linked = p.imageUrl && post ? (post.images || []).indexOf(p.imageUrl) : -1
              const thumbH = Math.round((THUMB_W * 0.6 * p.height) / p.width)
              return (
                <div key={p.id} className="flex-shrink-0 flex flex-col items-center gap-1 group">
                  <button
                    onClick={() => openPage(p.id)}
                    className={`relative rounded-md overflow-hidden border-2 bg-gray-50 flex items-center justify-center
                      ${p.id === currentId ? 'border-blue-500' : 'border-gray-200 hover:border-blue-300'}`}
                    style={{ width: THUMB_W * 0.6, height: Math.min(thumbH, 80) }}
                    title={linked >= 0 ? `Page ${i + 1} → slide ${linked + 1}` : `Page ${i + 1} (not on the post yet)`}
                  >
                    {p.thumb ? (
                      <img src={p.thumb} alt="" className="w-full h-full object-contain" />
                    ) : p.imageUrl ? (
                      <img src={convertDriveUrl(p.imageUrl)} alt="" className="w-full h-full object-contain" />
                    ) : (
                      <span className="text-[10px] text-gray-400">{i + 1}</span>
                    )}
                    {p.dirtySlide && <span className="absolute top-0.5 right-0.5 w-2 h-2 rounded-full bg-orange-400" title="Unsaved changes" />}
                  </button>
                  <div className="flex items-center gap-0.5 text-[10px] text-gray-500">
                    <button onClick={() => movePage(p.id, -1)} disabled={i === 0} className="px-0.5 disabled:opacity-20" title="Move left">‹</button>
                    <span>{linked >= 0 ? `Slide ${linked + 1}` : `Page ${i + 1}`}</span>
                    <button onClick={() => movePage(p.id, 1)} disabled={i === pages.length - 1} className="px-0.5 disabled:opacity-20" title="Move right">›</button>
                    {pages.length > 1 && (
                      <button onClick={() => deletePage(p.id)} className="ml-1 text-red-400 opacity-0 group-hover:opacity-100" title="Delete page">
                        <Trash2 size={10} />
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
            <div className="flex flex-col gap-1.5 flex-shrink-0">
              <button onClick={addPage} className="flex items-center gap-1 text-xs text-blue-600 border border-dashed border-blue-300 rounded-lg px-3 py-1.5 hover:bg-blue-50">
                <Plus size={13} /> Page
              </button>
              <button onClick={duplicatePage} className="flex items-center gap-1 text-xs text-gray-600 border border-gray-200 rounded-lg px-3 py-1.5 hover:bg-gray-50">
                <Copy size={12} /> Duplicate
              </button>
            </div>
          </div>
        </main>

        {/* ── Right: comments for the linked slide ── */}
        {showComments && (
          <aside className="w-[340px] bg-white border-l border-gray-200 flex flex-col flex-shrink-0 min-h-0">
            {post && slideIndex >= 0 ? (
              <CommentThread
                postId={postId}
                target={`image:${slideIndex}`}
                comments={comments.filter((cm) => cm.target === `image:${slideIndex}`)}
                currentUser={user}
                isAssignee={isAssignee}
                title={`Comments — Slide ${slideIndex + 1}`}
                onClose={() => setShowComments(false)}
                postTitle={post.title}
                creatorEmail={post.createdBy?.email}
                assigneeEmail={post.assignedTo}
              />
            ) : (
              <p className="p-4 text-xs text-gray-400 leading-relaxed">
                This page isn&apos;t a slide on the post yet. Click <strong>Save &amp; update slides</strong> to
                add it; its comments will show here after that .
              </p>
            )}
          </aside>
        )}
      </div>
    </div>
  )
}

/** Top-bar save indicator. */
function SaveStatus({ state, unsaved, autoSave }: {
  state: { state: 'idle' | 'saving' | 'saved' | 'error'; at?: Date }
  unsaved: boolean
  autoSave: boolean
}) {
  const base = 'flex items-center gap-1 text-[11px] whitespace-nowrap'
  if (state.state === 'saving') {
    return (
      <span className={`${base} text-blue-600`}>
        <span className="w-3 h-3 rounded-full border-2 border-blue-100 border-t-blue-600 animate-spin" /> Saving…
      </span>
    )
  }
  if (state.state === 'error') {
    return <span className={`${base} text-red-600`} title="Will retry automatically">⚠ Save failed{autoSave ? ' — retrying' : ''}</span>
  }
  if (unsaved) return <span className={`${base} text-amber-600`}>● Unsaved changes</span>
  if (state.state === 'saved' && state.at) {
    const t = state.at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    return <span className={`${base} text-green-600`} title={`Draft saved at ${t}`}>✓ Saved {t}</span>
  }
  return null
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 bg-white flex items-center justify-center p-6 text-center">
      <p className="text-sm text-gray-500">{children}</p>
    </div>
  )
}
