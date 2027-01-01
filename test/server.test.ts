import assert from 'node:assert/strict'
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import { sign } from 'hono/jwt'
import { createApp } from '../src/app.ts'
import { checkLicense, normalizeDomain, parseRequest } from '../src/license.ts'
import { Store, type LicenseInput } from '../src/store.ts'

const NOW = Date.parse('2027-01-15T12:00:00Z') / 1000
const IP = '203.0.113.5'
const req = (key: string, extra = {}) =>
  ({ key, product: 'crm', domain: 'kunde.de', path: '/var/www/crm', nonce: 'n1', ...extra })

function setup(input: Partial<LicenseInput> = {}) {
  const store = new Store(':memory:')
  const productId = store.createProduct('crm', 'CRM', [
    { key: 'max_customers', label: 'Kunden' }, { key: 'max_staff', label: 'Mitarbeiter' },
  ])
  const id = store.createLicense(productId, {
    customer: 'ACME', type: 'instance', limits: {}, expires_on: null, check_ip: true, ...input,
  })
  const key = store.license(id)!.key
  const check = (extra = {}, ip = IP, now = NOW) =>
    JSON.parse(Buffer.from(checkLicense(store, req(key, extra), ip, now).payload, 'base64').toString())
  return { store, id, key, check }
}

test('the first check binds, later checks must match', () => {
  const { store, id, check } = setup()
  assert.equal(check().status, 'active')
  assert.equal(check({ domain: 'WWW.Kunde.de:443', path: '/var/www/crm/' }).status, 'active')
  assert.deepEqual(check({ domain: 'other.de', path: '/x' }, '198.51.100.1').reasons, ['ip', 'domain', 'path'])
  assert.deepEqual(store.license(id)!.last_reject!.reasons, ['ip', 'domain', 'path'])
  assert.equal(check().status, 'active', 'a rejected copy must not disturb the original')
  store.release(id)
  assert.equal(check({ domain: 'other.de' }).status, 'active')
  assert.equal(check().status, 'mismatch')
})

test('without the IP check only domain and path count', () => {
  const { store, id, check } = setup({ check_ip: false })
  check()
  assert.equal(check({}, '198.51.100.1').status, 'active')
  assert.equal(store.license(id)!.ip, '198.51.100.1')
  assert.deepEqual(check({ domain: 'other.de' }, '198.51.100.1').reasons, ['domain'])
})

test('expired, suspended and unknown licenses', () => {
  const { store, id, check } = setup({ expires_on: '2027-01-15' })
  store.setSuspended(id, true)
  assert.equal(check().status, 'suspended')
  assert.equal(store.license(id)!.bound_at, null, 'only an active license is bound')
  store.setSuspended(id, false)
  const end = Date.parse('2027-01-16T00:00:00Z') / 1000
  assert.equal(check({}, IP, end - 1).status, 'active')
  assert.equal(check({}, IP, end).status, 'expired')
  assert.equal(check({ product: 'shop' }).status, 'invalid')
  assert.equal(check({ key: 'nope' }).status, 'invalid')
})

test('only scope licenses carry limits, empty means unlimited', () => {
  assert.deepEqual(setup({ type: 'scope', limits: { max_customers: 0 } }).check().limits, { max_customers: 0, max_staff: null })
  assert.deepEqual(setup({ limits: { max_customers: 5 } }).check().limits, {})
})

test('answers are signed with the published key', () => {
  const { store, key } = setup()
  const { payload, signature } = checkLicense(store, req(key), IP, NOW)
  const x = Buffer.from(store.publicKey, 'base64').toString('base64url')
  const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' })
  assert.ok(verify(null, Buffer.from(payload), publicKey, Buffer.from(signature, 'base64')))
})

test('request validation', () => {
  assert.equal(parseRequest(null), null)
  assert.equal(parseRequest(req('')), null)
  assert.equal(parseRequest(req('k', { path: 5 })), null)
  assert.equal(parseRequest(req('k', { domain: 'a b' })), null)
  assert.equal(normalizeDomain('Müller.de.'), 'xn--mller-kva.de')
})

