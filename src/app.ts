import { join } from 'node:path'
import { getConnInfo } from '@hono/node-server/conninfo'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { csrf } from 'hono/csrf'
import { HTTPException } from 'hono/http-exception'
import { secureHeaders } from 'hono/secure-headers'
import { auth, type AuthConfig, type Env } from './auth.ts'
import { checkLicense, parseRequest } from './license.ts'
import type { LicenseInput, LicenseType, LimitDef, Product, Store } from './store.ts'
import * as views from './views.ts'

export type Config = AuthConfig & { trustProxy: boolean }

const bad = (message: string) => new HTTPException(400, { message })
const nowSeconds = () => Math.floor(Date.now() / 1000)

export function createApp(store: Store, config: Config) {
  const app = new Hono<Env>()
  const { routes, requireAdmin } = auth(config, store.sessionSecret)

  // Behind a proxy the last X-Forwarded-For entry is the one our own proxy added; earlier ones can be forged.
  const clientIp = (c: Context) => {
    const forwarded = config.trustProxy && c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim()
    return (forwarded || getConnInfo(c).remote.address || '').replace(/^::ffff:/, '')
  }

  app.use(secureHeaders({
    // "no-referrer" would make browsers send "Origin: null" with forms, which the CSRF check rejects.
    referrerPolicy: 'same-origin',
    strictTransportSecurity: false, // belongs to the proxy that terminates TLS
    contentSecurityPolicy: {
      defaultSrc: ["'none'"], styleSrc: ["'self'"], fontSrc: ["'self'"], imgSrc: ["'self'"],
      formAction: ["'self'"], frameAncestors: ["'none'"], baseUri: ["'none'"],
    },
  }))
  app.use(bodyLimit({ maxSize: 64 * 1024 }))

  app.get('/healthz', (c) => c.text('ok'))
  app.get('/assets/*', serveStatic({
    root: join(import.meta.dirname, '..'),
    onFound: (path, c) => c.header('cache-control', path.endsWith('.woff2') ? 'max-age=31536000, immutable' : 'no-cache'),
  }))

  app.post('/api/v1/check', async (c) => {
    const req = parseRequest(await c.req.json().catch(() => null))
    if (!req) return c.json({ error: 'key, product, domain, path and nonce are required' }, 400)
    return c.json(checkLicense(store, req, clientIp(c), nowSeconds()))
  })

  app.use(csrf({ origin: config.baseUrl }))
  app.route('/auth', routes)

  app.use(requireAdmin)
  app.use(async (c, next) => {
    await next()
    if (c.req.method === 'POST') console.log(`${new Date().toISOString()} ${c.var.user} ${c.req.path} ${c.res.status}`)
  })

  const product = (id: string | undefined) => {
    const found = store.product(Number(id))
    if (!found) throw new HTTPException(404, { message: 'Dieses Produkt gibt es nicht.' })
    return found
  }
  const license = (c: Context) => {
    const found = store.license(Number(c.req.param('id')))
    if (!found) throw new HTTPException(404, { message: 'Diese Lizenz gibt es nicht.' })
    return found
  }

  app.get('/', (c) => c.html(views.licenseList(c.var.user, store.licenses(), store.products(), nowSeconds())))

  app.get('/licenses/new', (c) => c.html(views.licenseNew(c.var.user, product(c.req.query('product')))))
  app.post('/licenses', async (c) => {
    const form = await c.req.formData()
    const p = product(text(form, 'product'))
    return c.redirect(`/licenses/${store.createLicense(p.id, parseLicense(form, p))}`)
  })
  app.get('/licenses/:id', (c) => c.html(views.licenseEdit(c.var.user, license(c), clientIp(c), nowSeconds())))
  app.post('/licenses/:id', async (c) => {
    const l = license(c)
    store.updateLicense(l.id, parseLicense(await c.req.formData(), l.product, l.limits))
    return c.redirect(`/licenses/${l.id}`)
  })
  app.post('/licenses/:id/suspend', (c) => {
    const l = license(c)
    store.setSuspended(l.id, true)
    return c.redirect(`/licenses/${l.id}`)
  })
  app.post('/licenses/:id/resume', (c) => {
    const l = license(c)
    store.setSuspended(l.id, false)
    return c.redirect(`/licenses/${l.id}`)
  })
  app.post('/licenses/:id/release', (c) => {
    const l = license(c)
    store.release(l.id)
    return c.redirect(`/licenses/${l.id}`)
  })

  app.get('/products', (c) => c.html(views.productList(c.var.user, store.products(), store.publicKey)))
  app.get('/products/new', (c) => c.html(views.productForm(c.var.user)))
  app.post('/products', async (c) => {
    const form = await c.req.formData()
    const slug = text(form, 'slug')
    if (!/^[a-z0-9-]{1,50}$/.test(slug)) throw bad('Die Kennung darf nur a–z, 0–9 und Bindestriche enthalten.')
    if (store.products().some((p) => p.slug === slug)) throw bad(`Die Kennung »${slug}« ist schon vergeben.`)
    store.createProduct(slug, required(form, 'name', 'Name'), parseType(form), parseLimitDefs(text(form, 'limits')))
    return c.redirect('/products')
  })
  app.get('/products/:id', (c) => c.html(views.productForm(c.var.user, product(c.req.param('id')))))
  app.post('/products/:id', async (c) => {
    const p = product(c.req.param('id'))
    const form = await c.req.formData()
    store.updateProduct(p.id, required(form, 'name', 'Name'), parseType(form), parseLimitDefs(text(form, 'limits')))
    return c.redirect('/products')
  })

  app.notFound((c) => c.html(views.errorPage('Diese Seite gibt es nicht.'), 404))
  app.onError((e, c) => {
    if (e instanceof HTTPException) return e.res ?? c.html(views.errorPage(e.message), e.status)
    console.error(e)
    return c.html(views.errorPage('Interner Fehler. Details stehen im Server-Log.'), 500)
  })
  return app
}

