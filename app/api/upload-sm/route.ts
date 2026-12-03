import { NextRequest, NextResponse } from 'next/server'
import { Readable } from 'stream'
import { findOrCreatePostFolder, folderUrl, getSmDrive, isAdminOrEditor } from '../../../lib/smDrive'

export const runtime = 'nodejs'
export const maxDuration = 60

const ALLOWED_TYPES = [
  'image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif',
  'video/mp4', 'video/quicktime', 'video/webm',
]
const MAX_IMAGE_SIZE = 10 * 1024 * 1024 // 10 MB
const MAX_VIDEO_SIZE = 25 * 1024 * 1024 // 25 MB
// Source files (kind=source): any type, admins/editors only, not made public.
const MAX_SOURCE_SIZE = 25 * 1024 * 1024 // 25 MB

export async function POST(req: NextRequest) {
  const sm = getSmDrive()
  if (!sm) {
    return NextResponse.json({ error: 'Missing env variables' }, { status: 500 })
  }
  const { drive, parentId } = sm

  try {
    const formData  = await req.formData()
    const file      = formData.get('file') as Blob | null
    const fileName  = formData.get('fileName') as string | null
    const postId    = formData.get('postId') as string | null
    const postTitle = formData.get('postTitle') as string | null

    if (!file || !fileName || !postId || !postTitle) {
      return NextResponse.json({ error: 'Missing required fields (file, fileName, postId, postTitle)' }, { status: 400 })
    }

    const isSource = formData.get('kind') === 'source'
    if (isSource) {
      if (!(await isAdminOrEditor(req))) {
        return NextResponse.json({ error: 'Only admins and editors can upload source files.' }, { status: 403 })
      }
    } else if (!ALLOWED_TYPES.includes(file.type)) {
      return NextResponse.json({ error: `File type "${file.type}" is not allowed. Use PNG, JPEG, WebP, GIF, MP4, MOV or WebM.` }, { status: 400 })
    }

    const isVideo = !isSource && file.type.startsWith('video/')
    const maxSize = isSource ? MAX_SOURCE_SIZE : isVideo ? MAX_VIDEO_SIZE : MAX_IMAGE_SIZE
    if (file.size > maxSize) {
      if (isSource) {
        // Hand back the folder so the file can be put there directly.
        const folderId = await findOrCreatePostFolder(drive, parentId, postId, postTitle)
        return NextResponse.json({
          error: 'Source file is over 25 MB. Upload it to the Drive folder and paste its link instead.',
          folderUrl: folderUrl(folderId),
        }, { status: 400 })
      }
      return NextResponse.json({ error: 'File exceeds size limit' }, { status: 400 })
    }

    // ── Find or create the post subfolder ────────────────────────────────────
    const folderId = await findOrCreatePostFolder(drive, parentId, postId, postTitle)

    // ── Upload the file ───────────────────────────────────────────────────────
    const buffer    = Buffer.from(await file.arrayBuffer())
    const uploadRes = await drive.files.create({
      supportsAllDrives: true,
      requestBody: { name: fileName, parents: [folderId] },
      media: { mimeType: file.type || 'application/octet-stream', body: Readable.from(buffer) },
      fields: 'id, name, webViewLink',
    })

    const uploaded = uploadRes.data

    // Source files keep the folder's own sharing; they aren't made public.
    if (isSource) {
      return NextResponse.json({
        fileID:   uploaded.id,
        filename: uploaded.name,
        filelink: uploaded.webViewLink,
        folderID: folderId,
      }, { status: 200 })
    }

    // ── Make file publicly readable so thumbnails work ────────────────────────
    await drive.permissions.create({
      fileId: uploaded.id!,
      supportsAllDrives: true,
      requestBody: { type: 'anyone', role: 'reader' },
    })

    // Drive's webViewLink never includes the filename/extension, so a video marker
    // is appended here — isLikelyVideo() in lib/driveUrl.ts reads it back at render
    // time to decide whether a slot shows an image or video treatment.
    const filelink = isVideo ? `${uploaded.webViewLink}&mediaType=video` : uploaded.webViewLink

    return NextResponse.json({
      fileID:   uploaded.id,
      filename: uploaded.name,
      filelink,
      folderID: folderId,
    }, { status: 200 })

  } catch (error) {
    console.error('upload-sm error:', error)
    return NextResponse.json({ error: 'Upload failed' }, { status: 500 })
  }
}
