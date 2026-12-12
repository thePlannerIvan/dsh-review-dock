/**
 * Host half of dsh-review-dock (ADR-0001: zero business payload semantics).
 *
 * Registers `/api/review.*` under Connection's `/api` auth fence and exposes
 * the `review_open` tool: serves surface HTML (with bridge/annotate inlined),
 * relays project assets, writes feedback/draft verbatim, runs trusted Core
 * command backends, and verifies wake delivery.
 */

import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, createReadStream, existsSync } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  ACTIONS,
  BRIDGE_API,
  actionRoutes,
  actionsForCapability,
  optionalBridgeApi,
  requiredBridgeApi,
  servedActions,
} from './action-table.js'
import {
  STALE_HOST_CODE,
  STALE_HOST_REASON,
  admitWrite as admitWriteCore,
  canRead,
  createBuildFingerprintTracker,
  injectScript,
  isReadOnlyCommandPayload,
  landingOf,
  mimeForPath,
  pathsCollide,
  readBodyLimited,
  staleHostFailure,
  statusForReason,
  writeFileAtomic,
} from './seam-core.js'
import { createSurfaceRegistry } from './surfaces.js'
import { isConflict, probeResponder, startupLine } from './reconcile.js'

/** Package identity, reported to the loader. */
const name = 'dsh-review-dock'

/** Hard dependency: without the tool registry there is no way in. */
const inject = ['tools']

const LIB_DIR = fileURLToPath(new URL('.', import.meta.url))
const dockBuildTracker = createBuildFingerprintTracker()
const dockSeamSlot = dockBuildTracker.pinFile(join(LIB_DIR, 'seam-core.js'))
dockBuildTracker.pinFiles([
  join(LIB_DIR, 'index.js'),
  join(LIB_DIR, 'action-table.js'),
  join(LIB_DIR, 'surfaces.js'),
  join(LIB_DIR, 'reconcile.js'),
  join(LIB_DIR, 'paths.js'),
  join(LIB_DIR, 'client.js'),
])
const coreExtraKeysByRoot = new Map()
const loadedRunnersByCoreRoot = new Map()
const combinedLoadedHashCache = new Map()

function ensureCoreKeySet(coreRoot) {
  let keySet = coreExtraKeysByRoot.get(coreRoot)
  if (keySet === undefined) {
    keySet = new Set()
    const coreSeamPath = join(coreRoot, 'scripts', 'lib', 'review-seam-core.mjs')
    if (dockSeamSlot !== null && existsSync(coreSeamPath)) {
      const mirrorRec = dockBuildTracker.pinFile(coreSeamPath, {
        key: `mirror:seam-core:${coreSeamPath}`,
        loadedHash: dockSeamSlot.loadedHash,
        base: false,
      })
      if (mirrorRec !== null) keySet.add(mirrorRec.key)
    }
    for (const rel of [
      ['scripts', 'lib', 'review-seam-core.mjs'],
      ['scripts', 'lib', 'review-command.mjs'],
      ['scripts', 'review-host.mjs'],
      ['scripts', 'validate-surface.mjs'],
      ['scripts', 'serve-review.mjs'],
    ]) {
      const rec = dockBuildTracker.pinFile(join(coreRoot, ...rel), { base: false })
      if (rec !== null) keySet.add(rec.key)
    }
    coreExtraKeysByRoot.set(coreRoot, keySet)
  }
  return keySet
}

// ── the surface bridge ──────────────────────────────────────────────────────
//
//   GET  /api/review.current?sessionId=            → this session's opened surfaces
//   GET  /api/review.surface?surface=<abs json>   → its meta (id/title/capabilities/wake mode)
//   GET  /api/review.page?surface=<abs json>      → its entry HTML, with the bridge injected
//   GET  /api/review.bridge                       → the public module's review-bridge.js
//   GET  /api/review.actions                      → what the page may ask the Host to do
//   (the action routes — asset/write/draft/draftRead/command/wake/upload — are
//    registered from the one table in lib/action-table.js; see actionRoutes())
const ROUTE_CURRENT = '/api/review.current'
const ROUTE_SURFACE = '/api/review.surface'
const ROUTE_PAGE = '/api/review.page'
const ROUTE_BRIDGE = '/api/review.bridge'
const ROUTE_ACTIONS = '/api/review.actions'

/**
 * The one marker a surface entry must contain. A page served without the bridge
 * is a dead surface page, so the page route refuses rather than serve one.
 */
const BRIDGE_PLACEHOLDER = '{{REVIEW_BRIDGE}}'

/** Check whether a bridge source mentions a required/optional API symbol (derived from action-table.js). */
function bridgeMentions(source, name) {
  return new RegExp(`\\b${name}\\b`).test(source)
}

function missingBridgeApi(source) {
  return requiredBridgeApi().filter((name) => !bridgeMentions(source, name))
}

/** Required names an optional column did not find — capability degradation, said out loud. */
function missingOptionalBridgeApi(source) {
  return optionalBridgeApi().filter((name) => !bridgeMentions(source, name))
}

/** Track recent entry-file owners (30m TTL) to warn when two surfaces target the same entry. */
const ENTRY_OWNERS = new Map()
const ENTRY_OWNER_TTL_MS = 30 * 60 * 1000

/** The public module that owns the bridge, and where we look for it. */
const REVIEW_CORE_PACKAGE = 'planners-review-core'
const BRIDGE_RELATIVE = ['assets', 'review-bridge.js']
const ANNOTATE_RELATIVE = ['assets', 'annotate', 'annotate.js']
const ANNOTATE_PLACEHOLDER = '{{REVIEW_ANNOTATE}}'

/** Contract version expected by this Host; mismatches emit a warning rather than hard-blocking. */
const CONTRACT_VERSION = 'review-surface/2.0.0'

/** Read package version once from package.json for `init.host.version`. */
let packageVersionPromise = null
function packageVersion() {
  packageVersionPromise ??= readFile(new URL('../package.json', import.meta.url), 'utf8')
    .then((text) => {
      const version = JSON.parse(text)?.version
      return typeof version === 'string' ? version : ''
    })
    .catch(() => '')
  return packageVersionPromise
}

/** Short model-facing prompt section nudging human review to `review_open` (order after TOOL_REPORT). */
const PROMPT_SECTION_NAME = 'tool:review_open'
const PROMPT_SECTION_ORDER = 2950
const PROMPT_SECTION_TEXT = [
  'When work needs human review, judgment, correction, approval, or a choice — content, copy, layout, design, pages, a rendered artifact, or a set of options — open a review surface in the right sidebar instead of asking for it in chat.',
  'When the deliverable is already an HTML file, do not author a page: run `planners-review-core`\'s `scripts/open-artifact.mjs --entry <artifact.html>` — it writes the surface beside the artifact with `"annotate": true`, so the human can edit text in place, click elements, or drag a region. Otherwise author a `review-surface.json` following the same skill (its validator is the authority), then call `review_open` with the surface file\'s absolute path. A bare `{{REVIEW_BRIDGE}}` line is the canonical injection point but is no longer required: this Host appends the bridge before `</body>` when it is missing.',
  'The page owns what is reviewed, how it is shown, and what a decision means; the dock only displays it, serves its bytes, writes the files the surface declares, and wakes you on submission.',
  'An opened surface is not a decision — do not act on it until the human\'s submission wakes you.',
].join(' ')

/**
 * The write that a later wake belongs to, keyed by (session, surface).
 *
 * ADR-0001 + ADR-0002: the Host never peeks at business payload keys. When a
 * page provides an explicit outer-envelope `submissionId`, retries of the same
 * edit batch share one identity regardless of payload bytes; when omitted
 * (legacy 1-arg `write(payload)`), identity is derived purely from the opaque
 * serialized bytes.
 */
const lastSubmission = new Map()

function explicitSubmissionOf(sessionId, surfaceFile, explicitSubmissionId) {
  const trimmed = typeof explicitSubmissionId === 'string' ? explicitSubmissionId.trim() : ''
  if (trimmed === '') return ''
  return createHash('sha256')
    .update(`${sessionId}\u0000${surfaceFile}\u0000explicit:${trimmed}`)
    .digest('hex')
    .slice(0, 32)
}

/** Identity of one submission: explicit outer envelope id if present, else opaque raw bytes. */
function submissionOf(sessionId, surfaceFile, serialized, explicitSubmissionId) {
  const explicit = explicitSubmissionOf(sessionId, surfaceFile, explicitSubmissionId)
  if (explicit !== '') return explicit
  return createHash('sha256')
    .update(`${sessionId}\u0000${surfaceFile}\u0000bytes:${serialized}`)
    .digest('hex')
    .slice(0, 32)
}

/** Capabilities provided directly by this Host (`command` is delegated to Core). */
const HOST_CAPABILITIES = ['asset-upload', 'draft']

/**
 * Cached bridge symbol sets and raw core asset texts, keyed by `(file, mtimeMs, size)`
 * so any in-place edit invalidates immediately while unchanged requests avoid disk reads.
 */
const bridgeNameCache = new Map()
const coreTextCache = new Map()
const coreFileCache = new Map()
const CORE_FILE_CACHE_TTL_MS = 2000

async function readCoreTextCached(choice) {
  const key = `${choice.file}\u0000${String(choice.mtimeMs)}\u0000${String(choice.size)}`
  const cached = coreTextCache.get(key)
  if (cached !== undefined) return cached
  const text = await readFile(choice.file, 'utf8')
  coreTextCache.set(key, text)
  if (coreTextCache.size > 16) coreTextCache.delete(coreTextCache.keys().next().value)
  return text
}

/** Resolve bridge file and its supported API names (`names === null` if no bridge found). */
async function bridgeProvidedActions(configured) {
  const choice = await resolveBridgeFile(configured)
  if (choice.file === null) return { file: null, mtimeMs: 0, size: 0, names: null }
  const { file, mtimeMs, size } = choice
  const key = `${file}\u0000${String(mtimeMs)}\u0000${String(size)}`
  const cached = bridgeNameCache.get(key)
  if (cached !== undefined) return { file, mtimeMs, size, names: cached }
  const source = await readCoreTextCached(choice).catch(() => '')
  const names = new Set(BRIDGE_API.filter((name) => bridgeMentions(source, name)))
  bridgeNameCache.set(key, names)
  if (bridgeNameCache.size > 16) bridgeNameCache.delete(bridgeNameCache.keys().next().value)
  return { file, mtimeMs, size, names }
}

