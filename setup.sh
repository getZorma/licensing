#!/usr/bin/env bash
# Installiert und verwaltet den Zorma-Lizenzserver auf Debian und Ubuntu. Hilfe: ./setup.sh -h
# shellcheck disable=SC1091,SC2015,SC2016,SC2024
set -Eeuo pipefail

PROJECT=zorma-licensing
SETUP_URL=https://raw.githubusercontent.com/getZorma/licensing/main/setup.sh
VARS=(BASE_URL M365_TENANT_ID M365_CLIENT_ID M365_CLIENT_SECRET M365_SECURITY_GROUP BIND_ADDRESS PORT TRUST_PROXY IMAGE)

DIR=$PWD
YES=false
DRY_RUN=false
STEP=Start
SUDO=()
DOCKER=(docker)
INSTALLED_PORT=
TEMP_FILES=()
declare -A VAL

# Muss mit docker-compose.yml im Repository übereinstimmen, test/setup.test.ts prüft das.
compose_file() {
  cat <<'EOF'
name: zorma-licensing

services:
  app:
    image: ${IMAGE:-ghcr.io/getzorma/licensing:latest}
    restart: unless-stopped
    ports:
      - "${BIND_ADDRESS:-127.0.0.1}:${PORT:-8080}:8080"
    environment:
      BASE_URL: ${BASE_URL:?Bitte BASE_URL in der .env setzen}
      M365_TENANT_ID: ${M365_TENANT_ID:?Bitte M365_TENANT_ID in der .env setzen}
      M365_CLIENT_ID: ${M365_CLIENT_ID:?Bitte M365_CLIENT_ID in der .env setzen}
      M365_CLIENT_SECRET: ${M365_CLIENT_SECRET:?Bitte M365_CLIENT_SECRET in der .env setzen}
      M365_SECURITY_GROUP: ${M365_SECURITY_GROUP:?Bitte M365_SECURITY_GROUP in der .env setzen}
      TRUST_PROXY: ${TRUST_PROXY:-true}
    volumes:
      - data:/data
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]

volumes:
  data:
EOF
}

# Muss mit .env.example im Repository übereinstimmen, test/setup.test.ts prüft das.
env_example() {
  cat <<'EOF'
# Pflicht: öffentliche Adresse des Lizenzservers, ohne Schrägstrich am Ende
BASE_URL=https://lizenz.example.de

# Pflicht: Verzeichnis-ID (Mandant) der App-Registrierung in Microsoft Entra
M365_TENANT_ID=

# Pflicht: Anwendungs-ID (Client) der App-Registrierung
M365_CLIENT_ID=

# Pflicht, geheim: Clientschlüssel, in Entra unter »Zertifikate & Geheimnisse« erzeugen.
# In einfache Anführungszeichen setzen, wenn er Sonderzeichen enthält.
M365_CLIENT_SECRET=

# Pflicht: Objekt-ID der Sicherheitsgruppe in Entra, deren Mitglieder Admins sind
M365_SECURITY_GROUP=

# Optional: 127.0.0.1 = nur für einen Reverse-Proxy auf diesem Server, 0.0.0.0 = von außen.
# Docker öffnet Ports an der Firewall ufw vorbei.
BIND_ADDRESS=127.0.0.1

# Optional: Port auf dem Server
PORT=8080

# Optional: true, wenn genau ein Reverse-Proxy davor steht, der X-Forwarded-For setzt.
# Ist der Server auch direkt erreichbar, false setzen, sonst lässt sich die IP fälschen.
TRUST_PROXY=true

# Optional: Image. Für einen älteren Stand latest durch den kurzen Commit-Hash ersetzen.
IMAGE=ghcr.io/getzorma/licensing:latest
EOF
}

