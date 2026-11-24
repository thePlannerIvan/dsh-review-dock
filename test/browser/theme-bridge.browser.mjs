/**
 * 真浏览器验收：DSH 侧栏 iframe 无写死白底，且宿主明暗主题（init + 实时切换）
 * 通过 review-bridge.js 透传写入 iframe 内 document.body 的 data-ds-dark-theme。
 *
 * 单独跑：
 *   NODE_PATH=$(npm root -g) node test/browser/theme-bridge.browser.mjs
 * 或由 test/theme-bridge.test.mjs 在 `node --test` 里调 `run()`。
 */
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { apply } from '../../lib/index.js'
import { loadPlaywright } from './draft-reload.browser.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const CLIENT = resolve(here, '../../lib/client.js')
const SESSION = 'session-theme'

const PAGE = `<!doctype html>
<html>
<head>
  <style>
    body { background: #ffffff; color: #111827; margin: 0; }
    body[data-ds-dark-theme] { background: #18181a; color: #e9e9ec; }
  </style>
</head>
<body>
  <div id="status">booting</div>
  {{REVIEW_BRIDGE}}
  <script>
    window.__loadId = Math.random().toString(36).slice(2)
    window.__themeEvents = []
    ;(async () => {
      try {
        const review = await ReviewBridge.connect()
        window.__review = review
        review.on('theme', (ev) => window.__themeEvents.push(ev.theme))
        document.getElementById('status').textContent = 'ready'
      } catch (error) {
        document.getElementById('status').textContent = 'failed: ' + error.message
      }
    })()
  </script>
</body>
</html>`

const MICRO_REACT = `
  (function () {
    var hooks = []
    var cursor = 0
    var pending = []
    var cleanups = []
    var scheduled = false
    var shell = { component: null, props: null, container: null }

    function toDom(node) {
      if (node === null || node === undefined || node === false || node === true) return null
      if (typeof node === 'string' || typeof node === 'number') return document.createTextNode(String(node))
      if (Array.isArray(node)) {
        var fragment = document.createDocumentFragment()
        for (var i = 0; i < node.length; i += 1) {
          var child = toDom(node[i])
          if (child !== null) fragment.append(child)
        }
        return fragment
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
      for (var c = 0; c < node.children.length; c += 1) {
        var dom = toDom(node.children[c])
        if (dom !== null) el.append(dom)
      }
      return el
    }

    var React = {
      createElement: function (type, props) {
        return { type: type, props: props || {}, children: Array.prototype.slice.call(arguments, 2) }
      },
      useState: function (initial) {
        var index = cursor++
        if (!(index in hooks)) hooks[index] = { value: typeof initial === 'function' ? initial() : initial }
        var slot = hooks[index]
        return [slot.value, function (next) {
          slot.value = typeof next === 'function' ? next(slot.value) : next
          schedule()
        }]
      },
      useRef: function (initial) {
        var index = cursor++
        if (!(index in hooks)) hooks[index] = { current: initial }
        return hooks[index]
      },
      useEffect: function (fn) {
        pending.push(fn)
      }
    }

    function render() {
      if (shell.component === null) return
      scheduled = false
      cursor = 0
      pending.length = 0
      for (var i = 0; i < cleanups.length; i += 1) {
        try { cleanups[i]() } catch (e) {}
      }
      cleanups.length = 0
      var tree = shell.component(shell.props)
      var dom = toDom(tree)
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
      render()
    }
  })()
`

function harness(surface) {
  return `<!doctype html>
<html>
<body data-ds-dark-theme="" style="background:#151517;margin:0">
  <div id="shell" style="height:400px;display:flex;flex-direction:column"></div>
  <script>${MICRO_REACT}</script>
  <script>
    window.__ModuleLoader__ = {
      load(registration) {
        window.__client = registration.factory((name) => (name === 'react' ? window.__React : {}))
      },
    }
  </script>
  <script src="/client.js"></script>
  <script>
    (() => {
      const client = window.__client
      const registered = {}
      const ctx = {
        inject(_names, fn) { fn(ctx) },
        effect(run) { const dispose = run(); return dispose || (() => {}) },
        get(name) { return name === 'layout' ? { openRightbar() {} } : undefined },
        logger: {},
        slots: {
          inject(_name, fn) { return fn() },
          register(definition, component) {
            registered[definition?.name ?? 'unknown'] = component
            return () => {}
          },
        },
        sidebarRightTabs: { register() { return () => {} } },
        sidebarRight: {
          mounted: { getSnapshot: () => ${JSON.stringify(SESSION)} },
          tabsIn: () => [{ kind: 'review' }],
          openTab: () => {},
        },
      }
      client.apply(ctx)
      const props = {
        sessionId: ${JSON.stringify(SESSION)},
        useTabInfo: () => ({
          tab: {
            id: 'tab-theme',
            navigation: { params: { surface: ${JSON.stringify(surface)}, sessionId: ${JSON.stringify(SESSION)} } },
            actions: { openTab: () => {} },
          },
        }),
      }
      const component = registered['sidebar.right.pane.tab']
      window.__mountShell(component, props, document.getElementById('shell'))
      window.__shellMounted = true
    })()
  </script>
</body>
</html>`
}

