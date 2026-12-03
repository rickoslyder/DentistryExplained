import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { readBoundedJson, handleBoundaryError } from '@/lib/primitives/api-boundary'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'

const updateSchema = z.object({
  id: z.string().uuid(),
  category: z.enum(['anatomy', 'conditions', 'procedures', 'materials', 'orthodontics', 'pediatric', 'costs', 'prosthetics', 'specialties']).optional(),
  difficulty: z.enum(['basic', 'advanced']).optional(),
  pronunciation: z.string().optional(),
  also_known_as: z.array(z.string()).optional(),
  related_terms: z.array(z.string()).optional(),
  example: z.string().optional()
})

const requestSchema = z.object({
  updates: z.array(updateSchema)
})

export async function PATCH(request: NextRequest) {
  const _adminGuard = await requireAdminAction('manage_glossary')
  if (!_adminGuard.ok) return _adminGuard.response

  try {
    const supabase = _adminGuard.supabase

    // Parse and validate request
    const body = await readBoundedJson(request)
    const { updates } = requestSchema.parse(body)

    // Apply updates
    const results = []
    const errors = []

    for (const update of updates) {
      const { id, ...fields } = update
      
      const { data, error } = await supabase
        .from('glossary_terms')
        .update({
          ...fields,
          updated_at: new Date().toISOString()
        })
        .eq('id', id)
        .select()
        .single()

      if (error) {
        errors.push({ id, error: 'Failed to update term' })
      } else {
        results.push(data)
      }
    }

    if (errors.length > 0) {
      return NextResponse.json({
        success: false,
        updated: results.length,
        errors
      }, { status: 207 }) // 207 Multi-Status
    }

    return NextResponse.json({
      success: true,
      updated: results.length,
      data: results
    })

  } catch (error) {
    return handleBoundaryError(error, 'admin-glossary-update-metadata')
  }
}