/** Does this bridge provide every bridge action one capability needs? */
function bridgeCarries(provided, capability) {
  const needed = actionsForCapability(capability)
  if (needed.length === 0) return false
  if (provided === null) return HOST_CAPABILITIES.includes(capability)
  return needed.every((name) => provided.has(name))
}

/**
 * Single authoritative capability intersection: host support ∩ bridge actions ∩
 * surface declaration ∩ Core command acceptance (cached by full input key).
 */
const capabilityCache = new Map()

async function capabilitiesOf(surface, configured, logger) {
  const data = surface?.data ?? {}
  const bridge = await bridgeProvidedActions(configured)
  const key = [
    String(surface?.file ?? ''),
    JSON.stringify(Array.isArray(data.capabilities) ? data.capabilities : null),
    String(data.command_backend ?? ''),
    String(configured ?? ''),
    String(process.env.DSH_REVIEW_CORE_DIR ?? ''),
    String(bridge.file ?? ''),
    String(bridge.mtimeMs),
    String(bridge.size),
  ].join('\u0000')
  const cached = capabilityCache.get(key)
  if (cached !== undefined) return cached
  const declaredCommand = Array.isArray(data.capabilities) && data.capabilities.includes('command')
  const computed = computeCapabilities(data, bridge.names, configured, logger).then(
    (result) => {
      if (declaredCommand && !result.includes('command')) capabilityCache.delete(key)
      return result
    },
    (error) => {
      capabilityCache.delete(key)
      throw error
    },
  )
  capabilityCache.set(key, computed)
  if (capabilityCache.size > 64) capabilityCache.delete(capabilityCache.keys().next().value)
  return computed
}

async function computeCapabilities(data, provided, configured, logger) {
  const declared = Array.isArray(data?.capabilities)
    ? data.capabilities.filter((value) => typeof value === 'string')
    : []
  const available = new Set()
  for (const capability of HOST_CAPABILITIES) {
    if (bridgeCarries(provided, capability)) available.add(capability)
  }
  if (declared.includes('command') && bridgeCarries(provided, 'command') && await commandRunsHere(data, configured, logger)) {
    available.add('command')
  }
  return declared.filter((value) => available.has(value))
}

/**
 * Ask `planners-review-core` whether this command backend is one it runs.
 *
 * The Core owns the backend vocabulary; this Host only asks. A failure here is a
 * dropped capability, and it leaves a logger warning instead of a blank catch.
 */
async function commandRunsHere(data, configured, logger) {
  try {
    const runner = await resolveCommandModule(configured)
    if (typeof runner.runBrowserCommand !== 'function') {
      noteCommandDrop(data, new Error('runner lacks runBrowserCommand'), logger)
      return false
    }
    const enabled = runner.commandEnabled(data)
    if (!enabled) noteCommandDrop(data, new Error('Core does not enable this command backend'), logger)
    return enabled
  } catch (error) {
    noteCommandDrop(data, error, logger)
    return false
  }
}

/**
 * Why a capability is not usable, in words that name the missing declaration.
 * The two causes are different promises and must not share one sentence: the
 * page forgot to declare it, or the Host cannot do it right now.
 * @returns a refusal sentence, or '' when the capability IS usable.
 */
function capabilityRefusal(surface, capabilities, capability) {
  if (capabilities.includes(capability)) return ''
  const declared = Array.isArray(surface?.data?.capabilities) ? surface.data.capabilities : []
  if (!declared.includes(capability)) return `这个 surface 没有声明 ${capability} 能力`
  const because = capability === 'command' ? '桥或 planners-review-core 不提供' : '当前这份桥不提供它要的动作'
  return `宿主当前做不到 ${capability}（${because}）`
}

/** How often the panel asks whether the Agent has opened a different surface. */
const CURRENT_POLL_MS = 2000

function apiJson(status, value) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** Read an optional service via `ctx.get(name)` or direct property without throwing. */
function serviceOf(ctx, name) {
  try {
    const viaGet = ctx?.get?.(name)
    if (viaGet !== undefined) return viaGet
  } catch {
    /* not visible through get(); fall back to the injected property */
  }
  return ctx?.[name]
}

