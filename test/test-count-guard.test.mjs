import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DOCK_ROOT = path.resolve(HERE, '..')
const GUARD_CLI = path.join(HERE, 'support', 'test-count-guard.mjs')
const REAL_BASELINE = path.join(HERE, 'test-count-baseline.json')

function runGuard(args, options = {}) {
  return spawnSync(process.execPath, [GUARD_CLI, ...args], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    ...options,
  })
}

function createTempDockFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-test-count-guard-'))
  fs.mkdirSync(path.join(base, 'test'), { recursive: true })
  fs.writeFileSync(
    path.join(base, 'test', 'sample.test.mjs'),
    [
      "import assert from 'node:assert/strict'",
      "import test from 'node:test'",
      "test('case one', () => { assert.equal(1 + 1, 2) })",
      "test('case two', () => { assert.equal(2 * 3, 6) })",
      "test('case three', () => { assert.ok(true) })",
      '',
    ].join('\n'),
    'utf8',
  )
  const baselinePath = path.join(base, 'test', 'test-count-baseline.json')
  fs.writeFileSync(
    baselinePath,
    JSON.stringify(
      {
        schema_version: 'dock-test-count-baseline/1',
        min_files: 1,
        min_discovered: 3,
        min_run_passed: 3,
      },
      null,
      2,
    ),
    'utf8',
  )
  return { base, baselinePath }
}

test('test-count-guard passes --check and --run when discovered and passed counts meet baseline', () => {
  const { base, baselinePath } = createTempDockFixture()
  try {
    const chk = runGuard(['--root', base, '--baseline', baselinePath, '--check', '--json'])
    assert.equal(chk.status, 0, `expected --check exit 0: ${chk.stderr}\n${chk.stdout}`)
    const chkJson = JSON.parse(chk.stdout)
    assert.equal(chkJson.ok, true)
    assert.equal(chkJson.files, 1)
    assert.equal(chkJson.discovered, 3)

    const runRes = runGuard(['--root', base, '--baseline', baselinePath, '--run', '--json'])
    assert.equal(runRes.status, 0, `expected --run exit 0: ${runRes.stderr}\n${runRes.stdout}`)
    const runJson = JSON.parse(runRes.stdout)
    assert.equal(runJson.ok, true)
    assert.equal(runJson.run_passed, 3)
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test('test-count-guard blocks commented-out tests in --check and skipped tests in --run without mutating baseline', () => {
  const { base, baselinePath } = createTempDockFixture()
  try {
    const sampleFile = path.join(base, 'test', 'sample.test.mjs')
    const orig = fs.readFileSync(sampleFile, 'utf8')

    // 1. Comment out one test -> --check fails non-zero
    fs.writeFileSync(
      sampleFile,
      orig.replace("test('case three', () => { assert.ok(true) })", "// test('case three', () => { assert.ok(true) })"),
      'utf8',
    )
    const failCheck = runGuard(['--root', base, '--baseline', baselinePath, '--check', '--json'])
    assert.notEqual(failCheck.status, 0, 'commenting out a test must fail --check')
    const failCheckJson = JSON.parse(failCheck.stdout)
    assert.equal(failCheckJson.ok, false)

    // Baseline on disk remains untouched
    const unchanged = JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
    assert.equal(unchanged.min_discovered, 3)

    // 2. Skip one test -> static --check passes, live --run fails non-zero because run_passed < min_run_passed
    fs.writeFileSync(
      sampleFile,
      orig.replace("test('case three', () => { assert.ok(true) })", "test('case three', { skip: 'sneaky' }, () => { assert.ok(true) })"),
      'utf8',
    )
    const failRun = runGuard(['--root', base, '--baseline', baselinePath, '--run', '--json'])
    assert.notEqual(failRun.status, 0, 'skipping a test below min_run_passed must fail --run')
    const failRunJson = JSON.parse(failRun.stdout)
    assert.equal(failRunJson.ok, false)
    assert.equal(failRunJson.run_passed, 2)

    // 3. Explicit --update-baseline --run updates baseline intentionally
    const upd = runGuard(['--root', base, '--baseline', baselinePath, '--update-baseline', '--run', '--json'])
    assert.equal(upd.status, 0, `--update-baseline failed: ${upd.stderr}\n${upd.stdout}`)
    const updated = JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
    assert.equal(updated.min_run_passed, 2)
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test('dsh-review-dock baseline locks >= 169 passing tests and npm test enforces the watermark guard', () => {
  assert.equal(fs.existsSync(REAL_BASELINE), true, 'missing test/test-count-baseline.json')
  const baseline = JSON.parse(fs.readFileSync(REAL_BASELINE, 'utf8'))
  assert.ok(baseline.min_files >= 30, `expected min_files >= 30, got ${baseline.min_files}`)
  assert.ok(baseline.min_discovered >= 165, `expected min_discovered >= 165, got ${baseline.min_discovered}`)
  assert.ok(baseline.min_run_passed >= 169, `expected min_run_passed >= 169, got ${baseline.min_run_passed}`)

  const pkg = JSON.parse(fs.readFileSync(path.join(DOCK_ROOT, 'package.json'), 'utf8'))
  assert.match(pkg.scripts?.test ?? '', /test-count-guard\.mjs\s+--run/, 'package.json scripts.test must invoke test-count-guard.mjs --run')

  const chk = runGuard(['--root', DOCK_ROOT, '--check', '--json'])
  assert.equal(chk.status, 0, `dock static test count check failed: ${chk.stderr}\n${chk.stdout}`)
  const payload = JSON.parse(chk.stdout)
  assert.equal(payload.ok, true)
  assert.ok(payload.discovered >= baseline.min_discovered)
})