usage() {
  cat <<'EOF'
Installiert den Zorma-Lizenzserver oder verwaltet eine vorhandene Installation.

  ./setup.sh [-d Ordner] [-n] [--yes]

  -d Ordner  Zielordner, Vorgabe ist das aktuelle Verzeichnis
  -n         Probelauf: zeigt alle Schritte und ändert nichts
  --yes      ohne Fragen; Werte kommen aus Umgebungsvariablen oder den Vorgaben.
             Eine vorhandene Installation wird aktualisiert, ihre Werte bleiben.
  -h         diese Hilfe

Das Script bietet beim Start eine neue Version von sich selbst an. Mit --yes
übernimmt es sie ohne Nachfrage.

Beispiele:
  ./setup.sh -d /opt/licensing
  BASE_URL=https://lizenz.example.de M365_TENANT_ID=… M365_CLIENT_ID=… \
    M365_CLIENT_SECRET=… M365_SECURITY_GROUP=… ./setup.sh --yes

Umgebungsvariablen: BASE_URL, M365_TENANT_ID, M365_CLIENT_ID, M365_CLIENT_SECRET,
  M365_SECURITY_GROUP, BIND_ADDRESS, PORT, TRUST_PROXY, IMAGE
EOF
}

# ---------------------------------------------------------------- Ausgabe

BOLD='' RED='' YELLOW='' GREEN='' RESET=''
if [[ -t 1 && -z ${NO_COLOR-} ]]; then
  BOLD=$'\e[1m' RED=$'\e[31m' YELLOW=$'\e[33m' GREEN=$'\e[32m' RESET=$'\e[0m'
fi
step() { STEP=$1; printf '\n%s%s%s\n' "$BOLD" "$1" "$RESET"; }
info() { printf '  %s\n' "$*"; }
ok() { printf '  %sOK%s %s\n' "$GREEN" "$RESET" "$*"; }
warn() { printf '  %sHinweis:%s %s\n' "$YELLOW" "$RESET" "$*"; }
die() {
  printf '\n%sFehler im Schritt »%s«:%s %s\n' "$RED" "$STEP" "$RESET" "$1" >&2
  if [[ -n ${2-} ]]; then printf '%s\n' "$2" >&2; fi
  exit 1
}

cleanup() {
  if ((${#TEMP_FILES[@]})); then rm -f -- "${TEMP_FILES[@]}"; fi
  # Ein Abbruch bei verdeckter Eingabe ließe das Terminal sonst stumm zurück.
  if ! $YES; then stty echo 2>/dev/null </dev/tty || true; fi
}
trap cleanup EXIT
trap 'die "Unerwarteter Fehler in Zeile $LINENO." "Ruf das Script noch einmal auf, das ist gefahrlos möglich."' ERR
trap 'printf "\nAbgebrochen. Du kannst das Script jederzeit neu starten.\n" >&2; exit 130' INT TERM

# Führt einen Befehl still aus und zeigt seine Ausgabe nur bei einem Fehler.
quiet() {
  local hint=$1 log
  shift
  log=$(mktemp)
  TEMP_FILES+=("$log")
  "$@" >"$log" 2>&1 </dev/null || die "$hint" "$(tail -n 20 "$log")"
}

# ---------------------------------------------------------------- Eingabe

trim() {
  local s=$1
  s=${s#"${s%%[![:space:]]*}"}
  printf '%s' "${s%"${s##*[![:space:]]}"}"
}

read_tty() {
  IFS= read -r "$@" REPLY </dev/tty || die 'Die Eingabe wurde beendet.'
  REPLY=$(trim "$REPLY")
}

# confirm Frage j|n: Enter nimmt die Vorgabe.
confirm() {
  local hint='j/N'
  if [[ $2 == j ]]; then hint='J/n'; fi
  while true; do
    printf '  %s [%s]: ' "$1" "$hint" >/dev/tty
    read_tty
    case ${REPLY:-$2} in
      [jJyY]*) return 0 ;;
      [nN]*) return 1 ;;
    esac
    printf '  Bitte j oder n eingeben.\n' >/dev/tty
  done
}

# Jede Prüfung gibt bei einem Fehler aus, was nicht stimmt.
check() {
  local name=$1 value=$2
  case $name in
    BASE_URL)
      [[ $value =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ || $value =~ ^http://localhost(:[0-9]{1,5})?$ ]] ||
        { echo 'Erwartet wird eine Adresse wie https://lizenz.example.de, ohne Pfad. Microsoft verlangt https.'; return 1; } ;;
    M365_TENANT_ID | M365_CLIENT_ID | M365_SECURITY_GROUP)
      [[ $value =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]] ||
        { echo 'Erwartet wird eine ID wie 1b4e28ba-2fa1-11d2-883f-0016d3cca427.'; return 1; } ;;
    M365_CLIENT_SECRET)
      [[ -n $value && $value != *[[:cntrl:]]* ]] || { echo 'Der Clientschlüssel fehlt oder enthält Steuerzeichen.'; return 1; } ;;
    BIND_ADDRESS)
      [[ $value == 127.0.0.1 || $value == 0.0.0.0 ]] || { echo 'Erlaubt sind 127.0.0.1 und 0.0.0.0.'; return 1; } ;;
    PORT)
      [[ $value =~ ^[1-9][0-9]{0,4}$ ]] && ((value <= 65535)) || { echo 'Der Port muss eine Zahl von 1 bis 65535 sein.'; return 1; }
      if [[ $value != "$INSTALLED_PORT" ]] && (: <"/dev/tcp/127.0.0.1/$value") 2>/dev/null; then
        echo "Port $value ist schon belegt."
        return 1
      fi ;;
    TRUST_PROXY)
      [[ $value == true || $value == false ]] || { echo 'Erlaubt sind true und false.'; return 1; } ;;
    IMAGE)
      [[ $value =~ ^[A-Za-z0-9][A-Za-z0-9./:@_-]*$ ]] || { echo 'Das ist keine gültige Image-Adresse.'; return 1; } ;;
  esac
}

