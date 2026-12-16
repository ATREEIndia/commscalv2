'use client'
import dynamic from 'next/dynamic'

// fabric.js needs the browser, so the editor is never rendered on the server.
const DesignEditor = dynamic(() => import('../../../Components/design/DesignEditor'), {
  ssr: false,
  loading: () => (
    <div className="fixed inset-0 z-50 bg-white flex items-center justify-center">
      <p className="text-gray-400 text-sm animate-pulse">Loading CommsSKetch</p>
    </div>
  ),
})

export default function DesignClient({ postId, slide }: { postId: string; slide?: number }) {
  return <DesignEditor postId={postId} slide={slide} />
}