function apiText(status, text, type) {
  return new Response(text, {
    status,
    headers: { 'content-type': type ?? 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function surfaceError(status, message) {
  const error = new Error(message)
  error.status = status
  return error
}

/**
 * Load a surface via `loadSurface()`, mapping validation failures to 400 and
 * path-fence refusals (escape / symlink / missing project_root) to 403 / 404.
 */
async function withSurface(surfacePath, fn, { includeOk = false, errorCode = '' } = {}) {
  let surface
  try {
    surface = await loadSurface(surfacePath)
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 400
    const body = {
      ...(includeOk ? { ok: false } : {}),
      ...(errorCode !== '' ? { code: errorCode } : {}),
      error: error?.message ?? String(error),
    }
    return apiJson(status, body)
  }
  return fn(surface)
}

async function isFile(path) {
  try {
    const info = await stat(path)
    return info.isFile()
  } catch {
    return false
  }
}

/**
 * Read and shape-check one `review-surface.json`. The Host deliberately knows
 * only these fields: it serves `dir` and `entry`, writes `feedback` verbatim,
 * and says `wake` to the model. Everything
 * about what is being reviewed belongs to the Skill.
 * @param surfacePath - absolute path of the surface file.
 * @returns the resolved surface, or throws a message the route returns as 400.
 */
async function loadSurface(surfacePath) {
  if (typeof surfacePath !== 'string' || surfacePath === '' || !isAbsolute(surfacePath)) {
    throw new Error('surface 必须是 review-surface.json 的绝对路径')
  }
  let canonicalPath
  try {
    canonicalPath = await realpath(surfacePath)
  } catch {
    const resolved = resolve(surfacePath)
    canonicalPath = await realpath(resolved).catch(() => resolved)
  }
  if (!(await isFile(canonicalPath))) throw new Error(`surface 文件不存在：${surfacePath}`)
  let data
  try {
    data = JSON.parse(await readFile(canonicalPath, 'utf8'))
  } catch (error) {
    throw new Error(`surface 不是合法 JSON：${error?.message ?? String(error)}`)
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('surface 必须是一个 JSON 对象')
  }
  const base = dirname(canonicalPath)
  const dir = resolve(base, String(data.dir ?? '.'))
  const entry = String(data.entry ?? '')
  if (entry === '' || isAbsolute(entry)) throw new Error('surface.entry 必须是 dir 内的相对路径')
  const feedback = typeof data.feedback === 'string' && data.feedback !== '' ? resolve(base, data.feedback) : ''
  // The UNSENT draft file. Separate from `feedback` on purpose: `feedback` is a
  // decision the Skill consumes as a round, `draft` is work in progress it must
  // never treat as a submission.
  const draft = typeof data.draft === 'string' && data.draft !== '' ? resolve(base, data.draft) : ''
  const projectRoot =
    typeof data.project_root === 'string' && data.project_root !== '' ? resolve(base, data.project_root) : ''
  if (projectRoot !== '') {
    let realRoot
    try {
      realRoot = await realpath(projectRoot)
    } catch (error) {
      if (error?.code === 'ELOOP') throw surfaceError(403, 'surface.project_root 是循环符号链接，拒绝加载')
      const rootLink = await lstat(projectRoot).catch(() => null)
      if (rootLink?.isSymbolicLink()) throw surfaceError(403, 'surface.project_root 是悬空符号链接，拒绝加载')
      throw surfaceError(404, `surface.project_root 不存在：${projectRoot}`)
    }
    const rootStat = await stat(realRoot).catch(() => null)
    if (rootStat === null || !rootStat.isDirectory()) {
      throw surfaceError(403, 'surface.project_root 不是目录，拒绝加载')
    }
    const dirLanded = await landingOf(projectRoot, dir)
    if (!dirLanded.ok) {
      const why = dirLanded.reason === 'symlink'
        ? 'surface.dir 经过符号链接落在 project_root 之外'
        : (dirLanded.reason === 'escape' ? 'surface.dir 越出 project_root' : 'surface.dir 落点不存在')
      throw surfaceError(statusForReason(dirLanded.reason), `${why}，拒绝加载`)
    }
  }
  // `watch` is a list of paths RELATIVE TO THIS FILE whose metadata decides when
  // to poke the page. The Host reads mtime and size and nothing else — it still
  // does not know what changed, only that something did.
  const watch = Array.isArray(data.watch)
    ? data.watch.filter((value) => typeof value === 'string' && value !== '')
    : []
  // 与内容无关的批注层：true 时把 assets/annotate/annotate.js 也内联进页面。
  const annotate = data.annotate === true
  return { file: canonicalPath, base, data, dir, entry, feedback, draft, projectRoot, watch, annotate }
}

/** Warn on `contract_version` mismatch without blocking hand-edited surfaces. */
function contractWarnings(surface) {
  const version = surface?.data?.contract_version
  if (version === CONTRACT_VERSION) return []
  return [
    `surface.contract_version 是 ${JSON.stringify(version ?? null)}；本宿主按 ${CONTRACT_VERSION} 读它`
    + '（planners-review-core 的校验器会拒绝，请先跑 validate-surface.mjs）',
  ]
}

/**
 * The public module that owns `review-bridge.js`. It is a Skill on disk, not a
 * dependency of this plugin, so the location is discovered rather than imported.
 * `DSH_REVIEW_CORE_DIR` (or the row's `reviewCoreDir` config) wins; otherwise the
 * conventional Skill mounts are tried, then a dev checkout next to this plugin.
 * @returns absolute candidate directories, most specific first.
 */
function reviewCoreCandidates(configured) {
  const out = []
  const push = (value) => {
    if (typeof value === 'string' && value !== '') out.push(resolve(value))
  }
  push(configured)
  push(process.env.DSH_REVIEW_CORE_DIR)
  push(join(homedir(), '.codex', 'skills', REVIEW_CORE_PACKAGE))
  push(join(homedir(), '.dsh', 'skills', REVIEW_CORE_PACKAGE))
  push(join(homedir(), '.claude', 'skills', REVIEW_CORE_PACKAGE))
  push(join(homedir(), '.agents', 'skills', REVIEW_CORE_PACKAGE))
  push(join(homedir(), '.gemini', 'config', 'skills', REVIEW_CORE_PACKAGE))
  // A dev checkout: walk up from this file looking for the library layout.
  let here = fileURLToPath(new URL('.', import.meta.url))
  for (let depth = 0; depth < 6; depth += 1) {
    push(join(here, '00-system', REVIEW_CORE_PACKAGE))
    push(join(here, '02-skills-library', '00-system', REVIEW_CORE_PACKAGE))
    const parent = dirname(here)
    if (parent === here) break
    here = parent
  }
  return [...new Set(out)]
}

/**
 * Resolve a file inside `planners-review-core`: explicit config/env pins one root;
 * otherwise probe candidate roots concurrently and select the freshest mtime (TTL-cached).
 */
async function resolveCoreFile(relative, configured) {
  // An explicit host configuration must never silently switch to another core.
  const pinned = configured || process.env.DSH_REVIEW_CORE_DIR
  if (pinned) {
    const file = join(resolve(pinned), ...relative)
    const info = await stat(file).catch(() => null)
    if (!info?.isFile()) return { file: null, mtimeMs: 0, size: 0, candidates: [] }
    const entry = { file, mtimeMs: info.mtimeMs, size: info.size }
    return { file, mtimeMs: info.mtimeMs, size: info.size, candidates: [entry] }
  }
  const cacheKey = `${relative.join('/')}\u0000${process.env.HOME ?? ''}`
  const cached = coreFileCache.get(cacheKey)
  if (cached !== undefined && Date.now() - cached.checkedAt < CORE_FILE_CACHE_TTL_MS) {
    const info = await stat(cached.file).catch(() => null)
    if (info !== null && info.isFile() && info.mtimeMs === cached.mtimeMs && info.size === cached.size) {
      return { file: cached.file, mtimeMs: cached.mtimeMs, size: cached.size, candidates: cached.candidates }
    }
    coreFileCache.delete(cacheKey)
  }
  const probed = await Promise.all(
    reviewCoreCandidates(configured).map(async (dir) => {
      const candidate = join(dir, ...relative)
      const info = await stat(candidate).catch(() => null)
      return info !== null && info.isFile()
        ? { file: candidate, mtimeMs: info.mtimeMs, size: info.size }
        : null
    }),
  )
  const candidates = probed.filter((entry) => entry !== null)
  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs)
  if (candidates.length === 0) return { file: null, mtimeMs: 0, size: 0, candidates: [] }
  const freshest = candidates[0]
  coreFileCache.set(cacheKey, {
    file: freshest.file,
    mtimeMs: freshest.mtimeMs,
    size: freshest.size,
    candidates,
    checkedAt: Date.now(),
  })
  if (coreFileCache.size > 16) coreFileCache.delete(coreFileCache.keys().next().value)
  return { file: freshest.file, mtimeMs: freshest.mtimeMs, size: freshest.size, candidates }
}

async function resolveBridgeFile(configured) {
  return resolveCoreFile(BRIDGE_RELATIVE, configured)
}

async function resolveAnnotateFile(configured) {
  return resolveCoreFile(ANNOTATE_RELATIVE, configured)
}

/**
 * Resolve a JS module inside the same `planners-review-core` installation that
 * provides `review-bridge.js`, optionally checking bridge source invariants.
 */
async function importCoreModule(configured, relativeSegments, { requireCommandBridge = false } = {}) {
  const choice = await resolveBridgeFile(configured)
  const { file } = choice
  if (!file) {
    if (requireCommandBridge) {
      throw new Error('Cannot resolve planners-review-core; configure reviewCoreDir or DSH_REVIEW_CORE_DIR')
    }
    return null
  }
  if (requireCommandBridge && !/\bcommand:\s*function\b/.test(await readCoreTextCached(choice))) {
    throw new Error('Resolved review bridge does not provide command; use a matching Core candidate')
  }
  const coreRoot = dirname(dirname(file))
  const target = join(coreRoot, ...relativeSegments)
  if (!requireCommandBridge) {
    const info = await stat(target).catch(() => null)
    if (!info?.isFile()) return null
  }
  const keySet = ensureCoreKeySet(coreRoot)
  const pinnedTarget = dockBuildTracker.pinFile(target, { base: false })
  if (pinnedTarget !== null) keySet.add(pinnedTarget.key)
  const mod = await import(pathToFileURL(target).href)
  if (relativeSegments.join('/') === 'scripts/lib/review-command.mjs') {
    loadedRunnersByCoreRoot.set(coreRoot, mod)
  }
  return mod
}

async function checkDockBuildStatus(surface, configured) {
  const choice = await resolveBridgeFile(configured)
  const coreRoot = choice.file !== null ? dirname(dirname(choice.file)) : ''

  let runner = coreRoot !== '' ? (loadedRunnersByCoreRoot.get(coreRoot) ?? null) : null
  const data = surface?.data
  if (
    runner === null
    && Array.isArray(data?.capabilities)
    && data.capabilities.includes('command')
    && typeof data?.command_backend === 'string'
    && data.command_backend !== ''
  ) {
    runner = await resolveCommandModule(configured).catch(() => null)
  }
  const extraKeys = coreRoot !== '' ? [...ensureCoreKeySet(coreRoot)] : []
  const dockStatus = dockBuildTracker.check({ extraKeys })
  const cmdStatus = typeof runner?.checkCommandBuildFingerprint === 'function'
    ? runner.checkCommandBuildFingerprint(data)
    : null
  if (cmdStatus === null) return dockStatus

  const pairKey = `${dockStatus.loadedBuildHash}:${cmdStatus.loadedBuildHash}`
  let loadedBuildHash = combinedLoadedHashCache.get(pairKey)
  if (loadedBuildHash === undefined) {
    loadedBuildHash = createHash('sha256').update(pairKey).digest('hex')
    combinedLoadedHashCache.set(pairKey, loadedBuildHash)
  }
  if (!dockStatus.staleHost && !cmdStatus.staleHost) {
    return {
      staleHost: false,
      loadedBuildHash,
      diskBuildHash: loadedBuildHash,
      staleReason: '',
    }
  }
  let diskBuildHash = createHash('sha256')
    .update(`${dockStatus.diskBuildHash}:${cmdStatus.diskBuildHash}`)
    .digest('hex')
  if (diskBuildHash === loadedBuildHash) {
    diskBuildHash = createHash('sha256').update(`stale:${loadedBuildHash}`).digest('hex')
  }
  return {
    staleHost: true,
    loadedBuildHash,
    diskBuildHash,
    staleReason: dockStatus.staleReason || cmdStatus.staleReason || STALE_HOST_REASON,
  }
}

/**
 * Notify any active local `review-host.mjs wait` listener on this surface that
 * DSH has taken over, delegating schema/location knowledge back to Core.
 */
async function preemptLocalWaiter(surfacePath, { configured, sessionId, logger } = {}) {
  try {
    const hostMod = await importCoreModule(configured, ['scripts', 'review-host.mjs'])
    if (typeof hostMod?.preemptWaiter !== 'function') return
    hostMod.preemptWaiter(surfacePath, {
      takenBy: sessionId ? `dsh:${sessionId}` : 'dsh',
      sessionId: sessionId || null,
    })
  } catch (error) {
    try { logger?.warn?.(`dsh-review-dock: preemptLocalWaiter skipped: ${error?.message ?? String(error)}`) } catch { /* ignore */ }
  }
}

/**
 * GET /api/review.bridge — the public module's bridge, served to the surface
 * page through the injected placeholder. Read per request (no cache) because
 * the module is edited in place while the plugin stays mounted.
 */
async function handleReviewBridge(request, bridgeChoice) {
  if (bridgeChoice === null || bridgeChoice.file === null) {
    return apiJson(500, {
      error: `找不到 ${REVIEW_CORE_PACKAGE}/${BRIDGE_RELATIVE.join('/')}；设置 DSH_REVIEW_CORE_DIR 或该行的 reviewCoreDir`,
    })
  }
  const text = await readCoreTextCached(bridgeChoice)
  return new Response(text, {
    status: 200,
    headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * GET /api/review.actions — the table the sidebar relays by.
 *
 * The page cannot read this and does not need to: it only talks to the bridge.
 * The parent page fetches it once and carries every bridge call through the row
 * whose `name` matches — which is why a new action needs no second list.
 */
function handleReviewActions() {
  return apiJson(200, { actions: servedActions() })
}

async function readOnlyCommandsOf(surface, capabilities, configured) {
  if (!Array.isArray(capabilities) || !capabilities.includes('command')) return null
  const runner = await resolveCommandModule(configured).catch(() => null)
  if (typeof runner?.resolveReadOnlyCommands === 'function') {
    return runner.resolveReadOnlyCommands(surface?.data) ?? null
  }
  const manifest = typeof runner?.resolveBackendManifest === 'function'
    ? runner.resolveBackendManifest(surface?.data?.command_backend)
    : null
  return manifest?.read_only_commands ?? null
}

/**
 * GET /api/review.surface — the meta the parent page needs before the frame
 * connects: what to call the tab, and which capabilities to hand the page in
 * `init`. Nothing here interprets the review's content.
 */
async function handleReviewSurface(request, configured, logger) {
  const url = new URL(request.url)
  return withSurface(url.searchParams.get('surface') || '', async (surface) => {
    const data = surface.data
    const wake = data.wake !== null && typeof data.wake === 'object' ? data.wake : {}
    const [version, capabilities, build] = await Promise.all([
      packageVersion(),
      capabilitiesOf(surface, configured, logger),
      checkDockBuildStatus(surface, configured),
    ])
    const readOnlyCommands = await readOnlyCommandsOf(surface, capabilities, configured)
    const buildFields = {
      staleHost: build.staleHost,
      loadedBuildHash: build.loadedBuildHash,
      diskBuildHash: build.diskBuildHash,
      ...(build.staleHost ? { staleReason: build.staleReason } : {}),
      ...(readOnlyCommands ? { readOnlyCommands } : {}),
    }
    return apiJson(200, {
      ok: true,
      host: { name, version },
      ...buildFields,
      surface: {
        id: typeof data.id === 'string' ? data.id : '',
        title: typeof data.title === 'string' ? data.title : '',
        description: typeof data.description === 'string' ? data.description : '',
        contractVersion: typeof data.contract_version === 'string' ? data.contract_version : '',
        entry: surface.entry,
        capabilities,
        commandBackend: data.command_backend ?? null,
        wakeMode: wake.mode === 'steer' ? 'steer' : 'queue',
        hasFeedback: surface.feedback !== '',
        hasDraft: surface.draft !== '',
        ...buildFields,
      },
    })
  }, { includeOk: true })
}

const loadedCommandRunners = new Set()

async function resolveCommandModule(configured) {
  // Import the runner belonging to the same core as the bridge, not a second copy.
  const runner = await importCoreModule(configured, ['scripts', 'lib', 'review-command.mjs'], { requireCommandBridge: true })
  if (typeof runner?.shutdownWorkers === 'function') loadedCommandRunners.add(runner)
  return runner
}

/**
 * Record why `command` capability was dropped via the host logger without
 * writing obsolete legacy directory log files on disk.
 */
function noteCommandDrop(data, error, logger) {
  try {
    logger?.warn?.(
      `dsh-review-dock: command capability dropped (${data?.command_backend ?? 'none'}): ${error?.message ?? String(error)}`,
    )
  } catch { /* diagnostics must never change behavior */ }
}

/** Exported route boundary for tests and the DSH host; never a model tool. */
async function handleReviewCommand(request, configured, logger) {
  if (request.method !== 'POST') return apiJson(405, { ok: false, code: 'command_method', error: 'Use POST for commands' })
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) {
    return apiJson(415, { ok: false, code: 'command_content_type', error: 'Command requires application/json' })
  }
  let body
  try {
    body = await request.json()
  } catch (error) {
    return apiJson(400, { ok: false, code: 'command_request', error: error?.message ?? String(error) })
  }
  return withSurface(body?.surface, async (surface) => {
    // The same declaration gate every other capability-backed entry has. Core's
    // runner checks the backend, the author and the operation — it cannot know
    // whether this surface ever declared `command` at all, so the Host does.
    const refusal = capabilityRefusal(surface, await capabilitiesOf(surface, configured, logger), 'command')
    if (refusal !== '') return apiJson(403, { ok: false, code: 'command_not_admitted', error: `${refusal}，拒绝执行命令` })
    // DSH's Connection trust/session fence authenticates the parent request. The
    // shared runner owns author, operation and execution checks on both hosts.
    try {
      const dockBuild = await checkDockBuildStatus(surface, configured)
      const runner = await resolveCommandModule(configured)
      const readOnlyCommands = typeof runner?.resolveReadOnlyCommands === 'function'
        ? runner.resolveReadOnlyCommands(surface?.data)
        : (typeof runner?.resolveBackendManifest === 'function'
          ? (runner.resolveBackendManifest(surface?.data?.command_backend)?.read_only_commands ?? null)
          : null)
      if (dockBuild.staleHost && !isReadOnlyCommandPayload(body.payload, { read_only_commands: readOnlyCommands })) {
        return apiJson(409, staleHostFailure(dockBuild))
      }
      const receipt = await runner.runBrowserCommand(surface, body.payload)
      if (receipt?.code === STALE_HOST_CODE) {
        return apiJson(409, receipt)
      }
      if (dockBuild.staleHost && receipt && receipt.ok === true) {
        return apiJson(200, {
          ...receipt,
          staleHost: true,
          staleReason: dockBuild.staleReason,
          loadedBuildHash: dockBuild.loadedBuildHash,
          diskBuildHash: dockBuild.diskBuildHash,
        })
      }
      return apiJson(200, receipt)
    } catch (error) { return apiJson(503, { ok: false, code: 'command_runner_missing', error: error?.message ?? String(error) }) }
  }, { includeOk: true, errorCode: 'command_request' })
}

/**
 * GET /api/review.page — serve entry HTML with bridge (and optional annotate.js)
 * inlined so the sandboxed iframe needs no cross-site `/api/*` subresource fetch.
 */
async function handleReviewPage(request, resolveBridge, resolveAnnotate) {
  const url = new URL(request.url)
  return withSurface(url.searchParams.get('surface') || '', async (surface) => {
    const entry = await canRead(surface.dir, surface.entry)
    if (!entry.ok) {
      const why = entry.reason === 'symlink' ? '经过符号链接落在 dir 之外' : (entry.reason === 'escape' ? '越出 dir' : '不存在')
      return apiJson(statusForReason(entry.reason), { error: `entry ${why}：${surface.entry}` })
    }
    const [bytes, bridgeChoice, annotateChoice] = await Promise.all([
      readFile(entry.real),
      resolveBridge(),
      surface.annotate ? resolveAnnotate() : Promise.resolve(null),
    ])
    let html
    try {
      html = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      return apiJson(415, { error: `entry 不是 UTF-8 文本，无法注入桥：${surface.entry}` })
    }
    if (bridgeChoice === null || bridgeChoice.file === null) {
      return apiJson(500, {
        error: `找不到 ${REVIEW_CORE_PACKAGE}/${BRIDGE_RELATIVE.join('/')}；设置 DSH_REVIEW_CORE_DIR 或该行的 reviewCoreDir`,
      })
    }
    const raw = await readCoreTextCached(bridgeChoice)
    const missing = missingBridgeApi(raw)
    if (missing.length > 0) {
      // Refuse loudly. Inlining a bridge that cannot answer `read` gives the human
      // a page that looks fine and never updates — the worst outcome available.
      return apiJson(500, {
        error: `这份 review-bridge.js 缺少本宿主依赖的方法：${missing.join(', ')}`,
        bridge: bridgeChoice.file,
        missing,
      })
    }
    const source = raw.replaceAll('</script', '<\\/script')
    let injected = injectScript(html, BRIDGE_PLACEHOLDER, `<script>\n${source}\n</script>`)

    if (surface.annotate) {
      if (annotateChoice === null || annotateChoice.file === null) {
        return apiJson(500, {
          error: `surface 要了 annotate，但找不到 ${REVIEW_CORE_PACKAGE}/${ANNOTATE_RELATIVE.join('/')}；`
            + '设置 DSH_REVIEW_CORE_DIR 或该行的 reviewCoreDir',
        })
      }
      const annotateSource = (await readCoreTextCached(annotateChoice)).replaceAll('</script', '<\\/script')
      injected = injectScript(injected, ANNOTATE_PLACEHOLDER, `<script>\n${annotateSource}\n</script>`)
    }

    return new Response(injected, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    })
  })
}

/** GET /api/review.asset — one file inside the surface `dir`, fenced by lib/paths.js. */
async function handleReviewAsset(request) {
  const url = new URL(request.url)
  return withSurface(url.searchParams.get('surface') || '', async (surface) => {
    const rel = url.searchParams.get('rel') || ''
    const asset = await canRead(surface.dir, rel)
    if (!asset.ok) {
      const why = asset.reason === 'symlink'
        ? 'asset 经过符号链接落在 surface dir 之外，拒绝服务'
        : (asset.reason === 'escape' ? 'asset 越出 surface dir，拒绝服务' : 'asset 不存在')
      return apiText(statusForReason(asset.reason), why)
    }
    const info = await stat(asset.real).catch(() => null)
    if (info === null || !info.isFile()) return apiText(404, 'asset 不存在')
    // Stream the bytes instead of buffering the whole file in the Host: the parent
    // page reads them into an ArrayBuffer either way, and a review can hold a video
    // or a deck-sized image where one extra full copy on the Host side is real.
    const body = Readable.toWeb(createReadStream(asset.real))
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': mimeForPath(asset.real),
        'content-length': String(info.size),
        'cache-control': 'no-store',
      },
    })
  })
}

/**
 * Admit one write target through the path fence, or answer with its refusal.
 *
 * Call sites do not build real paths and do not compare prefixes any more: the
 * fence answers "can it be written, and where does it land", and this only maps
 * the reason to 403 (escape / symlink) or 404 (missing).
 */
async function admitWrite(root, target, subject) {
  const admitted = await admitWriteCore(root, target, subject)
  if (admitted.ok) return { ok: true, target: admitted.target }
  return { ok: false, response: apiJson(admitted.status, { ok: false, error: admitted.error }) }
}

/** Append a single line to an already-admitted canonical target without following symlinks. */
async function appendAdmittedLine(target, line) {
  await mkdir(dirname(target), { recursive: true })
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0)
  const handle = await open(target, flags, 0o644)
  try {
    await handle.write(line, null, 'utf8')
  } finally {
    await handle.close()
  }
}

