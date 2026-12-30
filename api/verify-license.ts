/**
 * Vercel Serverless Function: verifies a Payhip license key against both
 * products (Lifetime License & 30-Day Pass) without exposing either
 * `product-secret-key` inside the browser extension bundle.
 *
 * Required Vercel Environment Variables:
 *   - PAYHIP_LIFETIME_SECRET   (prod_sk_vabXo_...)
 *   - PAYHIP_PASS_SECRET       (prod_sk_7bvHk_...)
 * Optional:
 *   - PAYHIP_LIFETIME_LINK     (defaults to "vabXo")
 *   - PAYHIP_PASS_LINK         (defaults to "7bvHk")
 */

const PASS_DURATION_MS = 30 * 24 * 60 * 60 * 1000

type ProductConfig = {
  kind: 'lifetime' | 'pass30'
  link: string
  secret: string
  durationMs?: number
}

function getProducts(): ProductConfig[] {
  const products: ProductConfig[] = []
  const lifetimeSecret = (process.env.PAYHIP_LIFETIME_SECRET ?? '').trim()
  const passSecret = (process.env.PAYHIP_PASS_SECRET ?? '').trim()
  if (lifetimeSecret) {
    products.push({
      kind: 'lifetime',
      link: (process.env.PAYHIP_LIFETIME_LINK ?? 'vabXo').trim(),
      secret: lifetimeSecret,
    })
  }
  if (passSecret) {
    products.push({
      kind: 'pass30',
      link: (process.env.PAYHIP_PASS_LINK ?? '7bvHk').trim(),
      secret: passSecret,
      durationMs: PASS_DURATION_MS,
    })
  }
  return products
}

function normalizeKey(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.trim().replace(/\s+/g, '').toUpperCase().slice(0, 200)
}

function readLicense(data: unknown): Record<string, unknown> | undefined {
  if (!data) return undefined
  if (Array.isArray(data)) return data[0] as Record<string, unknown> | undefined
  if (typeof data === 'object') return data as Record<string, unknown>
  return undefined
}

function setCors(res: any): void {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  res.setHeader('Cache-Control', 'no-store')
}

export default async function handler(req: any, res: any): Promise<void> {
  setCors(res)
  if (req.method === 'OPTIONS') {
    res.status(204).end()
    return
  }
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.status(405).json({ ok: false, error: 'Method not allowed.' })
    return
  }

  let rawKey: unknown = req.query?.license_key
  if (!rawKey && req.method === 'POST') {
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
    rawKey = body?.licenseKey ?? body?.license_key
  }

  const key = normalizeKey(rawKey)
  if (!key) {
    res.status(400).json({ ok: false, error: 'Enter the license key from your receipt.' })
    return
  }

  const products = getProducts()
  if (!products.length) {
    res.status(500).json({
      ok: false,
      error: 'License verification server is not configured yet.',
    })
    return
  }

  const now = Date.now()
  let firstTransientError: string | undefined
  let allExplicitlyMissing = true

  for (const product of products) {
    const url =
      'https://payhip.com/api/v2/license/verify?license_key=' +
      encodeURIComponent(key)
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: { 'product-secret-key': product.secret },
      })
      if (response.status === 401 || response.status === 403) {
        allExplicitlyMissing = false
        firstTransientError ??=
          'The license check is not set up correctly. Contact support.'
        continue
      }
      const text = (await response.text()).trim()
      let parsed: { data?: unknown } | undefined
      if (text) {
        try {
          parsed = JSON.parse(text) as { data?: unknown }
        } catch {
          parsed = undefined
        }
      }
      const license = readLicense(parsed?.data)
      if (!license?.license_key) {
        if (response.ok || response.status === 400 || response.status === 404) {
          const explicit =
            response.status === 400 ||
            response.status === 404 ||
            parsed !== undefined
          if (!explicit) allExplicitlyMissing = false
          continue
        }
        allExplicitlyMissing = false
        firstTransientError ??= `The license check failed (HTTP ${response.status}). Try again.`
        continue
      }
      if (license.enabled === false) {
        res.status(200).json({
          ok: false,
          revoked: true,
          error: 'That purchase was refunded, so the plan is free again.',
        })
        return
      }
      if (
        product.link &&
        typeof license.product_link === 'string' &&
        license.product_link.toLowerCase() !== product.link.toLowerCase()
      ) {
        res.status(200).json({
          ok: false,
          revoked: true,
          error: 'That license key is not valid for this product.',
        })
        return
      }
      let expiresAt: number | undefined
      if (product.durationMs) {
        const parsedDate =
          typeof license.date === 'string' ? Date.parse(license.date) : Number.NaN
        const purchasedAt = Number.isFinite(parsedDate) ? parsedDate : now
        expiresAt = purchasedAt + product.durationMs
        if (expiresAt <= now) {
          res.status(200).json({
            ok: false,
            revoked: true,
            error:
              'Your 30-Day Pass has expired. Renew it or upgrade to the Lifetime License.',
          })
          return
        }
      }
      res.status(200).json({
        ok: true,
        key,
        planKind: product.kind,
        ...(typeof expiresAt === 'number' ? { expiresAt } : {}),
      })
      return
    } catch {
      allExplicitlyMissing = false
      firstTransientError ??=
        'The license could not be checked right now. Try again shortly.'
    }
  }

  if (firstTransientError) {
    res.status(502).json({ ok: false, error: firstTransientError })
    return
  }
  res.status(200).json({
    ok: false,
    revoked: allExplicitlyMissing,
    error: 'That license key was not found. Check the key in your receipt.',
  })
}
