import { createHash, randomBytes } from 'node:crypto'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { sign, verify, verifyWithJwks } from 'hono/jwt'
import { loginPage } from './views.ts'

export type AuthConfig = {
  baseUrl: string
  tenantId: string
  clientId: string
  clientSecret: string
  /** Object ID of the Entra security group whose members are admins. */
  securityGroup: string
  /** Only tests set this. */
  authority?: string
}
export type Env = { Variables: { user: string } }

const SESSION_SECONDS = 8 * 3600
const random = () => randomBytes(32).toString('base64url')

/** Microsoft 365 login (OpenID Connect, authorization code flow with PKCE). */
export function auth(config: AuthConfig, secret: string) {
  const authority = config.authority ?? 'https://login.microsoftonline.com'
  const tenant = `${authority}/${config.tenantId}`
  const redirectUri = `${config.baseUrl}/auth/callback`

  // The audience keeps a login cookie from being used as a session and vice versa.
  const setToken = async (c: Context, name: 'session' | 'login', seconds: number, claims: Record<string, string>) =>
    setCookie(c, name, await sign({ ...claims, aud: name, exp: Math.floor(Date.now() / 1000) + seconds }, secret, 'HS256'), {
      httpOnly: true, secure: config.baseUrl.startsWith('https:'), sameSite: 'Lax', path: '/', maxAge: seconds,
    })
  const getToken = async (c: Context, name: 'session' | 'login') => {
    try {
      return await verify(getCookie(c, name) ?? '', secret, { alg: 'HS256', aud: name })
    } catch {
      return null
    }
  }

  const requireAdmin: MiddlewareHandler<Env> = async (c, next) => {
    const session = await getToken(c, 'session')
    if (!session) return c.html(loginPage(), 401)
    c.set('user', String(session.user))
    await next()
  }

  const routes = new Hono<Env>()

  routes.get('/login', async (c) => {
    const [state, nonce, verifier] = [random(), random(), random()]
    await setToken(c, 'login', 600, { state, nonce, verifier })
    return c.redirect(`${tenant}/oauth2/v2.0/authorize?${new URLSearchParams({
      client_id: config.clientId,
      response_type: 'code',
      response_mode: 'query',
      redirect_uri: redirectUri,
      scope: 'openid profile',
      state,
      nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    })}`)
  })

  routes.get('/callback', async (c) => {
    const login = await getToken(c, 'login')
    deleteCookie(c, 'login')
    const code = c.req.query('code')
    if (!login || !code || c.req.query('state') !== login.state) {
      if (c.req.query('error')) console.error('M365 login:', c.req.query('error'), c.req.query('error_description'))
      return c.html(loginPage('Die Anmeldung ist fehlgeschlagen oder abgelaufen. Bitte versuch es noch einmal.'), 400)
    }
    let claims
    try {
      const res = await fetch(`${tenant}/oauth2/v2.0/token`, {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: config.clientId,
          client_secret: config.clientSecret,
          code,
          redirect_uri: redirectUri,
          code_verifier: String(login.verifier),
        }),
        signal: AbortSignal.timeout(10_000),
      })
      const token = await res.json() as { id_token?: string; error_description?: string }
      if (!token.id_token) throw new Error(token.error_description ?? `token endpoint: HTTP ${res.status}`)
      claims = await verifyWithJwks(token.id_token, {
        jwks_uri: `${tenant}/discovery/v2.0/keys`,
        allowedAlgorithms: ['RS256'],
        verification: { iss: `${tenant}/v2.0`, aud: config.clientId },
      }, { signal: AbortSignal.timeout(10_000) })
      if (claims.nonce !== login.nonce) throw new Error('nonce mismatch')
    } catch (e) {
      console.error('M365 login:', e instanceof Error ? e.message : e)
      return c.html(loginPage('Microsoft hat die Anmeldung nicht bestätigt. Details stehen im Server-Log.'), 502)
    }
    if (!Array.isArray(claims.groups) || !claims.groups.includes(config.securityGroup.toLowerCase())) {
      // Microsoft leaves the list out if it is not configured, or replaces it with a link above 200 groups.
      if (!claims.groups) console.error('M365 login: no group list in the ID token, see "Microsoft 365 einrichten" in README.md')
      return c.html(loginPage('Dein Konto ist nicht in der Sicherheitsgruppe, die Zugriff auf den Lizenzserver hat.'), 403)
    }
    await setToken(c, 'session', SESSION_SECONDS, { user: String(claims.preferred_username ?? claims.sub) })
    return c.redirect('/')
  })

  routes.post('/logout', (c) => {
    deleteCookie(c, 'session')
    return c.redirect('/')
  })

  return { routes, requireAdmin }
}
