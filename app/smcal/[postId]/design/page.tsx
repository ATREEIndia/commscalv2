import type { Metadata } from 'next'
import DesignClient from './DesignClient'

export const metadata: Metadata = { title: 'Design post' }

type Props = {
  params: Promise<{ postId: string }>
  searchParams: Promise<{ slide?: string }>
}

// /smcal/{postId}/design            → the post's design
// /smcal/{postId}/design?slide=N    → opened on the page behind slide N (0-based)
export default async function Page({ params, searchParams }: Props) {
  const { postId } = await params
  const { slide } = await searchParams
  const n = slide !== undefined && /^\d+$/.test(slide) ? Number(slide) : undefined
  return <DesignClient postId={postId} slide={n} />
}
