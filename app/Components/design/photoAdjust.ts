// Photo adjustments for images in the designer, as one fabric.js filter.
//
// Everything runs in a single pass, in this order:
//   exposure + white balance (in linear light) → highlights / shadows / whites /
//   blacks → contrast → curves → vibrance / saturation → black & white →
//   colour grading → colour overlay.
// The same maths runs in WebGL (the usual path) and in plain JS (fallback), so
// the editor, thumbnails and exported slides all match.
//
// The filter is registered with fabric's class registry, so it is saved in the
// page JSON (as `filters: [{ type: 'PhotoAdjust', ... }]`) and re-applied on load.

import { classRegistry, filters } from 'fabric'
import type { T2DPipelineState, TWebGLPipelineState, TWebGLUniformLocationMap } from 'fabric'

export type CurvePoint = [number, number] // x, y in 0..1
export type CurveChannel = 'rgb' | 'r' | 'g' | 'b'
export type Curves = Record<CurveChannel, CurvePoint[]>

export type GradeWheel = { hue: number; amount: number } // hue 0..360, amount 0..100

export type OverlayMode = 'normal' | 'multiply' | 'screen' | 'overlay' | 'color'
export const OVERLAY_MODES: { k: OverlayMode; label: string }[] = [
  { k: 'normal', label: 'Normal' },
  { k: 'multiply', label: 'Multiply' },
  { k: 'screen', label: 'Screen' },
  { k: 'overlay', label: 'Overlay' },
  { k: 'color', label: 'Colour' },
]

export type AdjustValues = {
  /** stops, -3..3 */
  exposure: number
  /** the rest are -100..100 unless noted */
  contrast: number
  highlights: number
  shadows: number
  whites: number
  blacks: number
  temperature: number
  tint: number
  vibrance: number
  saturation: number
  curves: Curves
  gradeShadows: GradeWheel
  gradeMidtones: GradeWheel
  gradeHighlights: GradeWheel
  /** black & white */
  bw: boolean
  /** "#rrggbb" */
  overlayColor: string
  /** 0..100 */
  overlayAmount: number
  overlayMode: OverlayMode
}

const LINE: CurvePoint[] = [[0, 0], [1, 1]]

export const ADJUST_DEFAULTS: AdjustValues = {
  exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0,
  temperature: 0, tint: 0, vibrance: 0, saturation: 0,
  curves: { rgb: LINE, r: LINE, g: LINE, b: LINE },
  gradeShadows: { hue: 220, amount: 0 },
  gradeMidtones: { hue: 40, amount: 0 },
  gradeHighlights: { hue: 40, amount: 0 },
  bw: false,
  overlayColor: '#7c3aed',
  overlayAmount: 0,
  overlayMode: 'normal',
}

/** "#rgb" / "#rrggbb" → 0..1 channels (black if unreadable). */
function hexRgb(hex: string): [number, number, number] {
  let h = String(hex ?? '').replace('#', '')
  if (h.length === 3) h = h.split('').map((c) => c + c).join('')
  const n = parseInt(h.slice(0, 6), 16)
  if (h.length < 6 || Number.isNaN(n)) return [0, 0, 0]
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
}

const MODE_INDEX: Record<OverlayMode, number> = { normal: 0, multiply: 1, screen: 2, overlay: 3, color: 4 }

export const isLinearCurve = (pts: CurvePoint[]) =>
  pts.every(([x, y]) => Math.abs(x - y) < 1e-4)

// ── Curves → lookup table ────────────────────────────────────────────────────