/**
 * GET/POST /api/review.draft — read or write the surface's unsent draft file verbatim
 * (kept strictly separate from `feedback` so models never read unsent drafts).
 */
async function handleReviewDraft(request, configured) {
  // GET = 读回草稿（刷新 / 切标签 / 产物被重新生成之后，未提交的批注还能回到页面上）。
  if (request.method === 'GET') {
    const surfacePath = new URL(request.url).searchParams.get('surface') || ''
    return withSurface(surfacePath, async (surface) => {
      // Reading is the same promise as writing: a surface that never declared the
      // draft capability must not get its draft read back through a direct call.
      const refusal = capabilityRefusal(surface, await capabilitiesOf(surface, configured), 'draft')
      if (refusal !== '') return apiJson(403, { draft: null, error: `${refusal}，拒绝读草稿` })
      // No draft FILE is not an error for a read: parity with the no-plugin host is
      // "有内容返回内容，没有返回空".
      if (surface.draft === '') return apiJson(200, { draft: null, note: '这个面没有声明 draft 文件' })
      const guardRoot = surface.projectRoot === '' ? surface.base : surface.projectRoot
      const landed = await landingOf(guardRoot, surface.draft)
      if (!landed.ok) {
        if (landed.reason === 'missing') return apiJson(200, { draft: null })
        const why = landed.reason === 'symlink' ? 'draft 经过符号链接落在允许范围之外' : 'draft 越出 project_root'
        return apiJson(statusForReason(landed.reason), { draft: null, error: `${why}，拒绝读草稿` })
      }
      const text = await readFile(landed.target, 'utf8').catch(() => null)
      if (text === null) return apiJson(200, { draft: null })
      try {
        return apiJson(200, { draft: JSON.parse(text) })
      } catch {
        return apiJson(200, { draft: null, error: '草稿文件不是合法 JSON' })
      }
    })
  }
  let body
  try {
    body = await request.json()
  } catch {
    return apiJson(400, { error: '请求体不是合法 JSON' })
  }
  return withSurface(String(body?.surface ?? ''), async (surface) => {
    const refusal = capabilityRefusal(surface, await capabilitiesOf(surface, configured), 'draft')
    if (refusal !== '') return apiJson(403, { error: `${refusal}，拒绝写草稿` })
    if (surface.draft === '') {
      return apiJson(409, { error: 'surface 没有声明 draft 文件，这个面不做草稿' })
    }
    const build = await checkDockBuildStatus(surface, configured)
    if (build.staleHost) return apiJson(409, staleHostFailure(build))
    const guardRoot = surface.projectRoot === '' ? surface.base : surface.projectRoot
    const admitted = await admitWrite(guardRoot, surface.draft, 'draft')
    if (!admitted.ok) return admitted.response
    if (surface.feedback !== '' && await pathsCollide(guardRoot, surface.draft, surface.feedback)) {
      return apiJson(409, { error: 'draft 和 feedback 是同一个文件：草稿会顶掉决定' })
    }
    if (!Object.hasOwn(body, 'payload')) {
      return apiJson(400, { error: '请求体缺少 payload' })
    }
    await mkdir(dirname(admitted.target), { recursive: true })
    await writeFileAtomic(admitted.target, `${JSON.stringify(body.payload, null, 2)}\n`)
    return apiJson(200, { ok: true, path: admitted.target })
  })
}

