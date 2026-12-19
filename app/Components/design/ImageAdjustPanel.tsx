'use client'
// Photo adjustments for the selected image: light, colour, curves and colour grading.
// Changes preview live; each burst of changes becomes one undo step.

import { useEffect, useRef, useState } from 'react'
import type { Canvas, FabricImage, FabricObject } from 'fabric'
import ColorInput from './ColorInput'
import {
  ADJUST_DEFAULTS, OVERLAY_MODES, PhotoAdjust, curveTable, getAdjust, isLinearCurve,
  type AdjustValues, type CurveChannel, type CurvePoint, type GradeWheel, type OverlayMode,
} from './photoAdjust'

const keys = new WeakMap<object, number>()
let nextKey = 1
/** A React key that changes when the image object itself is replaced (undo, reload). */
export const objectKey = (o: object) => {
  if (!keys.has(o)) keys.set(o, nextKey++)
  return keys.get(o)!
}

const COMMIT_MS = 400

type Props = {
  image: FabricImage; canvas: Canvas; onChange: () => void
  /** What the stroke goes on: the image's frame when it is clipped to a shape, else the image */
  strokeTarget?: FabricObject
}

export default function ImageAdjustPanel({ image, canvas, onChange, strokeTarget = image }: Props) {
  const [v, setV] = useState<AdjustValues>(() => getAdjust(image)?.values() ?? ADJUST_DEFAULTS)
  const frame = useRef(0)
  const commit = useRef<ReturnType<typeof setTimeout> | null>(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  // a pending undo step is recorded when the panel goes away
  useEffect(() => () => {
    cancelAnimationFrame(frame.current)
    if (commit.current) { clearTimeout(commit.current); onChangeRef.current() }
  }, [])

  const apply = (next: AdjustValues) => {
    setV(next)
    cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(() => {
      let f = getAdjust(image)
      if (!f) {
        f = new PhotoAdjust()
        image.filters = [...(image.filters ?? []), f]
      }
      Object.assign(f, next)
      // a neutral filter is dropped, so it isn't saved with the page
      if (f.isNeutralState()) image.filters = (image.filters ?? []).filter((x) => x !== f)
      image.applyFilters()
      canvas.requestRenderAll()
    })
    if (commit.current) clearTimeout(commit.current)
    commit.current = setTimeout(() => { commit.current = null; onChangeRef.current() }, COMMIT_MS)
  }
  const set = <K extends keyof AdjustValues>(k: K, val: AdjustValues[K]) => apply({ ...v, [k]: val })

  // ── Stroke: an outline following the image's visible pixels (imageOutline.ts),
  // or, for an image clipped to a shape, a border along its frame ──
  const onImage = strokeTarget === image
  const [stroke, setStrokeState] = useState(() => {
    const s = strokeTarget.stroke
    const legacy = typeof s === 'string' && s ? { color: s, width: strokeTarget.strokeWidth ?? 0 } : null
    if (onImage) {
      // images stroked by the earlier rectangle border show it here, and turn into an outline when changed
      return image.outlineWidth
        ? { color: image.outlineColor || '#ffffff', width: image.outlineWidth }
        : legacy ?? { color: '#ffffff', width: 0 }
    }
    return legacy ?? { color: '#ffffff', width: 0 }
  })
  const setStroke = (next: { color: string; width: number }) => {
    setStrokeState(next)
    if (onImage) {
      image.set({ outlineWidth: next.width, outlineColor: next.color, stroke: null, strokeWidth: 0, dirty: true })
    } else {
      strokeTarget.set({
        stroke: next.width > 0 ? next.color : null,
        strokeWidth: next.width,
        // a frame box with separate side widths goes back to one width
        ...((strokeTarget as { borders?: unknown }).borders ? { borders: undefined } : {}),
      })
    }
    strokeTarget.setCoords()
    canvas.requestRenderAll()
    if (commit.current) clearTimeout(commit.current)
    commit.current = setTimeout(() => { commit.current = null; onChangeRef.current() }, COMMIT_MS)
  }

  // all sections start closed; only one is open at a time
  const [openSection, setOpenSection] = useState<string | null>(null)
  const section = (key: string) => ({
    open: openSection === key,
    onToggle: () => setOpenSection((cur) => (cur === key ? null : key)),
  })

  const changed = JSON.stringify(v) !== JSON.stringify(ADJUST_DEFAULTS)
  const slider = (k: 'exposure' | 'contrast' | 'highlights' | 'shadows' | 'whites' | 'blacks' | 'temperature' | 'tint' | 'vibrance' | 'saturation', label: string, opts: { min?: number; max?: number; step?: number; track?: string } = {}) => (
    <Slider
      key={k} label={label} value={v[k]} min={opts.min ?? -100} max={opts.max ?? 100} step={opts.step ?? 1}
      track={opts.track} onChange={(x) => set(k, x)} onReset={() => set(k, ADJUST_DEFAULTS[k])}
    />
  )

  return (
    <div className="space-y-1 border-t border-gray-100 pt-2">
      <div className="flex items-center justify-between">
        <span className="text-[10px] font-semibold uppercase tracking-wide text-gray-400">Adjust image</span>
        {changed && (
          <button onClick={() => apply(ADJUST_DEFAULTS)} className="text-[10px] text-blue-600 hover:underline">Reset all</button>
        )}
      </div>

      <Section {...section('light')} title="Light">
        {slider('exposure', 'Exposure', { min: -3, max: 3, step: 0.05 })}
        {slider('contrast', 'Contrast')}
        {slider('highlights', 'Highlights')}
        {slider('shadows', 'Shadows')}
        {slider('whites', 'Whites')}
        {slider('blacks', 'Blacks')}
      </Section>

      <Section {...section('colour')} title="Colour">
        {slider('temperature', 'Temperature', { track: 'linear-gradient(to right, #3b82f6, #e5e7eb, #f59e0b)' })}
        {slider('tint', 'Tint', { track: 'linear-gradient(to right, #22c55e, #e5e7eb, #d946ef)' })}
        {slider('vibrance', 'Vibrance')}
        {slider('saturation', 'Saturation', { track: 'linear-gradient(to right, #9ca3af, #ef4444)' })}
      </Section>

      <Section {...section('curves')} title="Curves">
        <CurvesEditor curves={v.curves} onChange={(curves) => set('curves', curves)} />
      </Section>

      {/* <Section {...section('grading')} title="Colour grading">
        <div className="flex justify-between">
          <Wheel label="Shadows" value={v.gradeShadows} onChange={(w) => set('gradeShadows', w)} onReset={() => set('gradeShadows', ADJUST_DEFAULTS.gradeShadows)} />
          <Wheel label="Midtones" value={v.gradeMidtones} onChange={(w) => set('gradeMidtones', w)} onReset={() => set('gradeMidtones', ADJUST_DEFAULTS.gradeMidtones)} />
          <Wheel label="Highlights" value={v.gradeHighlights} onChange={(w) => set('gradeHighlights', w)} onReset={() => set('gradeHighlights', ADJUST_DEFAULTS.gradeHighlights)} />
        </div>
        <p className="text-[10px] text-gray-400 leading-snug">Drag in a wheel to tint that range. Double-click to reset.</p>
      </Section> */}

      <Section {...section('effects')} title="Effects">
        <label className="flex items-center justify-between text-[11px] text-gray-600 cursor-pointer">
          Black &amp; white
          <input type="checkbox" checked={v.bw} onChange={(e) => set('bw', e.target.checked)} className="accent-blue-600" />
        </label>
        <div className="space-y-1.5 pt-1 border-t border-gray-100">
          <span className="block text-[11px] text-gray-600">Colour overlay</span>
          <div className="flex items-center gap-1">
            <label className="relative w-7 h-6 rounded border border-gray-200 overflow-hidden cursor-pointer flex-shrink-0" title="Overlay colour">
              <span className="absolute inset-0" style={{ background: v.overlayColor }} />
              <input
                type="color" value={v.overlayColor}
                onChange={(e) => apply({ ...v, overlayColor: e.target.value, overlayAmount: v.overlayAmount || 50 })}
                className="absolute inset-0 opacity-0 cursor-pointer" aria-label="Overlay colour"
              />
            </label>
            <select
              value={v.overlayMode}
              onChange={(e) => set('overlayMode', e.target.value as OverlayMode)}
              className="flex-1 text-[11px] border border-gray-200 rounded px-1 py-0.5 bg-white"
              aria-label="Overlay blend mode"
            >
              {OVERLAY_MODES.map((m) => <option key={m.k} value={m.k}>{m.label}</option>)}
            </select>
          </div>
          <Slider
            label="Amount" value={v.overlayAmount} min={0} max={100} step={1}
            track={`linear-gradient(to right, #e5e7eb, ${v.overlayColor})`}
            onChange={(x) => set('overlayAmount', x)} onReset={() => set('overlayAmount', 0)}
          />
        </div>
      </Section>

      <Section {...section('stroke')} title="Stroke">
        <ColorInput label="Stroke" value={stroke.color} fallback="#ffffff"
          onChange={(color) => setStroke({ color, width: stroke.width || 4 })} />
        <Slider
          label="Width" value={stroke.width} min={0} max={60} step={1}
          onChange={(width) => setStroke({ ...stroke, width })} onReset={() => setStroke({ ...stroke, width: 0 })}
        />
        <p className="text-[10px] text-gray-400 leading-snug">
          {onImage
            ? 'Outlines the visible part of the image, so cut-outs get an outline of their shape.'
            : 'Drawn along the frame’s shape.'}
        </p>
      </Section>
    </div>
  )
}

/** One section of an accordion: opening it closes the others. */
function Section({ title, open, onToggle, children }: {
  title: string; open: boolean; onToggle: () => void; children: React.ReactNode
}) {
  return (
    <div>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="w-full cursor-pointer select-none flex items-center gap-1 text-[11px] font-medium text-gray-600 py-1 hover:text-gray-900"
      >
        <span className={`inline-block w-3 text-gray-400 transition-transform ${open ? 'rotate-90' : ''}`}>▸</span>
        {title}
      </button>
      {open && <div className="space-y-1.5 pl-1 pb-1">{children}</div>}
    </div>
  )
}

function Slider({ label, value, min, max, step, track, onChange, onReset }: {
  label: string; value: number; min: number; max: number; step: number; track?: string
  onChange: (v: number) => void; onReset: () => void
}) {
  const shown = step < 1 ? value.toFixed(2) : String(Math.round(value))
  return (
    <label className="block" onDoubleClick={onReset} title="Double-click to reset">
      <span className="flex justify-between text-[10px] text-gray-500">
        <span>{label}</span>
        <span className={`tabular-nums ${value ? 'text-gray-800' : ''}`}>{value > 0 ? `+${shown}` : shown}</span>
      </span>
      <input
        type="range" min={min} max={max} step={step} value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full h-1.5 accent-blue-600 cursor-pointer"
      />
      {track && <span className="block h-0.5 -mt-0.5 mx-1 rounded-full" style={{ background: track }} />}
    </label>
  )
}

// ── Curves ───────────────────────────────────────────────────────────────────

const CURVE_SIZE = 200
const CHANNELS: { k: CurveChannel; label: string; color: string }[] = [
  { k: 'rgb', label: 'RGB', color: '#374151' },
  { k: 'r', label: 'R', color: '#dc2626' },
  { k: 'g', label: 'G', color: '#16a34a' },
  { k: 'b', label: 'B', color: '#2563eb' },
]

function CurvesEditor({ curves, onChange }: { curves: AdjustValues['curves']; onChange: (c: AdjustValues['curves']) => void }) {
  const [ch, setCh] = useState<CurveChannel>('rgb')
  const svgRef = useRef<SVGSVGElement>(null)
  const drag = useRef<number | null>(null)
  const pts = curves[ch]
  const color = CHANNELS.find((x) => x.k === ch)!.color

  const toPoint = (e: React.PointerEvent): CurvePoint => {
    const r = svgRef.current!.getBoundingClientRect()
    const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width))
    const y = Math.min(1, Math.max(0, 1 - (e.clientY - r.top) / r.height))
    return [x, y]
  }
  const setPts = (next: CurvePoint[]) => onChange({ ...curves, [ch]: next })

  const onDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return
    const [x, y] = toPoint(e)
    const near = pts.findIndex(([px, py]) => Math.abs(px - x) < 0.05 && Math.abs(py - y) < 0.08)
    let i = near
    if (i < 0) {
      // a click on empty ground adds a point there
      const next = [...pts, [x, y] as CurvePoint].sort((a, b) => a[0] - b[0])
      i = next.findIndex((p) => p[0] === x && p[1] === y)
      setPts(next)
    }
    drag.current = i
    svgRef.current!.setPointerCapture(e.pointerId)
  }
  const onMove = (e: React.PointerEvent) => {
    const i = drag.current
    if (i === null) return
    const [x, y] = toPoint(e)
    const lo = i === 0 ? 0 : pts[i - 1][0] + 0.01
    const hi = i === pts.length - 1 ? 1 : pts[i + 1][0] - 0.01
    const next = pts.map((p, k) => (k === i ? [Math.min(hi, Math.max(lo, x)), y] as CurvePoint : p))
    setPts(next)
  }
  const onUp = () => { drag.current = null }
  const removeAt = (i: number) => {
    if (i === 0 || i === pts.length - 1) return
    setPts(pts.filter((_, k) => k !== i))
  }

  const table = curveTable(pts)
  const path = Array.from(table, (y, i) => `${i ? 'L' : 'M'}${(i / 255) * CURVE_SIZE},${(1 - y) * CURVE_SIZE}`).join('')

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1">
        {CHANNELS.map(({ k, label, color: col }) => (
          <button
            key={k}
            onClick={() => setCh(k)}
            className={`text-[10px] px-1.5 py-0.5 rounded ${ch === k ? 'bg-gray-800 text-white' : 'text-gray-600 hover:bg-gray-100'}`}
            style={ch === k ? undefined : { color: col }}
          >
            {label}{!isLinearCurve(curves[k]) ? '•' : ''}
          </button>
        ))}
        {!isLinearCurve(pts) && (
          <button onClick={() => setPts([[0, 0], [1, 1]])} className="ml-auto text-[10px] text-blue-600 hover:underline">Reset</button>
        )}
      </div>
      <svg
        ref={svgRef}
        viewBox={`0 0 ${CURVE_SIZE} ${CURVE_SIZE}`}
        className="w-full aspect-square bg-gray-50 border border-gray-200 rounded-md touch-none cursor-crosshair"
        onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}
      >
        {[0.25, 0.5, 0.75].map((t) => (
          <g key={t} stroke="#e5e7eb" strokeWidth={1}>
            <line x1={t * CURVE_SIZE} y1={0} x2={t * CURVE_SIZE} y2={CURVE_SIZE} />
            <line x1={0} y1={t * CURVE_SIZE} x2={CURVE_SIZE} y2={t * CURVE_SIZE} />
          </g>
        ))}
        <line x1={0} y1={CURVE_SIZE} x2={CURVE_SIZE} y2={0} stroke="#d1d5db" strokeDasharray="3 3" />
        <path d={path} fill="none" stroke={color} strokeWidth={2} />
        {pts.map(([x, y], i) => (
          <circle
            key={i} cx={x * CURVE_SIZE} cy={(1 - y) * CURVE_SIZE} r={5}
            fill="#fff" stroke={color} strokeWidth={2}
            onDoubleClick={(e) => { e.stopPropagation(); removeAt(i) }}
          />
        ))}
      </svg>
      <p className="text-[10px] text-gray-400 leading-snug">Click to add a point, drag to shape, double-click a point to remove it.</p>
    </div>
  )
}

