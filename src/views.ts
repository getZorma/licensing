import { html } from 'hono/html'
import { expiresAt } from './license.ts'
import type { License, Product } from './store.ts'

type Html = ReturnType<typeof html>

const time = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString('de-DE', { timeZone: 'Europe/Berlin', dateStyle: 'medium', timeStyle: 'short' })
const date = (iso: string) => iso.split('-').reverse().join('.')
const TYPES = { instance: 'Instanz', scope: 'Scope' }
const REASONS: Record<string, string> = { ip: 'IP', domain: 'Domain', path: 'Pfad' }

type Section = 'licenses' | 'products'

const page = (title: string, bodyClass: string, body: Html) => html`<!doctype html>
<html lang="de">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · Zorma Licensing</title>
  <link rel="icon" href="/assets/icon.svg">
  <link rel="stylesheet" href="/assets/style.css">
</head>
<body class="${bodyClass}">${body}</body>
</html>`

const link = (section: Section, current: Section, href: string, label: string) =>
  html`<a href="${href}" ${section === current ? html`aria-current="true"` : ''}>${label}</a>`

const layout = (title: string, section: Section, user: string, body: Html) => page(title, '', html`
  <header class="bar">
    <a class="brand" href="/"><img src="/assets/icon.svg" width="32" height="32" alt=""> Zorma Licensing</a>
    <nav>${link('licenses', section, '/', 'Lizenzen')} ${link('products', section, '/products', 'Produkte')}</nav>
    <form method="post" action="/auth/logout"><span>${user}</span> <button>Abmelden</button></form>
  </header>
  <main>${body}</main>`)

/** Pages without a session: login and errors. */
const gate = (title: string, bodyClass: string, body: Html) => page(title, bodyClass, html`<main><div class="card">${body}</div></main>`)

export const loginPage = (error?: string) => gate('Anmelden', 'gate', html`
  <h1>Zorma Licensing</h1>
  ${error && html`<p class="error" role="alert">${error}</p>`}
  <p>Lizenzen ausstellen, prüfen und sperren</p>
  <a class="button" href="/auth/login">Mit Microsoft 365 anmelden</a>`)

export const errorPage = (message: string) => gate('Das hat nicht geklappt', 'gate failed', html`
  <h1>Das hat nicht geklappt</h1>
  <p class="error" role="alert">${message}</p>
  <p>Mit »Zurück« im Browser kommst du wieder zu deinen Eingaben.</p>
  <a class="button" href="/">Zu den Lizenzen</a>`)

function state(l: License, now: number) {
  const end = expiresAt(l)
  return l.suspended ? { kind: 'bad', label: 'Gesperrt' }
    : end !== null && now >= end ? { kind: 'bad', label: 'Abgelaufen' }
    : l.bound_at === null ? { kind: 'idle', label: 'Nicht aktiviert' }
    : { kind: 'ok', label: 'Aktiv' }
}
const mark = ({ kind, label }: { kind: string; label: string }) => html`<span class="state ${kind}">${label}</span>`

export const licenseList = (user: string, licenses: License[], products: Product[], now: number) => layout('Lizenzen', 'licenses', user, html`
  <div class="head">
    <h1>Lizenzen</h1>
    ${products.length > 0 && html`<form class="pick" action="/licenses/new">
      <label>Produkt <select name="product">${products.map((p) => html`<option value="${p.id}">${p.name}</option>`)}</select></label>
      <button>Neue Lizenz</button>
    </form>`}
  </div>
  ${products.length === 0
    ? html`<div class="stack"><p class="lead">Leg zuerst ein Produkt an, dann kannst du dafür Lizenzen ausstellen.</p>
      <p><a class="button" href="/products/new">Produkt anlegen</a></p></div>`
    : licenses.length === 0
      ? html`<p class="lead">Noch keine Lizenz ausgestellt. Wähle ein Produkt und leg die erste an.</p>`
      : html`<table class="list">
    <thead><tr><th>Kunde</th><th>Status</th><th>Gültig bis</th><th>Domain</th><th>Letzte Prüfung</th></tr></thead>
    <tbody>${licenses.map((l) => html`<tr>
      <td><a href="/licenses/${l.id}">${l.customer}</a><span class="sub">${l.product.name} (${TYPES[l.product.type]})</span></td>
      <td>${mark(state(l, now))}${l.last_reject && html`<span class="sub">Andere Installation abgewiesen</span>`}</td>
      <td data-label="Gültig bis">${l.expires_on ? date(l.expires_on) : 'unbefristet'}</td>
      <td data-label="Domain">${l.domain ?? '–'}</td>
      <td data-label="Letzte Prüfung">${l.last_ok_at ? time(l.last_ok_at) : '–'}</td>
    </tr>`)}</tbody>
  </table>`}`)

