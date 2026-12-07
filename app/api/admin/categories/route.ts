import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleCorsPreflight, readBoundedJson, handleBoundaryError } from '@/lib/primitives/api-boundary'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { logActivity, formatResourceName } from '@/lib/activity-logger'

// Schema for category creation
const createCategorySchema = z.object({
  name: z.string().min(1, "Name is required"),
  slug: z.string().min(1, "Slug is required").regex(/^[a-z0-9-]+$/, "Slug must be lowercase with hyphens only"),
  description: z.string().optional(),
  display_order: z.number().optional(),
})

// GET /api/admin/categories - Get all categories
export async function GET(request: NextRequest) {
  const _adminGuard = await requireAdminAction('manage_articles')
  if (!_adminGuard.ok) return _adminGuard.response

  try {
    const supabase = _adminGuard.supabase

    // Get categories
    const { data: categories, error } = await supabase
      .from('categories')
      .select('*')
      .order('display_order')
    
    if (error) throw error

    // Get article counts for each category
    const categoriesWithCount = await Promise.all(
      categories.map(async (category) => {
        const { count } = await supabase
          .from('articles')
          .select('*', { count: 'exact', head: true })
          .eq('category_id', category.id)
        
        return {
          ...category,
          article_count: count || 0
        }
      })
    )

    return NextResponse.json({ categories: categoriesWithCount })
  } catch (error) {
    return handleBoundaryError(error, 'admin-categories-get')
  }
}

// POST /api/admin/categories - Create category
export async function POST(request: NextRequest) {
  const _adminGuard = await requireAdminAction('manage_articles')
  if (!_adminGuard.ok) return _adminGuard.response

  try {
    const supabase = _adminGuard.supabase

    // Parse and validate request body
    const body = await readBoundedJson(request)
    const validatedData = createCategorySchema.parse(body)

    // Check if slug already exists
    const { data: existingCategory } = await supabase
      .from('categories')
      .select('id')
      .eq('slug', validatedData.slug)
      .single()
    
    if (existingCategory) {
      return NextResponse.json(
        { error: 'A category with this slug already exists' },
        { status: 400 }
      )
    }

    // Get the highest display order
    const { data: maxOrderCategory } = await supabase
      .from('categories')
      .select('display_order')
      .order('display_order', { ascending: false })
      .limit(1)
      .single()
    
    const display_order = validatedData.display_order ?? ((maxOrderCategory?.display_order || 0) + 1)

    // Create category
    const { data: category, error } = await supabase
      .from('categories')
      .insert({
        ...validatedData,
        display_order,
      })
      .select()
      .single()
    
    if (error) throw error

    // Log the creation
    await logActivity({
      userId: _adminGuard.profileId,
      action: 'create',
      resourceType: 'category',
      resourceId: category.id,
      resourceName: formatResourceName('category', category),
      metadata: {
        name: category.name,
        slug: category.slug,
        display_order: category.display_order
      }
    })

    return NextResponse.json({ category })
  } catch (error) {
    return handleBoundaryError(error, 'admin-categories-post')
  }
}

// Handle OPTIONS requests for CORS
export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ["GET","POST","OPTIONS"])
}
