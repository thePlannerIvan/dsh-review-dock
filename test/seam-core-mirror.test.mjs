import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { forAll, forAllAsync, gen } from './support/prop.mjs'
import * as pathsFacade from '../lib/paths.js'
import * as seamCore from '../lib/seam-core.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const DOCK_ROOT = resolve(HERE, '..')
const MIRROR_FILE = join(DOCK_ROOT, 'lib', 'seam-core.js')

function sha256File(filePath) {
  const bytes = readFileSync(filePath)
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') }
}

function firstDiffLine(bufA, bufB) {
  const linesA = bufA.toString('utf8').split('\n')
  const linesB = bufB.toString('utf8').split('\n')
  const limit = Math.max(linesA.length, linesB.length)
  for (let i = 0; i < limit; i += 1) {
    if (linesA[i] !== linesB[i]) return i + 1
  }
  return 0
}

function assertByteIdentical(coreFile, mirrorFile) {
  assert.equal(existsSync(coreFile), true, `missing canonical seam core: ${coreFile}`)
  assert.equal(existsSync(mirrorFile), true, `missing vendored mirror: ${mirrorFile}`)
  const a = sha256File(coreFile)
  const b = sha256File(mirrorFile)
  if (a.sha256 !== b.sha256 || !a.bytes.equals(b.bytes)) {
    const line = firstDiffLine(a.bytes, b.bytes)
    assert.fail([
      'Shared seam-core zero-drift guard FAILED (byte mismatch):',
      `  core:   ${coreFile} (${a.bytes.length} B, sha256=${a.sha256})`,
      `  mirror: ${mirrorFile} (${b.bytes.length} B, sha256=${b.sha256})`,
      `  first differing line: ${line}`,
      'Sync planners-review-core/scripts/lib/review-seam-core.mjs -> dsh-review-dock/lib/seam-core.js byte-identically.',
    ].join('\n'))
  }
  return a.sha256
}

function resolveSiblingCoreDir() {
  const envDir = process.env.DSH_REVIEW_CORE_DIR
  if (typeof envDir === 'string' && envDir.trim() !== '') {
    return { dir: resolve(envDir.trim()), explicit: true }
  }
  const candidates = [
    resolve(DOCK_ROOT, '../skills-library/00-system/planners-review-core'),
    resolve(DOCK_ROOT, '../../02-skills-library/00-system/planners-review-core'),
    resolve(DOCK_ROOT, '../02-skills-library/00-system/planners-review-core'),
  ]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'package.json')) && existsSync(join(dir, 'scripts', 'serve-review.mjs'))) {
      return { dir, explicit: false }
    }
  }
  return { dir: null, explicit: false }
}

test('vendored lib/seam-core.js has zero non-builtin imports and lib/paths.js delegates directly to it', () => {
  const src = readFileSync(MIRROR_FILE, 'utf8')
  const specifiers = [...src.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
  assert.ok(specifiers.length > 0)
  for (const spec of specifiers) {
    assert.ok(spec.startsWith('node:'), `lib/seam-core.js must only import node:* built-ins, found: ${spec}`)
  }

  assert.equal(pathsFacade.canRead, seamCore.canRead)
  assert.equal(pathsFacade.canWrite, seamCore.canWrite)
  assert.equal(pathsFacade.landingOf, seamCore.landingOf)
  assert.equal(pathsFacade.statusForReason, seamCore.statusForReason)

  // Verify lib/index.js consumes lib/seam-core.js instead of duplicating the 5 primitives
  const indexSrc = readFileSync(join(DOCK_ROOT, 'lib', 'index.js'), 'utf8')
  assert.match(indexSrc, /from '\.\/seam-core\.js'/)
  assert.doesNotMatch(indexSrc, /^const ASSET_MIME\s*=/m)
  assert.doesNotMatch(indexSrc, /^async function writeFileAtomic\b/m)
  assert.doesNotMatch(indexSrc, /^async function readBodyLimited\b/m)
  assert.doesNotMatch(indexSrc, /^function injectScript\b/m)
  assert.doesNotMatch(indexSrc, /^async function draftCollidesWithFeedback\b/m)
})

test('zero-drift comparator fails hard on any 1-byte mutation', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'dock-drift-check-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const mutated = join(tmp, 'mutated.js')
  const orig = readFileSync(MIRROR_FILE)
  const copy = Buffer.from(orig)
  copy[0] = copy[0] ^ 0x01
  writeFileSync(mutated, copy)
  assert.throws(() => assertByteIdentical(mutated, MIRROR_FILE), /zero-drift guard FAILED/)
})