const licenseFields = (product: Product, l?: License) => html`
  <label>Kunde <input name="customer" required maxlength="200" value="${l?.customer ?? ''}"></label>
  ${product.type === 'scope' && html`<fieldset>
    <legend>Grenzwerte</legend>
    ${product.limits.length === 0
      ? html`<p class="hint">Für dieses Produkt sind keine Grenzwerte angelegt. <a href="/products/${product.id}">Produkt bearbeiten</a></p>`
      : html`<p class="hint">Leer bedeutet unbegrenzt</p>
        <div class="fields">${product.limits.map(({ key, label }) => html`<label>${label}
          <input type="number" min="0" name="limit_${key}" value="${l?.limits[key] ?? ''}"></label>`)}</div>`}
  </fieldset>`}
  <label>Gültig bis einschließlich <input type="date" name="expires_on" value="${l?.expires_on ?? ''}">
    <span class="hint">Leer bedeutet unbefristet</span></label>
  <label class="check"><input type="checkbox" name="check_ip" ${!l || l.check_ip ? 'checked' : ''}> IP-Adresse prüfen
    <span class="hint">Abschalten, wenn der Kunde keine feste IP hat</span></label>`

export const licenseNew = (user: string, product: Product) => layout(`Neue Lizenz für ${product.name}`, 'licenses', user, html`
  <a class="back" href="/">Alle Lizenzen</a>
  <div class="head"><h1>Neue Lizenz für ${product.name}</h1></div>
  <form class="stack panel narrow" method="post" action="/licenses">
    <input type="hidden" name="product" value="${product.id}">
    ${licenseFields(product)}
    <button>Lizenz anlegen</button>
  </form>`)

/** What the license is bound to, next to the last rejected attempt if there is one. */
function binding(l: License) {
  const rejected = l.last_reject
  return html`<table class="binding">
    <thead><tr><td></td><th>Gebunden</th>${rejected && html`<th>Abgewiesen</th>`}</tr></thead>
    <tbody>${(['ip', 'domain', 'path'] as const).map((field) => html`<tr class="${rejected?.reasons.includes(field) ? 'off' : ''}">
      <th scope="row">${REASONS[field]}</th>
      <td><code>${l[field]}</code>${field === 'ip' && !l.check_ip && html`<span class="sub">wird nicht geprüft</span>`}</td>
      ${rejected && html`<td><code>${rejected[field]}</code></td>`}
    </tr>`)}</tbody>
  </table>
  ${rejected && html`<p>Zuletzt abgewiesen am ${time(rejected.at)}, abweichend: ${rejected.reasons.map((r) => REASONS[r]).join(', ')}</p>`}`
}

export const licenseEdit = (user: string, l: License, ownIp: string, now: number) => layout(l.customer, 'licenses', user, html`
  <a class="back" href="/">Alle Lizenzen</a>
  <section class="plate ${state(l, now).kind}">
    <h1>${l.customer}</h1>
    ${mark(state(l, now))}
    <code class="key" title="Ein Klick markiert den ganzen Schlüssel">${l.key}</code>
    <dl class="facts">
      <div><dt>Produkt</dt><dd>${l.product.name} (${TYPES[l.product.type]})</dd></div>
      <div><dt>Gültig bis</dt><dd>${l.expires_on ? date(l.expires_on) : 'unbefristet'}</dd></div>
      ${l.bound_at !== null && html`<div><dt>Aktiviert</dt><dd>${time(l.bound_at)}</dd></div>
      <div><dt>Letzte Prüfung</dt><dd>${time(l.last_ok_at!)}</dd></div>`}
    </dl>
  </section>

  <div class="split">
    <div class="stack">
      <h2>Installation</h2>
      ${l.bound_at === null
        ? html`<p class="lead">Noch nicht aktiviert. Die erste Prüfung bindet die Lizenz an IP, Domain und Installationspfad.</p>`
        : html`${binding(l)}
          <form class="stack tight" method="post" action="/licenses/${l.id}/release">
            <p class="hint">Für einen Umzug löst du die Bindung. Schalte zuerst die alte Installation ab, sonst bindet sie die Lizenz wieder an sich.</p>
            <button class="plain">Bindung lösen</button>
          </form>`}
      <p class="hint">Der Server sieht dich gerade mit der IP <code>${ownIp}</code>.
        Steht hier die Adresse deines Reverse-Proxys, fehlt <code>TRUST_PROXY=true</code>.</p>

      <h2 class="group">${l.suspended ? 'Lizenz entsperren' : 'Lizenz sperren'}</h2>
      <form class="stack tight" method="post" action="/licenses/${l.id}/${l.suspended ? 'resume' : 'suspend'}">
        <p class="hint">Wirkt beim Kunden spätestens nach einer Stunde${!l.suspended && ', ohne Verbindung zum Lizenzserver nach 3 Tagen'}</p>
        <button class="${l.suspended ? '' : 'danger'}">${l.suspended ? 'Lizenz entsperren' : 'Lizenz sperren'}</button>
      </form>
    </div>

    <form class="stack panel" method="post" action="/licenses/${l.id}">
      <h2>Einstellungen</h2>
      ${licenseFields(l.product, l)}
      <button>Speichern</button>
    </form>
  </div>`)

