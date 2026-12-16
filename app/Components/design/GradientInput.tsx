'use client'
// Two-colour linear gradient: start colour, end colour and angle.
// Angles follow CSS: 0° runs bottom → top, 90° left → right, 180° top → bottom.
// Coordinates are in "percentage" units, so the gradient stretches with the shape.

import { Gradient } from 'fabric'
import { ArrowLeftRight } from 'lucide-react'
import ColorInput, { toColor } from './ColorInput'

export type GradientSpec = { from: string; to: string; angle: number }

export const DEFAULT_GRADIENT: GradientSpec = { from: '#3b82f6', to: '#a855f7', angle: 135 }

const round = (n: number) => Math.round(n * 1000) / 1000

/** Builds a fabric gradient fill from a spec. */
export function makeGradient({ from, to, angle }: GradientSpec) {
  const rad = (angle * Math.PI) / 180
  const dx = Math.sin(rad) / 2
  const dy = -Math.cos(rad) / 2
  return new Gradient<'linear'>({
    type: 'linear',
    gradientUnits: 'percentage',
    coords: { x1: round(0.5 - dx), y1: round(0.5 - dy), x2: round(0.5 + dx), y2: round(0.5 + dy) },
    colorStops: [{ offset: 0, color: from }, { offset: 1, color: to }],
  })
}

/** Reads a fill back as a spec; null when it is not a linear gradient. */
export function readGradient(fill: unknown): GradientSpec | null {
  if (!(fill instanceof Gradient) || fill.type !== 'linear') return null
  const stops = [...fill.colorStops].sort((a, b) => a.offset - b.offset)
  if (!stops.length) return null
  const { x1 = 0, y1 = 0, x2 = 1, y2 = 0 } = fill.coords as { x1?: number; y1?: number; x2?: number; y2?: number }
  let angle = Math.round((Math.atan2(x2 - x1, -(y2 - y1)) * 180) / Math.PI)
  if (angle < 0) angle += 360
  return { from: toColor(stops[0].color), to: toColor(stops[stops.length - 1].color), angle }
}

const PRESET_ANGLES = [0, 45, 90, 135, 180, 270]

export default function GradientInput({
  value, onChange,
}: {
  value: GradientSpec
  onChange: (spec: GradientSpec) => void
}) {
  const set = (patch: Partial<GradientSpec>) => onChange({ ...value, ...patch })
  const setAngle = (n: number) => set({ angle: ((Math.round(n) % 360) + 360) % 360 })

  return (
    <div className="space-y-2">
      <div
        className="h-6 rounded border border-gray-200"
        style={{ background: `linear-gradient(${value.angle}deg, ${value.from}, ${value.to}), repeating-conic-gradient(#e5e7eb 0 25%, #fff 0 50%) 0 0 / 8px 8px` }}
        title="Preview"
      />
      <div className="space-y-1">
        <div className="flex items-center justify-between text-[11px] text-gray-500">
          Start colour
          <button
            type="button"
            onClick={() => set({ from: value.to, to: value.from })}
            className="flex items-center gap-1 text-[10px] text-blue-600 hover:underline"
            title="Swap start and end colours"
          >
            <ArrowLeftRight size={11} /> Swap
          </button>
        </div>
        <ColorInput label="Gradient start" value={value.from} onChange={(v) => set({ from: v })} />
      </div>
      <div className="space-y-1">
        <span className="text-[11px] text-gray-500">End colour</span>
        <ColorInput label="Gradient end" value={value.to} onChange={(v) => set({ to: v })} />
      </div>
      <div className="space-y-1">
        <div className="flex items-center justify-between text-[11px] text-gray-500">
          Angle
          <div className="relative">
            <input
              type="number" min={0} max={359}
              value={value.angle}
              onChange={(e) => { const n = Number(e.target.value); if (e.target.value !== '' && Number.isFinite(n)) setAngle(n) }}
              className="w-[3.25rem] text-[11px] tabular-nums text-right border border-gray-200 rounded pl-1 pr-3 py-0.5
                [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
              aria-label="Gradient angle in degrees"
            />
            <span className="absolute right-1 top-1/2 -translate-y-1/2 text-[10px] text-gray-400 pointer-events-none">°</span>
          </div>
        </div>
        <input
          type="range" min={0} max={359} value={value.angle}
          onChange={(e) => setAngle(Number(e.target.value))}
          className="w-full"
          aria-label="Gradient angle"
        />
        <div className="flex items-center justify-between">
          {PRESET_ANGLES.map((a) => (
            <button
              key={a}
              type="button"
              onClick={() => setAngle(a)}
              className={`w-6 h-6 rounded border text-[10px] flex items-center justify-center
                ${value.angle === a ? 'border-blue-400 bg-blue-50 text-blue-700' : 'border-gray-200 text-gray-500 hover:bg-gray-50'}`}
              title={`${a}°`}
            >
              <span style={{ display: 'inline-block', transform: `rotate(${a}deg)` }}>↑</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
