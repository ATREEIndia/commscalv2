import { NextRequest, NextResponse } from 'next/server'
import { adminDb, getAdminAuth } from '../../../lib/firebaseAdmin'
import { AI_EDIT_RULES, DESCRIPTION_EDIT_PROMPT, READ_MORE_RULE, maxCharsRule } from '../../../lib/aiPrompts'

export const runtime = 'nodejs'
export const maxDuration = 60

const MAX_CHARS = 10_000

// Rewrites a description with Gemini. Registered users only (reg_users/{email} exists).
// The key stays on the server: GEMINI_API_KEY, model from GEMINI_MODEL.
export async function POST(req: NextRequest) {
  const apiKey = process.env.GEMINI_API_KEY
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash'
  if (!apiKey) return NextResponse.json({ error: 'AI edit is not set up yet (missing GEMINI_API_KEY).' }, { status: 500 })

  const idToken = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  if (!idToken) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 })
  let email: string | undefined
  try {
    email = (await getAdminAuth().verifyIdToken(idToken)).email
  } catch {
    return NextResponse.json({ error: 'Your session has expired. Please sign in again.' }, { status: 401 })
  }
  if (!email || !(await adminDb.collection('reg_users').doc(email).get()).exists) {
    return NextResponse.json({ error: 'AI edit is only available to registered users.' }, { status: 403 })
  }

  const body = await req.json().catch(() => null)
  const text = typeof body?.text === 'string' ? body.text : ''
  // Same test the newsletter uses to show "Read More" (an http(s) link on the item).
  const hasReadMore = typeof body?.url === 'string' && body.url.trim().startsWith('http')
  // Target length chosen by the user; it replaces the default Read More limit.
  const maxChars = Number.isInteger(body?.maxChars) && body.maxChars >= 20 && body.maxChars <= MAX_CHARS ? body.maxChars as number : null
  const lengthRule = maxChars ? maxCharsRule(maxChars) : hasReadMore ? READ_MORE_RULE : ''
  if (!text.trim()) return NextResponse.json({ error: 'There is no text to edit.' }, { status: 400 })
  if (text.length > MAX_CHARS) return NextResponse.json({ error: `The text is too long for AI edit (max ${MAX_CHARS} characters).` }, { status: 400 })

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: [`${DESCRIPTION_EDIT_PROMPT}.`, lengthRule, AI_EDIT_RULES].filter(Boolean).join(' ') }] },
          contents: [{ role: 'user', parts: [{ text }] }],
          generationConfig: { temperature: 0.2 },
        }),
      },
    )
    if (!res.ok) {
      console.error('Gemini error:', res.status, await res.text())
      return NextResponse.json({ error: 'The AI service could not edit the text. Please try again.' }, { status: 502 })
    }
    const data = await res.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[] }
    const edited = (data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('').trim()
    if (!edited) return NextResponse.json({ error: 'The AI returned no text. Please try again.' }, { status: 502 })
    return NextResponse.json({ text: edited })
  } catch (error) {
    console.error('ai-edit failed:', error)
    return NextResponse.json({ error: 'Could not reach the AI service.' }, { status: 502 })
  }
}