async function handleReviewWrite(request, configured) {
  let body
  try {
    body = await request.json()
  } catch {
    return apiJson(400, { error: '请求体不是合法 JSON' })
  }
  return withSurface(String(body?.surface ?? ''), async (surface) => {
    if (surface.feedback === '') {
      return apiJson(409, { error: 'surface 没有声明 feedback，这个面不落反馈文件' })
    }
    const build = await checkDockBuildStatus(surface, configured)
    if (build.staleHost) return apiJson(409, staleHostFailure(build))
    const guardRoot = surface.projectRoot === '' ? surface.base : surface.projectRoot
    const admitted = await admitWrite(guardRoot, surface.feedback, 'feedback')
    if (!admitted.ok) return admitted.response
    const wakeLogAdmitted = await admitWrite(guardRoot, join(dirname(surface.feedback), 'wake-log.jsonl'), 'wake-log')
    if (!wakeLogAdmitted.ok) return wakeLogAdmitted.response
    // Write payload verbatim (no host envelope) for byte parity with the local host.
    if (!Object.hasOwn(body, 'payload')) {
      return apiJson(400, { error: '请求体缺少 payload' })
    }
    const serialized = `${JSON.stringify(body.payload, null, 2)}\n`
    const sessionId = String(body?.sessionId ?? '')
    const submissionId = submissionOf(sessionId, surface.file, serialized, body?.submissionId)
    await mkdir(dirname(admitted.target), { recursive: true })
    // 接入日志（append-only）：**先记这一行，再写整份状态**。只记主机级凭据
    // （时间、id、标准提交幂等标识与字节数），不读取上层载荷业务字段。
    // 记不上也不拦提交：主路径是状态那一笔。
    try {
      const entry = {
        at: new Date().toISOString(),
        kind: 'write',
        id: randomUUID(),
        submission_id: submissionId,
        bytes: Buffer.byteLength(serialized, 'utf8'),
      }
      await appendAdmittedLine(wakeLogAdmitted.target, `${JSON.stringify(entry)}\n`)
    } catch {
      /* 接入日志是兜底，不是主路径 */
    }
    await writeFileAtomic(admitted.target, serialized)
    if (sessionId !== '') {
      lastSubmission.set(`${sessionId}\u0000${surface.file}`, submissionId)
    }
    return apiJson(200, { ok: true, path: admitted.target })
  })
}

/** Probe `sessionController` read methods (`inspect` vs `state`/`events`) per call. */
function verifierOf(ctx) {
  const controller = ctx.get('sessionController')
  return {
    controller,
    inspect: typeof controller?.inspect === 'function',
    state: typeof controller?.state === 'function',
    events: typeof controller?.events === 'function',
  }
}

/**
 * The newest committed seq this session has right now, or null when unreadable.
 *
 * The live Agent carries the exact number (`session.seq - 1`), so the common path
 * costs no log read at all. Older and newer runtimes each have their own way to
 * ask; either answer is a real bound, and null means "I cannot tell", which the
 * verifier treats differently from "-1".
 */
async function headSeq(ctx, sessionId) {
  try {
    const seq = ctx.get('agents')?.get(sessionId)?.session?.seq
    if (typeof seq === 'number' && Number.isFinite(seq)) return seq - 1
  } catch {
    /* no live Agent; fall through to the controller reads */
  }
  const { controller, inspect, state } = verifierOf(ctx)
  if (inspect) {
    try {
      const inspected = await controller.inspect(sessionId, new AbortController().signal)
      const events = Array.isArray(inspected?.events) ? inspected.events : []
      for (let at = events.length - 1; at >= 0; at -= 1) {
        const seq = events[at]?.seq
        if (typeof seq === 'number') return seq
      }
    } catch {
      /* an unreadable log only means the bound is unknown */
    }
    return null
  }
  if (state) {
    try {
      const value = await controller.state({ sessionId }, new AbortController().signal)
      const cursor = value?.cursor
      if (typeof cursor === 'number' && Number.isFinite(cursor)) return cursor
    } catch {
      /* bound stays unknown */
    }
  }
  return null
}

/**
 * The messages still waiting for this session, whichever read proves it.
 *
 * The live inbox is the cheapest and most exact view; the public
 * `state().queue` is the same fact through a documented API (and it is what a
 * cold or differently-shaped runtime can still answer). Either way the result
 * is a list of message-shaped objects carrying the prompt's `rpcId`.
 * @returns `{ where, messages }`.
 */
async function pendingOf(ctx, sessionId) {
  let inbox
  try {
    const agent = ctx.get('agents')?.get(sessionId)
    inbox = [...(agent?.inbox?.nextTurn ?? []), ...(agent?.inbox?.nextStep ?? [])]
  } catch {
    inbox = []
  }
  if (inbox.length > 0) return { where: 'agents.get(sessionId).inbox', messages: inbox }
  const { controller, state } = verifierOf(ctx)
  if (!state) return { where: 'agents.get(sessionId).inbox', messages: inbox }
  try {
    const value = await controller.state({ sessionId }, new AbortController().signal)
    const queue = Array.isArray(value?.queue) ? value.queue : []
    return {
      where: 'sessionController.state({sessionId}).queue',
      messages: queue.map((item) => ({
        id: item?.id,
        source: item?.rpcId === undefined ? undefined : { kind: 'user', rpcId: item.rpcId },
        content: item?.content,
      })),
    }
  } catch {
    return { where: 'agents.get(sessionId).inbox', messages: [] }
  }
}

/**
 * The newest events a log read can prove, or NULL when the runtime exposes no
 * log read at all.
 *
 * The distinction matters: `[]` means "the API answered, nothing matched", which
 * is evidence; `null` means "this runtime cannot answer", which is not evidence
 * of absence. Treating the two the same is what turned a renamed method into a
 * false `undelivered`.
 */
async function recentEvents(ctx, sessionId) {
  const { controller, inspect, events } = verifierOf(ctx)
  if (inspect) {
    try {
      const inspected = await controller.inspect(sessionId, new AbortController().signal)
      return Array.isArray(inspected?.events) ? inspected.events : []
    } catch {
      // A failed read is not an empty log; saying otherwise would turn a
      // transient error into a false `undelivered`.
      return null
    }
  }
  if (!events) return null
  try {
    const page = await controller.events(
      { address: { kind: 'session', sessionId }, maxMessages: 40 },
      new AbortController().signal,
    )
    const records = Array.isArray(page?.records) ? page.records : []
    return records
      .map((record) => record?.event)
      .filter((event) => event !== null && typeof event === 'object')
  } catch {
    return null
  }
}

/**
 * Verify wake delivery strictly after `before` seq: returns `queued`/`in-turn`,
 * `duplicate`, `accepted-unverified` (no read API), or `null` (`undelivered`).
 */
async function verifyWake(ctx, sessionId, requestId, before, expectText) {
  const textOf = (parts) =>
    Array.isArray(parts) ? parts.map((part) => String(part?.text ?? '')).join('') : ''
  const sameRequest = (message) =>
    message?.source?.kind === 'user' && message?.source?.rpcId === requestId
  // A turn claims the message before it appends `user/message`, so for a few
  // milliseconds the requestId is in neither place. Re-check rather than cry wolf.
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 200))
    const pending = await pendingOf(ctx, sessionId)
    const waiting = pending.messages.find(sameRequest)
    if (waiting !== undefined) {
      const queuedText = textOf(waiting.content)
      return {
        state: 'queued', where: pending.where, requestId,
        text: queuedText.slice(0, 240), equalsWakeText: queuedText.trim() === expectText,
      }
    }
    const events = await recentEvents(ctx, sessionId)
    // No log read, or no bound to compare against: the queue above is all we can
    // prove, and the stale scan below still has a chance to recognise a retry.
    if (events === null || before === null) continue
    let duplicateHit = null
    for (let at = events.length - 1; at >= 0; at -= 1) {
      const event = events[at]
      const isOlder = typeof event?.seq === 'number' && event.seq <= before
      if (event?.type === 'user/message' && sameRequest(event?.data)) {
        if (!isOlder) {
          const said = textOf(event?.data?.content)
          return {
            state: 'in-turn', where: 'session log: user/message', seq: event.seq,
            requestId, text: said.slice(0, 240), equalsWakeText: said.trim() === expectText,
          }
        }
        duplicateHit ??= { state: 'duplicate', where: 'session log: user/message', seq: event.seq, requestId, before }
        continue
      }
      if (event?.type !== 'agent/inbox/spliced') continue
      const inserted = event?.data?.inserted
      const hit = Array.isArray(inserted) ? inserted.find(sameRequest) : undefined
      if (hit === undefined) continue
      if (!isOlder) {
        const spliced = textOf(hit.content)
        return {
          state: 'queued', where: 'session log: agent/inbox/spliced', seq: event.seq,
          target: event?.data?.target ?? null, requestId, text: spliced.slice(0, 240),
          equalsWakeText: spliced.trim() === expectText,
        }
      }
      duplicateHit ??= { state: 'duplicate', where: 'session log: agent/inbox/spliced', seq: event.seq, requestId, before }
    }
    // An identical requestId already committed at or before `before` proves the
    // Host deduplicated this retry; return immediately instead of sleeping 1s.
    if (duplicateHit !== null) return duplicateHit
  }
  // Nothing new. If the id exists ANYWHERE older, the Host deduplicated this call.
  const stale = await pendingOf(ctx, sessionId)
  const staleHit = stale.messages.find(sameRequest)
  if (staleHit !== undefined) return { state: 'duplicate', where: stale.where, requestId }
  const events = await recentEvents(ctx, sessionId)
  if (before !== null) {
    for (let at = events?.length ?? 0; at > 0; at -= 1) {
      const event = events[at - 1]
      if (event?.type === 'user/message' && sameRequest(event?.data)) {
        return { state: 'duplicate', where: 'session log: user/message', seq: event.seq, requestId, before }
      }
      if (event?.type !== 'agent/inbox/spliced') continue
      const inserted = event?.data?.inserted
      const hit = Array.isArray(inserted) ? inserted.find(sameRequest) : undefined
      if (hit !== undefined) {
        return { state: 'duplicate', where: 'session log: agent/inbox/spliced', seq: event.seq, requestId, before }
      }
    }
  }
  // A missing log read (or a missing seq bound) is not evidence of non-delivery.
  // Saying `undelivered` here would be exactly the false red the four-state table
  // exists to prevent; saying `duplicate` would be the false green. So: unverified.
  if (events === null || before === null) {
    return {
      state: 'accepted-unverified',
      where: 'no verifier api',
      requestId,
      before,
      reason: events === null
        ? '这个 DSH 版本没有 sessionController.inspect / events，无法读会话日志'
        : '这个 DSH 版本无法在唤醒前取到会话最新 seq，无法判断证据是否新增',
    }
  }
  return null
}

