import { createHmac } from 'node:crypto'
import { isIP } from 'node:net'
import { headers } from 'next/headers'
import { createAdminClient } from '@/lib/supabase/admin'
import { boundedFetch } from '@/lib/short-request'

/** Shared database counters survive serverless restarts and concurrent requests. */
export async function checkRequestRateLimit(kind: 'login' | 'contact', email = ''): Promise<string | null> {
  try {
    const requestHeaders = await headers()
    // Vercel overwrites this header at the edge; never trust a caller's X-Forwarded-For.
    const raw = process.env.VERCEL === '1'
      ? requestHeaders.get('x-vercel-forwarded-for')?.split(',')[0]?.trim()
      : process.env.NODE_ENV === 'production' ? undefined : '127.0.0.1'
    if (!raw || !isIP(raw)) return 'We could not verify this request. Please try again later.'
    const secret = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!secret) throw new Error('Rate limiter unavailable')
    const hash = (value: string) => createHmac('sha256', secret).update(value).digest('hex')
    const { data, error } = await createAdminClient(boundedFetch(3500)).rpc('consume_request_rate_limit', {
      p_kind: kind,
      p_ip_hash: hash(raw),
      p_identity_hash: kind === 'login' ? hash(`${raw}\n${email.trim().toLowerCase()}`) : null,
    })
    if (error || typeof data?.allowed !== 'boolean') throw new Error('Rate limiter unavailable')
    return data.allowed ? null : `Too many ${kind === 'login' ? 'sign-in attempts' : 'messages'}. Please try again in ${Math.max(1, Math.ceil(Number(data.retry_after_seconds || 900) / 60))} minutes.`
  } catch {
    // Do not silently disable protection when its store is unavailable.
    return 'This service is temporarily unavailable. Please try again shortly.'
  }
}