export const productList = (user: string, products: Product[], publicKey: string) => layout('Produkte', 'products', user, html`
  <div class="head"><h1>Produkte</h1> <a class="button" href="/products/new">Produkt anlegen</a></div>
  ${products.length === 0
    ? html`<p class="lead">Noch kein Produkt angelegt. Ein Produkt steht für eine Software, die du lizenzierst.</p>`
    : html`<table class="list">
    <thead><tr><th>Name</th><th>Kennung</th><th>Lizenzart</th><th>Grenzwerte</th></tr></thead>
    <tbody>${products.map((p) => html`<tr>
      <td><a href="/products/${p.id}">${p.name}</a></td>
      <td data-label="Kennung"><code>${p.slug}</code></td>
      <td data-label="Lizenzart">${TYPES[p.type]}</td>
      <td data-label="Grenzwerte">${(p.type === 'scope' && p.limits.map((d) => d.label).join(', ')) || '–'}</td>
    </tr>`)}</tbody>
  </table>`}
  <section class="spaced">
    <h2>Öffentlicher Schlüssel</h2>
    <p class="lead">Diesen Wert trägst du fest in deiner Software ein. Er gilt für alle Produkte.</p>
    <code class="publickey" title="Ein Klick markiert den ganzen Schlüssel">${publicKey}</code>
  </section>`)

export const productForm = (user: string, p?: Product) => layout(p ? p.name : 'Neues Produkt', 'products', user, html`
  <a class="back" href="/products">Alle Produkte</a>
  <div class="head"><h1>${p ? p.name : 'Neues Produkt'}</h1></div>
  <form class="stack panel narrow" method="post" action="/products${p ? `/${p.id}` : ''}">
    <label>Name <input name="name" required maxlength="200" value="${p?.name ?? ''}"></label>
    ${p
      ? html`<p>Kennung: <code>${p.slug}</code></p>`
      : html`<label>Kennung <input name="slug" required pattern="[a-z0-9\\-]{1,50}">
          <span class="hint">Kleinbuchstaben, Ziffern, Bindestriche. Steht fest in deiner Software und lässt sich später nicht ändern.</span></label>`}
    <fieldset>
      <legend>Lizenzart</legend>
      <div class="choice">
        <label class="check"><input type="radio" name="type" value="instance" ${p?.type !== 'scope' ? 'checked' : ''}> Instanz
          <span class="hint">Voller Umfang</span></label>
        <label class="check"><input type="radio" name="type" value="scope" ${p?.type === 'scope' ? 'checked' : ''}> Scope
          <span class="hint">Mit Grenzwerten</span></label>
      </div>
      <span class="hint">Gilt für alle Lizenzen dieses Produkts, auch für schon ausgestellte</span>
    </fieldset>
    <label class="limits">Grenzwerte <textarea name="limits" rows="5" placeholder="max_customers = Maximale Kunden">${p?.limits.map((d) => `${d.key} = ${d.label}`).join('\n') ?? ''}</textarea>
      <span class="hint">Einer pro Zeile, zum Beispiel: max_customers = Maximale Kunden</span></label>
    <button>${p ? 'Speichern' : 'Produkt anlegen'}</button>
  </form>`)