async function handleReviewWake(ctx, request, configured) {
  let body
  try {
    body = await request.json()
  } catch {
    return apiJson(400, { ok: false, error: '请求体不是合法 JSON' })
  }
  return withSurface(String(body?.surface ?? ''), async (surface) => {
    const sessionId = String(body?.sessionId ?? '')
    if (sessionId === '') {
      return apiJson(400, { ok: false, error: '面板没有 sessionId（不在会话里），无法唤醒模型' })
    }
    const controller = ctx.get('sessionController')
    if (controller === undefined) {
      return apiJson(409, { ok: false, error: 'sessionController 不可用，无法唤醒模型' })
    }
    if (typeof controller.prompt !== 'function') {
      // A Host upgrade moved the method; say the name it is missing instead of
      // throwing a TypeError that the panel would report as a generic failure.
      return apiJson(409, {
        ok: false,
        error: 'sessionController 没有 prompt()：这个 DSH 版本的会话 API 变了，唤醒不可用',
      })
    }
    const build = await checkDockBuildStatus(surface, configured)
    if (build.staleHost) return apiJson(409, staleHostFailure(build))
    const wake = surface.data.wake
    if (wake === null || typeof wake !== 'object' || typeof wake.text !== 'string') {
      return apiJson(409, { ok: false, error: 'surface 没有声明 wake.text' })
    }
    const unit = String(body?.unit ?? '')
    // The page may submit a whole batch, and then the surface's per-unit template
    // is the wrong sentence ("整套 已定；只重出这一页" — self-contradictory). The
    // contract is: a page-provided `text` replaces the template outright; the
    // template is only the fallback, with `{unit}` substituted. This mirrors
    // `serve-review.mjs`, since a page must get the same sentence either way.
    const template = typeof body?.text === 'string' && body.text !== '' ? body.text : wake.text
    const text = template.replace('{unit}', () => unit).trim()
    if (text === '') {
      return apiJson(409, { ok: false, error: '唤醒文案为空，拒绝发一句空话' })
    }
    // The identity of THIS submission: prefer explicit outer-envelope `submissionId`,
    // else borrow the preceding write's identity, else allocate a fresh non-dedup key.
    const rawSid = typeof body?.submissionId === 'string' ? body.submissionId.trim() : ''
    const explicit = explicitSubmissionOf(sessionId, surface.file, body?.submissionId)
    const submission = explicit !== '' ? explicit : lastSubmission.get(`${sessionId}\u0000${surface.file}`)
    const wakeLogSubmissionId = rawSid || submission || null
    // 唤醒也记一行：`unit` 是「整套已定」的机器可读形态（单页状态表达不了 deck 级决定）。
    if (surface.feedback !== '') {
      const guardRoot = surface.projectRoot === '' ? surface.base : surface.projectRoot
      const wakeLogAdmitted = await admitWrite(guardRoot, join(dirname(surface.feedback), 'wake-log.jsonl'), 'wake-log')
      if (!wakeLogAdmitted.ok) return wakeLogAdmitted.response
      try {
        await appendAdmittedLine(
          wakeLogAdmitted.target,
          `${JSON.stringify({ at: new Date().toISOString(), kind: 'wake', unit, text, submission_id: wakeLogSubmissionId })}\n`,
        )
      } catch {
        /* 同上：记不上不影响唤醒 */
      }
    }
    const mode = wake.mode === 'steer' ? 'steer' : 'queue'
    const seed = [
      sessionId, surface.file, unit, text,
      submission ?? `no-write:${randomUUID()}`,
    ].join('\u0000')
    const requestId = `review-${createHash('sha256').update(seed).digest('hex').slice(0, 32)}`
    // Only evidence strictly newer than `before` proves THIS call delivered.
    const before = await headSeq(ctx, sessionId)
    try {
      await controller.prompt(
        { requestId, sessionId, mode, content: [{ type: 'text', text }] },
        new AbortController().signal,
      )
    } catch (error) {
      return apiJson(502, { ok: false, state: 'undelivered', requestId, error: `唤醒失败：${error?.message ?? String(error)}` })
    }
    const verdict = await verifyWake(ctx, sessionId, requestId, before, text)
    if (verdict === null) {
      return apiJson(502, {
        ok: false,
        state: 'undelivered',
        requestId,
        error: '宿主接受了这次 prompt，但会话日志和收件箱里都没有出现它：这次通知没有落地',
        verified: { where: 'nowhere', requestId, before },
      })
    }
    if (verdict.state === 'duplicate') {
      return apiJson(409, {
        ok: false,
        state: 'duplicate',
        requestId,
        error: '这一次提交之前已经送达过（同一次提交重发）；本次调用没有新增通知',
        verified: verdict,
      })
    }
    if (verdict.state === 'accepted-unverified') {
      // Do not dress "could not check" up as success, and do not dress an accepted
      // prompt up as failure: report exactly what is known, and say what is not.
      return apiJson(200, {
        ok: true,
        state: 'accepted-unverified',
        requestId,
        sessionId,
        mode,
        text,
        textFrom: typeof body?.text === 'string' && body.text !== '' ? 'page' : 'surface.wake.text',
        verified: verdict,
        warning: `已把消息交给会话，但无法核验是否送达：${String(verdict.reason ?? verdict.where)}`,
      })
    }

    return apiJson(200, {
      ok: true,
      state: verdict.state,
      requestId,
      sessionId,
      mode,
      text,
      textFrom: typeof body?.text === 'string' && body.text !== '' ? 'page' : 'surface.wake.text',
      verified: verdict,
    })
  }, { includeOk: true })
}

/** Per-upload hard cap (16 MiB) bounding memory across iframe postMessage relay. */
const MAX_UPLOAD_BYTES = 16 * 1024 * 1024

/** POST /api/review.upload — write raw uploaded bytes inside `surface.dir` (parity with local host). */
async function handleReviewUpload(request, configured) {
  const url = new URL(request.url)
  return withSurface(url.searchParams.get('surface') || '', async (surface) => {
    // A capability is a promise in both directions: a surface that never declared
    // this one must not be able to upload through a direct call either. The bridge
    // already refuses inside the frame; this is what makes the refusal authoritative.
    const refusal = capabilityRefusal(surface, await capabilitiesOf(surface, configured), 'asset-upload')
    if (refusal !== '') return apiJson(403, { ok: false, error: `${refusal}，拒绝上传` })
    const build = await checkDockBuildStatus(surface, configured)
    if (build.staleHost) {
      await request?.body?.cancel?.().catch(() => {})
      return apiJson(409, staleHostFailure(build))
    }
    const rel = url.searchParams.get('rel') || ''
    if (rel === '') return apiJson(400, { ok: false, error: '缺少 rel' })
    if (isAbsolute(rel)) return apiJson(403, { ok: false, error: '上传目标必须是 dir 内的相对路径，拒绝写入' })
    const admitted = await admitWrite(surface.dir, rel, '上传目标')
    if (!admitted.ok) return admitted.response
    const target = admitted.target
    let read
    try {
      read = await readBodyLimited(request, MAX_UPLOAD_BYTES)
    } catch (error) {
      return apiJson(400, { ok: false, error: `读取上传内容失败：${error?.message ?? String(error)}` })
    }
    if (read.tooLarge) {
      return apiJson(413, {
        ok: false,
        error: `上传超过上限：${read.bytes} 字节 > ${MAX_UPLOAD_BYTES} 字节（16 MiB）`,
        limit: MAX_UPLOAD_BYTES,
        bytes: read.bytes,
      })
    }
    const bytes = read.bytes
    if (bytes.length === 0) return apiJson(400, { ok: false, error: '上传内容为空' })
    try {
      await mkdir(dirname(target), { recursive: true })
      await writeFileAtomic(target, bytes)
    } catch (error) {
      return apiJson(500, { ok: false, error: `写入失败：${error?.message ?? String(error)}` })
    }
    // Same shape the no-plugin host returns, plus the size (the pages read `sha256`).
    return apiJson(200, {
      ok: true,
      path: target,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
    })
  }, { includeOk: true })
}

/**
 * One token over the WATCHED files' metadata. Absence is a value too: the first
 * time a render appears the token changes, which is exactly the poke the page
 * needs. Contents are never read.
 * @returns a short digest, or '' when this surface watches nothing.
 */
async function watchToken(current) {
  if (current.watch.length === 0) return ''
  const parts = []
  for (const entry of current.watch) {
    const fenceRoot = entry.root ?? dirname(current.surface)
    const targetInput = entry.rawTarget ?? entry.absolute
    const landed = await landingOf(fenceRoot, targetInput)
    if (!landed.ok) {
      parts.push(`${entry.rel}\u0000absent`)
      continue
    }
    if (entry.guardRoot && entry.guardRoot !== fenceRoot) {
      const rootLanded = await landingOf(entry.guardRoot, targetInput)
      if (!rootLanded.ok) {
        parts.push(`${entry.rel}\u0000absent`)
        continue
      }
    }
    try {
      const info = await stat(landed.target)
      parts.push(`${entry.rel}\u0000${String(info.mtimeMs)}\u0000${String(info.size)}`)
    } catch {
      parts.push(`${entry.rel}\u0000absent`)
    }
  }
  return createHash('sha256').update(parts.join('\u0001')).digest('hex').slice(0, 16)
}