const siblingCore = resolveSiblingCoreDir()

test(
  'zero-drift SHA-256 guard: dsh-review-dock/lib/seam-core.js === planners-review-core/scripts/lib/review-seam-core.mjs',
  { skip: siblingCore.dir === null && 'standalone offline mode: no sibling planners-review-core checkout found' },
  () => {
    const coreFile = join(siblingCore.dir, 'scripts', 'lib', 'review-seam-core.mjs')
    const digest = assertByteIdentical(coreFile, MIRROR_FILE)
    assert.match(digest, /^[0-9a-f]{64}$/)
  },
)

test('P1 (dock mirror): dangling directory symlinks, symlink loops, escapes, dirs, and root are never admitted', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dock-seam-p1-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const root = join(base, 'project')
  const outside = join(base, 'outside')
  mkdirSync(join(root, 'sub'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(root, 'index.html'), '<p>ok</p>')
  symlinkSync(join(outside, 'future-dir'), join(root, 'dangling-out'))
  symlinkSync(join(root, 'future-in'), join(root, 'dangling-in'))
  symlinkSync(join(root, 'loop-b'), join(root, 'loop-a'))
  symlinkSync(join(root, 'loop-a'), join(root, 'loop-b'))
  symlinkSync(outside, join(root, 'escape-dir'))

  await forAllAsync(
    gen.record({
      prefix: gen.oneOf(['dangling-out', 'dangling-in', 'loop-a', 'escape-dir']),
      tail: gen.relativePath({ minDepth: 1, maxDepth: 3 }),
    }),
    async ({ prefix, tail }) => {
      const target = `${prefix}/${tail}`
      assert.deepEqual(await seamCore.landingOf(root, target), { ok: false, reason: 'symlink' })
      assert.deepEqual(await seamCore.canWrite(root, target), { ok: false, reason: 'symlink' })
      assert.deepEqual(await seamCore.canRead(root, target), { ok: false, reason: 'symlink' })
    },
    { runs: 80, name: 'dock-p1-symlink-escape' },
  )

  assert.deepEqual(await seamCore.canWrite(root, 'sub'), { ok: false, reason: 'escape' })
  assert.deepEqual(await seamCore.canWrite(root, '.'), { ok: false, reason: 'escape' })
})

test('P2 (dock mirror): injectScript self-clean, atomicWrite cleanup, MIME union, and readBodyLimited cap', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dock-seam-p2-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))

  // Injection self-clean & zero $& corruption
  forAll(
    gen.record({
      payload: gen.string({ minLength: 1, maxLength: 16, alphabet: "ab$&'`12" }),
      form: gen.oneOf(['bare', 'src', 'inline', 'absent']),
    }),
    ({ payload, form }) => {
      const marker = '{{REVIEW_BRIDGE}}'
      const block = `<script>const x = ${JSON.stringify(payload)};</script>`
      const html = form === 'bare'
        ? `<html><body>${marker}</body></html>`
        : form === 'src'
          ? `<html><body><script src="${marker}"></script></body></html>`
          : form === 'inline'
            ? `<html><body><script>${marker}</script></body></html>`
            : '<html><body><p>plain</p></body></html>'
      const out = seamCore.injectScript(html, marker, block)
      assert.equal(out.includes(marker), false)
      assert.equal(out.includes(block), true)
      assert.equal((out.match(/<script\b/gi) ?? []).length, 1)
    },
    { runs: 80, name: 'dock-p2-inject' },
  )

  // Atomic write error leaves zero .tmp files
  const occupied = join(base, 'dir-target')
  mkdirSync(occupied)
  await assert.rejects(() => seamCore.writeFileAtomic(occupied, 'x'))
  assert.equal(readdirSync(base).some((name) => name.endsWith('.tmp')), false)

  // MIME includes .mov and .m4v
  assert.equal(seamCore.MIME['.mov'], 'video/quicktime')
  assert.equal(seamCore.MIME['.m4v'], 'video/x-m4v')

  // Bounded reader works identically on Web Request and Node stream
  const req = new Request('http://dsh.local/up', { method: 'POST', body: new Uint8Array([1, 2, 3, 4, 5]) })
  assert.deepEqual(await seamCore.readBodyLimited(req, 4), { tooLarge: true, bytes: 5 })
  const stream = Readable.from([Buffer.from([1, 2]), Buffer.from([3, 4, 5])])
  stream.headers = {}
  assert.deepEqual(await seamCore.readRawLimited(stream, 4), { tooLarge: true, bytes: 5 })
})

