import { sign } from 'node:crypto'
import type { License, Store } from './store.ts'

export type Status = 'active' | 'expired' | 'suspended' | 'mismatch' | 'invalid'
export type CheckRequest = { key: string; product: string; domain: string; path: string; nonce: string }

const FIELDS = ['key', 'product', 'domain', 'path', 'nonce'] as const

export function parseRequest(body: any): CheckRequest | null {
  const ok = FIELDS.every((f) => typeof body?.[f] === 'string' && body[f].length > 0 && body[f].length <= 1000)
  return ok && normalizeDomain(body.domain) ? body : null
}

/** Lower case, punycode, no port, no "www.". Null if it is not a host name. */
export function normalizeDomain(domain: string): string | null {
  const url = URL.parse(`http://${domain}`)
  return url && (url.hostname.replace(/\.$/, '').replace(/^www\./, '') || null)
}

const normalizePath = (path: string) => path.replace(/(?<=.)[/\\]+$/, '')

/** A license is valid through the end (UTC) of its last day. */
export const expiresAt = (l: Pick<License, 'expires_on'>) =>
  l.expires_on ? Date.parse(`${l.expires_on}T00:00:00Z`) / 1000 + 86400 : null

/** Checks a license; the first successful check binds it to the instance. */
export function checkLicense(store: Store, req: CheckRequest, ip: string, now: number) {
  const license = store.licenseByKey(req.key.trim().toUpperCase())
  const { status, reasons } = evaluate(store, license, req, ip, now)
  const payload = {
    nonce: req.nonce,
    key: req.key,
    product: req.product,
    domain: req.domain,
    path: req.path,
    issued_at: now,
    status,
    reasons,
    ...(status === 'active' && {
      type: license!.product.type,
      expires_at: expiresAt(license!),
      // null = unlimited
      limits: license!.product.type === 'scope'
        ? Object.fromEntries(license!.product.limits.map(({ key }) => [key, license!.limits[key] ?? null]))
        : {},
    }),
  }
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64')
  return { payload: encoded, signature: sign(null, Buffer.from(encoded), store.signingKey).toString('base64') }
}

function evaluate(store: Store, license: License | undefined, req: CheckRequest, ip: string, now: number):
  { status: Status; reasons: string[] } {
  if (!license || license.product.slug !== req.product) return { status: 'invalid', reasons: [] }
  if (license.suspended) return { status: 'suspended', reasons: [] }
  const end = expiresAt(license)
  if (end !== null && now >= end) return { status: 'expired', reasons: [] }

  const domain = normalizeDomain(req.domain)!
  const path = normalizePath(req.path)
  if (license.bound_at !== null) {
    const reasons = [
      license.check_ip && license.ip !== ip && 'ip',
      license.domain !== domain && 'domain',
      license.path !== path && 'path',
    ].filter((r) => r !== false)
    if (reasons.length) {
      store.reject(license.id, { at: now, ip, domain, path, reasons })
      return { status: 'mismatch', reasons }
    }
  }
  store.accept(license.id, ip, domain, path, now)
  return { status: 'active', reasons: [] }
}
