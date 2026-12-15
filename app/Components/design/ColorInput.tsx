'use client'
// Colour swatch + hex code + transparency.
// Hex accepts #RGB, #RRGGBB or #RRGGBBAA (the # is optional). Colours come out
// as "#rrggbb" when opaque and "rgba(r, g, b, a)" when partly transparent.

import { useEffect, useState } from 'react'
import { Color } from 'fabric'

type Rgba = { r: number; g: number; b: number; a: number }

function parse(value: unknown, fallback: string): Rgba {
  for (const v of [value, fallback]) {
    if (typeof v !== 'string' || !v) continue
    try {
      const [r, g, b, a] = new Color(v).getSource()
      return { r, g, b, a: a ?? 1 }
    } catch { /* try the fallback */ }
  }
  return { r: 0, g: 0, b: 0, a: 1 }
}

const hex2 = (n: number) => Math.round(n).toString(16).padStart(2, '0')
const toHex6 = ({ r, g, b }: Rgba) => `#${hex2(r)}${hex2(g)}${hex2(b)}`
const round2 = (n: number) => Math.round(n * 100) / 100

function toCss(c: Rgba): string {
  return c.a >= 1 ? toHex6(c) : `rgba(${c.r}, ${c.g}, ${c.b}, ${round2(c.a)})`
}

/** Any CSS colour → the form ColorInput emits (kept for callers that want a string). */
export function toColor(value: unknown, fallback = '#000000'): string {
  return toCss(parse(value, fallback))
}

const HEX = /^#?([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i

/** Typed hex → colour, keeping the current alpha unless the hex carries one. */
function fromHexInput(input: string, alpha: number): Rgba | null {
  const m = input.trim().match(HEX)
  if (!m) return null
  let h = m[1]
  if (h.length === 3) h = h.split('').map((ch) => ch + ch).join('')
  const n = (i: number) => parseInt(h.slice(i, i + 2), 16)
  return { r: n(0), g: n(2), b: n(4), a: h.length === 8 ? n(6) / 255 : alpha }
}

const CHECKER = 'repeating-conic-gradient(#e5e7eb 0 25%, #fff 0 50%) 0 0 / 8px 8px'

export default function ColorInput({
  value, onChange, label, fallback = '#000000',
}: {
  value: unknown
  onChange: (css: string) => void
  label: string
  fallback?: string
}) {
  const color = parse(value, fallback)
  const hex = toHex6(color)
  const pct = Math.round(color.a * 100)

  const [draft, setDraft] = useState(hex)
  const [pctDraft, setPctDraft] = useState(String(pct))
  useEffect(() => setDraft(hex), [hex])
  useEffect(() => setPctDraft(String(pct)), [pct])

  const valid = fromHexInput(draft, color.a) !== null
  const emit = (c: Rgba) => onChange(toCss(c))
  const setAlpha = (a: number) => emit({ ...color, a: Math.min(1, Math.max(0, a)) })

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1">
        {/* swatch shows the real colour over a checkerboard; the native picker sets RGB */}
        <label
          className="relative w-7 h-6 rounded border border-gray-200 overflow-hidden cursor-pointer flex-shrink-0"
          style={{ background: CHECKER }}
          title={`${label}: pick a colour`}
        >
          <span className="absolute inset-0" style={{ background: toCss(color) }} />
          <input
            type="color"
            value={hex}
            onChange={(e) => {
              const c = fromHexInput(e.target.value, color.a)
              if (c) emit(c)
            }}
            className="absolute inset-0 opacity-0 cursor-pointer"
            aria-label={`${label} picker`}
          />
        </label>
        <input
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value)
            const c = fromHexInput(e.target.value, color.a)
            if (c) emit(c)
          }}
          onBlur={() => setDraft(hex)}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
          spellCheck={false}
          maxLength={9}
          className={`w-[4.75rem] text-[11px] font-mono uppercase border rounded px-1.5 py-0.5
            ${valid ? 'border-gray-200' : 'border-red-300 text-red-600'}`}
          aria-label={`${label} hex`}
          title="Hex colour, e.g. #1E40AF (or #1E40AF80 with transparency)"
        />
        <div className="relative flex-shrink-0">
          <input
            type="number" min={0} max={100}
            value={pctDraft}
            onChange={(e) => {
              setPctDraft(e.target.value)
              const n = Number(e.target.value)
              if (e.target.value !== '' && Number.isFinite(n)) setAlpha(n / 100)
            }}
            onBlur={() => setPctDraft(String(pct))}
            className="w-[3.25rem] text-[11px] tabular-nums text-right border border-gray-200 rounded pl-1 pr-4 py-0.5
              [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
            aria-label={`${label} opacity percent`}
            title="Opacity (100% = solid, 0% = fully transparent)"
          />
          <span className="absolute right-1 top-1/2 -translate-y-1/2 text-[10px] text-gray-400 pointer-events-none">%</span>
        </div>
      </div>
      <input
        type="range" min={0} max={100} value={pct}
        onChange={(e) => setAlpha(Number(e.target.value) / 100)}
        className="w-full h-2 rounded-full appearance-none cursor-pointer"
        style={{
          background: `linear-gradient(to right, rgba(${color.r},${color.g},${color.b},0), ${hex}), ${CHECKER}`,
        }}
        aria-label={`${label} transparency`}
        title={`Opacity ${pct}%`}
      />
    </div>
  )
}
