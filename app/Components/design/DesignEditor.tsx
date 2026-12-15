'use client'
// Post designer built on fabric.js. Route: /smcal/[postId]/design[?slide=N]
// See lib/design.ts for how pages are stored and how slides are linked.

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import {
  Canvas, Circle, Control, FabricImage, FabricObject, Line, Rect, StaticCanvas, Textbox, controlsUtils,
} from 'fabric'
import type { TPointerEvent, Transform, TransformActionHandler } from 'fabric'
import {
  collection, doc, getDoc, getDocs, onSnapshot, orderBy, query, runTransaction,
  serverTimestamp, writeBatch, addDoc,
} from 'firebase/firestore'
import {
  AlignCenter, AlignLeft, AlignRight, ArrowDown, ArrowUp, Bold, ChevronLeft, Circle as CircleIcon,
  Copy, Image as ImageIcon, Italic, MessageSquare, Minus, Plus, Redo2, Square, Trash2, Type,
  Underline, Undo2, ChevronsUp, ChevronsDown, Eye, EyeOff, Lock, Unlock, GripVertical, Layers,
} from 'lucide-react'
import { auth, firestore } from '../../firebase/firebase'
import { UserMyAppContext } from '../../Context/MyAppContext'
import type { SMComment, SMPost } from '../../smcal/types'
import { convertDriveUrl } from '../../../lib/driveUrl'
import { notify } from '../../../lib/notifications'
import {
  FONTS, MAX_IMPORT_SIDE, PAGE_SIZES, SERIAL_PROPS, cacheDriveBlob, designUrl, driveIdOf,
  fromStoredJson, resolveDriveBlob, slugify, toStoredJson, uploadToPostFolder,
} from '../../../lib/design'
import CommentThread from '../CommentThread'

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
  thumb?: string
}

const HISTORY_LIMIT = 60
const THUMB_W = 120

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

/** Canvas JSON without the editor-only page clip. */
function serialize(c: Canvas): CanvasJson {
  const clip = c.clipPath
  c.clipPath = undefined
  const json = c.toObject(SERIAL_PROPS) as CanvasJson
  c.clipPath = clip
  return json
}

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

function prepareObject(o: FabricObject) {
  if ((o as DObj & { _sideReady?: boolean })._sideReady) return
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

const isTypingTarget = (t: EventTarget | null) => {
  const el = t as HTMLElement | null
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)
}