test('README, DEVELOPMENT, and SECURITY stay aligned with package version, ADR-0002, and hardened fences', () => {
  const pkg = JSON.parse(readFileSync(join(DOCK_ROOT, 'package.json'), 'utf8'))
  const readme = readFileSync(join(DOCK_ROOT, 'README.md'), 'utf8')
  const dev = readFileSync(join(DOCK_ROOT, 'DEVELOPMENT.md'), 'utf8')
  const sec = readFileSync(join(DOCK_ROOT, 'SECURITY.md'), 'utf8')

  assert.match(readme, new RegExp(`v${pkg.version.replace(/\./g, '\\.')}（当前版本）`), 'README current version must match package.json')
  assert.equal(readme.includes('submissionIdentity()'), false, 'README must not reference deleted submissionIdentity()')

  assert.equal(dev.includes('submissionIdentity()'), false, 'DEVELOPMENT.md must not document deleted submissionIdentity()')
  assert.equal(dev.includes('每个对话维护一个常驻轮询器'), false, 'DEVELOPMENT.md must document ref-counted poller disposal instead of permanent pollers')
  assert.match(dev, /lib\/seam-core\.js/, 'DEVELOPMENT.md must document vendored lib/seam-core.js mirror')
  assert.match(dev, /submissionId/, 'DEVELOPMENT.md must document outer envelope submissionId')
  assert.match(dev, /childNonce/, 'DEVELOPMENT.md must document cross-revision childNonce isolation')
  assert.match(dev, /wake-log\.jsonl/, 'DEVELOPMENT.md must document wake-log.jsonl fence')

  assert.match(sec, /wake-log\.jsonl/, 'SECURITY.md must document wake-log.jsonl fence')
  assert.match(sec, /悬空/, 'SECURITY.md must document dangling directory symlink rejection')
  assert.match(sec, /watch/, 'SECURITY.md must document watch realpath containment')
})

test('canonical terminology guard: runtime messages, tool descriptions, UI copy, tests, and docs avoid forbidden GLOSSARY terms', () => {
  const refusal = seamCore.admitWriteSync(tmpdir(), '../escape-target.json', 'feedback')
  assert.equal(refusal.ok, false)
  assert.equal(refusal.error.includes('围栏'), false, `refusal message must not use forbidden term: ${refusal.error}`)
  assert.match(refusal.error, /越出允许范围/)

  const forbiddenPattern = /审阅页|修订页|围栏|护栏|闸门|防线|功能开关|Storyline 工作台|核查工作台|ppt-hell|HyperFrames|review\s+pages?/i
  const selfPath = fileURLToPath(import.meta.url)
  const violations = []

  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '__pycache__') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (full === selfPath) continue
      if (!/\.(mjs|js|md|json|css|html|txt)$/i.test(entry.name) && entry.name !== 'NOTICE') continue
      let text = readFileSync(full, 'utf8')
      if (entry.name === 'GLOSSARY.md') {
        text = text
          .split('\n')
          .filter((line) => !line.trimStart().startsWith('_Avoid_:'))
          .join('\n')
      }
      const match = text.match(forbiddenPattern)
      if (match) {
        violations.push(`${full.slice(DOCK_ROOT.length + 1)}: matched "${match[0]}"`)
      }
    }
  }

  walk(DOCK_ROOT)
  assert.deepEqual(violations, [], `Forbidden GLOSSARY _Avoid_ terms found:\n${violations.join('\n')}`)
})