const text = (form: FormData, name: string) => {
  const value = form.get(name)
  return typeof value === 'string' ? value.trim() : ''
}

function required(form: FormData, name: string, label: string) {
  const value = text(form, name)
  if (!value || value.length > 200) throw bad(`${label} fehlt oder ist zu lang.`)
  return value
}

function parseType(form: FormData): LicenseType {
  const type = text(form, 'type')
  if (type !== 'instance' && type !== 'scope') throw bad('Bitte eine Lizenzart wählen.')
  return type
}

function parseLicense(form: FormData, product: Product, oldLimits: Record<string, number> = {}): LicenseInput {
  const expires = text(form, 'expires_on')
  if (expires && (!/^\d{4}-\d{2}-\d{2}$/.test(expires) || Number.isNaN(Date.parse(expires)))) throw bad('Das Ablaufdatum ist ungültig.')
  // Instance products have no limit fields; keep stored values in case the product switches to scope.
  const limits: Record<string, number> = product.type === 'scope' ? {} : oldLimits
  for (const { key, label } of product.type === 'scope' ? product.limits : []) {
    const value = text(form, `limit_${key}`)
    if (!value) continue
    if (!/^\d{1,12}$/.test(value)) throw bad(`»${label}« muss eine ganze Zahl ab 0 sein.`)
    limits[key] = Number(value)
  }
  return {
    customer: required(form, 'customer', 'Kunde'), limits, expires_on: expires || null, check_ip: form.has('check_ip'),
  }
}

/** One limit per line: "max_customers = Maximale Kunden". */
function parseLimitDefs(input: string): LimitDef[] {
  const defs = input.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const match = /^([a-z][a-z0-9_]{0,49})\s*=\s*(.{1,200})$/.exec(line)
    if (!match) throw bad(`Die Zeile »${line}« hat nicht die Form »max_customers = Maximale Kunden«.`)
    return { key: match[1]!, label: match[2]! }
  })
  if (new Set(defs.map((d) => d.key)).size !== defs.length) throw bad('Ein Grenzwert ist doppelt angegeben.')
  return defs
}
