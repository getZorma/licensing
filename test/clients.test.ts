import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { promisify } from 'node:util'
import { checkLicense as nodeCheck, type LicenseOptions } from '../clients/node/zorma-license.ts'
import { checkLicense, parseRequest } from '../src/license.ts'
import { Store } from '../src/store.ts'

const run = promisify(execFile)
const DAY = 86400
type Result = { status: string; canAdd: boolean }
type Check = (o: LicenseOptions) => Promise<Result>

const viaNode: Check = async (o) => {
  const l = await nodeCheck(o)
  return { status: l.status, canAdd: l.canAdd('max_customers', 2) }
}

// Runs the PHP client in one container, with the same uid so it can share the cache directory.
let container: string | undefined
const viaPhp: Check = async (o) => {
  container ??= (await run('docker', ['run', '-d', '--rm', '--init', '--network=host', `--user=${process.getuid!()}`,
    '-v', `${resolve('clients/php')}:/client:ro`, '-v', `${o.cacheDir}:${o.cacheDir}`,
    'php:8.1-cli', 'sleep', '300'])).stdout.trim()
  const code = `require '/client/ZormaLicense.php'; $o = json_decode(getenv('O'), true);
    $l = ZormaLicense::check(...$o); echo json_encode(['status' => $l->status, 'canAdd' => $l->canAdd('max_customers', 2)]);`
  const { stdout } = await run('docker', ['exec', '-e', `O=${JSON.stringify(o)}`, container,
    'php', '-d', 'error_reporting=-1', '-d', 'display_errors=stderr', '-r', code])
  return JSON.parse(stdout)
}
after(async () => { if (container) await run('docker', ['kill', container]) })

const docker = await run('docker', ['info']).then(() => true, () => false)

for (const [name, check, skip] of [['node', viaNode, false], ['php', viaPhp, !docker && 'needs Docker']] as const) {
  test(`${name} client`, { skip }, async (t) => {
    t.mock.method(console, 'error', () => {})
    const store = new Store(':memory:')
    const productId = store.createProduct('crm', 'CRM', [{ key: 'max_customers', label: 'Kunden' }])
    const input = { customer: 'ACME', type: 'scope' as const, limits: { max_customers: 3 }, expires_on: null, check_ip: true }
    const id = store.createLicense(productId, input)

    let mode: 'up' | 'down' | 'forged' = 'up'
    let issued = 0 // shifts the server clock
    let requests = 0
    const server = createServer(async (req, res) => {
      requests++
      if (mode === 'down') return res.writeHead(503).end('down')
      const body = parseRequest(JSON.parse(Buffer.concat(await req.toArray()).toString()))!
      const answer = checkLicense(store, body, '203.0.113.5', Math.floor(Date.now() / 1000) + issued)
      if (mode === 'forged') answer.signature = Buffer.alloc(64).toString('base64')
      res.end(JSON.stringify(answer))
    }).listen(0)
    const cacheDir = mkdtempSync(join(tmpdir(), 'zorma-'))
    t.after(() => { server.close(); rmSync(cacheDir, { recursive: true }) })

    const options = {
      server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, publicKey: store.publicKey,
      product: 'crm', key: store.license(id)!.key, domain: 'kunde.de', path: '/var/www/crm', cacheDir,
    }
    const cacheFile = () => join(cacheDir, readdirSync(cacheDir)[0]!)
    const edit = (change: object) =>
      writeFileSync(cacheFile(), JSON.stringify({ ...JSON.parse(readFileSync(cacheFile(), 'utf8')), ...change }))
    const due = () => edit({ attempted_at: 0 })
    const clear = () => rmSync(cacheFile())

    assert.deepEqual(await check(options), { status: 'active', canAdd: true })
    assert.deepEqual(await check(options), { status: 'active', canAdd: true })
    assert.equal(requests, 1, 'the second check uses the cache')

    store.updateLicense(id, { ...input, limits: { max_customers: 2 } })
    due()
    assert.deepEqual(await check(options), { status: 'active', canAdd: false }, 'limit reached')

    mode = 'down'
    due()
    assert.equal((await check(options)).status, 'active', 'grace period')
    const before = requests
    assert.equal((await check(options)).status, 'active')
    assert.equal(requests, before, 'an outage is not retried on every request')
    mode = 'forged'
    due()
    assert.equal((await check(options)).status, 'active', 'a forged answer counts as an outage')

    edit({ payload: Buffer.from('{"status":"active"}').toString('base64') })
    due()
    assert.equal((await check(options)).status, 'unreachable', 'a changed cache is worthless')

    for (const [shift, expected] of [[-3 * DAY + 60, 'active'], [-3 * DAY - 60, 'unreachable']] as const) {
      clear()
      mode = 'up'
      issued = shift
      await check(options)
      mode = 'down'
      assert.equal((await check(options)).status, expected, `answer is ${-shift} s old`)
    }

    // Cached while valid, expired since: blocked at once, without the grace period.
    clear()
    mode = 'up'
    const yesterday = new Date(Date.now() - DAY * 1000).toISOString().slice(0, 10)
    store.updateLicense(id, { ...input, expires_on: yesterday })
    issued = -DAY
    await check(options)
    mode = 'down'
    assert.deepEqual(await check(options), { status: 'expired', canAdd: false })

    mode = 'up'
    issued = 0
    store.updateLicense(id, input)
    store.setSuspended(id, true)
    due()
    assert.equal((await check(options)).status, 'suspended')
    mode = 'down'
    due()
    assert.equal((await check(options)).status, 'suspended', 'an outage does not lift a block')
  })
}
