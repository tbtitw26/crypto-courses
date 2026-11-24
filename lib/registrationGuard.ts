// lib/registrationGuard.ts - bot protection for the registration endpoint
//
// Bots once created ~245k fake accounts on a sibling site in two days and sent a
// welcome email to each. This caps registrations site-wide (counted from the users
// table, so no new table is needed) and per IP (best effort, per server instance).

import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'

const PER_IP_LIMIT = 5 // registrations per IP per hour
const GLOBAL_LIMIT = 100 // registrations site-wide per hour
const WINDOW_MS = 60 * 60 * 1000

const ipHits = new Map<string, { count: number; resetAt: number }>()

export function getClientIp(headers: Headers): string {
  return (
    headers.get('x-real-ip')?.trim() ||
    headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  )
}

function hitIp(ip: string): boolean {
  const now = Date.now()
  if (ipHits.size > 10000) {
    for (const [key, v] of ipHits) if (v.resetAt <= now) ipHits.delete(key)
  }
  const entry = ipHits.get(ip)
  if (!entry || entry.resetAt <= now) {
    ipHits.set(ip, { count: 1, resetAt: now + WINDOW_MS })
    return true
  }
  entry.count += 1
  return entry.count <= PER_IP_LIMIT
}

function tooMany(message: string) {
  return NextResponse.json({ error: 'TOO_MANY_REQUESTS', message }, { status: 429 })
}

/** Returns a 429 response when the request must be rejected, otherwise null. */
export async function registrationGuard(request: Request): Promise<NextResponse | null> {
  const ip = getClientIp(request.headers)

  if (!hitIp(ip)) {
    console.warn('[registrationGuard] per-IP limit exceeded', { ip })
    return tooMany('Too many registration attempts. Please try again later.')
  }

  try {
    const recent = await prisma.user.count({
      where: { created_at: { gte: new Date(Date.now() - WINDOW_MS) } },
    })
    if (recent >= GLOBAL_LIMIT) {
      console.warn('[registrationGuard] global limit exceeded', { ip, recent })
      return tooMany('Registration is temporarily unavailable. Please try again later.')
    }
  } catch (e) {
    // Never block real users because the limiter itself failed.
    console.error('[registrationGuard] limiter unavailable, allowing request:', e)
  }

  return null
}