# ask Name Erklärung Beschriftung [secret]
ask() {
  local name=$1 text=$2 label=$3 secret=${4-} current=${VAL[$1]-} shown problem
  shown=$current
  if [[ -n $secret && -n $current ]]; then shown='bisheriger Wert'; fi
  printf '\n  %s\n' "$text" >/dev/tty
  while true; do
    printf '  %s%s: ' "$label" "${shown:+ [$shown]}" >/dev/tty
    if [[ -n $secret ]]; then
      read_tty -s
      printf '\n' >/dev/tty
    else
      read_tty
    fi
    REPLY=${REPLY:-$current}
    if [[ $name == BASE_URL ]]; then REPLY=${REPLY%/}; fi
    if problem=$(check "$name" "$REPLY"); then
      VAL[$name]=$REPLY
      return
    fi
    printf '  %s%s%s\n' "$RED" "$problem" "$RESET" >/dev/tty
  done
}

ask_var() {
  case $1 in
    BASE_URL) ask "$1" 'Unter dieser öffentlichen Adresse erreichen Kunden und Admins den Lizenzserver.' 'Adresse' ;;
    M365_TENANT_ID) ask "$1" 'Verzeichnis-ID (Mandant) aus der App-Registrierung in Microsoft Entra.' 'Mandanten-ID' ;;
    M365_CLIENT_ID) ask "$1" 'Anwendungs-ID (Client) aus derselben App-Registrierung.' 'Client-ID' ;;
    M365_CLIENT_SECRET) ask "$1" 'Geheimer Clientschlüssel (der Wert, nicht die Geheimnis-ID). Die Eingabe bleibt unsichtbar.' 'Clientschlüssel' secret ;;
    M365_SECURITY_GROUP) ask "$1" 'Objekt-ID der Sicherheitsgruppe in Entra, deren Mitglieder Admins sind.' 'Gruppen-ID' ;;
    BIND_ADDRESS)
      printf '\n  Läuft der Reverse-Proxy auf diesem Server, muss der Lizenzserver nur lokal erreichbar sein.\n' >/dev/tty
      if confirm 'Nur lokal erreichbar machen (127.0.0.1)?' "$([[ ${VAL[$1]} == 0.0.0.0 ]] && echo n || echo j)"; then
        VAL[$1]=127.0.0.1
      else
        VAL[$1]=0.0.0.0
        printf '  %sHinweis:%s Docker öffnet den Port an der Firewall ufw vorbei.\n' "$YELLOW" "$RESET" >/dev/tty
      fi ;;
    PORT) ask "$1" 'Auf diesem Port des Servers läuft der Lizenzserver.' 'Port' ;;
    TRUST_PROXY)
      if [[ ${VAL[BIND_ADDRESS]} == 127.0.0.1 ]]; then
        VAL[$1]=true
        return
      fi
      printf '\n  Die IP-Prüfung vertraut der Angabe des Reverse-Proxys. Ist der Port auch direkt erreichbar, lässt sie sich fälschen.\n' >/dev/tty
      if confirm 'Ist der Port nur über einen Reverse-Proxy erreichbar?' "$([[ ${VAL[$1]} == false ]] && echo n || echo j)"; then
        VAL[$1]=true
      else
        VAL[$1]=false
      fi ;;
    IMAGE) ask "$1" 'Adresse des Docker-Images.' 'Image' ;;
  esac
}