export default function DesignEditor({ postId, slide }: { postId: string; slide?: number }) {
  const { user, isRegUser, loading: authLoading } = UserMyAppContext()

  const [post, setPost] = useState<SMPost | null>(null)
  const [comments, setComments] = useState<SMComment[]>([])
  const [pages, setPagesState] = useState<PageState[]>([])
  const [currentId, setCurrentId] = useState<string | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState('')
  const [showComments, setShowComments] = useState(true)
  const [customSize, setCustomSize] = useState<{ w: string; h: string } | null>(null)
  const [renaming, setRenaming] = useState<{ obj: FabricObject; value: string } | null>(null)
  const dragLayer = useRef<FabricObject | null>(null)
  const [, setTick] = useState(0)
  const rerender = () => setTick((t) => t + 1)

  const hostRef = useRef<HTMLDivElement>(null)
  const areaRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<Canvas | null>(null)
  const pagesRef = useRef<PageState[]>([])
  const currentRef = useRef<string | null>(null)
  const zoomRef = useRef(1)
  const offsetRef = useRef({ x: 0, y: 0 })
  const suppressRef = useRef(false)
  const historyRef = useRef<{ stack: string[]; idx: number }>({ stack: [], idx: -1 })
  const deletedRef = useRef<string[]>([])
  const openSeq = useRef(0)
  const fileRef = useRef<HTMLInputElement>(null)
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
        const list: PageState[] = pageSnap.docs.map((d) => {
          const data = d.data()
          return {
            id: d.id, width: data.width, height: data.height, json: null, stored: data.json ?? '',
            imageUrl: data.imageUrl ?? null, dirtySlide: false, dirtyDoc: false,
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
        if (list.length === 0) list.push(blankPage(postId))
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
    setPages((ps) => ps.map((p) => (p.id === id ? { ...p, dirtySlide: true, dirtyDoc: true } : p)))
  }, [setPages])

  const changed = useCallback(() => {
    if (suppressRef.current) return
    const h = historyRef.current
    const s = snapshot()
    if (s === h.stack[h.idx]) return
    h.stack = [...h.stack.slice(0, h.idx + 1), s].slice(-HISTORY_LIMIT)
    h.idx = h.stack.length - 1
    markDirty()
    rerender()
  }, [snapshot, markDirty])

  const fit = useCallback(() => {
    const c = canvasRef.current
    const area = areaRef.current
    const p = pagesRef.current.find((x) => x.id === currentRef.current)
    if (!c || !area || !p) return
    // The canvas fills the whole work area so selection handles stay visible
    // past the page edge; the page sits in the middle and is clipped to its size.
    const W = area.clientWidth
    const H = area.clientHeight
    const zoom = Math.min((W - 80) / p.width, (H - 80) / p.height, 1)
    const z = zoom > 0 ? zoom : 0.1
    zoomRef.current = z
    offsetRef.current = { x: Math.round((W - p.width * z) / 2), y: Math.round((H - p.height * z) / 2) }
    c.setDimensions({ width: W, height: H })
    c.setViewportTransform([z, 0, 0, z, offsetRef.current.x, offsetRef.current.y])
    c.clipPath = new Rect({
      left: 0, top: 0, width: p.width, height: p.height,
      originX: 'left', originY: 'top', absolutePositioned: true,
    })
    c.getObjects().forEach(prepareObject)
    c.requestRenderAll()
  }, [])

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

  const openPage = useCallback(async (id: string, { stash = true } = {}) => {
    const c = canvasRef.current
    if (!c || id === currentRef.current) return
    if (stash) stashCurrent()
    const seq = ++openSeq.current
    let page = pagesRef.current.find((p) => p.id === id)
    if (!page) return
    try {
      if (!page.json) {
        setBusy('Loading page…')
        const json = await fromStoredJson(page.stored, await idToken())
        setPages((ps) => ps.map((p) => (p.id === id ? { ...p, json } : p)))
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
  }, [fit, resetHistory, setPages, stashCurrent])

  // ── Create the fabric canvas ────────────────────────────────────────────────
  useEffect(() => {
    if (status !== 'ready' || !hostRef.current || canvasRef.current) return
    // fabric wraps its <canvas> in its own div, so it's created outside React's tree
    const el = document.createElement('canvas')
    const host = hostRef.current
    host.appendChild(el)
    const c = new Canvas(el, {
      preserveObjectStacking: true, backgroundColor: '#ffffff',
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
    })
    canvasRef.current = c
    const onChange = () => changed()
    c.on('object:added', onChange)
    c.on('object:removed', onChange)
    c.on('object:modified', onChange)
    c.on('text:changed', onChange)
    c.on('selection:created', rerender)
    c.on('selection:updated', rerender)
    c.on('selection:cleared', rerender)

    const ro = new ResizeObserver(() => fit())
    if (areaRef.current) ro.observe(areaRef.current)

    if (pendingOpen.current) {
      const id = pendingOpen.current
      pendingOpen.current = null
      openPage(id, { stash: false })
    }
    return () => {
      ro.disconnect()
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
    add(new Textbox(heading ? 'Heading' : 'Your text here', {
      left: page.width * 0.1, top: page.height * (heading ? 0.1 : 0.3), width: page.width * 0.8,
      originX: 'left', originY: 'top',
      fontSize: Math.round(page.width * (heading ? 0.08 : 0.04)),
      fontWeight: heading ? 'bold' : 'normal', fontFamily: 'Arial', fill: '#111827',
    }))
  }

  const addRect = () => page && add(new Rect({
    left: page.width * 0.3, top: page.height * 0.35, width: page.width * 0.4, height: page.height * 0.25,
    originX: 'left', originY: 'top', fill: '#3b82f6',
  }))

  const addCircle = () => page && add(new Circle({
    left: page.width * 0.35, top: page.height * 0.35, radius: Math.min(page.width, page.height) * 0.15,
    originX: 'left', originY: 'top', fill: '#f59e0b',
  }))

  const addLine = () => page && add(new Line(
    [page.width * 0.2, page.height * 0.5, page.width * 0.8, page.height * 0.5],
    { stroke: '#111827', strokeWidth: Math.max(4, Math.round(page.width / 150)) },
  ))

  const addImage = async (file: File) => {
    if (!page || !post) return
    setBusy('Uploading image…')
    try {
      const ext = file.name.split('.').pop() || 'png'
      const named = new File([file], `${slugify(post.title)}_asset_${Date.now()}.${ext}`, { type: file.type })
      const link = await uploadToPostFolder(named, postId, post.title)
      const driveId = driveIdOf(link)
      if (!driveId) throw new Error('Upload did not return a Drive file')
      const local = URL.createObjectURL(file)
      cacheDriveBlob(driveId, local)
      const img = await FabricImage.fromURL(local)
      const s = Math.min((page.width * 0.6) / (img.width || 1), (page.height * 0.6) / (img.height || 1), 1)
      img.set({
        originX: 'left', originY: 'top', scaleX: s, scaleY: s,
        left: (page.width - (img.width || 0) * s) / 2, top: (page.height - (img.height || 0) * s) / 2,
      })
      Object.assign(img, { driveId })
      add(img)
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Image upload failed')
    } finally {
      setBusy('')
    }
  }

  const setProp = (key: string, value: unknown) => setProps({ [key]: value })
  const setProps = (props: Record<string, unknown>) => {
    if (!c) return
    const objs = c.getActiveObjects()
    objs.forEach((o) => { o.set(props as Partial<FabricObject>); o.setCoords() })
    c.requestRenderAll()
    changed()
  }

  const removeSelected = () => {
    if (!c) return
    const objs = c.getActiveObjects()
    if (!objs.length) return
    c.discardActiveObject()
    suppressRef.current = true
    objs.forEach((o) => c.remove(o))
    suppressRef.current = false
    c.requestRenderAll()
    changed()
  }

  const duplicate = async () => {
    if (!c) return
    const objs = c.getActiveObjects()
    if (!objs.length) return
    c.discardActiveObject()
    suppressRef.current = true
    const clones: FabricObject[] = []
    for (const o of objs) {
      const k = await o.clone(SERIAL_PROPS)
      k.set({ left: (o.left ?? 0) + 30, top: (o.top ?? 0) + 30 })
      prepareObject(k)
      c.add(k)
      clones.push(k)
    }
    suppressRef.current = false
    if (clones.length === 1) c.setActiveObject(clones[0])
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
    setPages((ps) => ps.map((p) => (p.id === id ? { ...p, width: w, height: h, dirtySlide: true, dirtyDoc: true } : p)))
    requestAnimationFrame(fit)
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
    if (o instanceof FabricImage) return 'Image'
    if (o instanceof Rect) return 'Box'
    if (o instanceof Circle) return 'Circle'
    if (o instanceof Line) return 'Line'
    return 'Object'
  }

  const layerIcon = (o: FabricObject) =>
    o instanceof Textbox ? <Type size={12} />
      : o instanceof FabricImage ? <ImageIcon size={12} />
      : o instanceof Circle ? <CircleIcon size={12} />
      : o instanceof Line ? <Minus size={12} />
      : <Square size={12} />

  const selectLayer = (o: FabricObject) => {
    if (!c || isLocked(o) || !o.visible) return
    c.setActiveObject(o)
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
  const save = async (updateSlides: boolean) => {
    if (!post || !user) return
    stashCurrent()
    setNotice('')
    try {
      const list = pagesRef.current
      const toExport = updateSlides ? list.filter((p) => p.dirtySlide && p.json) : []
      const exported = new Map<string, string>()
      const slug = slugify(post.title)
      for (let n = 0; n < toExport.length; n++) {
        const p = toExport[n]
        setBusy(`Exporting slide ${n + 1} of ${toExport.length}…`)
        const blob = await renderPage(p)
        const file = new File([blob], `${slug}_design_p${list.indexOf(p) + 1}_${Date.now()}.png`, { type: 'image/png' })
        exported.set(p.id, await uploadToPostFolder(file, postId, post.title))
      }

      setBusy('Saving…')
      const replacedSlides: number[] = []
      if (exported.size || !post.sourceFileUrl) {
        await runTransaction(firestore, async (tx) => {
          const ref = doc(firestore, 'posts', postId)
          const snap = await tx.get(ref)
          const data = snap.data() ?? {}
          const images = [...((data.images as string[] | undefined) ?? [])]
          for (const p of list) {
            const url = exported.get(p.id)
            if (!url) continue
            const i = p.imageUrl ? images.indexOf(p.imageUrl) : -1
            if (i >= 0) images[i] = url
            else images.push(url)
            replacedSlides.push((i >= 0 ? i : images.length - 1) + 1)
          }
          const update: Record<string, unknown> = {}
          if (exported.size) update.images = images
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
        if (!storedById.has(p.id) && p.stored) {
          batch.set(doc(firestore, 'posts', postId, 'designPages', p.id), { order: i }, { merge: true })
        }
      })
      for (const id of deletedRef.current) batch.delete(doc(firestore, 'posts', postId, 'designPages', id))
      await batch.commit()
      deletedRef.current = []

      setPages((ps) => ps.map((p) => {
        const url = exported.get(p.id)
        const stored = storedById.get(p.id) ?? p.stored
        return { ...p, stored, dirtyDoc: false, ...(url ? { imageUrl: url, dirtySlide: false } : {}) }
      }))

      if (replacedSlides.length) {
        const actor = { uid: user.uid, name: user.displayName || 'User', photoURL: user.photoURL || '', email: user.email || '' }
        const label = `slide${replacedSlides.length > 1 ? 's' : ''} ${replacedSlides.sort((a, b) => a - b).join(', ')}`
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
      } else {
        setNotice(updateSlides ? 'Saved. No slides needed updating.' : 'Draft saved.')
      }
    } catch (e) {
      console.error('design save failed:', e)
      setNotice(e instanceof Error ? e.message : 'Save failed')
    } finally {
      setBusy('')
    }
  }

  // ── Keyboard ────────────────────────────────────────────────────────────────
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const cv = canvasRef.current
      if (!cv || isTypingTarget(e.target)) return
      const obj = cv.getActiveObject() as (FabricObject & { isEditing?: boolean }) | undefined
      if (obj?.isEditing) return
      const mod = e.ctrlKey || e.metaKey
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

  // ── Render ──────────────────────────────────────────────────────────────────
  if (authLoading) return <Centered>Loading…</Centered>
  if (!user) return <Centered>Please sign in to use the designer.</Centered>
  if (!isRegUser) return <Centered>You don&apos;t have permission to design posts.</Centered>
  if (status === 'error') return <Centered>{error} <Link className="text-blue-600 underline" href={`/smcal/${postId}`}>Back to post</Link></Centered>

  const slideIndex = page?.imageUrl && post ? (post.images || []).indexOf(page.imageUrl) : -1
  const isAssignee = !!post && (post.assignedTo ? post.assignedTo === user.email : post.createdBy?.uid === user.uid)
  const anyDirty = pages.some((p) => p.dirtySlide)
  const isText = active instanceof Textbox
  const text = isText ? (active as Textbox) : null
  const fill = typeof active?.fill === 'string' ? active.fill : '#000000'
  const stroke = typeof active?.stroke === 'string' ? active.stroke : '#000000'
  const hasBg = !!c?.getObjects().some((o) => (o as DObj).isBackground)
  const stack = c?.getObjects() ?? []
  const layers = [...stack].reverse()
  const activeObjs = c?.getActiveObjects() ?? []
  const sizeKey = page ? `${page.width}x${page.height}` : ''
  const h = historyRef.current

  const iconBtn = 'p-1.5 rounded-md text-gray-600 hover:bg-gray-100 disabled:opacity-30 disabled:hover:bg-transparent'
  const toolBtn = 'flex flex-col items-center gap-1 p-2 rounded-lg text-[11px] text-gray-600 hover:bg-blue-50 hover:text-blue-700 border border-gray-100'
  const label = 'block text-[10px] font-semibold uppercase tracking-wide text-gray-400 mb-1'
  const toggle = (on: boolean) => `${iconBtn} ${on ? 'bg-blue-100 text-blue-700' : ''}`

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
        <button
          onClick={() => save(false)}
          disabled={!!busy}
          className="text-xs border border-gray-200 text-gray-700 px-3 py-1.5 rounded-lg hover:bg-gray-50 disabled:opacity-50"
        >
          Save draft
        </button>
        <button
          onClick={() => save(true)}
          disabled={!!busy}
          className="text-xs bg-blue-600 text-white px-3 py-1.5 rounded-lg hover:bg-blue-700 disabled:opacity-50"
          title="Export changed pages and attach them to the post's slides"
        >
          Save &amp; update slides{anyDirty ? ' •' : ''}
        </button>
        <button
          onClick={() => setShowComments((v) => !v)}
          className={toggle(showComments)}
          title={showComments ? 'Hide comments' : 'Show comments'}
        >
          <MessageSquare size={16} />
        </button>
      </header>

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
          <div>
            <span className={label}>Add</span>
            <div className="grid grid-cols-3 gap-1.5">
              <button className={toolBtn} onClick={() => addText(true)}><Type size={18} className="font-bold" />Heading</button>
              <button className={toolBtn} onClick={() => addText(false)}><Type size={14} />Text</button>
              <button className={toolBtn} onClick={() => fileRef.current?.click()}><ImageIcon size={16} />Image</button>
              <button className={toolBtn} onClick={addRect}><Square size={16} />Box</button>
              <button className={toolBtn} onClick={addCircle}><CircleIcon size={16} />Circle</button>
              <button className={toolBtn} onClick={addLine}><Minus size={16} />Line</button>
            </div>
            <input
              ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden"
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) addImage(f) }}
            />
          </div>

          <div>
            <span className={label}>Page</span>
            <label className="flex items-center justify-between text-xs text-gray-600">
              Background
              <input
                type="color"
                value={typeof c?.backgroundColor === 'string' ? c.backgroundColor : '#ffffff'}
                onChange={(e) => setBackground(e.target.value)}
                className="w-8 h-6 border border-gray-200 rounded cursor-pointer"
              />
            </label>
            {hasBg && (
              <button onClick={unlockBackground} className="mt-2 text-[11px] text-blue-600 hover:underline">
                Unlock slide image to move or resize it
              </button>
            )}
          </div>

          {active ? (
            <div className="space-y-3">
              <span className={label}>Selected {isText ? 'text' : 'object'}</span>

              {text && (
                <>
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
                  </div>
                </>
              )}

              {!(active instanceof FabricImage) && !(active instanceof Line) && (
                <label className="flex items-center justify-between text-xs text-gray-600">
                  {isText ? 'Text colour' : 'Fill'}
                  <input type="color" value={fill} onChange={(e) => setProp('fill', e.target.value)}
                    className="w-8 h-6 border border-gray-200 rounded cursor-pointer" />
                </label>
              )}
              {!isText && !(active instanceof FabricImage) && (
                <>
                  <label className="flex items-center justify-between text-xs text-gray-600">
                    {active instanceof Line ? 'Colour' : 'Border'}
                    <input type="color" value={stroke} onChange={(e) => setProp('stroke', e.target.value)}
                      className="w-8 h-6 border border-gray-200 rounded cursor-pointer" />
                  </label>
                  <label className="flex items-center justify-between gap-2 text-xs text-gray-600">
                    {active instanceof Line ? 'Thickness' : 'Border width'}
                    <input type="range" min={0} max={60} value={active.strokeWidth ?? 0}
                      onChange={(e) => setProp('strokeWidth', Number(e.target.value))} className="w-24" />
                  </label>
                </>
              )}
              {active instanceof Rect && (
                <label className="flex items-center justify-between gap-2 text-xs text-gray-600">
                  Corner radius
                  <input type="range" min={0} max={200} value={active.rx ?? 0}
                    onChange={(e) => setProps({ rx: Number(e.target.value), ry: Number(e.target.value) })}
                    className="w-24" />
                </label>
              )}
              <label className="flex items-center justify-between gap-2 text-xs text-gray-600">
                Opacity
                <input type="range" min={0.05} max={1} step={0.05} value={active.opacity ?? 1}
                  onChange={(e) => setProp('opacity', Number(e.target.value))} className="w-24" />
              </label>

              <div className="flex items-center gap-1 flex-wrap pt-1 border-t border-gray-100">
                <button className={iconBtn} onClick={() => layer('top')} title="Bring to front"><ChevronsUp size={15} /></button>
                <button className={iconBtn} onClick={() => layer('up')} title="Bring forward"><ArrowUp size={15} /></button>
                <button className={iconBtn} onClick={() => layer('down')} title="Send backward"><ArrowDown size={15} /></button>
                <button className={iconBtn} onClick={() => layer('bottom')} title="Send to back"><ChevronsDown size={15} /></button>
                <button className={iconBtn} onClick={duplicate} title="Duplicate (Ctrl+D)"><Copy size={15} /></button>
                <button className={`${iconBtn} text-red-500`} onClick={removeSelected} title="Delete (Del)"><Trash2 size={15} /></button>
              </div>
            </div>
          ) : (
            <p className="text-[11px] text-gray-400 leading-relaxed">
              Select something on the page to change it. Double-click text to edit it.
              Arrow keys nudge (Shift for 10px), Delete removes, Ctrl+D duplicates.
            </p>
          )}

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
                      onClick={() => selectLayer(o)}
                      className={`group flex items-center gap-1.5 px-1.5 py-1 rounded-md text-xs cursor-pointer select-none
                        ${selected ? 'bg-blue-100 text-blue-800' : 'hover:bg-gray-50 text-gray-700'}
                        ${o.visible ? '' : 'opacity-50'}`}
                      title="Click to select, drag to reorder, double-click to rename"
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
        </aside>

        {/* ── Centre: canvas + page strip ── */}
        <main className="flex-1 flex flex-col min-w-0">
          <div ref={areaRef} className="flex-1 min-h-0 flex items-center justify-center overflow-hidden relative">
            <div ref={hostRef} className="absolute inset-0" />
            {status === 'loading' && (
              <p className="absolute text-sm text-gray-400 animate-pulse">Loading design…</p>
            )}
          </div>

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
                add it; its comments will show here after that.
              </p>
            )}
          </aside>
        )}
      </div>
    </div>
  )
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 bg-white flex items-center justify-center p-6 text-center">
      <p className="text-sm text-gray-500">{children}</p>
    </div>
  )
}
