import { NextRequest, NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth-config'
import { config } from '@/lib/config'
import { createHostedTopupSession } from '@/lib/topup-payment-flow'
import { CONSENT_REQUIRED_ERROR, recordOrderConsent, topupConsentSchema } from '@/lib/consent'
import { LOCALE_COOKIE } from '@/i18n/config'

export const dynamic = 'force-dynamic'
export const revalidate = 0
export const runtime = 'nodejs'

export async function POST(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const userId = Number.parseInt(session.user.id, 10)
    if (Number.isNaN(userId)) {
      return NextResponse.json({ error: 'Invalid user ID' }, { status: 400 })
    }

    const body = await request.json()

    // Usage Units purchase: Terms & Refund Policy only. This is not consent to supply any product.
    if (!topupConsentSchema.safeParse(body?.consent).success) {
      return NextResponse.json(
        { ...CONSENT_REQUIRED_ERROR, message: 'Please accept the Terms & Refund Policy before paying.' },
        { status: 400 }
      )
    }
    // Behind a reverse proxy request.nextUrl.origin is https://localhost:3000, and the payment
    // provider rejects localhost return/callback URLs, so use the configured public URL.
    const baseUrl = config.site.baseUrl || request.nextUrl.origin

    const result = await createHostedTopupSession({
      userId,
      userEmail: session.user.email,
      body,
      baseUrl,
      customerIpAddress:
        request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
        request.headers.get('x-real-ip') ||
        null,
      recordConsent: (referenceId) =>
        recordOrderConsent({
          userId,
          orderType: 'topup',
          orderRef: referenceId,
          immediateSupply: false,
          locale: request.cookies.get(LOCALE_COOKIE)?.value,
          request,
        }),
    })

    return NextResponse.json(result)
  } catch (error: any) {
    console.error('[Top-up Init API] Error:', error)
    return NextResponse.json(
      {
        error: 'Failed to create payment session',
        message: process.env.NODE_ENV === 'development' ? error.message : 'An unexpected error occurred',
      },
      { status: 500 }
    )
  }
}
