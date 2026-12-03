import { google, type drive_v3 } from 'googleapis'
import type { NextRequest } from 'next/server'
import { adminDb, getAdminAuth } from './firebaseAdmin'

// Shared helpers for the SM Cal Drive folder (one subfolder per post, named `${postId}_${title}`).

export function getSmDrive(): { drive: drive_v3.Drive; parentId: string } | null {
  const parentId = process.env.GOOGLE_DRIVE_FOLDER_ID_SM
  const clientEmail = process.env.GOOGLE_DRIVE_EMAIL
  const privateKey = process.env.GOOGLE_DRIVE_PRIVATE_KEY
  if (!parentId || !clientEmail || !privateKey) return null
  const auth = new google.auth.GoogleAuth({
    credentials: { client_email: clientEmail, private_key: privateKey },
    scopes: ['https://www.googleapis.com/auth/drive.file'],
  })
  return { drive: google.drive({ version: 'v3', auth }), parentId }
}

/** Finds the post's subfolder, creating it if it doesn't exist yet. Returns its id. */
export async function findOrCreatePostFolder(
  drive: drive_v3.Drive, parentId: string, postId: string, postTitle: string,
): Promise<string> {
  const safePostId = postId.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
  const searchRes = await drive.files.list({
    // No parent constraint: includeItemsFromAllDrives requires omitting 'in parents' for Shared Drives
    q: `name contains '${safePostId}_' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
    fields: 'files(id, name)',
    spaces: 'drive',
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  })
  const existing = searchRes.data.files?.[0]?.id
  if (existing) return existing

  const folderRes = await drive.files.create({
    requestBody: {
      name: `${postId}_${postTitle}`,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parentId],
    },
    fields: 'id',
    supportsAllDrives: true,
  })
  return folderRes.data.id!
}

export const folderUrl = (folderId: string) => `https://drive.google.com/drive/folders/${folderId}`

/** True when the request carries a Firebase ID token of an admin or editor (reg_users role). */
export async function isAdminOrEditor(req: NextRequest): Promise<boolean> {
  const idToken = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  if (!idToken) return false
  try {
    const { email } = await getAdminAuth().verifyIdToken(idToken)
    if (!email) return false
    const role = String((await adminDb.collection('reg_users').doc(email).get()).data()?.role ?? '').toLowerCase()
    return role === 'admin' || role === 'editor'
  } catch {
    return false
  }
}
