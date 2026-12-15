'use client'
// Shared image library for the designer: upload once, place on any post.

import { useEffect, useRef, useState } from 'react'
import { addDoc, collection, deleteDoc, doc, onSnapshot, orderBy, query, serverTimestamp } from 'firebase/firestore'
import { Search, Trash2, Upload } from 'lucide-react'
import { firestore } from '../../firebase/firebase'
import { convertDriveUrl } from '../../../lib/driveUrl'
import { ASSET_FOLDER, driveIdOf, slugify, uploadToPostFolder, type DesignAsset } from '../../../lib/design'

type Props = {
  me: { email: string; name: string }
  isAdmin: boolean
  onInsert: (asset: DesignAsset) => void
  onError: (msg: string) => void
  /** Asset currently being imported onto the page (shows a spinner on its tile) */
  importingId?: string
}

async function imageSize(file: File): Promise<{ width?: number; height?: number }> {
  try {
    const bmp = await createImageBitmap(file)
    const size = { width: bmp.width, height: bmp.height }
    bmp.close()
    return size
  } catch {
    return {}
  }
}

export default function AssetsPanel({ me, isAdmin, onInsert, onError, importingId }: Props) {
  const [assets, setAssets] = useState<DesignAsset[]>([])
  const [loaded, setLoaded] = useState(false)
  const [search, setSearch] = useState('')
  const [uploading, setUploading] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const q = query(collection(firestore, 'designAssets'), orderBy('createdAt', 'desc'))
    return onSnapshot(
      q,
      (s) => {
        setAssets(s.docs.map((d) => ({ id: d.id, ...d.data() } as DesignAsset)))
        setLoaded(true)
      },
      (err) => {
        console.error('designAssets listener:', err)
        onError('Could not load the asset library.')
        setLoaded(true)
      },
    )
  }, [onError])

  const upload = async (files: FileList) => {
    const list = [...files]
    try {
      for (let i = 0; i < list.length; i++) {
        const file = list[i]
        const step = list.length > 1 ? ` ${i + 1} of ${list.length}` : ''
        setUploading(`Uploading${step}… 0%`)
        const base = file.name.replace(/\.[^.]+$/, '')
        const ext = file.name.split('.').pop() || 'png'
        const named = new File([file], `${slugify(base)}_${Date.now()}.${ext}`, { type: file.type })
        const url = await uploadToPostFolder(named, ASSET_FOLDER.postId, ASSET_FOLDER.title,
          (f) => setUploading(`Uploading${step}… ${Math.round(f * 100)}%`))
        setUploading(`Saving${step}…`)
        const driveId = driveIdOf(url)
        if (!driveId) throw new Error('Upload did not return a Drive file')
        await addDoc(collection(firestore, 'designAssets'), {
          name: base, url, driveId, ...(await imageSize(file)),
          uploadedBy: me, createdAt: serverTimestamp(),
        })
      }
    } catch (e) {
      onError(e instanceof Error ? e.message : 'Upload failed')
    } finally {
      setUploading('')
    }
  }

  const remove = async (a: DesignAsset) => {
    if (!a.id || !window.confirm(`Remove "${a.name}" from the asset library? Designs already using it are not affected.`)) return
    try {
      await deleteDoc(doc(firestore, 'designAssets', a.id))
    } catch (e) {
      onError(e instanceof Error ? e.message : 'Could not remove the asset')
    }
  }

  const term = search.trim().toLowerCase()
  const shown = term ? assets.filter((a) => a.name.toLowerCase().includes(term)) : assets

  return (
    <div className="space-y-3">
      <button
        onClick={() => fileRef.current?.click()}
        disabled={!!uploading}
        className="w-full flex items-center justify-center gap-1.5 text-xs bg-blue-600 text-white px-3 py-2 rounded-lg hover:bg-blue-700 disabled:opacity-50"
      >
        {uploading
          ? <span className="w-3 h-3 rounded-full border-2 border-white/40 border-t-white animate-spin" />
          : <Upload size={13} />}
        <span className="tabular-nums">{uploading || 'Upload to library'}</span>
      </button>
      <input
        ref={fileRef} type="file" multiple accept="image/png,image/jpeg,image/webp,image/gif" className="hidden"
        onChange={(e) => { const f = e.target.files; if (f?.length) upload(f); e.target.value = '' }}
      />

      <div className="relative">
        <Search size={12} className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400" />
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search assets"
          className="w-full text-xs border border-gray-200 rounded-lg pl-7 pr-2 py-1.5"
        />
      </div>

      {!loaded ? (
        <p className="text-[11px] text-gray-400 animate-pulse">Loading…</p>
      ) : shown.length === 0 ? (
        <p className="text-[11px] text-gray-400 leading-relaxed">
          {assets.length === 0
            ? 'No assets yet. Upload logos, photos or icons here to reuse them on any post.'
            : 'No assets match.'}
        </p>
      ) : (
        <div className="grid grid-cols-2 gap-2">
          {shown.map((a) => {
            const canDelete = isAdmin || a.uploadedBy?.email === me.email
            return (
              <div key={a.id} className="group relative">
                <button
                  onClick={() => onInsert(a)}
                  disabled={!!importingId}
                  className="relative w-full aspect-square disabled:cursor-wait rounded-lg border border-gray-200 bg-[repeating-conic-gradient(#f3f4f6_0_25%,#fff_0_50%)] bg-[length:12px_12px]
                    overflow-hidden hover:border-blue-400 flex items-center justify-center"
                  title={`Add "${a.name}" to the page`}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={convertDriveUrl(a.url)} alt={a.name} className="max-w-full max-h-full object-contain" loading="lazy" />
                  {importingId === a.id && (
                    <span className="absolute inset-0 bg-white/75 flex flex-col items-center justify-center gap-1">
                      <span className="w-6 h-6 rounded-full border-[3px] border-blue-100 border-t-blue-600 animate-spin" />
                      <span className="text-[10px] font-medium text-blue-700">Importing…</span>
                    </span>
                  )}
                </button>
                <p className="text-[10px] text-gray-500 truncate mt-0.5" title={a.name}>{a.name}</p>
                {canDelete && (
                  <button
                    onClick={() => remove(a)}
                    className="absolute top-1 right-1 p-1 rounded bg-white/90 text-red-500 opacity-0 group-hover:opacity-100 shadow-sm"
                    title="Remove from library"
                  >
                    <Trash2 size={11} />
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
