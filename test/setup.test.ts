import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const script = readFileSync('setup.sh', 'utf8')
const embedded = (name: string) => script.split(`${name}() {\n  cat <<'EOF'\n`)[1]!.split('EOF\n')[0]!

test('setup.sh embeds the current docker-compose.yml and .env.example', () => {
  assert.equal(embedded('compose_file'), readFileSync('docker-compose.yml', 'utf8'))
  assert.equal(embedded('env_example'), readFileSync('.env.example', 'utf8'))
})

test('.env.example, docker-compose.yml and setup.sh know the same variables', () => {
  const names = (text: string, pattern: RegExp) => [...new Set([...text.matchAll(pattern)].map((m) => m[1]!))].sort()
  const example = names(readFileSync('.env.example', 'utf8'), /^([A-Z0-9_]+)=/gm)
  assert.deepEqual(names(readFileSync('docker-compose.yml', 'utf8'), /\$\{([A-Z0-9_]+)/g), example)
  assert.deepEqual(/^VARS=\((.*)\)$/m.exec(script)![1]!.split(' ').sort(), example)
})

test('setup.sh writes values into .env that it reads back unchanged', () => {
  const functions = script.replace(/^main "\$@"$/m, '').replace(/^trap .*$/gm, '')
  const values = ['a$b ${C} #x "q" \'k\' \\n \\ %z`w`!', '\\', '"', "'", 'plain~value.1', '$(id)']
  for (const value of values) {
    const out = execFileSync('bash', ['-c', `${functions}\nunquote "$(quote "$V")"`], { env: { ...process.env, V: value } })
    assert.equal(out.toString(), value)
  }
  const unquote = (v: string) => execFileSync('bash', ['-c', `${functions}\nunquote "$V"`], { env: { ...process.env, V: v } }).toString()
  assert.equal(unquote('abc # Kommentar'), 'abc')
  assert.equal(unquote(`'a\\b $c'`), 'a\\b $c')
})

test('setup.sh replaces itself with a complete new version only', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'zorma setup-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const [self, online, bin] = [join(dir, 'setup.sh'), join(dir, 'online'), mkdtempSync(join(dir, 'bin-'))]
  // Stand-in for the download: curl -fsSL --max-time 15 -o FILE URL
  writeFileSync(join(bin, 'curl'), `#!/bin/bash\ncp '${online}' "$5"\n`, { mode: 0o755 })
  writeFileSync(join(bin, 'wget'), '#!/bin/bash\nexit 1\n', { mode: 0o755 })
  const newer = script.replace('\n', '\necho "NEW:$*"\n')
  // BASE_URL is invalid, so the run ends before it changes anything.
  const start = (published: string | null, ...args: string[]) => {
    writeFileSync(self, script)
    chmodSync(self, 0o750)
    rmSync(online, { force: true })
    if (published !== null) writeFileSync(online, published)
    const { stdout } = spawnSync('bash', [self, '--yes', '-d', join(dir, 'my app'), ...args],
      { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, BASE_URL: 'x' } })
    return { stdout, replaced: readFileSync(self, 'utf8') !== script }
  }

  const updated = start(newer)
  assert.ok(updated.replaced)
  assert.match(updated.stdout, new RegExp(`NEW:--yes -d ${dir}/my app`))
  assert.equal(updated.stdout.match(/Neue Version/g)!.length, 1, 'no second search after the restart')
  assert.equal(statSync(self).mode & 0o777, 0o750)

  for (const [published, message] of [
    [script, /ist aktuell/], [null, /fehlgeschlagen/], ['<html>', /unvollständig/], [newer.slice(0, 9000), /unvollständig/],
  ] as const) {
    const run = start(published)
    assert.match(run.stdout, message)
    assert.match(run.stdout, /System prüfen/, 'goes on with the old version')
    assert.ok(!run.replaced)
  }
  assert.ok(!start(newer, '-n').replaced, 'a dry run changes nothing')
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.new')), [])
})
