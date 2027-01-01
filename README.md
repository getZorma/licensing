<img src="assets/icon.svg" width="64" height="64" alt="">

# zorma-licensing

Lizenzsystem für Websoftware: ein Server mit Admin-Oberfläche und Clients für PHP und Node.js/Next.js.

- **Instanz-Lizenz:** schaltet das Produkt vollständig frei, gebunden an IP, Domain und Installationspfad.
- **Scope-Lizenz:** genauso, dazu Grenzwerte wie »Maximale Kunden«. Welche es gibt, legst du am Produkt fest.

Die Lizenzart gehört zum Produkt und gilt für alle seine Lizenzen.

Die erste erfolgreiche Prüfung bindet die Lizenz an die Instanz. Für einen Umzug löst du die Bindung in der Oberfläche. Die IP-Prüfung lässt sich pro Lizenz abschalten.

## Server installieren

Auf einem Server mit Debian oder Ubuntu (x86_64) lädst du nur die [`setup.sh`](setup.sh) und führst sie aus:

```sh
curl -fsSLO https://raw.githubusercontent.com/getZorma/licensing/main/setup.sh
bash setup.sh -d /opt/licensing
```

Sie fragt nach Adresse, Microsoft-365-Zugang und Port, installiert bei Bedarf Docker und startet den Server. Vor der ersten Änderung zeigt sie alle Schritte zur Bestätigung. Ein weiterer Aufruf bietet Aktualisieren, Einstellungen ändern, Status und Deinstallieren an. Gibt es eine neue Version der `setup.sh`, bietet sie das Update beim Start an. `bash setup.sh -h` zeigt alle Optionen.

Davor gehört ein Reverse-Proxy mit HTTPS, der `X-Forwarded-For` setzt.

### Ohne Script

Mit Docker reichen [`docker-compose.yml`](docker-compose.yml) und [`.env.example`](.env.example). Die zweite in `.env` umbenennen und ausfüllen, dann:

```sh
docker compose up -d                                  # starten
docker compose pull && docker compose up -d           # aktualisieren
docker compose logs -f                                # Logs
```

Für einen älteren Stand in der `.env` bei `IMAGE` das `latest` durch den kurzen Commit-Hash ersetzen und `docker compose up -d` ausführen.

**Sichere das Volume `zorma-licensing_data`.** Dort liegen alle Lizenzen und der private Signaturschlüssel. Geht er verloren, akzeptiert ausgelieferte Software keine Antwort des Servers mehr.

**Gib der Domain des Servers nur einen A-Eintrag, keinen AAAA-Eintrag.** Sonst kommen Kunden mal per IPv4 und mal per IPv6 an, und die IP-Prüfung schlägt fehl.

### Microsoft 365 einrichten