/** Monotone cubic (Fritsch–Carlson) through the points; returns 256 values 0..1. */
export function curveTable(points: CurvePoint[]): Float32Array {
  const pts = [...points].sort((a, b) => a[0] - b[0])
  const out = new Float32Array(256)
  const n = pts.length
  if (n < 2) { for (let i = 0; i < 256; i++) out[i] = i / 255; return out }
  const xs = pts.map((p) => p[0])
  const ys = pts.map((p) => p[1])
  const d: number[] = [] // secant slopes
  for (let i = 0; i < n - 1; i++) d.push((ys[i + 1] - ys[i]) / Math.max(xs[i + 1] - xs[i], 1e-6))
  const m: number[] = [d[0]]
  for (let i = 1; i < n - 1; i++) m.push(d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2)
  m.push(d[n - 2])
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue }
    const a = m[i] / d[i]
    const b = m[i + 1] / d[i]
    const s = a * a + b * b
    if (s > 9) { const t = 3 / Math.sqrt(s); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i] }
  }
  let seg = 0
  for (let i = 0; i < 256; i++) {
    const x = i / 255
    let y: number
    if (x <= xs[0]) y = ys[0]
    else if (x >= xs[n - 1]) y = ys[n - 1]
    else {
      while (seg < n - 2 && x > xs[seg + 1]) seg++
      const h = xs[seg + 1] - xs[seg]
      const t = (x - xs[seg]) / h
      const t2 = t * t
      const t3 = t2 * t
      y = (2 * t3 - 3 * t2 + 1) * ys[seg] + (t3 - 2 * t2 + t) * h * m[seg]
        + (-2 * t3 + 3 * t2) * ys[seg + 1] + (t3 - t2) * h * m[seg + 1]
    }
    out[i] = Math.min(1, Math.max(0, y))
  }
  return out
}

/** One RGBA row: each channel's curve, then the RGB (master) curve. */
function curvesLut(curves: Curves): Uint8Array {
  const master = curveTable(curves.rgb)
  const ch = [curveTable(curves.r), curveTable(curves.g), curveTable(curves.b)]
  const lut = new Uint8Array(256 * 4)
  const at = (t: Float32Array, v: number) => {
    const f = v * 255
    const i = Math.min(254, Math.floor(f))
    return t[i] + (t[i + 1] - t[i]) * (f - i)
  }
  for (let i = 0; i < 256; i++) {
    for (let c = 0; c < 3; c++) lut[i * 4 + c] = Math.round(at(master, ch[c][i]) * 255)
    lut[i * 4 + 3] = 255
  }
  return lut
}

// ── Shared parameters ────────────────────────────────────────────────────────

function hueToRgb(h: number): [number, number, number] {
  const k = (n: number) => (n + h / 30) % 12
  const f = (n: number) => 0.5 - 0.5 * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))
  return [f(0), f(8), f(4)]
}

/** Colour offset for a grading wheel: the hue's colour minus its own brightness. */
function gradeOffset({ hue, amount }: GradeWheel): [number, number, number] {
  const [r, g, b] = hueToRgb(hue)
  const l = 0.2126 * r + 0.7152 * g + 0.0722 * b
  const k = (amount / 100) * 0.3
  return [(r - l) * k, (g - l) * k, (b - l) * k]
}

function params(v: AdjustValues) {
  const t = v.temperature / 100
  const tn = v.tint / 100
  const gain = Math.pow(2, v.exposure)
  return {
    gain: [gain * (1 + 0.3 * t), gain * (1 - 0.3 * tn), gain * (1 - 0.3 * t)] as [number, number, number],
    highlights: v.highlights / 100,
    shadows: v.shadows / 100,
    whites: v.whites / 100,
    blacks: v.blacks / 100,
    contrast: v.contrast / 100,
    vibrance: v.vibrance / 100,
    saturation: v.saturation / 100,
    gS: gradeOffset(v.gradeShadows),
    gM: gradeOffset(v.gradeMidtones),
    gH: gradeOffset(v.gradeHighlights),
    useCurves: !(['rgb', 'r', 'g', 'b'] as CurveChannel[]).every((k) => isLinearCurve(v.curves[k])),
    bw: v.bw ? 1 : 0,
    overlay: hexRgb(v.overlayColor),
    overlayAmount: Math.min(1, Math.max(0, (v.overlayAmount || 0) / 100)),
    overlayMode: MODE_INDEX[v.overlayMode] ?? 0,
  }
}

