import { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { requireAdminPageAction } from '@/lib/primitives/auth-guard'
import ArticlePreview from '@/components/admin/article-preview'

export const metadata: Metadata = {
  title: 'Preview Article | Admin',
  description: 'Preview article before publishing',
}

interface PreviewPageProps {
  params: Promise<{
    id: string
  }>
}

export default async function PreviewArticlePage({ params }: PreviewPageProps) {
  const guard = await requireAdminPageAction('manage_articles')
  const { id } = await params
  const supabase = guard.supabase
  
  // Fetch article with category
  const { data: article, error } = await supabase
    .from('articles')
    .select(`
      *,
      categories (
        id,
        name,
        slug
      )
    `)
    .eq('id', id)
    .single()
  
  if (error || !article) {
    notFound()
  }
  
  return <ArticlePreview article={article} />
}