/** A stand-in for Microsoft: same endpoints, own key. `claims` is what it puts into the ID token. */
async function webSetup(t: TestContext) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const claims: Record<string, unknown> = {}
  const idp = createServer(async (request, res) => {
    res.setHeader('content-type', 'application/json')
    if (request.url!.endsWith('/keys')) return res.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }] }))
    const jwk = { ...privateKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }
    res.end(JSON.stringify({ id_token: await sign(claims as any, jwk as any, 'RS256') }))
  }).listen(0)
  t.after(() => { idp.close() })
  const authority = `http://localhost:${(idp.address() as AddressInfo).port}`
  const store = new Store(':memory:')
  const app = createApp(store, {
    baseUrl: 'http://lic.test', tenantId: 'tenant', clientId: 'client', clientSecret: 's', securityGroup: 'ABC-group', authority, trustProxy: true,
  })
  const login = async (extra: Record<string, unknown> = {}) => {
    const start = await app.request('/auth/login')
    const params = new URL(start.headers.get('location')!).searchParams
    Object.assign(claims, {
      iss: `${authority}/tenant/v2.0`, aud: 'client', exp: Date.now() / 1000 + 60, nonce: params.get('nonce'),
      groups: ['other', 'abc-group'], preferred_username: 'admin@zorma.test', ...extra,
    })
    const loginCookie = start.headers.get('set-cookie')!.split(';')[0]!
    const res = await app.request(`/auth/callback?code=c&state=${params.get('state')}`, { headers: { cookie: loginCookie } })
    const session = res.headers.getSetCookie().find((c) => c.startsWith('session='))?.split(';')[0]
    return { res, session, loginCookie }
  }
  return { app, store, login }
}

test('login: only members of the security group get a session', async (t) => {
  const { app, login } = await webSetup(t)
  t.mock.method(console, 'error', () => {})
  assert.equal((await app.request('/')).status, 401)
  assert.equal((await login({ groups: undefined })).res.status, 403)
  assert.equal((await login({ groups: ['other'] })).res.status, 403)
  assert.equal((await login({ nonce: 'other' })).res.status, 502)
  assert.equal((await login({ aud: 'other' })).res.status, 502)
  assert.equal((await login({ iss: 'https://evil' })).res.status, 502)
  const { res, session, loginCookie } = await login()
  assert.equal(res.status, 302)
  assert.equal((await app.request('/', { headers: { cookie: session! } })).status, 200)
  const swapped = loginCookie.replace('login=', 'session=')
  assert.equal((await app.request('/', { headers: { cookie: swapped } })).status, 401)
  assert.equal((await app.request('/auth/callback?code=c&state=wrong', { headers: { cookie: loginCookie } })).status, 400)
})

test('admin: create a product and a license, then check it over HTTP', async (t) => {
  const { app, store, login } = await webSetup(t)
  t.mock.method(console, 'log', () => {})
  const cookie = (await login()).session!
  const post = (path: string, form: Record<string, string>, origin = 'http://lic.test') =>
    app.request(path, { method: 'POST', body: new URLSearchParams(form), headers: { cookie, origin } })

  const product = { slug: 'crm', name: 'CRM <b>', limits: 'max_customers = Kunden\n' }
  assert.equal((await post('/products', product, 'http://evil.test')).status, 403)
  assert.equal((await post('/products', product)).status, 302)
  assert.equal((await post('/products', product)).status, 400, 'duplicate slug')
  assert.equal((await post('/products', { ...product, slug: 'b', limits: 'Kunden' })).status, 400)

  const form = { product: '1', customer: 'ACME', type: 'scope', limit_max_customers: '50', expires_on: '', check_ip: 'on' }
  assert.equal((await post('/licenses', { ...form, limit_max_customers: '-1' })).status, 400)
  assert.equal((await post('/licenses', { ...form, expires_on: '2027-13-01' })).status, 400)
  const created = await post('/licenses', form)
  assert.equal(created.headers.get('location'), '/licenses/1')

  const check = (forwarded: string) => app.request('/api/v1/check', {
    method: 'POST', body: JSON.stringify(req(store.license(1)!.key)), headers: { 'x-forwarded-for': forwarded },
  })
  const payload = JSON.parse(Buffer.from((await (await check(`1.1.1.1, ${IP}`)).json()).payload, 'base64').toString())
  assert.deepEqual([payload.status, payload.limits], ['active', { max_customers: 50 }])
  assert.equal(store.license(1)!.ip, IP, 'a forged X-Forwarded-For entry is ignored')
  await check('9.9.9.9')

  const get = async (path: string) => (await app.request(path, { headers: { cookie, 'x-forwarded-for': IP } })).text()
  assert.match(await get('/'), /CRM &lt;b&gt;/)
  assert.match(await get('/licenses/1'), /abweichend: IP/)
  assert.match(await get('/licenses/new?product=1'), /Kunden/)
  assert.match(await get('/products/1'), /max_customers = Kunden/)

  await post('/licenses/1', { ...form, limit_max_customers: '', check_ip: '' , customer: 'Neu' })
  assert.deepEqual([store.license(1)!.customer, store.license(1)!.limits], ['Neu', {}])
  await post('/licenses/1/suspend', {})
  assert.equal(store.license(1)!.suspended, true)
  await post('/licenses/1/resume', {})
  await post('/licenses/1/release', {})
  assert.equal(store.license(1)!.bound_at, null)
  assert.equal((await app.request('/licenses/99', { headers: { cookie } })).status, 404)
  assert.equal((await app.request('/api/v1/check', { method: 'POST', body: '{' })).status, 400)
})
