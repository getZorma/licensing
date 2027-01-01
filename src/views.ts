import { html } from 'hono/html'
import { expiresAt } from './license.ts'
import type { License, Product } from './store.ts'

type Html = ReturnType<typeof html>

const time = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString('de-DE', { timeZone: 'Europe/Berlin', dateStyle: 'medium', timeStyle: 'short' })
const date = (iso: string) => iso.split('-').reverse().join('.')
const TYPES = { instance: 'Instanz', scope: 'Scope' }
const REASONS: Record<string, string> = { ip: 'IP', domain: 'Domain', path: 'Pfad' }

function layout(title: string, user: string | null, body: Html) {
  return html`<!doctype html>
<html lang="de">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · Zorma Licensing</title>
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  ${user && html`<header>
    <strong>Zorma Licensing</strong>
    <nav><a href="/">Lizenzen</a> <a href="/products">Produkte</a></nav>
    <form method="post" action="/auth/logout"><span>${user}</span> <button class="plain">Abmelden</button></form>
  </header>`}
  <main><h1>${title}</h1>${body}</main>
</body>
</html>`
}

export const loginPage = (error?: string) => layout('Anmelden', null, html`
  ${error && html`<p class="error" role="alert">${error}</p>`}
  <p><a class="button" href="/auth/login">Mit Microsoft 365 anmelden</a></p>`)

export const errorPage = (message: string) => layout('Das hat nicht geklappt', null, html`
  <p class="error" role="alert">${message}</p>
  <p>Mit »Zurück« im Browser kommst du wieder zu deinen Eingaben. <a href="/">Zur Übersicht</a></p>`)

function badge(l: License, now: number) {
  const end = expiresAt(l)
  const [kind, label] = l.suspended ? ['bad', 'Gesperrt']
    : end !== null && now >= end ? ['bad', 'Abgelaufen']
    : l.bound_at === null ? ['idle', 'Nicht aktiviert']
    : ['ok', 'Aktiv']
  return html`<span class="badge ${kind}">${label}</span>`
}

export const licenseList = (user: string, licenses: License[], products: Product[], now: number) => layout('Lizenzen', user, html`
  ${products.length === 0
    ? html`<p>Leg zuerst ein Produkt an, dann kannst du dafür Lizenzen ausstellen.</p>
      <p><a class="button" href="/products/new">Produkt anlegen</a></p>`
    : html`<form class="row" action="/licenses/new">
      <label>Produkt <select name="product">${products.map((p) => html`<option value="${p.id}">${p.name}</option>`)}</select></label>
      <button>Neue Lizenz</button>
    </form>`}
  ${licenses.length > 0 && html`<div class="scroll"><table>
    <thead><tr><th>Kunde</th><th>Produkt</th><th>Art</th><th>Status</th><th>Gültig bis</th><th>Domain</th><th>Letzte Prüfung</th></tr></thead>
    <tbody>${licenses.map((l) => html`<tr>
      <td><a href="/licenses/${l.id}">${l.customer}</a></td>
      <td>${l.product.name}</td>
      <td>${TYPES[l.product.type]}</td>
      <td>${badge(l, now)}${l.last_reject && html` <span class="badge bad">Abgewiesen</span>`}</td>
      <td>${l.expires_on ? date(l.expires_on) : 'unbefristet'}</td>
      <td>${l.domain ?? '–'}</td>
      <td>${l.last_ok_at ? time(l.last_ok_at) : '–'}</td>
    </tr>`)}</tbody>
  </table></div>`}`)

const licenseFields = (product: Product, l?: License) => html`
  <label>Kunde <input name="customer" required maxlength="200" value="${l?.customer ?? ''}"></label>
  ${product.type === 'scope' && html`<fieldset class="limits">
    <legend>Grenzwerte</legend>
    ${product.limits.length === 0
      ? html`<p>Für dieses Produkt sind keine Grenzwerte angelegt. <a href="/products/${product.id}">Produkt bearbeiten</a></p>`
      : html`<p class="hint">Leer bedeutet unbegrenzt.</p>
        ${product.limits.map(({ key, label }) => html`<label>${label}
          <input type="number" min="0" name="limit_${key}" value="${l?.limits[key] ?? ''}"></label>`)}`}
  </fieldset>`}
  <label>Gültig bis einschließlich <input type="date" name="expires_on" value="${l?.expires_on ?? ''}">
    <span class="hint">Leer bedeutet unbefristet.</span></label>
  <label><input type="checkbox" name="check_ip" ${!l || l.check_ip ? 'checked' : ''}> IP-Adresse prüfen
    <span class="hint">Abschalten, wenn der Kunde keine feste IP hat.</span></label>`

