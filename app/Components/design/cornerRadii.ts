// Per-corner radii and per-side borders for fabric's Rect.
//
// fabric only knows one radius (rx/ry) and one border width (strokeWidth). A Rect
// may also carry:
//   radii:   [topLeft, topRight, bottomRight, bottomLeft]  — wins over rx/ry
//   borders: [top, right, bottom, left]                    — wins over strokeWidth
// Like fabric's own stroke, a border is centred on the shape's edge. While
// `borders` is set, strokeWidth is kept at the widest side so fabric's bounds
// and hit-testing still allow for it. Both are saved in the page JSON and copied
// by clone(), so frames and their clip paths keep them too.

import { FabricObject, Rect } from 'fabric'
import type { TFiller } from 'fabric'

export type Radii = [number, number, number, number]
/** top, right, bottom, left */
export type Borders = [number, number, number, number]

declare module 'fabric' {
  interface Rect { radii?: Radii; borders?: Borders }
}

const K = 0.4477152502 // same curve fabric uses for its rounded corners

const RectClass = Rect as unknown as { customProperties: string[]; cacheProperties: string[] }
RectClass.customProperties = [...new Set([...(RectClass.customProperties ?? []), 'radii', 'borders'])]
RectClass.cacheProperties = [
  ...new Set([...(RectClass.cacheProperties ?? FabricObject.cacheProperties), 'radii', 'borders']),
]

const four = (v: unknown): number[] | null =>
  Array.isArray(v) && v.length === 4 ? v.map((n) => Math.max(0, Number(n) || 0)) : null

type Corner = [number, number] // rx, ry

/** A rectangle with its own (elliptical) radius on each corner: tl, tr, br, bl. */
function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, c: Corner[]) {
  const [[ax, ay], [bx, by], [cx, cy], [dx, dy]] = c
  ctx.moveTo(x + ax, y)
  ctx.lineTo(x + w - bx, y)
  if (bx || by) ctx.bezierCurveTo(x + w - K * bx, y, x + w, y + K * by, x + w, y + by)
  ctx.lineTo(x + w, y + h - cy)
  if (cx || cy) ctx.bezierCurveTo(x + w, y + h - K * cy, x + w - K * cx, y + h, x + w - cx, y + h)
  ctx.lineTo(x + dx, y + h)
  if (dx || dy) ctx.bezierCurveTo(x + K * dx, y + h, x, y + h - K * dy, x, y + h - dy)
  ctx.lineTo(x, y + ay)
  if (ax || ay) ctx.bezierCurveTo(x, y + K * ay, x + K * ax, y, x + ax, y)
  ctx.closePath()
}

type Painter = Rect & {
  _renderPaintInOrder(c: CanvasRenderingContext2D): void
  _renderFill(c: CanvasRenderingContext2D): void
  _setFillStyles(c: CanvasRenderingContext2D, d: { fill: string | TFiller | null }): void
  _removeShadow(c: CanvasRenderingContext2D): void
}

const baseRender = Rect.prototype._render

Rect.prototype._render = function (this: Rect, ctx: CanvasRenderingContext2D) {
  const radii = four(this.radii)
  const borders = four(this.borders)
  if (!radii && !borders) return baseRender.call(this, ctx)
  const self = this as Painter
  const { width: w, height: h } = this
  const x = -w / 2
  const y = -h / 2
  const r = radii ?? [this.rx, this.rx, this.rx, this.rx].map((v) => Math.max(0, v || 0))
  // like CSS: shrink all corners together when neighbours would overlap
  const f = Math.min(1, w / (r[0] + r[1] || 1), w / (r[3] + r[2] || 1), h / (r[0] + r[3] || 1), h / (r[1] + r[2] || 1))
  const [tl, tr, br, bl] = r.map((v) => v * f)

  ctx.beginPath()
  roundRectPath(ctx, x, y, w, h, [[tl, tl], [tr, tr], [br, br], [bl, bl]])
  if (!borders) {
    self._renderPaintInOrder(ctx)
    return
  }

  self._renderFill(ctx)
  const [bt, brt, bb, blf] = borders.map((v) => v / 2) // half of each side, inside and outside the edge
  if (!this.stroke || !(bt || brt || bb || blf)) return
  const grow = (rad: number, a: number, b: number): Corner => (rad ? [rad + a, rad + b] : [0, 0])
  const shrink = (rad: number, a: number, b: number): Corner => [Math.max(0, rad - a), Math.max(0, rad - b)]
  ctx.beginPath()
  roundRectPath(ctx, x - blf, y - bt, w + blf + brt, h + bt + bb, [
    grow(tl, blf, bt), grow(tr, brt, bt), grow(br, brt, bb), grow(bl, blf, bb),
  ])
  const iw = w - blf - brt
  const ih = h - bt - bb
  if (iw > 0 && ih > 0) {
    roundRectPath(ctx, x + blf, y + bt, iw, ih, [
      shrink(tl, blf, bt), shrink(tr, brt, bt), shrink(br, brt, bb), shrink(bl, blf, bb),
    ])
  }
  if (this.shadow && !this.shadow.affectStroke) self._removeShadow(ctx)
  ctx.save()
  self._setFillStyles(ctx, { fill: this.stroke })
  ctx.fill('evenodd')
  ctx.restore()
}
