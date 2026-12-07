import { supabaseAdmin } from './supabase'
import type { Database } from '../types/database'

type Profile = Database['public']['Tables']['profiles']['Row']
type ProfileInsert = Database['public']['Tables']['profiles']['Insert']

export interface ClerkSyncUserInput {
  id: string
  emailAddresses: Array<{ emailAddress: string }>
  firstName?: string | null
  lastName?: string | null
  imageUrl?: string | null
  publicMetadata?: {
    userType?: 'patient' | 'professional'
    role?: 'user' | 'admin' | 'editor' | 'moderator'
  }
}

/**
 * Pure helper constructing the non-privileged update payload for existing profiles.
 * Security invariant (C-2): Supabase `profiles.role` and `profiles.user_type` are the
 * sole authoritative privilege source. Clerk `user.updated` webhooks MUST NEVER overwrite
 * or escalate `role` or `user_type` on existing profiles.
 */
export function buildExistingProfileSyncUpdate(
  clerkUser: ClerkSyncUserInput,
  nowIso: string = new Date().toISOString()
) {
  const email = clerkUser.emailAddresses[0]?.emailAddress
  if (!email) {
    throw new Error('User must have an email address')
  }

  return {
    email,
    first_name: clerkUser.firstName ?? null,
    last_name: clerkUser.lastName ?? null,
    avatar_url: clerkUser.imageUrl ?? null,
    updated_at: nowIso,
  }
}

/**
 * Pure helper constructing the least-privilege insert payload for brand-new profiles.
 * Never trusts Clerk `publicMetadata.role` to grant admin/editor/moderator roles.
 */
export function buildNewProfileSyncInsert(clerkUser: ClerkSyncUserInput): ProfileInsert {
  const email = clerkUser.emailAddresses[0]?.emailAddress
  if (!email) {
    throw new Error('User must have an email address')
  }

  return {
    clerk_id: clerkUser.id,
    email,
    user_type: 'patient',
    role: 'user',
    first_name: clerkUser.firstName ?? null,
    last_name: clerkUser.lastName ?? null,
    avatar_url: clerkUser.imageUrl ?? null,
  }
}

/**
 * Sync user profile with Supabase when they sign up or update their profile.
 * Never overwrites authoritative Supabase `role` or `user_type` from Clerk metadata.
 */
export async function syncUserProfile(
  clerkUser: ClerkSyncUserInput,
  dbClient: typeof supabaseAdmin = supabaseAdmin
) {
  try {
    const email = clerkUser.emailAddresses[0]?.emailAddress
    if (!email) {
      throw new Error('User must have an email address')
    }

    // Check if user already exists
    const { data: existingProfile } = await dbClient
      .from('profiles')
      .select('id, clerk_id, role, user_type')
      .eq('clerk_id', clerkUser.id)
      .single()

    if (existingProfile) {
      // Only sync non-privileged identity fields; NEVER touch role or user_type
      const safeUpdate = buildExistingProfileSyncUpdate(clerkUser)
      const { error } = await dbClient
        .from('profiles')
        .update(safeUpdate)
        .eq('clerk_id', clerkUser.id)

      if (error) {
        throw error
      }

      console.log('User profile updated (identity fields only):', clerkUser.id)
    } else {
      // Create new profile with least privilege (patient / user)
      const profileData = buildNewProfileSyncInsert(clerkUser)
      const { error } = await dbClient
        .from('profiles')
        .insert([profileData])

      if (error) {
        throw error
      }

      console.log('User profile created:', clerkUser.id)

      // Create default user preferences
      await createDefaultUserPreferences(clerkUser.id, dbClient)
    }

    return { success: true }
  } catch (error) {
    console.error('Error syncing user profile:', error)
    throw error
  }
}

/**
 * Create default user preferences for new users
 */
async function createDefaultUserPreferences(
  clerkId: string,
  dbClient: typeof supabaseAdmin = supabaseAdmin
) {
  try {
    // Get the user's database ID
    const { data: profile } = await dbClient
      .from('profiles')
      .select('id')
      .eq('clerk_id', clerkId)
      .single()

    if (!profile) {
      throw new Error('Profile not found')
    }

    const { error } = await dbClient
      .from('user_preferences')
      .insert([
        {
          user_id: profile.id,
          reading_level: 'basic',
          email_notifications: true,
          push_notifications: false,
          marketing_emails: false,
          theme: 'light',
          language: 'en-GB',
        },
      ])

    if (error) {
      throw error
    }

    console.log('Default preferences created for user:', clerkId)
  } catch (error) {
    console.error('Error creating default preferences:', error)
    // Don't throw - this is not critical
  }
}

/**
 * Delete user profile when they delete their account
 */
export async function deleteUserProfile(
  clerkId: string,
  dbClient: typeof supabaseAdmin = supabaseAdmin
) {
  try {
    const { error } = await dbClient
      .from('profiles')
      .delete()
      .eq('clerk_id', clerkId)

    if (error) {
      throw error
    }

    console.log('User profile deleted:', clerkId)
    return { success: true }
  } catch (error) {
    console.error('Error deleting user profile:', error)
    throw error
  }
}

/**
 * Get user profile from Supabase
 */
export async function getUserProfile(
  clerkId: string,
  dbClient: typeof supabaseAdmin = supabaseAdmin
): Promise<Profile | null> {
  try {
    const { data, error } = await dbClient
      .from('profiles')
      .select('*')
      .eq('clerk_id', clerkId)
      .single()

    if (error) {
      if (error.code === 'PGRST116') {
        // No rows returned
        return null
      }
      throw error
    }

    return data
  } catch (error) {
    console.error('Error fetching user profile:', error)
    return null
  }
}
