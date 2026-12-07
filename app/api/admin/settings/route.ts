import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { logActivity, ActivityMetadata } from '@/lib/activity-logger'
import { clearSettingsCache } from '@/lib/settings'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'

const updateSettingSchema = z.object({
  key: z.string().min(1).max(128).regex(/^[a-zA-Z0-9._-]+$/),
  value: z.record(z.unknown()),
})

const batchSettingsSchema = z.object({
  settings: z.array(updateSettingSchema).min(1).max(100),
})

export async function GET(request: NextRequest) {
  try {
    const guard = await requireAdminAction('manage_settings')
    if (!guard.ok) return guard.response

    const { searchParams } = new URL(request.url)
    const category = searchParams.get('category')

    let query = guard.supabase
      .from('settings')
      .select('*')
      .order('category', { ascending: true })
      .order('key', { ascending: true })

    if (category) {
      query = query.eq('category', category)
    }

    const { data: settings, error } = await query
    if (error) {
      console.error('Error fetching settings:', error.message)
      return NextResponse.json({ error: 'Failed to fetch settings' }, { status: 500 })
    }

    const groupedSettings = (settings || []).reduce((acc: Record<string, unknown[]>, setting: any) => {
      const cat = String(setting.category || 'general')
      if (!Object.prototype.hasOwnProperty.call(acc, cat)) {
        acc[cat] = []
      }
      acc[cat].push(setting)
      return acc
    }, {})

    return NextResponse.json({ settings: groupedSettings })
  } catch (error) {
    return handleBoundaryError(error, 'admin-settings-get')
  }
}

export async function PUT(request: NextRequest) {
  try {
    const guard = await requireAdminAction('manage_settings')
    if (!guard.ok) return guard.response

    const body = await readBoundedJson(request)
    const { key, value } = updateSettingSchema.parse(body)

    const { error } = await guard.supabase.rpc('update_setting', {
      p_key: key,
      p_value: value,
    })

    if (error) {
      console.error('Error updating setting:', error.message)
      return NextResponse.json({ error: 'Failed to update setting' }, { status: 500 })
    }

    const { data: updatedSetting } = await guard.supabase
      .from('settings')
      .select('*')
      .eq('key', key)
      .single()

    await logActivity({
      userId: guard.profileId,
      action: 'update',
      resourceType: 'settings',
      resourceId: key,
      resourceName: key,
      metadata: ActivityMetadata.settingsUpdate(key, value),
    }).catch(() => {})

    clearSettingsCache()

    return NextResponse.json({
      success: true,
      setting: updatedSetting,
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-settings-put')
  }
}

export async function POST(request: NextRequest) {
  try {
    const guard = await requireAdminAction('manage_settings')
    if (!guard.ok) return guard.response

    const body = await readBoundedJson(request)
    const { settings } = batchSettingsSchema.parse(body)

    const results: Array<{ key: string; success: boolean }> = []
    const errors: Array<{ key: string; error: string }> = []

    for (const setting of settings) {
      const { error } = await guard.supabase.rpc('update_setting', {
        p_key: setting.key,
        p_value: setting.value,
      })

      if (error) {
        errors.push({ key: setting.key, error: 'Failed to update setting' })
      } else {
        results.push({ key: setting.key, success: true })
      }
    }

    await logActivity({
      userId: guard.profileId,
      action: 'update',
      resourceType: 'settings',
      resourceId: 'batch',
      resourceName: 'Batch Settings Update',
      metadata: {
        updated_count: results.length,
        error_count: errors.length,
        keys: settings.map((s) => s.key),
      },
    }).catch(() => {})

    if (results.length > 0) {
      clearSettingsCache()
    }

    return NextResponse.json({
      results,
      errors,
      success: errors.length === 0,
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-settings-post')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'POST', 'PUT', 'OPTIONS'])
}
