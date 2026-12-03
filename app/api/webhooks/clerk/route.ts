import { NextRequest, NextResponse } from 'next/server'
import { Webhook } from 'svix'
import { syncUserProfile, deleteUserProfile } from '@/lib/clerk-supabase-sync'
import { handleBoundaryError, readBoundedText } from '@/lib/primitives/api-boundary'
import { SECURITY_LIMITS } from '@/lib/state/security-policy'

interface ClerkWebhookEvent {
  type: string
  data: {
    id: string
    email_addresses?: Array<{ email_address: string }>
    emailAddresses?: Array<{ emailAddress: string }>
    first_name?: string | null
    firstName?: string | null
    last_name?: string | null
    lastName?: string | null
    image_url?: string | null
    imageUrl?: string | null
    public_metadata?: {
      userType?: 'patient' | 'professional'
      role?: 'user' | 'admin' | 'editor'
    }
    publicMetadata?: {
      userType?: 'patient' | 'professional'
      role?: 'user' | 'admin' | 'editor'
    }
  }
}

export async function POST(request: NextRequest) {
  try {
    const webhookSecret = process.env.CLERK_WEBHOOK_SECRET
    if (!webhookSecret) {
      return NextResponse.json(
        { error: 'Webhook secret not configured' },
        { status: 500 }
      )
    }

    const svixId = request.headers.get('svix-id')
    const svixTimestamp = request.headers.get('svix-timestamp')
    const svixSignature = request.headers.get('svix-signature')

    if (!svixId || !svixTimestamp || !svixSignature) {
      return NextResponse.json(
        { error: 'Missing required Svix signature headers' },
        { status: 400 }
      )
    }

    // Read EXACT raw bytes with streaming byte cap BEFORE verifying Svix HMAC signature
    const rawBody = await readBoundedText(request, SECURITY_LIMITS.webhookBytes)

    const wh = new Webhook(webhookSecret)
    let evt: ClerkWebhookEvent

    try {
      evt = wh.verify(rawBody, {
        'svix-id': svixId,
        'svix-timestamp': svixTimestamp,
        'svix-signature': svixSignature,
      }) as ClerkWebhookEvent
    } catch (err) {
      console.error('Webhook signature verification failed:', err instanceof Error ? err.message : 'Invalid signature')
      return NextResponse.json(
        { error: 'Webhook verification failed' },
        { status: 400 }
      )
    }

    const eventType = evt.type

    switch (eventType) {
      case 'user.created':
      case 'user.updated': {
        const d = evt.data
        const emailAddresses =
          d.emailAddresses ??
          (d.email_addresses || []).map((e) => ({ emailAddress: e.email_address }))
        await syncUserProfile({
          id: d.id,
          emailAddresses,
          firstName: d.firstName ?? d.first_name ?? null,
          lastName: d.lastName ?? d.last_name ?? null,
          imageUrl: d.imageUrl ?? d.image_url ?? null,
          publicMetadata: d.publicMetadata ?? d.public_metadata,
        })
        break
      }

      case 'user.deleted':
        if (evt.data?.id) {
          await deleteUserProfile(evt.data.id)
        }
        break

      default:
        break
    }

    return NextResponse.json({ received: true })
  } catch (error) {
    return handleBoundaryError(error, 'clerk-webhook')
  }
}
