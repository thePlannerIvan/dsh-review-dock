/**
 * Shared Chromium acceptance harness for `test/browser/*.browser.mjs`.
 *
 * Mounts the real `apply()` routes onto a local Node HTTP server, serves
 * `lib/client.js` verbatim, launches Playwright Chromium, captures console/page
 * errors, and cleans up browser, server, and temp sandbox on exit.
 */
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { apply } from '../../lib/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)

/** The plugin's own sidebar module, served to browser harnesses verbatim. */
export const CLIENT = resolve(here, '../../lib/client.js')

/** Resolve Playwright from local node_modules or global `npm root -g`. */
export function loadPlaywright() {
  try {
    return { playwright: require('playwright') }
  } catch {
    try {
      const root = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim()
      if (root === '') throw new Error('npm root -g returned nothing')
      const globalRequire = createRequire(join(root, 'noop.cjs'))
      return { playwright: globalRequire('playwright') }
    } catch (error) {
      return { error: `找不到 playwright：${error?.message ?? String(error)}（用 NODE_PATH=$(npm root -g) 跑）` }
    }
  }
}

/**
 * Minimal DOM React runtime for mounting the real `ReviewFrame` shell in a
 * standalone browser page without bundling React.
 */
export const MICRO_REACT = `
(function () {
  var hooks = [], cursor = 0, pending = [], cleanups = [], scheduled = false
  var shell = { component: null, props: null, container: null }
  function toDom(node) {
    if (node === null || node === undefined || node === false || node === true) return null
    if (typeof node === 'string' || typeof node === 'number') return document.createTextNode(String(node))
    if (Array.isArray(node)) {
      var frag = document.createDocumentFragment()
      for (var i = 0; i < node.length; i += 1) { var c = toDom(node[i]); if (c !== null) frag.append(c) }
      return frag
    }
    var el = document.createElement(node.type)
    var props = node.props || {}
    Object.keys(props).forEach(function (key) {
      var value = props[key]
      if (key === 'children' || value === undefined || value === null || value === false) return
      if (key === 'style' && typeof value === 'object') {
        Object.keys(value).forEach(function (name) { el.style[name] = value[name] })
        return
      }
      if (key === 'ref' && typeof value === 'object') { value.current = el; return }
      if (key.slice(0, 2) === 'on' && typeof value === 'function') {
        el.addEventListener(key.slice(2).toLowerCase(), value)
        return
      }
      el.setAttribute(key, value === true ? '' : String(value))
    })
    for (var j = 0; j < node.children.length; j += 1) {
      var dom = toDom(node.children[j])
      if (dom !== null) el.append(dom)
    }
    return el
  }
  var React = {
    createElement: function (type, props) {
      return { type: type, props: props || {}, children: Array.prototype.slice.call(arguments, 2) }
    },
    useState: function (initial) {
      var idx = cursor++
      if (!(idx in hooks)) hooks[idx] = { value: typeof initial === 'function' ? initial() : initial }
      var slot = hooks[idx]
      return [slot.value, function (next) {
        slot.value = typeof next === 'function' ? next(slot.value) : next
        schedule()
      }]
    },
    useRef: function (initial) {
      var idx = cursor++
      if (!(idx in hooks)) hooks[idx] = { current: initial }
      return hooks[idx]
    },
    useEffect: function (fn) { pending.push(fn) }
  }
  function render() {
    if (shell.component === null) return
    scheduled = false
    cursor = 0
    pending.length = 0
    for (var i = 0; i < cleanups.length; i += 1) { try { cleanups[i]() } catch (e) {} }
    cleanups.length = 0
    var dom = toDom(shell.component(shell.props))
    shell.container.replaceChildren()
    if (dom !== null) shell.container.append(dom)
    var effects = pending.slice()
    pending.length = 0
    for (var e = 0; e < effects.length; e += 1) {
      var cleanup = effects[e]()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    }
  }
  function schedule() {
    if (scheduled) return
    scheduled = true
    window.queueMicrotask(render)
  }
  window.__React = React
  window.__mountShell = function (component, props, container) {
    shell = { component: component, props: props, container: container }
    window.__renderShell = render
    render()
  }
})()
`

/** Send one plugin route through a real Node HTTP response. */
export async function serveRoute(route, request, response) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : Buffer.concat(chunks)
  const pluginResponse = await route.fetch(new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body,
  }))
  response.statusCode = pluginResponse.status
  for (const [key, value] of pluginResponse.headers) {
    if (key === 'connection' || key === 'transfer-encoding') continue
    response.setHeader(key, value)
  }
  response.end(Buffer.from(await pluginResponse.arrayBuffer()))
}

/** Resolve once `check()` returns a truthy value, or throw after `timeoutMs`. */
export async function eventually(label, check, timeoutMs = 15000) {
  const started = Date.now()
  for (;;) {
    const value = await check().catch(() => null)
    if (value) return value
    if (Date.now() - started > timeoutMs) throw new Error(`等不到${label}`)
    await new Promise((done) => setTimeout(done, 100))
  }
}

