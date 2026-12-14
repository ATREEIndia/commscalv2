// Prompts for the AI edit button. Edit the text here to change what the AI does.
export const DESCRIPTION_EDIT_PROMPT = 'proofread this text for a newsletter. Descriptions should preferably be concise (around 30–60 words), informative and suitable for a website newsletter. Use third-person institutional writing wherever appropriate. Avoid first-person expressions such as "I", "we", "our" and "my"'

// When the item has a link, the newsletter shows "Read More" and cuts the
// description at READ_MORE_MAX_CHARS (see NewsletterCard in app/genwtw/page.tsx).
export const READ_MORE_MAX_CHARS = 280
export const READ_MORE_RULE =
  `This item has a "Read More" link, so the edited text must be under ${READ_MORE_MAX_CHARS} characters in total, including spaces and punctuation.`

// The length the user asks for when clicking "Edit with AI".
export const maxCharsRule = (max: number) =>
  `The edited text must be at most ${max} characters in total, including spaces and punctuation.`

// Added to every request so the reply can replace the text directly.
// Descriptions use **bold** and *italic* markers (see lib/richText), which must survive.
export const AI_EDIT_RULES = [
  'Return only the edited text: no preamble, notes, quotes or code fences.',
  'Keep the same language and meaning, and keep line breaks where they make sense.',
  'Keep **bold** and *italic* markers around the same words; do not add any other formatting.',
].join(' ')
