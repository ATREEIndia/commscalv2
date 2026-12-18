// Outline stroke for images, like a sticker edge: it follows the image's visible
// pixels (a cut-out PNG gets an outline of its shape, a photo a border around it)
// and is drawn outside them.
//
// An image may carry `outlineWidth` (page pixels, the same however the image is
// resized) and `outlineColor`. Both are saved in the page JSON. The outline is
// made by stamping the image's silhouette in a ring of offsets and colouring it,
// at a capped resolution, and cached until something it depends on changes.

import { FabricImage, FabricObject } from 'fabric'

declare module 'fabric' {
  interface FabricImage { outlineWidth?: number; outlineColor?: string }
}

const MAX_SIDE = 1400 // longest side of the outline bitmap

const ImageClass = FabricImage as unknown as { customProperties: string[]; cacheProperties: string[] }
ImageClass.customProperties = [...new Set([...(ImageClass.customProperties ?? []), 'outlineWidth', 'outlineColor'])]
ImageClass.cacheProperties = [
  ...new Set([...(ImageClass.cacheProperties ?? FabricObject.cacheProperties), 'outlineWidth', 'outlineColor']),
]

type Outline = { key: string; canvas: HTMLCanvasElement; x: number; y: number; w: number; h: number }
type Internal = FabricImage & {
  _element?: CanvasImageSource
  _renderFill(ctx: CanvasRenderingContext2D): void
  _outline?: Outline
}

const ids = new WeakMap<object, number>()
let nextId = 1
const idOf = (o: object) => {
  if (!ids.has(o)) ids.set(o, nextId++)
  return ids.get(o)!
}

function makeCanvas(w: number, h: number) {
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.ceil(w))
  c.height = Math.max(1, Math.ceil(h))
  return c
}

function outlineOf(img: Internal, width: number, color: string): Outline | null {
  const el = img._element
  if (!el) return null
  const w = img.width
  const h = img.height
  // page pixels → the image's own units, per axis, so the outline is even all round
  const px = width / (Math.abs(img.scaleX) || 1)
  const py = width / (Math.abs(img.scaleY) || 1)
  const key = [width, color, w, h, img.cropX, img.cropY, img.scaleX, img.scaleY, idOf(el as object)].join('|')
  if (img._outline?.key === key) return img._outline

  const k = Math.min(1, MAX_SIDE / Math.max(w + 2 * px, h + 2 * py))
  // the image as drawn (crop included), its pixels' alpha is the silhouette
  const sil = makeCanvas(w * k, h * k)
  const sctx = sil.getContext('2d')!
  sctx.scale(k, k)
  sctx.translate(w / 2, h / 2)
  img._renderFill(sctx)

  const out = makeCanvas((w + 2 * px) * k, (h + 2 * py) * k)
  const octx = out.getContext('2d')!
  const ox = px * k
  const oy = py * k
  octx.drawImage(sil, ox, oy)
  // rings of stamps fill the band between the image's edge and the outline's
  const rings = Math.max(1, Math.min(4, Math.ceil(Math.max(ox, oy) / 6)))
  for (let ring = 1; ring <= rings; ring++) {
    const t = ring / rings
    const n = Math.max(12, Math.min(96, Math.ceil((2 * Math.PI * Math.max(ox, oy) * t) / 1.5)))
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2
      octx.drawImage(sil, ox + Math.cos(a) * ox * t, oy + Math.sin(a) * oy * t)
    }
  }
  octx.globalCompositeOperation = 'source-in'
  octx.fillStyle = color
  octx.fillRect(0, 0, out.width, out.height)

  img._outline = { key, canvas: out, x: -w / 2 - px, y: -h / 2 - py, w: w + 2 * px, h: h + 2 * py }
  return img._outline
}

const baseRender = FabricImage.prototype._render

FabricImage.prototype._render = function (this: FabricImage, ctx: CanvasRenderingContext2D) {
  const width = Number(this.outlineWidth) || 0
  // a clipped image's stroke is drawn by its frame instead
  if (width > 0 && this.outlineColor && !this.clipPath) {
    const o = outlineOf(this as Internal, width, this.outlineColor)
    if (o) ctx.drawImage(o.canvas, o.x, o.y, o.w, o.h)
  }
  baseRender.call(this, ctx)
}