/** Write a valid review-surface/2.0.0 manifest into `dir`. */
export async function writeSurface(dir, fileName, overrides = {}) {
  const file = join(dir, fileName)
  await writeFile(file, JSON.stringify({
    contract_version: 'review-surface/2.0.0',
    id: 'acceptance/surface',
    title: 'Acceptance',
    project_root: '..',
    dir: '.',
    entry: 'index.html',
    feedback: 'feedback.json',
    wake: { mode: 'queue', text: '{unit}' },
    capabilities: [],
    ...overrides,
  }))
  return file
}

/** Mount `apply()` onto a fake Cordis context and expose routes + `review_open`. */
export function mountDockPlugin() {
  const routes = []
  const tools = []
  const toolsService = { register(definition) { tools.push(definition); return () => {} } }
  const get = (name) => (name === 'tools' ? toolsService : undefined)
  const ctx = {
    inject(_names, fn) {
      fn({
        connection: { fetch: { register(route) { routes.push(route); return () => {} } } },
        effect: (run) => (run() ?? (() => {})),
        logger: {},
        get,
        tools: toolsService,
      })
    },
    effect: (run) => (run() ?? (() => {})),
    get,
    logger: {},
    tools: toolsService,
  }
  apply(ctx, process.env.DSH_REVIEW_CORE_DIR ? { reviewCoreDir: process.env.DSH_REVIEW_CORE_DIR } : {})
  const openSurface = async (surface, sessionId) => {
    const receipt = await tools[0].execute({ surface }, { agent: { session: { id: sessionId } } })
    if (receipt?.ok !== true) throw new Error(`review_open 失败：${JSON.stringify(receipt)}`)
    return receipt
  }
  return { routes, tools, openSurface }
}

/**
 * Full browser acceptance lifecycle: temp dir + plugin mount + local HTTP server +
 * Chromium browser/page + automatic teardown in `finally`.
 */
export async function withBrowserHarness(options, fn) {
  const { prefix = 'review-browser-', headless = true, setup, harnessHtml, customRoutes } = options
  const { playwright, error: playwrightError } = loadPlaywright()
  if (playwright === undefined) throw new Error(playwrightError)

  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  const reviewDir = join(root, 'review')
  await mkdir(reviewDir, { recursive: true })

  const plugin = mountDockPlugin()
  const setupResult = setup ? await setup({ root, reviewDir, writeSurface, ...plugin }) : {}
  const clientSource = await readFile(CLIENT, 'utf8')
  const indexHtml = typeof harnessHtml === 'function' ? harnessHtml(setupResult) : harnessHtml

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, `http://127.0.0.1:${server.address().port}`)
    request.url = url.href
    try {
      if (url.pathname === '/') {
        response.statusCode = 200
        response.setHeader('content-type', 'text/html; charset=utf-8')
        response.end(indexHtml)
        return
      }
      if (url.pathname === '/client.js') {
        response.statusCode = 200
        response.setHeader('content-type', 'text/javascript; charset=utf-8')
        response.end(clientSource)
        return
      }
      if (typeof customRoutes === 'function') {
        const handled = await customRoutes(url, request, response, { ...plugin, ...setupResult })
        if (handled) return
      }
      const route = plugin.routes.find((entry) => entry.path === url.pathname && entry.methods.includes(request.method))
      if (route === undefined) {
        response.statusCode = 404
        response.end(`no route ${request.method} ${url.pathname}`)
        return
      }
      await serveRoute(route, request, response)
    } catch (error) {
      response.statusCode = 500
      response.end(String(error?.message ?? error))
    }
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const origin = `http://127.0.0.1:${server.address().port}`

  const browser = await playwright.chromium.launch({ headless })
  const consoleErrors = []
  try {
    const page = await browser.newPage()
    page.on('console', (message) => {
      if (process.env.REVIEW_BROWSER_DEBUG === '1') console.log('[console]', message.type(), message.text())
      if (message.type() === 'error') consoleErrors.push(message.text())
    })
    page.on('pageerror', (error) => {
      if (process.env.REVIEW_BROWSER_DEBUG === '1') console.log('[pageerror]', String(error?.message ?? error))
      consoleErrors.push(String(error?.message ?? error))
    })
    return await fn({ browser, page, origin, root, reviewDir, consoleErrors, ...plugin, ...setupResult })
  } finally {
    await browser.close().catch(() => {})
    await new Promise((done) => server.close(done))
    await rm(root, { recursive: true, force: true })
  }
}

/** Run `run()` when a browser acceptance script is invoked directly from CLI. */
export function runIfMain(metaUrl, run, isOk = () => true) {
  if (process.argv[1] !== undefined && metaUrl === pathToFileURL(resolve(process.argv[1])).href) {
    run()
      .then((evidence) => {
        console.log(JSON.stringify(evidence, null, 2))
        if (isOk(evidence)) process.exitCode = 0
      })
      .catch((error) => {
        console.error(error)
        process.exitCode = 1
      })
  }
}
