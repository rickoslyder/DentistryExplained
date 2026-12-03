import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleCorsPreflight, readBoundedJson, handleBoundaryError } from '@/lib/primitives/api-boundary'
import { NextRequest, NextResponse } from 'next/server'

export async function GET(
  request: NextRequest,
  _routeContext: { params: Promise<{ id: string }> }
) {
  const params = await _routeContext.params
  const _adminGuard = await requireAdminAction('manage_articles')
  if (!_adminGuard.ok) return _adminGuard.response

  try {
    const supabase = _adminGuard.supabase
    
    // Get active schedule for the article
    const { data: schedule, error } = await supabase
      .from('scheduled_articles')
      .select('*')
      .eq('article_id', params.id)
      .in('status', ['pending', 'processing'])
      .single()
    
    if (error && error.code !== 'PGRST116') { // PGRST116 = no rows returned
      console.error('Error fetching schedule:', error)
      throw error
    }
    
    return NextResponse.json({ schedule: schedule || null })
  } catch (error) {
    return handleBoundaryError(error, 'admin-article-schedule-get')
  }
}

export async function POST(
  request: NextRequest,
  _routeContext: { params: Promise<{ id: string }> }
) {
  const params = await _routeContext.params
  const _adminGuard = await requireAdminAction('manage_articles')
  if (!_adminGuard.ok) return _adminGuard.response

  try {
    const supabase = _adminGuard.supabase
    const body = await readBoundedJson<{ scheduled_at?: string }>(request)
    const { scheduled_at } = body
    
    if (!scheduled_at) {
      return new NextResponse('scheduled_at is required', { status: 400 })
    }
    
    // Validate scheduled time is in the future
    const scheduledDate = new Date(scheduled_at)
    if (Number.isNaN(scheduledDate.getTime()) || scheduledDate <= new Date()) {
      return new NextResponse('Scheduled time must be in the future', { status: 400 })
    }
    
    // Check if article exists and is in draft status
    const { data: article, error: articleError } = await supabase
      .from('articles')
      .select('id, title, status')
      .eq('id', params.id)
      .single()
    
    if (articleError || !article) {
      return new NextResponse('Article not found', { status: 404 })
    }
    
    if (article.status !== 'draft') {
      return new NextResponse('Only draft articles can be scheduled', { status: 400 })
    }
    
    // Cancel any existing schedule
    await supabase
      .from('scheduled_articles')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('article_id', params.id)
      .in('status', ['pending', 'processing'])
    
    // Create new schedule
    const { data: schedule, error: scheduleError } = await supabase
      .from('scheduled_articles')
      .insert({
        article_id: params.id,
        scheduled_at,
        created_by: _adminGuard.profileId,
        status: 'pending'
      })
      .select()
      .single()
    
    if (scheduleError) {
      console.error('Error creating schedule:', scheduleError)
      throw scheduleError
    }
    
    // Update article with schedule info
    await supabase
      .from('articles')
      .update({
        scheduled_status: 'pending',
        scheduled_at,
        updated_at: new Date().toISOString()
      })
      .eq('id', params.id)
    
    // Log activity
    await supabase
      .from('activity_logs')
      .insert({
        user_id: _adminGuard.profileId,
        action: 'schedule',
        resource_type: 'article',
        resource_id: params.id,
        resource_name: article.title,
        metadata: {
          scheduled_at,
          schedule_id: schedule.id
        }
      })
    
    return NextResponse.json({ schedule })
  } catch (error) {
    return handleBoundaryError(error, 'admin-article-schedule-post')
  }
}

export async function DELETE(
  request: NextRequest,
  _routeContext: { params: Promise<{ id: string }> }
) {
  const params = await _routeContext.params
  const _adminGuard = await requireAdminAction('manage_articles')
  if (!_adminGuard.ok) return _adminGuard.response

  try {
    const supabase = _adminGuard.supabase
    
    // Get article details
    const { data: article } = await supabase
      .from('articles')
      .select('title')
      .eq('id', params.id)
      .single()
    
    // Cancel active schedules
    const { error } = await supabase
      .from('scheduled_articles')
      .update({ 
        status: 'cancelled', 
        updated_at: new Date().toISOString() 
      })
      .eq('article_id', params.id)
      .in('status', ['pending', 'processing'])
    
    if (error) {
      console.error('Error cancelling schedule:', error)
      throw error
    }
    
    // Update article
    await supabase
      .from('articles')
      .update({
        scheduled_status: null,
        scheduled_at: null,
        updated_at: new Date().toISOString()
      })
      .eq('id', params.id)
    
    // Log activity
    await supabase
      .from('activity_logs')
      .insert({
        user_id: _adminGuard.profileId,
        action: 'cancel_schedule',
        resource_type: 'article',
        resource_id: params.id,
        resource_name: article?.title || 'Unknown Article',
        metadata: {}
      })
    
    return new NextResponse(null, { status: 204 })
  } catch (error) {
    return handleBoundaryError(error, 'admin-article-schedule-delete')
  }
}

// Handle OPTIONS requests for CORS
export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ["GET","POST","DELETE","OPTIONS"])
}