# collect all|missing: "missing" fragt nur nach Werten, die fehlen oder ungültig sind.
collect() {
  local name problem
  for name in "${VARS[@]}"; do
    if [[ $1 == missing || $name == IMAGE ]] || $YES; then
      if problem=$(check "$name" "${VAL[$name]-}"); then continue; fi
      if $YES; then die "$name: $problem" "Setz die Umgebungsvariable $name oder starte ohne --yes."; fi
    fi
    ask_var "$name"
  done
}

# ---------------------------------------------------------------- .env

# Liest einen Wert so wie Docker Compose, ohne ihn auszuführen.
unquote() {
  local s=$1 out='' c quote
  quote=${s:0:1}
  if [[ $quote != '"' && $quote != "'" ]]; then
    trim "${s%%[[:space:]]#*}"
    return
  fi
  s=${s:1}
  while [[ -n $s ]]; do
    c=${s:0:1} s=${s:1}
    if [[ $c == "$quote" ]]; then break; fi
    if [[ $c == \\ && ($quote == '"' || ${s:0:1} == "'") ]]; then c=${s:0:1} s=${s:1}; fi
    out+=$c
  done
  printf '%s' "$out"
}

quote() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//\$/\\\$}
  printf '"%s"' "$s"
}

load_env() {
  local line name
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%$'\r'}
    for name in "${VARS[@]}"; do
      if [[ $line == "$name="* ]]; then VAL[$name]=$(unquote "${line#*=}"); fi
    done
  done
}

# Setzt die Werte in die Vorlage ein, damit die Erklärungen erhalten bleiben.
render_env() {
  local line name
  while IFS= read -r line; do
    name=${line%%=*}
    if [[ $line =~ ^[A-Z0-9_]+= ]]; then line=$name=$(quote "${VAL[$name]}"); fi
    printf '%s\n' "$line"
  done < <(env_example)
}

# write_file Pfad Rechte Inhalt: sichert einen abweichenden Stand und ersetzt ihn in einem Zug.
write_file() {
  local path=$1 mode=$2 content=$3 temp backup
  if [[ -f $path && $(<"$path") == "$content" ]]; then
    chmod "$mode" "$path"
    ok "$path ist aktuell"
    return
  fi
  temp=$(mktemp "$DIR/.setup.XXXXXX")
  TEMP_FILES+=("$temp")
  chmod "$mode" "$temp"
  printf '%s\n' "$content" >"$temp"
  if [[ -e $path ]]; then
    backup=$path.bak-$(date +%Y%m%d-%H%M%S)
    cp -p -- "$path" "$backup"
    chmod "$mode" "$backup"
    info "Sicherung: $backup"
  fi
  mv -f -- "$temp" "$path"
  ok "$path geschrieben"
}

# ---------------------------------------------------------------- System

as_root() { "${SUDO[@]}" "$@"; }

reachable() { timeout 10 bash -c ': <"/dev/tcp/$0/$1"' "$1" "$2" 2>/dev/null; }

