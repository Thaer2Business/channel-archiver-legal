/**
 * Vercel Serverless Function: receives voluntary Support / Refund / Feedback
 * submissions from Channel Archiver for Telegram Web and forwards them to a
 * private Telegram Bot chat so the developer sees every request immediately.
 *
 * Required Vercel Environment Variables:
 *   - TELEGRAM_BOT_TOKEN   (from @BotFather)
 *   - TELEGRAM_CHAT_ID     (your numeric chat id from /getUpdates)
 */

type SupportTopic = 'support' | 'refund' | 'feedback'

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/
const RATE_WINDOW_MS = 15 * 60 * 1000
const RATE_LIMIT_MAX = 5
const ipHits = new Map<string, number[]>()

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true
  if (
    origin.startsWith('chrome-extension://') ||
    origin.startsWith('moz-extension://') ||
    origin.startsWith('extension://')
  ) {
    return true
  }
  const extra = (process.env.SUPPORT_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return extra.includes(origin)
}

function setCors(req: any, res: any): void {
  const origin = typeof req.headers?.origin === 'string' ? req.headers.origin : undefined
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*')
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  res.setHeader('Cache-Control', 'no-store')
}

function clientIp(req: any): string {
  const forwarded = req.headers?.['x-forwarded-for']
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0]?.trim() || 'unknown'
  }
  return String(req.socket?.remoteAddress ?? 'unknown')
}

function isRateLimited(ip: string, now = Date.now()): boolean {
  const recent = (ipHits.get(ip) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS)
  if (recent.length >= RATE_LIMIT_MAX) {
    ipHits.set(ip, recent)
    return true
  }
  recent.push(now)
  ipHits.set(ip, recent)
  if (ipHits.size > 2000) {
    for (const [k, list] of ipHits) {
      if (!list.some((ts) => now - ts < RATE_WINDOW_MS)) ipHits.delete(k)
    }
  }
  return false
}

function topicHeader(topic: SupportTopic): string {
  if (topic === 'refund') return '💸 REFUND REQUEST (7-day guarantee)'
  if (topic === 'feedback') return '💡 FEEDBACK / BUG REPORT'
  return '🛟 SUPPORT REQUEST'
}

export default async function handler(req: any, res: any): Promise<void> {
  setCors(req, res)
  if (req.method === 'OPTIONS') {
    res.status(204).end()
    return
  }
  if (req.method !== 'POST') {
    res.status(405).json({ ok: false, error: 'Method not allowed.' })
    return
  }

  const origin = typeof req.headers?.origin === 'string' ? req.headers.origin : undefined
  if (!isAllowedOrigin(origin)) {
    res.status(403).json({ ok: false, error: 'Forbidden origin.' })
    return
  }

  if (isRateLimited(clientIp(req))) {
    res.status(429).json({
      ok: false,
      error: 'Too many requests sent recently. Please try again in 15 minutes.',
    })
    return
  }

  const body =
    typeof req.body === 'string'
      ? (() => {
          try {
            return JSON.parse(req.body)
          } catch {
            return undefined
          }
        })()
      : req.body

  if (!body || typeof body !== 'object') {
    res.status(400).json({ ok: false, error: 'Invalid request body.' })
    return
  }

  // Silent honeypot drop: bots fill hidden fields; real users leave it blank.
  if (typeof body.website === 'string' && body.website.trim().length > 0) {
    res.status(200).json({ ok: true })
    return
  }

  const topic: SupportTopic =
    body.topic === 'refund' || body.topic === 'feedback' ? body.topic : 'support'
  const email = typeof body.email === 'string' ? body.email.trim().slice(0, 160) : ''
  const licenseKey =
    typeof body.licenseKey === 'string' ? body.licenseKey.trim().slice(0, 120) : ''
  const message =
    typeof body.message === 'string' ? body.message.trim().slice(0, 2000) : ''
  const browser =
    typeof body.browser === 'string' ? body.browser.trim().slice(0, 60) : 'Unknown'
  const version =
    typeof body.version === 'string' ? body.version.trim().slice(0, 40) : 'Unknown'

  if (!email || !EMAIL_PATTERN.test(email)) {
    res.status(400).json({ ok: false, error: 'Enter a valid email address.' })
    return
  }
  if (message.length < 10) {
    res.status(400).json({
      ok: false,
      error: 'Please write at least 10 characters.',
    })
    return
  }

  const botToken = (process.env.TELEGRAM_BOT_TOKEN ?? '').trim()
  const chatId = (process.env.TELEGRAM_CHAT_ID ?? '').trim()
  if (!botToken || !chatId) {
    res.status(500).json({
      ok: false,
      error: 'Support alerts are not configured yet. Please email thaer2business@gmail.com.',
    })
    return
  }

  const lines = [
    topicHeader(topic),
    '',
    `From: ${email}`,
    licenseKey ? `License: ${licenseKey}` : 'License: (none / free user)',
    `App: ${browser} · v${version}`,
    '',
    'Message:',
    message,
  ]

  try {
    const tgRes = await fetch(
      `https://api.telegram.org/bot${botToken}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: lines.join('\n').slice(0, 3900),
          disable_web_page_preview: true,
        }),
      },
    )
    if (!tgRes.ok) {
      res.status(502).json({
        ok: false,
        error: 'Could not deliver your message right now. Please email thaer2business@gmail.com.',
      })
      return
    }
    res.status(200).json({ ok: true })
  } catch {
    res.status(502).json({
      ok: false,
      error: 'Could not reach the alert service. Please email thaer2business@gmail.com.',
    })
  }
}