export const licenseNew = (user: string, product: Product) => layout(`Neue Lizenz für ${product.name}`, user, html`
  <form class="stack" method="post" action="/licenses">
    <input type="hidden" name="product" value="${product.id}">
    ${licenseFields(product)}
    <button>Lizenz anlegen</button>
  </form>`)

export const licenseEdit = (user: string, l: License, ownIp: string, now: number) => layout(l.customer, user, html`
  <p>${badge(l, now)} ${l.product.name} (${TYPES[l.product.type]})</p>
  <p>Lizenzschlüssel: <code>${l.key}</code></p>

  <h2>Instanz</h2>
  ${l.bound_at === null
    ? html`<p>Noch nicht aktiviert. Die erste Prüfung bindet die Lizenz an IP, Domain und Installationspfad.</p>`
    : html`<dl>
        <dt>IP</dt><dd><code>${l.ip}</code>${!l.check_ip && ' (wird nicht geprüft)'}</dd>
        <dt>Domain</dt><dd><code>${l.domain}</code></dd>
        <dt>Pfad</dt><dd><code>${l.path}</code></dd>
        <dt>Aktiviert</dt><dd>${time(l.bound_at)}</dd>
        <dt>Letzte Prüfung</dt><dd>${time(l.last_ok_at!)}</dd>
      </dl>
      <form method="post" action="/licenses/${l.id}/release">
        <button class="plain">Bindung lösen</button>
        <p class="hint">Für einen Umzug. Schalte zuerst die alte Installation ab, sonst bindet sie die Lizenz wieder an sich.</p>
      </form>`}
  ${l.last_reject && html`<p class="error">Zuletzt abgewiesen am ${time(l.last_reject.at)},
    abweichend: ${l.last_reject.reasons.map((r) => REASONS[r]).join(', ')}.<br>
    IP <code>${l.last_reject.ip}</code>, Domain <code>${l.last_reject.domain}</code>, Pfad <code>${l.last_reject.path}</code></p>`}
  <p class="hint">Der Server sieht dich gerade mit der IP <code>${ownIp}</code>.
    Steht hier die Adresse deines Reverse-Proxys, fehlt <code>TRUST_PROXY=true</code>.</p>

  <h2>Einstellungen</h2>
  <form class="stack" method="post" action="/licenses/${l.id}">
    ${licenseFields(l.product, l)}
    <button>Speichern</button>
  </form>

  <h2>${l.suspended ? 'Entsperren' : 'Sperren'}</h2>
  <form method="post" action="/licenses/${l.id}/${l.suspended ? 'resume' : 'suspend'}">
    <button class="${l.suspended ? '' : 'danger'}">${l.suspended ? 'Lizenz entsperren' : 'Lizenz sperren'}</button>
    <p class="hint">Wirkt beim Kunden spätestens nach einer Stunde, ohne Verbindung zum Lizenzserver nach 3 Tagen.</p>
  </form>`)

export const productList = (user: string, products: Product[], publicKey: string) => layout('Produkte', user, html`
  <p><a class="button" href="/products/new">Produkt anlegen</a></p>
  ${products.length > 0 && html`<div class="scroll"><table>
    <thead><tr><th>Name</th><th>Kennung</th><th>Art</th><th>Grenzwerte</th></tr></thead>
    <tbody>${products.map((p) => html`<tr>
      <td><a href="/products/${p.id}">${p.name}</a></td>
      <td><code>${p.slug}</code></td>
      <td>${TYPES[p.type]}</td>
      <td>${(p.type === 'scope' && p.limits.map((d) => d.label).join(', ')) || '–'}</td>
    </tr>`)}</tbody>
  </table></div>`}
  <h2>Öffentlicher Schlüssel</h2>
  <p>Diesen Wert trägst du fest in deiner Software ein. Er gilt für alle Produkte.</p>
  <p><code>${publicKey}</code></p>`)

