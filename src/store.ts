import { generateKeyPairSync, createPrivateKey, createPublicKey, randomBytes, type KeyObject } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export type LimitDef = { key: string; label: string }
export type LicenseType = 'instance' | 'scope'
export type Product = { id: number; slug: string; name: string; type: LicenseType; limits: LimitDef[] }
export type Reject = { at: number; ip: string; domain: string; path: string; reasons: string[] }
export type LicenseInput = {
  customer: string
  limits: Record<string, number>
  expires_on: string | null
  check_ip: boolean
}
export type License = LicenseInput & {
  id: number
  key: string
  product: Product
  suspended: boolean
  ip: string | null
  domain: string | null
  path: string | null
  bound_at: number | null
  last_ok_at: number | null
  last_reject: Reject | null
}

const SELECT = `SELECT l.*, p.slug, p.name, p.type, p.limits AS product_limits
  FROM licenses l JOIN products p ON p.id = l.product_id`

const toProduct = (r: any): Product => ({ id: r.id, slug: r.slug, name: r.name, type: r.type, limits: JSON.parse(r.limits) })
const toLicense = (r: any): License => ({
  ...r,
  limits: JSON.parse(r.limits),
  check_ip: !!r.check_ip,
  suspended: !!r.suspended,
  last_reject: r.last_reject && JSON.parse(r.last_reject),
  product: { id: r.product_id, slug: r.slug, name: r.name, type: r.type, limits: JSON.parse(r.product_limits) },
})

export class Store {
  db: DatabaseSync
  signingKey: KeyObject
  /** Raw 32-byte Ed25519 key, base64. The clients embed it. */
  publicKey: string
  sessionSecret: string

  constructor(file: string) {
    this.db = new DatabaseSync(file)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS products (
        id INTEGER PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('instance', 'scope')),
        limits TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS licenses (
        id INTEGER PRIMARY KEY,
        key TEXT NOT NULL UNIQUE,
        product_id INTEGER NOT NULL REFERENCES products(id),
        customer TEXT NOT NULL,
        limits TEXT NOT NULL,
        expires_on TEXT,
        check_ip INTEGER NOT NULL,
        suspended INTEGER NOT NULL DEFAULT 0,
        ip TEXT, domain TEXT, path TEXT, bound_at INTEGER,
        last_ok_at INTEGER,
        last_reject TEXT
      ) STRICT;
    `)
    // The type used to belong to the license. Products from that time become instance products.
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('products') WHERE name = 'type'").get()) {
      this.db.exec(`
        BEGIN;
        ALTER TABLE products ADD COLUMN type TEXT NOT NULL DEFAULT 'instance' CHECK (type IN ('instance', 'scope'));
        ALTER TABLE licenses DROP COLUMN type;
        COMMIT;
      `)
    }
    this.signingKey = createPrivateKey(this.setting('signing_key', () =>
      generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }) as string))
    const jwk = createPublicKey(this.signingKey).export({ format: 'jwk' })
    this.publicKey = Buffer.from(jwk.x!, 'base64url').toString('base64')
    this.sessionSecret = this.setting('session_secret', () => randomBytes(32).toString('hex'))
  }

  /** Reads a setting; creates it once on first start. */
  private setting(name: string, create: () => string): string {
    const row = this.db.prepare('SELECT value FROM settings WHERE name = ?').get(name)
    if (row) return row.value as string
    const value = create()
    this.db.prepare('INSERT INTO settings (name, value) VALUES (?, ?)').run(name, value)
    return value
  }

  products(): Product[] {
    return this.db.prepare('SELECT * FROM products ORDER BY name').all().map(toProduct)
  }

  product(id: number): Product | undefined {
    const row = this.db.prepare('SELECT * FROM products WHERE id = ?').get(id)
    return row && toProduct(row)
  }

  createProduct(slug: string, name: string, type: LicenseType, limits: LimitDef[]) {
    return Number(this.db.prepare('INSERT INTO products (slug, name, type, limits) VALUES (?, ?, ?, ?)')
      .run(slug, name, type, JSON.stringify(limits)).lastInsertRowid)
  }

  /** The slug is fixed: shipped software sends it. */
  updateProduct(id: number, name: string, type: LicenseType, limits: LimitDef[]) {
    this.db.prepare('UPDATE products SET name = ?, type = ?, limits = ? WHERE id = ?')
      .run(name, type, JSON.stringify(limits), id)
  }

  licenses(): License[] {
    return this.db.prepare(`${SELECT} ORDER BY l.customer, l.id`).all().map(toLicense)
  }

  license(id: number): License | undefined {
    const row = this.db.prepare(`${SELECT} WHERE l.id = ?`).get(id)
    return row && toLicense(row)
  }

  licenseByKey(key: string): License | undefined {
    const row = this.db.prepare(`${SELECT} WHERE l.key = ?`).get(key)
    return row && toLicense(row)
  }

  createLicense(productId: number, l: LicenseInput) {
    const key = randomBytes(16).toString('hex').toUpperCase().match(/.{4}/g)!.join('-')
    return Number(this.db.prepare(`INSERT INTO licenses (key, product_id, customer, limits, expires_on, check_ip)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(key, productId, l.customer, JSON.stringify(l.limits), l.expires_on, Number(l.check_ip)).lastInsertRowid)
  }

  updateLicense(id: number, l: LicenseInput) {
    this.db.prepare('UPDATE licenses SET customer = ?, limits = ?, expires_on = ?, check_ip = ? WHERE id = ?')
      .run(l.customer, JSON.stringify(l.limits), l.expires_on, Number(l.check_ip), id)
  }

  setSuspended(id: number, suspended: boolean) {
    this.db.prepare('UPDATE licenses SET suspended = ? WHERE id = ?').run(Number(suspended), id)
  }

  release(id: number) {
    this.db.prepare(`UPDATE licenses SET ip = NULL, domain = NULL, path = NULL, bound_at = NULL, last_reject = NULL
      WHERE id = ?`).run(id)
  }

  /** Stores the binding on first use and the latest IP while the IP check is off. */
  accept(id: number, ip: string, domain: string, path: string, now: number) {
    this.db.prepare(`UPDATE licenses SET ip = ?, domain = ?, path = ?, bound_at = coalesce(bound_at, ?), last_ok_at = ?
      WHERE id = ?`).run(ip, domain, path, now, now, id)
  }

  reject(id: number, reject: Reject) {
    this.db.prepare('UPDATE licenses SET last_reject = ? WHERE id = ?').run(JSON.stringify(reject), id)
  }
}
