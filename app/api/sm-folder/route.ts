import { NextRequest, NextResponse } from 'next/server'
import { findOrCreatePostFolder, folderUrl, getSmDrive, isAdminOrEditor } from '../../../lib/smDrive'

export const runtime = 'nodejs'

// Link to a post's Drive folder (created if needed), so admins/editors can put
// files that are too large to upload through the app straight into it.
export async function POST(req: NextRequest) {
  const sm = getSmDrive()
  if (!sm) return NextResponse.json({ error: 'Missing env variables' }, { status: 500 })
  if (!(await isAdminOrEditor(req))) {
    return NextResponse.json({ error: 'Only admins and editors can open the post folder.' }, { status: 403 })
  }

  const body = await req.json().catch(() => null)
  const postId = typeof body?.postId === 'string' ? body.postId : ''
  const postTitle = typeof body?.postTitle === 'string' && body.postTitle ? body.postTitle : 'untitled'
  if (!postId) return NextResponse.json({ error: 'Missing postId' }, { status: 400 })

  try {
    const folderId = await findOrCreatePostFolder(sm.drive, sm.parentId, postId, postTitle)
    return NextResponse.json({ folderId, url: folderUrl(folderId) })
  } catch (error) {
    console.error('sm-folder error:', error)
    return NextResponse.json({ error: 'Could not open the Drive folder.' }, { status: 500 })
  }
}
