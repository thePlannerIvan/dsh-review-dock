#!/usr/bin/env node
/**
 * Lightweight zero-dependency Test Count Watermark Guard for `dsh-review-dock`.
 *
 * Usage:
 *   node test/support/test-count-guard.mjs [--check] [--run] [--update-baseline] [--root <dir>] [--baseline <path>] [--json]
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_ROOT = path.resolve(HERE, '..', '..')
export const BASELINE_SCHEMA_VERSION = 'dock-test-count-baseline/1'

export function stripJsCommentsAndStrings(source) {
  let out = ''
  let i = 0
  const n = source.length
  const templateDepthStack = []

  while (i < n) {
    const ch = source[i]
    const next = source[i + 1]

    if (ch === '/' && next === '/') {
      i += 2
      while (i < n && source[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n'
        i += 1
      }
      i += 2
      out += ' '
      continue
    }
    if (ch === "'" || ch === '"') {
      const quote = ch
      out += quote
      i += 1
      while (i < n && source[i] !== quote && source[i] !== '\n') {
        if (source[i] === '\\') {
          if (source[i + 1] === '\n') out += '\n'
          i += 2
          continue
        }
        i += 1
      }
      if (i < n && source[i] === quote) {
        out += quote
        i += 1
      }
      continue
    }
    if (ch === '`') {
      out += '`'
      i += 1
      let enteredExpr = false
      while (i < n && source[i] !== '`') {
        if (source[i] === '\\') {
          if (source[i + 1] === '\n') out += '\n'
          i += 2
          continue
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          out += ' '
          templateDepthStack.push(1)
          i += 2
          enteredExpr = true
          break
        }
        if (source[i] === '\n') out += '\n'
        i += 1
      }
      if (!enteredExpr && i < n && source[i] === '`') {
        out += '`'
        i += 1
      }
      continue
    }
    if (templateDepthStack.length > 0) {
      if (ch === '{') {
        templateDepthStack[templateDepthStack.length - 1] += 1
        out += ch
        i += 1
        continue
      }
      if (ch === '}') {
        templateDepthStack[templateDepthStack.length - 1] -= 1
        if (templateDepthStack[templateDepthStack.length - 1] === 0) {
          templateDepthStack.pop()
          out += ' '
          i += 1
          let resumedExpr = false
          while (i < n && source[i] !== '`') {
            if (source[i] === '\\') {
              if (source[i + 1] === '\n') out += '\n'
              i += 2
              continue
            }
            if (source[i] === '$' && source[i + 1] === '{') {
              templateDepthStack.push(1)
              i += 2
              resumedExpr = true
              break
            }
            if (source[i] === '\n') out += '\n'
            i += 1
          }
          if (!resumedExpr && i < n && source[i] === '`') {
            out += '`'
            i += 1
          }
          continue
        }
      }
    }

    out += ch
    i += 1
  }
  return out
}

export function countTestsInFile(rawText) {
  const stripped = stripJsCommentsAndStrings(rawText)
  // Exclude wrapper arrow definitions like `const coreTest = (name, fn) => test(`
  const withoutWrappers = stripped.replace(/=>\s*test\s*\(/g, '=> (')
  const matches = withoutWrappers.match(
    /(?:^|[^.\w$])(?:test|it|(?:core|parity|integration|annotate|browser)Test)\s*\(|\bt\.test\s*\(/gm,
  )
  return matches ? matches.length : 0
}

export function discoverDockTests(dockRoot) {
  const testDir = path.join(dockRoot, 'test')
  if (!fs.existsSync(testDir) || !fs.statSync(testDir).isDirectory()) {
    return { files: 0, discovered: 0, relFiles: [] }
  }
  const relFiles = fs
    .readdirSync(testDir)
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => path.posix.join('test', name))

  let discovered = 0
  for (const rel of relFiles) {
    const raw = fs.readFileSync(path.join(dockRoot, rel), 'utf8')
    discovered += countTestsInFile(raw)
  }
  return { files: relFiles.length, discovered, relFiles }
}

function stripAnsi(text) {
  return String(text ?? '').replace(/\x1B\[[0-9;]*[A-Za-z]/g, '')
}

function parseNodeTestPassed(stdout, stderr) {
  const combined = stripAnsi(`${stdout ?? ''}\n${stderr ?? ''}`)
  const matches = [...combined.matchAll(/^(?:ℹ|#)\s+pass\s+(\d+)\s*$/gm)]
  if (matches.length > 0) {
    return Number(matches[matches.length - 1][1])
  }
  return 0
}

function resolveGlobalNodeModules() {
  const cleanEnv = { ...process.env }
  delete cleanEnv.npm_config_prefix
  delete cleanEnv.NPM_CONFIG_PREFIX
  const proc = spawnSync('npm', ['root', '-g'], { encoding: 'utf8', env: cleanEnv })
  const candidate = proc.status === 0 ? (proc.stdout ?? '').trim() : ''
  return candidate && fs.existsSync(candidate) ? candidate : ''
}

export function evaluateDockTestCounts({
  dockRoot = DEFAULT_ROOT,
  baselinePath = null,
  doRun = false,
  updateBaseline = false,
  streamOutput = false,
} = {}) {
  const root = path.resolve(dockRoot)
  const resolvedBaseline = baselinePath
    ? path.resolve(baselinePath)
    : path.join(root, 'test', 'test-count-baseline.json')

  let baseline = null
  if (fs.existsSync(resolvedBaseline)) {
    baseline = JSON.parse(fs.readFileSync(resolvedBaseline, 'utf8'))
  } else if (updateBaseline) {
    baseline = {
      schema_version: BASELINE_SCHEMA_VERSION,
      min_files: 0,
      min_discovered: 0,
      min_run_passed: 0,
    }
  } else {
    throw new Error(`Test count baseline file not found: ${resolvedBaseline}`)
  }

  const disc = discoverDockTests(root)
  let runOk = true
  let runPassed = 0
  let runError = ''

  if (doRun) {
    if (disc.relFiles.length === 0) {
      runOk = false
      runError = 'No test/*.test.mjs files found'
    } else {
      const childEnv = { ...process.env, CI: '1', NO_COLOR: '1' }
      const globalModules = resolveGlobalNodeModules()
      if (!childEnv.NODE_PATH && globalModules) {
        childEnv.NODE_PATH = globalModules
      }
      delete childEnv.NODE_TEST_CONTEXT
      delete childEnv.FORCE_COLOR

      const proc = spawnSync(process.execPath, ['--test', ...disc.relFiles], {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        env: childEnv,
      })
      if (streamOutput) {
        if (proc.stdout) process.stdout.write(proc.stdout)
        if (proc.stderr) process.stderr.write(proc.stderr)
      }
      runPassed = parseNodeTestPassed(proc.stdout, proc.stderr)
      if (proc.status !== 0) {
        runOk = false
        runError = `node --test exited with status ${proc.status ?? 1}`
      }
    }
  }

  const regressions = []
  if (updateBaseline) {
    if (doRun && !runOk) {
      regressions.push({ kind: 'execution_failed', message: runError })
    } else {
      baseline.schema_version = BASELINE_SCHEMA_VERSION
      baseline.min_files = disc.files
      baseline.min_discovered = disc.discovered
      if (doRun) {
        baseline.min_run_passed = runPassed
      } else if (!Number.isInteger(baseline.min_run_passed) || baseline.min_run_passed <= 0) {
        baseline.min_run_passed = disc.discovered
      }
      fs.mkdirSync(path.dirname(resolvedBaseline), { recursive: true })
      fs.writeFileSync(resolvedBaseline, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8')
    }
  } else {
    const minFiles = Number(baseline.min_files ?? 0)
    const minDiscovered = Number(baseline.min_discovered ?? 0)
    const minRunPassed = Number(baseline.min_run_passed ?? 0)

    if (disc.files < minFiles) {
      regressions.push({
        kind: 'files_below_baseline',
        baseline: minFiles,
        actual: disc.files,
        message: `test file count dropped below baseline (${disc.files} < ${minFiles})`,
      })
    }
    if (disc.discovered < minDiscovered) {
      regressions.push({
        kind: 'discovered_below_baseline',
        baseline: minDiscovered,
        actual: disc.discovered,
        message: `discovered test count dropped below baseline (${disc.discovered} < ${minDiscovered})`,
      })
    }
    if (doRun) {
      if (!runOk) {
        regressions.push({ kind: 'execution_failed', message: runError })
      } else if (runPassed < minRunPassed) {
        regressions.push({
          kind: 'run_passed_below_baseline',
          baseline: minRunPassed,
          actual: runPassed,
          message: `executed passed test count dropped below baseline (${runPassed} < ${minRunPassed})`,
        })
      }
    }
  }

  return {
    ok: regressions.length === 0,
    files: disc.files,
    min_files: baseline.min_files ?? 0,
    discovered: disc.discovered,
    min_discovered: baseline.min_discovered ?? 0,
    ...(doRun ? { run_ok: runOk, run_passed: runPassed } : {}),
    min_run_passed: baseline.min_run_passed ?? 0,
    regressions,
  }
}

function main() {
  const argv = process.argv.slice(2)
  let dockRoot = DEFAULT_ROOT
  let baselinePath = null
  let doRun = false
  let updateBaseline = false
  let asJson = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--check') {
      /* default */
    } else if (arg === '--run') {
      doRun = true
    } else if (arg === '--update-baseline') {
      updateBaseline = true
    } else if (arg === '--json') {
      asJson = true
    } else if (arg === '--root' && argv[i + 1]) {
      dockRoot = path.resolve(argv[++i])
    } else if (arg === '--baseline' && argv[i + 1]) {
      baselinePath = path.resolve(argv[++i])
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  const res = evaluateDockTestCounts({
    dockRoot,
    baselinePath,
    doRun,
    updateBaseline,
    streamOutput: doRun && !asJson,
  })

  if (asJson) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
  } else if (res.ok) {
    const runSegment = doRun ? `, run_passed=${res.run_passed} (min ${res.min_run_passed})` : ''
    process.stdout.write(
      `PASS [test-count-guard]: files=${res.files} (min ${res.min_files}), discovered=${res.discovered} (min ${res.min_discovered})${runSegment}\n`,
    )
  } else {
    for (const r of res.regressions) {
      process.stderr.write(`FAIL [test-count-guard]: ${r.message}\n`)
    }
  }

  process.exit(res.ok ? 0 : 1)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