// ── Colour grading wheel ─────────────────────────────────────────────────────

const WHEEL = 60

function Wheel({ label, value, onChange, onReset }: {
  label: string; value: GradeWheel; onChange: (w: GradeWheel) => void; onReset: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const dragging = useRef(false)

  const pick = (e: React.PointerEvent) => {
    const r = ref.current!.getBoundingClientRect()
    const dx = e.clientX - (r.left + r.width / 2)
    const dy = e.clientY - (r.top + r.height / 2)
    const R = r.width / 2
    // hue 0 (red) at the top, going clockwise
    const hue = ((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360
    const amount = Math.round(Math.min(1, Math.hypot(dx, dy) / R) * 100)
    onChange({ hue: Math.round(hue), amount })
  }

  const a = (value.hue * Math.PI) / 180
  const rr = (value.amount / 100) * (WHEEL / 2 - 4)
  const dotX = WHEEL / 2 + Math.sin(a) * rr
  const dotY = WHEEL / 2 - Math.cos(a) * rr

  return (
    <div className="flex flex-col items-center gap-0.5" title="Double-click to reset">
      <div
        ref={ref}
        className="relative rounded-full cursor-crosshair touch-none border border-gray-200"
        style={{
          width: WHEEL, height: WHEEL,
          background: 'radial-gradient(circle, #fff 0%, rgba(255,255,255,0) 70%), conic-gradient(red, yellow, lime, cyan, blue, magenta, red)',
        }}
        onPointerDown={(e) => { dragging.current = true; ref.current!.setPointerCapture(e.pointerId); pick(e) }}
        onPointerMove={(e) => { if (dragging.current) pick(e) }}
        onPointerUp={() => { dragging.current = false }}
        onPointerCancel={() => { dragging.current = false }}
        onDoubleClick={onReset}
      >
        <span
          className="absolute w-2.5 h-2.5 rounded-full border-2 border-white shadow ring-1 ring-gray-500 pointer-events-none"
          style={{ left: dotX - 5, top: dotY - 5 }}
        />
      </div>
      <span className="text-[10px] text-gray-500">{label}</span>
      <span className="text-[9px] tabular-nums text-gray-400">{value.amount ? `${value.hue}° · ${value.amount}` : '—'}</span>
    </div>
  )
}