// ── WebGL shader ─────────────────────────────────────────────────────────────

const fragmentSource = `
  precision highp float;
  varying vec2 vTexCoord;
  uniform sampler2D uTexture;
  uniform sampler2D uLut;
  uniform vec3 uGain;
  uniform float uHighlights;
  uniform float uShadows;
  uniform float uWhites;
  uniform float uBlacks;
  uniform float uContrast;
  uniform float uVibrance;
  uniform float uSaturation;
  uniform vec3 uGradeS;
  uniform vec3 uGradeM;
  uniform vec3 uGradeH;
  uniform float uUseCurves;
  uniform float uBW;
  uniform vec3 uOverlay;
  uniform float uOverlayAmt;
  uniform float uOverlayMode;
  const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

  vec3 blend(vec3 b, vec3 o, float mode) {
    if (mode < 0.5) return o;
    if (mode < 1.5) return b * o;
    if (mode < 2.5) return 1.0 - (1.0 - b) * (1.0 - o);
    if (mode < 3.5) return mix(2.0 * b * o, 1.0 - 2.0 * (1.0 - b) * (1.0 - o), step(0.5, b));
    return clamp(o + (dot(b, LUMA) - dot(o, LUMA)), 0.0, 1.0); // colour: overlay hue, image brightness
  }

  float lutAt(float v, int ch) {
    vec4 s = texture2D(uLut, vec2((clamp(v, 0.0, 1.0) * 255.0 + 0.5) / 256.0, 0.5));
    return ch == 0 ? s.r : ch == 1 ? s.g : s.b;
  }

  void main() {
    vec4 color = texture2D(uTexture, vTexCoord);
    vec3 c = color.rgb;

    // exposure + white balance, in linear light
    c = pow(clamp(pow(c, vec3(2.2)) * uGain, 0.0, 1.0), vec3(1.0 / 2.2));

    // tone regions
    float L = dot(c, LUMA);
    float d = uShadows * 0.35 * (1.0 - L) * (1.0 - L)
            + uHighlights * 0.35 * L * L
            + uWhites * 0.25 * smoothstep(0.6, 1.0, L)
            + uBlacks * 0.25 * (1.0 - smoothstep(0.0, 0.4, L));
    c = clamp(c + d, 0.0, 1.0);

    // contrast around mid grey
    float k = uContrast >= 0.0 ? 1.0 + uContrast * 1.5 : 1.0 + uContrast;
    c = clamp((c - 0.5) * k + 0.5, 0.0, 1.0);

    // curves
    if (uUseCurves > 0.5) c = vec3(lutAt(c.r, 0), lutAt(c.g, 1), lutAt(c.b, 2));

    // vibrance, then saturation
    L = dot(c, LUMA);
    float sat = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
    c = mix(vec3(L), c, 1.0 + uVibrance * (1.0 - sat));
    c = mix(vec3(L), c, 1.0 + uSaturation);

    // black & white
    if (uBW > 0.5) c = vec3(clamp(dot(c, LUMA), 0.0, 1.0));

    // colour grading by tone
    L = clamp(dot(c, LUMA), 0.0, 1.0);
    float ws = 1.0 - smoothstep(0.0, 0.5, L);
    float wh = smoothstep(0.5, 1.0, L);
    float wm = clamp(1.0 - ws - wh, 0.0, 1.0);
    c += uGradeS * ws + uGradeM * wm + uGradeH * wh;
    c = clamp(c, 0.0, 1.0);

    // colour overlay
    if (uOverlayAmt > 0.0) c = mix(c, blend(c, uOverlay, uOverlayMode), uOverlayAmt);

    gl_FragColor = vec4(clamp(c, 0.0, 1.0), color.a);
  }`

// ── The filter ───────────────────────────────────────────────────────────────

const LUMA_R = 0.2126
const LUMA_G = 0.7152
const LUMA_B = 0.0722
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v)
const smooth = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a))
  return t * t * (3 - 2 * t)
}