/**
 * GET /api/review.current — list all surfaces opened in this conversation with
 * per-surface `revision`/`changedSeq` (plus top-level newest fields for older clients).
 */
async function handleReviewCurrent(registry, sessionId, configured) {
  // An open that could not name its conversation waits in a short-lived pending
  // list; the conversation whose panel is polling right now claims it here.
  registry.claimPending(sessionId)
  const entries = registry.list(sessionId)
  // One poll every two seconds must not turn N watched files into a serial queue
  // of stats; they are independent reads.
  const [tokens, version, build] = await Promise.all([
    Promise.all(entries.map((entry) => watchToken(entry))),
    packageVersion(),
    checkDockBuildStatus(null, configured),
  ])
  const surfaces = []
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    const token = tokens[index]
    if (entry.token === null) entry.token = token
    else if (token !== entry.token) {
      // Metadata moved: step the counter exactly once per distinct state. The
      // panel turns a step into one `review/changed` poke and nothing else —
      // no payload, no reload, no touching what the human has typed.
      entry.token = token
      entry.changedSeq += 1
    }
    surfaces.push({
      surface: entry.surface,
      revision: entry.revision,
      changedSeq: entry.changedSeq,
      watching: entry.watch.length,
      title: entry.title,
      id: entry.id,
    })
  }
  const newest = surfaces.length === 0 ? null : surfaces[surfaces.length - 1]
  return apiJson(200, {
    ok: true,
    sessionId,
    pollMs: CURRENT_POLL_MS,
    // The panel shows this verbatim in `init.host`; it is read from the manifest
    // so a version bump cannot leave the page reporting a stale Host.
    host: { name, version },
    staleHost: build.staleHost,
    ...(build.staleHost
      ? {
        staleReason: build.staleReason,
        loadedBuildHash: build.loadedBuildHash,
        diskBuildHash: build.diskBuildHash,
      }
      : {}),
    surfaces,
    surface: newest === null ? '' : newest.surface,
    revision: newest === null ? 0 : newest.revision,
    changedSeq: newest === null ? 0 : newest.changedSeq,
    watching: newest === null ? 0 : newest.watching,
  })
}

/** Probe expected DSH host APIs at mount so renames surface as an explicit warning. */
function probeHostApis(ctx) {
  const missing = []
  if (typeof serviceOf(ctx, 'tools')?.register !== 'function') missing.push('tools.register')
  const controller = serviceOf(ctx, 'sessionController')
  if (typeof controller?.prompt !== 'function') missing.push('sessionController.prompt')
  if (typeof controller?.inspect !== 'function' && typeof controller?.state !== 'function') {
    missing.push('sessionController.inspect|state（唤醒核验会退化为 accepted-unverified）')
  }
  if (typeof serviceOf(ctx, 'agents')?.get !== 'function') missing.push('agents.get（收件箱核验会退化）')
  return missing
}

