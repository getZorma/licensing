/**
 * Zorma license client for Node.js and Next.js (Node runtime only, not Edge, not the browser).
 * Copyright (c) 2027 IT-Solutions Robin Wolff (Zorma), SPDX-License-Identifier: MIT (https://opensource.org/license/mit)
 * Copy this file into your project. Usage: see README.md of zorma-licensing.
 */
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const GRACE = 3 * 86400
const REFRESH = 3600
const RETRY = 60

export type LicenseStatus = 'active' | 'expired' | 'suspended' | 'mismatch' | 'invalid' | 'unreachable'
export type LicenseOptions = {
  server: string
  /** From the "Produkte" page. Hard-code it, never read it from a config file. */
  publicKey: string
  product: string
  key: string
  domain: string
  path: string
  /** Writable, persistent, not reachable from the web. */
  cacheDir: string
}
type Payload = {
  nonce: string; key: string; product: string; domain: string; path: string
  issued_at: number; status: LicenseStatus; reasons: string[]
  type?: 'instance' | 'scope'; expires_at?: number | null; limits?: Record<string, number | null>
}
type Signed = { payload: string; signature: string }

export class License {
  readonly status: LicenseStatus
  /** For "mismatch": which of ip, domain, path differ. */
  readonly reasons: string[]
  readonly expiresAt: Date | null
  private readonly payload: Payload | null

  constructor(payload: Payload | null, now: number) {
    this.payload = payload
    this.reasons = payload?.reasons ?? []
    this.expiresAt = payload?.expires_at ? new Date(payload.expires_at * 1000) : null
    this.status = !payload ? 'unreachable'
      : payload.status !== 'active' ? payload.status
      : payload.expires_at && now >= payload.expires_at ? 'expired'
      : Math.abs(now - payload.issued_at) > GRACE ? 'unreachable'
      : 'active'
  }

  /** False: the product must not be used at all. */
  get active() {
    return this.status === 'active'
  }

  /** The limit, or null for unlimited. Throws if the product has no such limit. */
  limit(name: string): number | null {
    if (this.payload?.type === 'instance') return null
    const value = this.payload?.limits?.[name]
    if (value === undefined) throw new Error(`Unknown license limit "${name}"`)
    return value
  }

  /** May one more be created, given how many exist now? */
  canAdd(name: string, current: number): boolean {
    if (!this.active) return false
    const limit = this.limit(name)
    return limit === null || current < limit
  }
}

export async function checkLicense(options: LicenseOptions): Promise<License> {
  const { server, key, product, domain, path, cacheDir } = options
  const id = createHash('sha256').update(JSON.stringify([key, product, domain, path])).digest('hex')
  const file = join(cacheDir, `license-${id}.json`)
  const now = Math.floor(Date.now() / 1000)

  const cache = await readFile(file, 'utf8').then(JSON.parse).catch(() => null)
  const cached = cache && open(cache, options)
  const license = new License(cached, now)
  const age = now - (cache?.attempted_at ?? 0)
  if (age >= 0 && age < (license.active && cache.ok ? REFRESH : RETRY)) return license

  const save = async (signed: Signed | null, ok: boolean) => {
    const temp = `${file}.${randomBytes(6).toString('hex')}`
    await mkdir(cacheDir, { recursive: true })
    await writeFile(temp, JSON.stringify({ payload: signed?.payload, signature: signed?.signature, attempted_at: now, ok }), { mode: 0o600 })
    await rename(temp, file)
  }

  // Mark the attempt first, so parallel requests keep using the cache instead of waiting too.
  if (cached) await save(cache, false)
  try {
    const nonce = randomBytes(16).toString('hex')
    const res = await fetch(`${server}/api/v1/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key, product, domain, path, nonce }),
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    })
    const signed = await res.json() as Signed
    const payload = open(signed, options)
    if (payload?.nonce !== nonce) throw new Error('invalid answer')
    await save(signed, true)
    return new License(payload, now)
  } catch (e) {
    console.error('License check failed:', e instanceof Error ? e.message : e)
    if (!cached) await save(null, false)
    return license
  }
}

/** Returns the payload if the signature is valid and it belongs to this installation. */
function open(signed: Signed, o: LicenseOptions): Payload | null {
  if (typeof signed?.payload !== 'string' || typeof signed.signature !== 'string') return null
  const x = Buffer.from(o.publicKey, 'base64').toString('base64url')
  const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' })
  if (!verify(null, Buffer.from(signed.payload), publicKey, Buffer.from(signed.signature, 'base64'))) return null
  const p = JSON.parse(Buffer.from(signed.payload, 'base64').toString()) as Payload
  return p.key === o.key && p.product === o.product && p.domain === o.domain && p.path === o.path ? p : null
}
