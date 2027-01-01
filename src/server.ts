import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { createApp } from './app.ts'
import { Store } from './store.ts'

const env = (name: string) => {
  const value = process.env[name]
  if (!value) {
    console.error(`Bitte ${name} setzen, siehe README.md.`)
    process.exit(1)
  }
  return value
}

const config = {
  baseUrl: new URL(env('BASE_URL')).origin,
  tenantId: env('M365_TENANT_ID'),
  clientId: env('M365_CLIENT_ID'),
  clientSecret: env('M365_CLIENT_SECRET'),
  securityGroup: env('M365_SECURITY_GROUP'),
  trustProxy: process.env.TRUST_PROXY === 'true',
}
const dataDir = process.env.DATA_DIR ?? 'data'
mkdirSync(dataDir, { recursive: true, mode: 0o700 })

const server = serve(
  { fetch: createApp(new Store(join(dataDir, 'licensing.db')), config).fetch, port: Number(process.env.PORT ?? 8080) },
  ({ port }) => console.log(`Lizenzserver läuft auf Port ${port}`),
)
// As PID 1 in a container, Node ignores SIGTERM unless it is handled.
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => server.close(() => process.exit(0)))