function apply(ctx, config) {
  // A review surface belongs to the conversation that opened it. Keeping one
  // global "last surface" lets a video conversation inherit a PPT surface (or
  // vice versa) when the sidebar polls after another conversation used the tool.
  // Within one conversation there is now one entry PER SURFACE (keyed by the
  // surface file), each with its own revision and its own change counter.
  const surfaces = createSurfaceRegistry()

  ctx.inject(['connection'], (bridgeCtx) => {
    const register = bridgeCtx.connection?.fetch?.register
    if (typeof register !== 'function') {
      bridgeCtx.logger?.warn?.(
        'dsh-review-dock: connection.fetch.register 不存在；/api/review.* 无法注册（DSH 升级后 API 漂移）',
      )
      return
    }
    // 启动对账（见 lib/reconcile.js）：在注册任何入口之前先问一句
    // `/api/review.current` 现在归谁应答。共用入口的派发是在**调用那一刻**
    // 完成的，所以这个顺序看到的只会是"比本副本先挂上的那份副本"。
    const responder = probeResponder(bridgeCtx.connection)
    /**
     * Say exactly one line at mount: the healthy "registered" line, or the
     * reconciliation warning. One line means one line — a second copy that loses
     * ten routes must not also claim it registered them.
     */
    let announced = false
    let disposed = false
    const announceMount = async ({ skipped, failed = [], total }) => {
      if (announced) return
      announced = true
      const answer = await responder
      if (disposed) return
      const ownVersion = await packageVersion()
      if (disposed) return
      if (failed.length === 0 && !isConflict(answer, skipped)) {
        // Derived from the same list that was registered, so a route can never be
        // announced but not mounted (or the other way round).
        const names = routes.map((route) => route.path.replace('/api/review.', '')).join('|')
        bridgeCtx.logger?.info?.(`dsh-review-dock: /api/review.${names} registered`)
        return
      }
      bridgeCtx.logger?.warn?.(
        startupLine({
          ownName: name,
          ownVersion,
          responder: answer,
          skipped,
          failed,
          routeCount: total,
        }),
      )
    }
    /** Resolve freshest bridge/annotate files (TTL-cached in `resolveCoreFile`) and warn once on duplicates. */
    let warnedBridge = ''
    const annotateChoiceOf = async () => resolveAnnotateFile(config?.reviewCoreDir)
    const bridgeChoiceOf = async () => {
      const choice = await resolveBridgeFile(config?.reviewCoreDir)
      if (choice.candidates.length > 1 && choice.file !== warnedBridge) {
        warnedBridge = choice.file ?? ''
        bridgeCtx.logger?.warn?.(
          `dsh-review-dock: ${String(choice.candidates.length)} 份 review-bridge.js 并存，用最新的一份：${String(choice.file)}`,
        )
      }
      return choice
    }
    /**
     * One list of entries: the page's actions from the ONE table, then the
     * Host's own plumbing (the sidebar's home route, the page, the bridge text,
     * and the table itself). Registration below walks this list, so a route can
     * never be announced and not mounted, or mounted and not announced.
     */
    const handlers = {
      asset: handleReviewAsset,
      write: (request) => handleReviewWrite(request, config?.reviewCoreDir),
      draft: (request) => handleReviewDraft(request, config?.reviewCoreDir),
      command: (request) => handleReviewCommand(request, config?.reviewCoreDir, bridgeCtx.logger),
      wake: (request) => handleReviewWake(bridgeCtx, request, config?.reviewCoreDir),
      upload: (request) => handleReviewUpload(request, config?.reviewCoreDir),
    }
    const routes = [
      ...actionRoutes().map((entry) => {
        const fetch = handlers[entry.handler]
        if (typeof fetch !== 'function') {
          // A wiring mistake, not a silent 404: fail the mount loudly.
          throw new Error(`dsh-review-dock: 动作表里的处理器 ${entry.handler} 不存在（入口 ${entry.path}）`)
        }
        return { path: entry.path, methods: entry.methods, requestBody: entry.requestBody, fetch }
      }),
      {
        path: ROUTE_CURRENT,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => {
          const sessionId = new URL(request.url).searchParams.get('sessionId') || ''
          if (sessionId === '') return apiJson(400, { ok: false, error: 'current 需要 sessionId' })
          return handleReviewCurrent(surfaces, sessionId, config?.reviewCoreDir)
        },
      },
      {
        path: ROUTE_SURFACE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => handleReviewSurface(request, config?.reviewCoreDir, bridgeCtx.logger),
      },
      {
        path: ROUTE_PAGE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => handleReviewPage(request, bridgeChoiceOf, annotateChoiceOf),
      },
      {
        path: ROUTE_BRIDGE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => handleReviewBridge(request, await bridgeChoiceOf()),
      },
      {
        path: ROUTE_ACTIONS,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: handleReviewActions,
      },
    ]
    bridgeCtx.effect(
      () => {
        // Register entry by entry: one occupied path is evidence about who else
        // is here, not a reason to lose the other entries. A thrown registration
        // used to abort the whole batch, so the second copy lost everything.
        const disposers = []
        const skipped = []
        const failed = []
        for (const route of routes) {
          try {
            disposers.push(register(route))
          } catch (error) {
            // ONLY the runtime's duplicate-route error is evidence that another
            // copy took this path. Anything else (a full route table, a broken
            // runtime) loses the route too, but reporting it as "duplicate
            // routes" sends the human looking for a second copy that is not
            // there — so it says what actually happened.
            const reason = String(error?.message ?? error)
            if (/already registered/i.test(reason)) skipped.push({ path: route.path })
            else failed.push({ path: route.path, reason })
          }
        }
        void announceMount({ skipped, failed, total: routes.length })
        return () => {
          disposed = true
          for (const dispose of disposers) dispose()
          for (const runner of loadedCommandRunners) {
            Promise.resolve(runner.shutdownWorkers({ graceMs: 300 })).catch(() => {})
          }
        }
      },
      'dsh-review-dock: /api/review.* bridge routes',
    )
  })

  ctx.effect(() => {
    const tools = ctx.get('tools')
    if (tools === undefined) {
      ctx.logger?.warn?.('dsh-review-dock: tools unavailable; the panel has no way in')
      return () => {}
    }
    return tools.register({
      name: 'review_open',
      description:
        '当一次任务需要人**审阅、判断、修改、选择或批准**时用它：把审阅面（review-surface.json）挂到人类右侧栏的审阅标签页，'
        + '而不是在对话里反复追问。'
        + '入参是 surface 文件的绝对路径；那份 surface 自己声明要显示哪棵树、入口 HTML、反馈写进哪个文件、'
        + '以及唤醒你时该说哪一句话（契约与校验器见 planners-review-core）。'
        + '页面可以留裸的 {{REVIEW_BRIDGE}} 注入点，不留也会补在 </body> 前；'
        + '产物本身就是 HTML 时，用 planners-review-core 的 scripts/open-artifact.mjs --entry <产物.html> 一条命令生成面（它已带 "annotate": true，人能直接改字/点选/框选）。'
        + '调用后人类的右侧栏出现审阅面，人在页面上审、写意见、下决定；每一次提交都会作为一条新消息唤醒你。'
        + '一份面一个标签，同一份面再调用 = 刷新那一个；打开不等于同意，等到提交的那条消息再动手。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['surface'],
        properties: {
          surface: {
            type: 'string',
            description: 'review-surface.json 的绝对路径。',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            message: { type: 'string' },
            surface: { type: 'string' },
            id: { type: 'string' },
            title: { type: 'string' },
            entry: { type: 'string' },
            capabilities: { type: 'array', items: { type: 'string' } },
            watching: { type: 'array', items: { type: 'string' } },
            warnings: { type: 'array', items: { type: 'string' } },
            bridge_ready: { type: 'boolean' },
            staleHost: { type: 'boolean' },
            staleReason: { type: 'string' },
            loadedBuildHash: { type: 'string' },
            diskBuildHash: { type: 'string' },
            session_id: { type: 'string' },
            revision: { type: 'number' },
            session_unknown: { type: 'boolean' },
            tab: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                revision: { type: 'number' },
              },
            },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      execute: async (args, execution) => {
        const sessionId = String(
          execution?.agent?.session?.id
          ?? execution?.agent?.session?.header?.conversationId
          ?? execution?.agent?.session?.header?.id
          ?? '',
        ).trim()
        const surfacePath = String(args?.surface || '').trim()
        const refuse = (message) => ({
          ok: false,
          message,
          surface: surfacePath,
          id: '',
          title: '',
          entry: '',
          capabilities: [],
          watching: [],
          warnings: [],
          bridge_ready: false,
        })
        if (surfacePath === '') return refuse('surface 不能为空')
        // No `sessionId === ''` refusal here on purpose: an unresolvable
        // conversation is not a reason to make the human hit a wall. The open
        // goes to the pending list and the panel on screen claims it.
        let surface
        try {
          surface = await loadSurface(surfacePath)
        } catch (error) {
          return refuse(error?.message ?? String(error))
        }
        // Preflight the two ways this can still be a dead tab, so the Agent hears
        // about it now instead of the human staring at a blank panel later.
        const entryFile = await canRead(surface.dir, surface.entry)
        if (!entryFile.ok) {
          const why = entryFile.reason === 'symlink' ? 'entry 经过符号链接落在 dir 之外' : 'entry 不在 dir 内或不存在'
          return refuse(`${why}：${surface.entry}`)
        }
        const bridgeChoice = await resolveBridgeFile(config?.reviewCoreDir)
        const bridge = bridgeChoice.file
        if (bridge === null) {
          return refuse(
            `找不到 ${REVIEW_CORE_PACKAGE}/${BRIDGE_RELATIVE.join('/')}；`
            + '设置 DSH_REVIEW_CORE_DIR 或本行的 reviewCoreDir',
          )
        }
        const bridgeSource = await readCoreTextCached(bridgeChoice)
        const missingApi = missingBridgeApi(bridgeSource)
        if (missingApi.length > 0) {
          return refuse(`${bridge} 缺少本宿主依赖的方法：${missingApi.join(', ')}`)
        }
        const degraded = missingOptionalBridgeApi(bridgeSource)
        if (surface.annotate) {
          const { file: annotateFile } = await resolveAnnotateFile(config?.reviewCoreDir)
          if (annotateFile === null) {
            return refuse(
              `surface 要了 annotate，但找不到 ${REVIEW_CORE_PACKAGE}/${ANNOTATE_RELATIVE.join('/')}；`
              + '设置 DSH_REVIEW_CORE_DIR 或本行的 reviewCoreDir',
            )
          }
        }
        // `watch` paths are resolved relative to the surface file; skipped/escaped entries emit warnings.
        const watch = []
        const warnings = contractWarnings(surface)
        if (degraded.length > 0) {
          // An optional action the bridge does not provide: the page still opens,
          // but the capability it backs is not advertised (see capabilitiesOf),
          // and the Agent hears why instead of opening a tab with a dead button.
          warnings.push(
            `这份 review-bridge.js 没有提供可选动作：${degraded.join(', ')}；`
            + '相关能力已降级（页面照常打开）',
          )
        }
        // 同一份产物被第二个面打开：出声，不拦。约定是"一个产物只归一个面"，
        // 但并排看两份是人的自由 —— 他们只需要知道提交会互相覆盖。
        {
          const now = Date.now()
          for (const [key, value] of ENTRY_OWNERS) {
            if (now - value.at > ENTRY_OWNER_TTL_MS) ENTRY_OWNERS.delete(key)
          }
          const owner = ENTRY_OWNERS.get(entryFile.real)
          if (owner && owner.surface !== surface.file) {
            warnings.push(
              `同一份产物已经由另一个面打开：${owner.surface}。`
              + '两个面各自写自己的 feedback，但产物只有一份 —— 同期提交会互相覆盖；'
              + '约定一个产物只归一个面。',
            )
          }
          ENTRY_OWNERS.set(entryFile.real, { surface: surface.file, at: now })
        }
        const watchGuardRoot = surface.projectRoot || surface.dir
        for (const rel of surface.watch) {
          // The watched file may legitimately not exist yet (watching for the
          // first render is the whole point), so this asks the fence where the
          // file WOULD land rather than whether it can be read.
          const rawTarget = resolve(surface.base, rel)
          const landed = await landingOf(surface.dir, rawTarget)
          if (!landed.ok) {
            const why = landed.reason === 'escape'
              ? 'watch 项落在 surface.dir 之外'
              : landed.reason === 'symlink'
                ? 'watch 项经过符号链接落在 surface.dir 之外'
                : 'watch 项无法解析成真实路径'
            warnings.push(`${why}，未监视（校验器会报 watch_outside_dir）：${rel}`)
            continue
          }
          if (watchGuardRoot !== surface.dir) {
            const rootLanded = await landingOf(watchGuardRoot, rawTarget)
            if (!rootLanded.ok) {
              const why = rootLanded.reason === 'escape'
                ? 'watch 项落在 project_root 之外'
                : rootLanded.reason === 'symlink'
                  ? 'watch 项经过符号链接落在 project_root 之外'
                  : 'watch 项无法解析成真实路径'
              warnings.push(`${why}，未监视：${rel}`)
              continue
            }
          }
          watch.push({
            rel,
            rawTarget,
            absolute: landed.target,
            root: surface.dir,
            guardRoot: watchGuardRoot,
          })
        }
        const data = surface.data
        const title = typeof data.title === 'string' ? data.title : ''
        const surfaceId = typeof data.id === 'string' ? data.id : ''
        await preemptLocalWaiter(surface.file, { configured: config?.reviewCoreDir, sessionId, logger: ctx.logger })
        // Append, never replace: the conversation's other review tabs stay where
        // they are. Re-opening THIS surface only steps its revision, which is
        // what makes the panel reload that one frame and leave the rest alone.
        const entry = surfaces.open({
          sessionId,
          surface: surface.file,
          title,
          id: surfaceId,
          watch,
        })
        const refunded = entry.pending === true
        if (refunded) {
          // No conversation identity. Refusing here used to be a wall in front of
          // the human ("打不开"); the surface now waits for the panel that is
          // actually on screen to claim it, and expires if nobody does.
          warnings.push(
            '没拿到这次对话的身份：面先停在待认领队列（10 秒内由当前显示的那次对话的侧栏认领），'
            + '不会挂到别的对话上；若侧栏没有出现，再调一次 review_open。',
          )
        }
        const [capabilities, build] = await Promise.all([
          capabilitiesOf(surface, config?.reviewCoreDir, ctx.logger),
          checkDockBuildStatus(surface, config?.reviewCoreDir),
        ])
        if (build.staleHost && build.staleReason) {
          warnings.push(build.staleReason)
        }
        return {
          ok: true,
          message: refunded
            ? '审阅面已排队等当前对话的侧栏认领；人类在页面上下决定时你才会被唤醒。'
            : '审阅面已挂到本对话的右侧栏（一份面一个标签）；人类切回本对话即可看到。'
              + '人类在页面上下决定，每一次提交你都会被唤醒。',
          surface: surface.file,
          id: surfaceId,
          title,
          entry: surface.entry,
          capabilities,
          watching: watch.map((entry) => entry.rel),
          warnings,
          bridge_ready: true,
          staleHost: build.staleHost,
          loadedBuildHash: build.loadedBuildHash,
          diskBuildHash: build.diskBuildHash,
          ...(build.staleHost ? { staleReason: build.staleReason } : {}),
          session_id: sessionId,
          // 新增：这一份的版本与「待认领」状态。都是加法，不删旧字段。
          revision: entry.revision,
          session_unknown: refunded,
          tab: { id: surfaceId, title, revision: entry.revision },
        }
      },
    })
  }, 'dsh-review-dock: review_open tool')

  /**
   * Model-facing seam: one short prompt section, so a task that needs human
   * feedback reaches for this dock instead of a chat Q&A loop.
   *
   * Registered through an optional injection rather than a bare `ctx.get` at
   * apply time: a service that is composed a moment later would otherwise make
   * this plugin silently skip the one thing that makes it discoverable.
   */
  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.effect(() => {
      const systemPrompt = serviceOf(promptCtx, 'systemPrompt')
      if (typeof systemPrompt?.section !== 'function') {
        promptCtx.logger?.warn?.(
          'dsh-review-dock: systemPrompt.section 不可用；模型不会被提示这条接缝（审阅仍可用，但只有工具描述在提示它）',
        )
        return () => {}
      }
      try {
        return systemPrompt.section({
          name: PROMPT_SECTION_NAME,
          order: PROMPT_SECTION_ORDER,
          text: PROMPT_SECTION_TEXT,
          // Required so literal `{{REVIEW_BRIDGE}}` in PROMPT_SECTION_TEXT is not template-interpolated.
          interpolate: false,
        })
      } catch (error) {
        // A prompt that cannot be registered must not take the dock down with it;
        // it degrades to "the tool description is the only nudge", loudly.
        promptCtx.logger?.warn?.(
          `dsh-review-dock: 注册模型提示段失败（审阅仍可用）：${error?.message ?? String(error)}`,
        )
        return () => {}
      }
    }, 'dsh-review-dock: model-facing review prompt')
  })

  // Deferred to when the session service actually exists; probing at apply time
  // would report a false "missing" during composition order.
  ctx.inject(['sessionController'], (sessionCtx) => {
    const missingApis = probeHostApis(sessionCtx)
    if (missingApis.length > 0) {
      sessionCtx.logger?.warn?.(
        `dsh-review-dock: 宿主 API 与预期不符：${missingApis.join('；')} —— DSH 可能升级了，相关功能会降级`,
      )
    }
  })

  ctx.logger?.info?.('dsh-review-dock: ready (surfaces under /api/review.*)')
}

export { apply, inject, name, handleReviewCommand, handleReviewSurface, handleReviewCurrent }