/** The shader's blend(), for the plain-JS path. */
function blend2d(r: number, g: number, b: number, o: [number, number, number], mode: number): [number, number, number] {
  const [or, og, ob] = o
  switch (mode) {
    case 1: return [r * or, g * og, b * ob]
    case 2: return [1 - (1 - r) * (1 - or), 1 - (1 - g) * (1 - og), 1 - (1 - b) * (1 - ob)]
    case 3: {
      const ov = (x: number, y: number) => (x < 0.5 ? 2 * x * y : 1 - 2 * (1 - x) * (1 - y))
      return [ov(r, or), ov(g, og), ov(b, ob)]
    }
    case 4: {
      const d = (r * LUMA_R + g * LUMA_G + b * LUMA_B) - (or * LUMA_R + og * LUMA_G + ob * LUMA_B)
      return [clamp01(or + d), clamp01(og + d), clamp01(ob + d)]
    }
    default: return [or, og, ob]
  }
}

export class PhotoAdjust extends filters.BaseFilter<'PhotoAdjust', AdjustValues> {
  static type = 'PhotoAdjust'
  static defaults = ADJUST_DEFAULTS as unknown as Record<string, unknown>
  static uniformLocations = [
    'uLut', 'uGain', 'uHighlights', 'uShadows', 'uWhites', 'uBlacks', 'uContrast',
    'uVibrance', 'uSaturation', 'uGradeS', 'uGradeM', 'uGradeH', 'uUseCurves',
    'uBW', 'uOverlay', 'uOverlayAmt', 'uOverlayMode',
  ]

  declare exposure: number
  declare contrast: number
  declare highlights: number
  declare shadows: number
  declare whites: number
  declare blacks: number
  declare temperature: number
  declare tint: number
  declare vibrance: number
  declare saturation: number
  declare curves: Curves
  declare gradeShadows: GradeWheel
  declare gradeMidtones: GradeWheel
  declare gradeHighlights: GradeWheel
  declare bw: boolean
  declare overlayColor: string
  declare overlayAmount: number
  declare overlayMode: OverlayMode

  values(): AdjustValues {
    const o = {} as Record<string, unknown>
    // filters saved before a setting existed fall back to its default
    for (const [k, d] of Object.entries(ADJUST_DEFAULTS)) o[k] = (this as unknown as Record<string, unknown>)[k] ?? d
    return o as AdjustValues
  }

  protected getFragmentSource() { return fragmentSource }

  isNeutralState() {
    const v = this.values()
    const p = params(v)
    return v.exposure === 0 && v.contrast === 0 && v.highlights === 0 && v.shadows === 0
      && v.whites === 0 && v.blacks === 0 && v.temperature === 0 && v.tint === 0
      && v.vibrance === 0 && v.saturation === 0 && !p.useCurves
      && !v.gradeShadows.amount && !v.gradeMidtones.amount && !v.gradeHighlights.amount
      && !v.bw && !v.overlayAmount
  }