export const productForm = (user: string, p?: Product) => layout(p ? p.name : 'Neues Produkt', user, html`
  <form class="stack" method="post" action="/products${p ? `/${p.id}` : ''}">
    <label>Name <input name="name" required maxlength="200" value="${p?.name ?? ''}"></label>
    ${p
      ? html`<p>Kennung: <code>${p.slug}</code></p>`
      : html`<label>Kennung <input name="slug" required pattern="[a-z0-9\\-]{1,50}">
          <span class="hint">Kleinbuchstaben, Ziffern, Bindestriche. Steht fest in deiner Software und lässt sich später nicht ändern.</span></label>`}
    <fieldset>
      <legend>Lizenzart</legend>
      <label><input type="radio" name="type" value="instance" ${p?.type !== 'scope' ? 'checked' : ''}> Instanz: voller Umfang</label>
      <label><input type="radio" name="type" value="scope" ${p?.type === 'scope' ? 'checked' : ''}> Scope: mit Grenzwerten</label>
      <span class="hint">Gilt für alle Lizenzen dieses Produkts, auch für schon ausgestellte.</span>
    </fieldset>
    <label class="limits">Grenzwerte <textarea name="limits" rows="5" placeholder="max_customers = Maximale Kunden">${p?.limits.map((d) => `${d.key} = ${d.label}`).join('\n') ?? ''}</textarea>
      <span class="hint">Einer pro Zeile, zum Beispiel: max_customers = Maximale Kunden</span></label>
    <button>Speichern</button>
  </form>`)

export const css = `
:root { color-scheme: light dark; --fg: light-dark(#1c2024, #e8eaed); --muted: light-dark(#5b636b, #a3abb3);
  --bg: light-dark(#fff, #16181b); --soft: light-dark(#f3f5f7, #212529); --line: light-dark(#d5dade, #3a4047);
  --accent: light-dark(#0b5cad, #7db8f5); --on-accent: light-dark(#fff, #10151a);
  --bad: light-dark(#a8201a, #ff9c94); --ok: light-dark(#17693a, #7fd6a0); }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 system-ui, sans-serif; color: var(--fg); background: var(--bg); }
header { display: flex; flex-wrap: wrap; gap: .5rem 1.5rem; align-items: center; padding: .75rem 1.5rem; background: var(--soft); border-bottom: 1px solid var(--line); }
header form { margin-left: auto; }
nav a { margin-right: 1rem; }
main { max-width: 70rem; margin: 0 auto; padding: 1.5rem; }
h1 { font-size: 1.6rem; } h2 { font-size: 1.2rem; margin-top: 2.5rem; }
a { color: var(--accent); }
.scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; margin-top: 1.5rem; }
th, td { padding: .6rem .75rem .6rem 0; text-align: left; border-bottom: 1px solid var(--line); }
th { color: var(--muted); font-size: .875rem; }
.stack { display: grid; gap: 1.25rem; max-width: 32rem; }
.row { display: flex; gap: 1rem; align-items: end; }
label { display: block; }
input:not([type=radio], [type=checkbox]), select, textarea { display: block; width: 100%; margin-top: .25rem; padding: .5rem; font: inherit; color: inherit; background: var(--bg); border: 1px solid var(--muted); border-radius: 6px; }
fieldset { border: 1px solid var(--line); border-radius: 6px; padding: .75rem 1rem; }
.limits label { margin-top: .75rem; }
form:has([value=instance]:checked) .limits { display: none; }
button, .button { display: inline-block; padding: .5rem 1rem; font: inherit; text-decoration: none; cursor: pointer; color: var(--on-accent); background: var(--accent); border: 1px solid transparent; border-radius: 6px; }
.stack button { justify-self: start; }
button.plain { color: var(--fg); background: none; border-color: var(--muted); }
button.danger { color: var(--bg); background: var(--bad); }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.hint { display: block; color: var(--muted); font-size: .875rem; }
.error { padding: .75rem 1rem; border-left: 4px solid var(--bad); background: var(--soft); }
.badge { white-space: nowrap; font-size: .875rem; font-weight: 600; color: var(--muted); }
.badge.ok { color: var(--ok); } .badge.bad { color: var(--bad); }
code { overflow-wrap: anywhere; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: .25rem 1.5rem; } dt { color: var(--muted); } dd { margin: 0; }
`
