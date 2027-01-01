import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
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