  applyToWebGL(options: TWebGLPipelineState) {
    const gl = options.context
    const tex = gl.createTexture()
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, curvesLut(this.curves))
    gl.activeTexture(gl.TEXTURE0)
    super.applyToWebGL(options)
    this.unbindAdditionalTexture(gl, gl.TEXTURE1)
    gl.deleteTexture(tex)
  }

  sendUniformData(gl: WebGLRenderingContext, u: TWebGLUniformLocationMap) {
    const p = params(this.values())
    gl.uniform1i(u.uLut, 1)
    gl.uniform3fv(u.uGain, p.gain)
    gl.uniform1f(u.uHighlights, p.highlights)
    gl.uniform1f(u.uShadows, p.shadows)
    gl.uniform1f(u.uWhites, p.whites)
    gl.uniform1f(u.uBlacks, p.blacks)
    gl.uniform1f(u.uContrast, p.contrast)
    gl.uniform1f(u.uVibrance, p.vibrance)
    gl.uniform1f(u.uSaturation, p.saturation)
    gl.uniform3fv(u.uGradeS, p.gS)
    gl.uniform3fv(u.uGradeM, p.gM)
    gl.uniform3fv(u.uGradeH, p.gH)
    gl.uniform1f(u.uUseCurves, p.useCurves ? 1 : 0)
    gl.uniform1f(u.uBW, p.bw)
    gl.uniform3fv(u.uOverlay, p.overlay)
    gl.uniform1f(u.uOverlayAmt, p.overlayAmount)
    gl.uniform1f(u.uOverlayMode, p.overlayMode)
  }

  applyTo2d({ imageData: { data } }: T2DPipelineState) {
    const p = params(this.values())
    // exposure + white balance per channel are lookups
    const first = [0, 1, 2].map((ch) => {
      const t = new Float32Array(256)
      for (let i = 0; i < 256; i++) t[i] = Math.pow(clamp01(Math.pow(i / 255, 2.2) * p.gain[ch]), 1 / 2.2)
      return t
    })
    const lut = p.useCurves ? curvesLut(this.curves) : null
    const k = p.contrast >= 0 ? 1 + p.contrast * 1.5 : 1 + p.contrast
    for (let i = 0; i < data.length; i += 4) {
      let r = first[0][data[i]]
      let g = first[1][data[i + 1]]
      let b = first[2][data[i + 2]]

      let L = r * LUMA_R + g * LUMA_G + b * LUMA_B
      const d = p.shadows * 0.35 * (1 - L) * (1 - L)
        + p.highlights * 0.35 * L * L
        + p.whites * 0.25 * smooth(0.6, 1, L)
        + p.blacks * 0.25 * (1 - smooth(0, 0.4, L))
      r = clamp01((clamp01(r + d) - 0.5) * k + 0.5)
      g = clamp01((clamp01(g + d) - 0.5) * k + 0.5)
      b = clamp01((clamp01(b + d) - 0.5) * k + 0.5)

      if (lut) {
        r = lut[Math.round(r * 255) * 4] / 255
        g = lut[Math.round(g * 255) * 4 + 1] / 255
        b = lut[Math.round(b * 255) * 4 + 2] / 255
      }

      L = r * LUMA_R + g * LUMA_G + b * LUMA_B
      const sat = Math.max(r, g, b) - Math.min(r, g, b)
      const fv = 1 + p.vibrance * (1 - sat)
      r = L + (r - L) * fv; g = L + (g - L) * fv; b = L + (b - L) * fv
      const fs = 1 + p.saturation
      r = L + (r - L) * fs; g = L + (g - L) * fs; b = L + (b - L) * fs

      if (p.bw) { r = g = b = clamp01(r * LUMA_R + g * LUMA_G + b * LUMA_B) }

      L = clamp01(r * LUMA_R + g * LUMA_G + b * LUMA_B)
      const ws = 1 - smooth(0, 0.5, L)
      const wh = smooth(0.5, 1, L)
      const wm = clamp01(1 - ws - wh)
      r = clamp01(r + p.gS[0] * ws + p.gM[0] * wm + p.gH[0] * wh)
      g = clamp01(g + p.gS[1] * ws + p.gM[1] * wm + p.gH[1] * wh)
      b = clamp01(b + p.gS[2] * ws + p.gM[2] * wm + p.gH[2] * wh)

      if (p.overlayAmount > 0) {
        const [br, bg, bb] = blend2d(r, g, b, p.overlay, p.overlayMode)
        r += (br - r) * p.overlayAmount
        g += (bg - g) * p.overlayAmount
        b += (bb - b) * p.overlayAmount
      }

      data[i] = clamp01(r) * 255
      data[i + 1] = clamp01(g) * 255
      data[i + 2] = clamp01(b) * 255
    }
  }
}

classRegistry.setClass(PhotoAdjust)

/** The image's PhotoAdjust filter, if it has one. */
export function getAdjust(img: { filters?: unknown[] }): PhotoAdjust | undefined {
  return (img.filters ?? []).find((f): f is PhotoAdjust => f instanceof PhotoAdjust)
}
