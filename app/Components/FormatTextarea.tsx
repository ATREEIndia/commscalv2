'use client'
import { Fragment, useLayoutEffect, useRef } from 'react'
import type { ReactNode, TextareaHTMLAttributes } from 'react'

// Comments are stored as plain text with lightweight markers:
//   **bold**   *italic*
// FormatTextarea inserts the markers; FormattedText renders them.

type Marker = '**' | '*'

type Props = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange'> & {
  value: string
  onChange: (value: string) => void
  /** Called on Ctrl/Cmd+Enter */
  onSubmit?: () => void
  maxHeight?: number
}

export function FormatTextarea({
  value, onChange, onSubmit, maxHeight = 160, className = '', onKeyDown, ...rest
}: Props) {
  const ref = useRef<HTMLTextAreaElement>(null)

  // Grow with content, up to maxHeight, then scroll
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`
    el.style.overflowY = el.scrollHeight > maxHeight ? 'auto' : 'hidden'
  }, [value, maxHeight])

  // Wrap the selection in a marker, or remove it if it's already wrapped.
  const toggle = (marker: Marker) => {
    const el = ref.current
    if (!el) return
    const { selectionStart: s, selectionEnd: e } = el
    const m = marker.length
    const before = value.slice(0, s)
    const sel = value.slice(s, e)
    const after = value.slice(e)

    // For italic, make sure we're not mistaking one half of a "**" for "*"
    const wrappedOutside =
      before.endsWith(marker) && after.startsWith(marker) &&
      (marker === '**' || (!before.endsWith('**') && !after.startsWith('**')) ||
        (before.endsWith('***') && after.startsWith('***')))

    let next: string, ns: number, ne: number
    if (wrappedOutside) {
      next = before.slice(0, -m) + sel + after.slice(m)
      ns = s - m; ne = e - m
    } else if (sel.length > 2 * m && sel.startsWith(marker) && sel.endsWith(marker)) {
      next = before + sel.slice(m, -m) + after
      ns = s; ne = e - 2 * m
    } else {
      next = before + marker + sel + marker + after
      ns = s + m; ne = e + m
    }
    onChange(next)
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(ns, ne)
    })
  }

  const btn = `w-6 h-6 flex items-center justify-center rounded text-xs text-gray-600
    hover:bg-gray-100 hover:text-gray-900`

  return (
    <div className="flex-1 min-w-0 border border-gray-200 rounded-lg
      focus-within:ring-1 focus-within:ring-blue-300 bg-white">
      <div className="flex items-center gap-0.5 px-1 pt-1">
        <button
          type="button"
          // keep focus/selection in the textarea
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={() => toggle('**')}
          title="Bold (Ctrl+B)"
          className={`${btn} font-bold`}
        >
          B
        </button>
        <button
          type="button"
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={() => toggle('*')}
          title="Italic (Ctrl+I)"
          className={`${btn} italic font-serif`}
        >
          I
        </button>
      </div>
      <textarea
        ref={ref}
        rows={1}
        value={value}
        onChange={(ev) => onChange(ev.target.value)}
        onKeyDown={(ev) => {
          const mod = ev.ctrlKey || ev.metaKey
          if (mod && (ev.key === 'b' || ev.key === 'B')) { ev.preventDefault(); toggle('**'); return }
          if (mod && (ev.key === 'i' || ev.key === 'I')) { ev.preventDefault(); toggle('*'); return }
          if (mod && ev.key === 'Enter' && onSubmit) { ev.preventDefault(); onSubmit(); return }
          // Plain Enter falls through → inserts a new line
          onKeyDown?.(ev)
        }}
        className={`block w-full resize-none bg-transparent focus:outline-none ${className}`}
        {...rest}
      />
    </div>
  )
}

// ── Rendering ────────────────────────────────────────────────────────────────
const TOKEN = /\*\*([\s\S]+?)\*\*|\*([^*\s](?:[^*]*?[^*\s])?)\*/g

function renderFormatted(text: string): ReactNode[] {
  const out: ReactNode[] = []
  const re = new RegExp(TOKEN.source, 'g')
  let last = 0
  let k = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index))
    if (m[1] !== undefined) out.push(<strong key={k++}>{renderFormatted(m[1])}</strong>)
    else out.push(<em key={k++}>{m[2]}</em>)
    last = re.lastIndex
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

export function FormattedText({ text }: { text: string }) {
  return <Fragment>{renderFormatted(text || '')}</Fragment>
}