Im [Entra Admin Center](https://entra.microsoft.com) unter »App-Registrierungen«:

1. Neue Registrierung, nur Konten in diesem Organisationsverzeichnis, Umleitungs-URI vom Typ »Web«: `<BASE_URL>/auth/callback`
2. Unter »Zertifikate & Geheimnisse« einen geheimen Clientschlüssel anlegen.
3. Unter »Tokenkonfiguration« den Gruppenanspruch hinzufügen: »Sicherheitsgruppen«, für das ID-Token mit »Gruppen-ID«.
4. Unter »Gruppen« eine Sicherheitsgruppe für die Admins anlegen und ihre Objekt-ID als `M365_SECURITY_GROUP` eintragen.

Nur Mitglieder dieser Gruppe kommen hinein. Wird jemand entfernt, endet der Zugang spätestens nach 8 Stunden.

Ist ein Konto in mehr als 200 Gruppen, lässt Microsoft die Gruppenliste weg und die Anmeldung wird abgelehnt. Dann beim Gruppenanspruch »Der Anwendung zugewiesene Gruppen« wählen und die Gruppe unter »Unternehmensanwendungen« der App zuweisen (braucht Entra ID P1).

## Clients

Die Datei ins Produkt kopieren. Den öffentlichen Schlüssel von der Seite »Produkte« fest im Code eintragen, nicht in einer Konfigurationsdatei.

`domain` ist die aufrufende Domain. Nimm den Host der Anfrage nur, wenn der Webserver unbekannte Hostnamen abweist, sonst die konfigurierte Adresse der Anwendung. Ist eine Lizenz noch nicht gebunden, würde sie sich sonst an einen erfundenen Hostnamen binden. Cronjobs müssen dieselbe Domain angeben.

`cacheDir` muss beschreibbar sein, darf nicht über das Web erreichbar sein und gehört in Docker in ein Volume.

### PHP (ab 8.1, mit curl und sodium)

[`clients/php/ZormaLicense.php`](clients/php/ZormaLicense.php)

```php
$license = ZormaLicense::check(
    server: 'https://lizenz.example.de',
    publicKey: '…',
    product: 'crm',
    key: $config['license_key'],
    domain: $_SERVER['HTTP_HOST'],
    path: __DIR__,
    cacheDir: __DIR__ . '/../var/license',
);
if (!$license->active()) {
    http_response_code(403);
    exit("Keine gültige Lizenz ({$license->status}).");
}
if (!$license->canAdd('max_customers', $customerCount)) {
    // Anlegen ablehnen, Bestehendes bleibt nutzbar
}
```

### Next.js und Node.js

[`clients/node/zorma-license.ts`](clients/node/zorma-license.ts), nur auf dem Server und nicht in der Edge-Runtime.

```ts
const license = await checkLicense({
  server: 'https://lizenz.example.de',
  publicKey: '…',
  product: 'crm',
  key: process.env.LICENSE_KEY!,
  domain: new URL(process.env.APP_URL!).host,
  path: process.cwd(),
  cacheDir: '/data/license',
})
if (!license.active) throw new Error(`Keine gültige Lizenz (${license.status})`)
if (!license.canAdd('max_customers', customerCount)) { /* Anlegen ablehnen */ }
```

### Verhalten

- Die Clients fragen höchstens einmal pro Stunde beim Server nach, bei Sperre oder Ausfall einmal pro Minute.
- Ist der Server nicht erreichbar, gilt die letzte gültige Antwort noch 3 Tage.
- Das Ablaufdatum wirkt sofort, auch ohne Verbindung. Eine Lizenz gilt bis zum Ende des angegebenen Tages (UTC).

| `status` | Bedeutung |
|---|---|
| `active` | gültig |
| `expired`, `suspended` | abgelaufen, gesperrt |
| `mismatch` | falsche Instanz, `reasons` nennt `ip`, `domain` oder `path` |
| `invalid` | Schlüssel unbekannt oder für ein anderes Produkt |
| `unreachable` | keine gültige Antwort und Kulanz vorbei |

### Protokoll für weitere Sprachen

`POST /api/v1/check` mit JSON: `key`, `product`, `domain`, `path` und einem zufälligen `nonce`. Die Antwort enthält `payload` (Base64-kodiertes JSON) und `signature` (Ed25519 über den Base64-Text, selbst Base64-kodiert). Ein Client muss die Signatur prüfen und dass `nonce`, `key`, `product`, `domain` und `path` der Anfrage entsprechen.

## Entwickeln

Braucht Node.js 26, für den PHP-Test auch Docker.

```sh
npm ci
npm run typecheck
npm test
BASE_URL=http://localhost:8080 M365_TENANT_ID=… M365_CLIENT_ID=… M365_CLIENT_SECRET=… M365_SECURITY_GROUP=… npm start
```

`PORT` (Vorgabe `8080`) und `DATA_DIR` (Vorgabe `data`) lassen sich ebenfalls setzen. `TRUST_PROXY` ist ohne Docker aus.

`setup.sh` enthält Kopien von `docker-compose.yml` und `.env.example`. Änderst du eine davon, zieh die andere nach, `npm test` prüft das. Jeder Push auf `main` baut das Image und legt es unter `ghcr.io/getzorma/licensing` ab, mit den Tags `latest` und dem kurzen Commit-Hash.

## Lizenz

Copyright © 2027 IT-Solutions Robin Wolff (Zorma)

- **Server und alles Übrige:** [AGPL-3.0-only](LICENSE). Wer eine veränderte Fassung anderen über das Netz anbietet, muss ihren Quellcode offenlegen.
- **Clients in `clients/`:** [MIT](clients/LICENSE). Du darfst sie auch in nicht offene Software einbauen, der Hinweis am Dateianfang muss bleiben.
- **Schriften in `assets/fonts/`:** Atkinson Hyperlegible Next und Mono, SIL Open Font License 1.1, Lizenztexte liegen daneben.