# Auch ohne curl: HTTP-Status der eigenen Anwendung.
http_status() {
  local line
  exec 3<>"/dev/tcp/127.0.0.1/$1" || return 1
  printf 'GET /healthz HTTP/1.0\r\nHost: localhost\r\n\r\n' >&3
  IFS= read -r -t 10 line <&3 || line=
  exec 3>&-
  line=${line#* }
  printf '%s' "${line%% *}"
}

has_docker() { command -v docker >/dev/null; }
has_compose() { docker compose version >/dev/null 2>&1; }

# Ohne Mitgliedschaft in der Gruppe docker läuft Docker über sudo.
select_docker() {
  DOCKER=(docker)
  if ! docker info >/dev/null 2>&1 && ((${#SUDO[@]})); then DOCKER=(sudo docker); fi
}

# Variablen der Shell hätten sonst Vorrang vor der .env.
compose() {
  local unset=() name
  for name in "${VARS[@]}"; do unset+=(-u "$name"); done
  env "${unset[@]}" "${DOCKER[@]}" compose --project-directory "$DIR" -f "$DIR/docker-compose.yml" --env-file "$DIR/.env" "$@"
}

check_system() {
  local id codename free host port
  step 'System prüfen'
  [[ -r /etc/os-release ]] || die 'Das Betriebssystem ist unbekannt.' 'Unterstützt werden Debian und Ubuntu.'
  id=$(. /etc/os-release && echo "$ID")
  codename=$(. /etc/os-release && echo "${VERSION_CODENAME-}")
  [[ $id == debian || $id == ubuntu ]] || die "»$id« wird nicht unterstützt." 'Unterstützt werden Debian und Ubuntu.'
  [[ $(uname -m) == x86_64 ]] || die "Die Architektur $(uname -m) wird nicht unterstützt." 'Das Image gibt es nur für x86_64.'
  OS_ID=$id OS_CODENAME=$codename

  if ((EUID != 0)); then
    command -v sudo >/dev/null || die 'Es fehlen Root-Rechte, und sudo ist nicht installiert.' 'Ruf das Script als root auf.'
    SUDO=(sudo)
    if $YES; then
      sudo -n true 2>/dev/null || die 'sudo verlangt ein Passwort, das geht mit --yes nicht.' 'Ruf das Script als root auf.'
    else
      sudo -v </dev/tty || die 'Die Anmeldung bei sudo ist fehlgeschlagen.' 'Ruf das Script als root auf.'
    fi
  fi

  free=$(df -Pk /var/lib | awk 'NR==2 {print $4}')
  ((free >= 2 * 1024 * 1024)) || die "Unter /var/lib sind nur $((free / 1024)) MB frei." 'Nötig sind 2 GB.'

  # Docker Hub gilt, wenn die Adresse keinen Host nennt.
  host=${VAL[IMAGE]%%/*}
  if [[ $host == "${VAL[IMAGE]}" || $host != *[.:]* ]]; then host=registry-1.docker.io; fi
  port=443
  if [[ $host == *:* ]]; then port=${host#*:} host=${host%%:*}; fi
  reachable "$host" "$port" || die "$host:$port ist nicht erreichbar." 'Prüf Internetverbindung, DNS und Firewall.'
  if ! has_docker || ! has_compose; then
    reachable download.docker.com 443 || die 'download.docker.com ist nicht erreichbar.' 'Prüf Internetverbindung, DNS und Firewall.'
  fi
  ok "$id $codename, $((free / 1024 / 1024)) GB frei, Internet erreichbar"
}

install_docker() {
  local packages=(docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin) base list
  step 'Docker installieren'
  if has_docker && has_compose; then
    ok 'Docker und Compose sind schon installiert'
  else
    if has_docker; then packages=(docker-compose-plugin); fi
    base=https://download.docker.com/linux/$OS_ID
    quiet 'Die Paketlisten lassen sich nicht laden.' as_root apt-get update
    quiet 'curl lässt sich nicht installieren.' as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl
    quiet "Docker bietet keine Pakete für »$OS_CODENAME« an." curl -fsSL -o /dev/null "$base/dists/$OS_CODENAME/Release"
    as_root install -m 0755 -d /etc/apt/keyrings
    quiet 'Der Schlüssel des Docker-Repositorys lässt sich nicht laden.' as_root curl -fsSL "$base/gpg" -o /etc/apt/keyrings/docker.asc
    as_root chmod a+r /etc/apt/keyrings/docker.asc
    list="deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] $base $OS_CODENAME stable"
    as_root tee /etc/apt/sources.list.d/docker.list >/dev/null <<<"$list"
    info 'Pakete werden geladen, das dauert einen Moment …'
    quiet 'Die Paketlisten lassen sich nicht laden.' as_root apt-get update
    quiet 'Docker lässt sich nicht installieren.' as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y "${packages[@]}"
    ok "installiert: ${packages[*]}"
  fi
  if command -v systemctl >/dev/null; then
    if ! as_root docker info >/dev/null 2>&1; then quiet 'Der Docker-Dienst startet nicht.' as_root systemctl start docker; fi
    if ! systemctl is-enabled --quiet docker 2>/dev/null; then
      warn 'Docker startet beim Booten nicht von selbst. Einschalten mit: systemctl enable docker'
    fi
  fi
  select_docker
  "${DOCKER[@]}" info >/dev/null 2>&1 || die 'Der Docker-Dienst läuft nicht.' 'Mehr dazu zeigt: journalctl -u docker'
  ok 'Der Docker-Dienst läuft'
}

# Eine zweite Installation würde sich Container und Daten mit der ersten teilen.
check_other_install() {
  local other
  if ! has_docker; then return; fi
  select_docker
  other=$("${DOCKER[@]}" ps -a --filter "label=com.docker.compose.project=$PROJECT" \
    --format '{{.Label "com.docker.compose.project.working_dir"}}' 2>/dev/null | head -n 1) || other=
  if [[ -n $other && $other != "$DIR" ]]; then
    die "Der Lizenzserver ist schon in »$other« installiert." "Verwalten mit: ./setup.sh -d $(printf %q "$other")"
  fi
}

# ---------------------------------------------------------------- Selbst-Update

# Ersetzt das Script durch die veröffentlichte Version und startet sie mit denselben Argumenten.
self_update() {
  local self temp
  # Über eine Pipe gibt es keine Datei, in einem Git-Klon aktualisiert git.
  if [[ -n ${SETUP_UPDATED-} || ! -f ${BASH_SOURCE[0]-} ]]; then return; fi
  self=$(realpath -- "${BASH_SOURCE[0]}")
  if [[ -e ${self%/*}/.git ]]; then return; fi

  step 'Neue Version des Scripts suchen'
  temp=$(mktemp)
  TEMP_FILES+=("$temp")
  if ! curl -fsSL --max-time 15 -o "$temp" "$SETUP_URL" 2>/dev/null &&
    ! wget -q -T 15 -O "$temp" "$SETUP_URL" 2>/dev/null; then
    warn 'Die Suche ist fehlgeschlagen, es geht mit dieser Version weiter.'
    return
  fi
  if cmp -s -- "$temp" "$self"; then
    ok 'Das Script ist aktuell'
    return
  fi
  # Fängt Fehlerseiten und abgebrochene Downloads ab.
  if ! grep -qx "PROJECT=$PROJECT" "$temp" || [[ $(tail -n 1 "$temp") != 'main "$@"' ]] || ! bash -n "$temp" 2>/dev/null; then
    warn 'Der Download ist unvollständig, es geht mit dieser Version weiter.'
    return
  fi
  if $DRY_RUN; then
    info 'Es gibt eine neue Version. Der Probelauf nutzt die vorhandene.'
    return
  fi
  if ! $YES && ! confirm 'Es gibt eine neue Version. Übernehmen?' j; then return; fi

  # Erst im selben Ordner ablegen, damit das Ersetzen in einem Zug geschieht.
  if ! { cp -p -- "$self" "$self.new" && cat -- "$temp" >"$self.new" && mv -f -- "$self.new" "$self"; } 2>/dev/null; then
    rm -f -- "$self.new" 2>/dev/null || true
    warn "$self lässt sich nicht ersetzen, es geht mit dieser Version weiter."
    return
  fi
  ok 'Script aktualisiert, es startet neu'
  rm -f -- "$temp"
  SETUP_UPDATED=1 exec bash "$self" "$@"
}

# ---------------------------------------------------------------- Abläufe

summary() {
  local name value
  step 'Zusammenfassung'
  info "Zielordner: $DIR"
  for name in "${VARS[@]}"; do
    value=${VAL[$name]}
    if [[ $name == M365_CLIENT_SECRET ]]; then value='(verdeckt)'; fi
    info "$name: $value"
  done
  printf '\n  Geplante Schritte:\n'
  if ! has_docker; then
    info '- Docker aus dem offiziellen Repository installieren'
  elif ! has_compose; then
    info '- Compose-Plugin aus dem Repository von Docker installieren, Docker bleibt unverändert'
  fi
  info '- docker-compose.yml und .env schreiben, abweichende Stände vorher sichern'
  info '- Image laden, Container starten und prüfen'
  if $DRY_RUN; then
    printf '\n  Probelauf: Es wurde nichts geändert.\n'
    exit 0
  fi
  if ! $YES; then
    echo
    confirm 'So ausführen?' j || { info 'Es wurde nichts geändert.'; exit 0; }
  fi
}

deploy() {
  local cmd status
  install_docker

  step 'Dateien schreiben'
  mkdir -p -- "$DIR" 2>/dev/null && [[ -w $DIR ]] ||
    die "In »$DIR« darf ich nicht schreiben." 'Wähl mit -d einen anderen Ordner oder ruf das Script mit sudo auf.'
  write_file "$DIR/docker-compose.yml" 644 "$(compose_file)"
  write_file "$DIR/.env" 600 "$(render_env)"

  step 'Starten'
  quiet 'Die Konfiguration ist ungültig.' compose config --quiet
  info 'Image wird geladen …'
  quiet "Das Image ${VAL[IMAGE]} lässt sich nicht laden. Ist es privat, melde dich zuerst mit »${DOCKER[*]} login« an." compose pull --quiet
  if ! compose --progress quiet up -d --wait --wait-timeout 90; then
    compose logs --tail 30 >&2 || true
    die 'Der Lizenzserver ist nicht gesund geworden.' 'Die Ursache steht in den Logzeilen oben.'
  fi

  step 'Kontrollieren'
  status=$(http_status "${VAL[PORT]}" 2>/dev/null) || status=
  [[ $status == 200 ]] || die "http://127.0.0.1:${VAL[PORT]}/healthz antwortet nicht mit 200, sondern mit »$status«." "$(compose logs --tail 30 2>&1)"
  ok "Der Lizenzserver antwortet auf Port ${VAL[PORT]}"

  cmd="${DOCKER[*]} compose"
  step 'Fertig'
  cat <<EOF
  Adresse:    ${VAL[BASE_URL]}
  Zielordner: $DIR

  Noch nötig, falls nicht schon geschehen:
  - Reverse-Proxy: ${VAL[BASE_URL]} an Port ${VAL[PORT]} weiterleiten und X-Forwarded-For setzen
  - Microsoft Entra: Umleitungs-URI ${VAL[BASE_URL]}/auth/callback eintragen
  - Backup: Volume ${PROJECT}_data sichern, darin liegen Lizenzen und Signaturschlüssel

  Befehle:
    cd $(printf %q "$DIR")
    $cmd pull && $cmd up -d   # aktualisieren
    $cmd logs -f              # Logs
    $cmd restart              # neu starten
    $cmd down                 # stoppen, Daten bleiben
EOF
}

uninstall() {
  step 'Deinstallieren'
  if $DRY_RUN; then
    info 'Probelauf: Die Container würden entfernt, Daten nur nach Eingabe des Projektnamens.'
    return
  fi
  confirm 'Container des Lizenzservers entfernen?' n || { info 'Es wurde nichts geändert.'; return; }
  printf '\n  Alle Lizenzen und der Signaturschlüssel bleiben erhalten.\n' >/dev/tty
  printf '  Um sie unwiderruflich zu löschen, tipp »%s« ein. Enter behält sie: ' "$PROJECT" >/dev/tty
  read_tty
  if [[ $REPLY == "$PROJECT" ]]; then
    compose --progress quiet down --volumes
    rm -f -- "$DIR/.env" "$DIR/docker-compose.yml"
    ok 'Container, Daten, .env und docker-compose.yml sind gelöscht'
    info 'Sicherungen (*.bak-*) im Zielordner bleiben liegen. Sie können den Clientschlüssel enthalten.'
  else
    compose --progress quiet down
    ok 'Container entfernt, Daten und Einstellungen sind noch da'
    info 'Wieder starten: Script aufrufen und »Aktualisieren« wählen.'
  fi
}

menu() {
  printf '\n%sVorhandene Installation in %s%s\n' "$BOLD" "$DIR" "$RESET"
  printf '  1) Aktualisieren\n  2) Einstellungen ändern\n  3) Status und Logs anzeigen\n  4) Deinstallieren\n  5) Beenden\n'
  while true; do
    printf '  Auswahl [1]: ' >/dev/tty
    read_tty
    case ${REPLY:-1} in
      1) collect missing; summary; deploy; return ;;
      2) collect all; summary; deploy; return ;;
      3) select_docker; compose ps; compose logs --tail 50; return ;;
      4) select_docker; uninstall; return ;;
      5) return ;;
    esac
    printf '  Bitte eine Zahl von 1 bis 5 eingeben.\n' >/dev/tty
  done
}

main() {
  local name file ours=false args=("$@")
  while (($#)); do
    case $1 in
      -d)
        [[ -n ${2-} ]] || die 'Nach -d fehlt der Ordner.'
        DIR=$2
        shift ;;
      -n) DRY_RUN=true ;;
      --yes) YES=true ;;
      -h | --help) usage; exit 0 ;;
      *) die "Unbekannte Option »$1«." 'Hilfe: ./setup.sh -h' ;;
    esac
    shift
  done
  if ! $YES && ! { : </dev/tty; } 2>/dev/null; then
    die 'Es gibt kein Terminal für die Fragen.' 'Starte das Script in einem Terminal oder mit --yes.'
  fi
  self_update "${args[@]}"
  DIR=$(realpath -m -- "$DIR")

  # Vorgaben, dann Umgebungsvariablen, dann die vorhandene Installation.
  load_env < <(env_example)
  VAL[BASE_URL]=
  for name in "${VARS[@]}"; do
    if [[ -n ${!name-} ]]; then VAL[$name]=${!name}; fi
  done
  if [[ -f $DIR/docker-compose.yml ]] && grep -qx "name: $PROJECT" "$DIR/docker-compose.yml"; then ours=true; fi
  if $ours && [[ -f $DIR/.env ]]; then
    [[ -r $DIR/.env ]] || die "»$DIR/.env« ist nicht lesbar." 'Ruf das Script mit sudo auf.'
    load_env <"$DIR/.env"
    INSTALLED_PORT=${VAL[PORT]}
  fi

  check_system
  check_other_install
  STEP=Einstellungen
  if [[ -n $INSTALLED_PORT ]]; then
    if ! $YES; then
      menu
      return
    fi
    collect missing
  else
    for file in docker-compose.yml .env; do
      if [[ ! -e $DIR/$file ]] || { $ours && [[ $file == docker-compose.yml ]]; }; then continue; fi
      if $YES; then die "In »$DIR« liegt schon eine fremde Datei $file." 'Wähl mit -d einen anderen Ordner.'; fi
      confirm "In »$DIR« liegt schon eine fremde Datei $file. Sichern und ersetzen?" n || die 'Abgebrochen.' 'Wähl mit -d einen anderen Ordner.'
    done
    collect all
  fi
  summary
  deploy
}

main "$@"