async function serveRoute(route, request, response) {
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

export async function run({ headless = true } = {}) {
  const { playwright, error: playwrightError } = loadPlaywright()
  if (playwright === undefined) throw new Error(playwrightError)

  const root = await mkdtemp(join(tmpdir(), 'review-theme-browser-'))
  const reviewDir = join(root, 'review')
  await mkdir(reviewDir, { recursive: true })
  await writeFile(join(reviewDir, 'index.html'), PAGE)
  const surface = join(reviewDir, 'surface.json')
  await writeFile(surface, JSON.stringify({
    contract_version: 'review-surface/2.0.0',
    id: 'acceptance/theme',
    title: '暗色主题透传',
    project_root: '..',
    dir: '.',
    entry: 'index.html',
    feedback: 'feedback.json',
    wake: { mode: 'queue', text: '{unit}' },
    capabilities: [],
  }))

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

  await tools[0].execute({ surface }, { agent: { session: { id: SESSION } } })

  const clientSource = await readFile(CLIENT, 'utf8')
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, `http://127.0.0.1:${server.address().port}`)
    request.url = url.href
    try {
      if (url.pathname === '/') {
        response.statusCode = 200
        response.setHeader('content-type', 'text/html; charset=utf-8')
        response.end(harness(surface))
        return
      }
      if (url.pathname === '/client.js') {
        response.statusCode = 200
        response.setHeader('content-type', 'text/javascript; charset=utf-8')
        response.end(clientSource)
        return
      }
      const route = routes.find((entry) => entry.path === url.pathname && entry.methods.includes(request.method))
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
      if (message.type() === 'error') consoleErrors.push(message.text())
    })
    page.on('pageerror', (error) => {
      consoleErrors.push(String(error?.message ?? error))
    })
    await page.goto(origin + '/', { waitUntil: 'load' })
    await page.waitForFunction(() => window.__shellMounted === true, null, { timeout: 10000 })
    const frameLocator = page.frameLocator('#shell iframe')
    await frameLocator.locator('#status').waitFor({ state: 'visible', timeout: 10000 })
    await page.waitForFunction(() => {
      const iframe = document.querySelector('#shell iframe')
      return iframe?.contentDocument?.getElementById('status')?.textContent === 'ready'
    }, null, { timeout: 10000 })

    const initial = await page.evaluate(() => {
      const iframe = document.querySelector('#shell iframe')
      const doc = iframe.contentDocument
      const win = iframe.contentWindow
      return {
        iframeBgStyle: iframe.style.background,
        iframeBgComputed: getComputedStyle(iframe).backgroundColor,
        bodyHasDark: doc.body.hasAttribute('data-ds-dark-theme'),
        bodyBg: getComputedStyle(doc.body).backgroundColor,
        bridgeTheme: win.__review?.theme,
        loadId: win.__loadId,
      }
    })

    // Live toggle to light on parent document.body
    await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'))
    await page.waitForFunction(() => {
      const iframe = document.querySelector('#shell iframe')
      return iframe?.contentDocument?.body?.hasAttribute('data-ds-dark-theme') === false
    }, null, { timeout: 5000 })

    const afterLight = await page.evaluate(() => {
      const iframe = document.querySelector('#shell iframe')
      const doc = iframe.contentDocument
      const win = iframe.contentWindow
      return {
        bodyHasDark: doc.body.hasAttribute('data-ds-dark-theme'),
        bodyBg: getComputedStyle(doc.body).backgroundColor,
        bridgeTheme: win.__review?.theme,
        themeEvents: win.__themeEvents,
        loadId: win.__loadId,
      }
    })

    // Live toggle back to dark via parent document.documentElement
    await page.evaluate(() => document.documentElement.setAttribute('data-ds-dark-theme', ''))
    await page.waitForFunction(() => {
      const iframe = document.querySelector('#shell iframe')
      return iframe?.contentDocument?.body?.hasAttribute('data-ds-dark-theme') === true
    }, null, { timeout: 5000 })

    const afterDarkOnRoot = await page.evaluate(() => {
      const iframe = document.querySelector('#shell iframe')
      const doc = iframe.contentDocument
      const win = iframe.contentWindow
      return {
        bodyHasDark: doc.body.hasAttribute('data-ds-dark-theme'),
        bodyBg: getComputedStyle(doc.body).backgroundColor,
        bridgeTheme: win.__review?.theme,
        themeEvents: win.__themeEvents,
        loadId: win.__loadId,
      }
    })

    return { initial, afterLight, afterDarkOnRoot, consoleErrors }
  } finally {
    await browser.close().catch(() => {})
    await new Promise((done) => server.close(done))
    await rm(root, { recursive: true, force: true })
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run()
    .then((evidence) => {
      console.log(JSON.stringify(evidence, null, 2))
    })
    .catch((error) => {
      console.error(error)
      process.exitCode = 1
    })
}
