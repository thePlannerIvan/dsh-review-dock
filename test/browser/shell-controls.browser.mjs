/**
 * 真浏览器验收：外壳渲染出来的控件里不存在「保存」类按钮，放置失败在帧底下留一行原因。
 * 单独跑：NODE_PATH=$(npm root -g) node test/browser/shell-controls.browser.mjs
 */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { MICRO_REACT, eventually, runIfMain, withBrowserHarness } from './harness.mjs'

const SESSION = 'session-shell'

const PAGE = `<!doctype html>
<html>
<body>
  <textarea id="note" placeholder="在这里写"></textarea>
  <div id="status">booting</div>
  {{REVIEW_BRIDGE}}
  <script>
    (async () => {
      try {
        window.__review = await ReviewBridge.connect()
        document.getElementById('status').textContent = 'ready'
      } catch (error) {
        document.getElementById('status').textContent = 'failed: ' + error.message
      }
    })()
  </script>
</body>
</html>`

function harnessHtml({ surface }) {
  return `<!doctype html>
<html>
<body>
  <div id="column" data-session="${SESSION}"><h1>conversation</h1><div id="shell"></div></div>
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
      const layouts = new Map([[${JSON.stringify(SESSION)}, []]])
      const registered = {}
      let failing = false
      const surface = ${JSON.stringify(surface)}
      const openTab = (kind, options) => {
        if (failing) throw new Error('右栏没有可用的控制器')
        layouts.get(${JSON.stringify(SESSION)}).push({ kind, params: options.params })
      }
      const ctx = {
        inject(_names, fn) { fn(ctx) },
        effect(run) { return run() || (() => {}) },
        get(name) { return name === 'layout' ? { openRightbar() {} } : undefined },
        logger: {},
        slots: {
          inject(_name, fn) { return fn() },
          register(definition, component) { registered[definition?.name ?? 'unknown'] = component; return () => {} },
        },
        sidebarRightTabs: { register(definition) { registered.tabType = definition; return () => {} } },
        sidebarRight: {
          mounted: { getSnapshot: () => ${JSON.stringify(SESSION)} },
          tabsIn: (sessionId) => (layouts.get(sessionId) ?? []).map((tab) => ({ kind: tab.kind })),
          openTab,
        },
      }
      window.__client.apply(ctx)

      const props = {
        sessionId: ${JSON.stringify(SESSION)},
        useTabInfo: () => ({
          tab: {
            id: 'tab-0',
            navigation: { params: { surface, sessionId: ${JSON.stringify(SESSION)} } },
            actions: { openTab },
          },
        }),
      }
      window.__setFailing = (next) => { failing = next === true }
      window.__shellMounted = false
      const component = registered['sidebar.right.pane.tab']
      if (typeof component !== 'function') {
        document.getElementById('shell').textContent = 'shell not registered'
      } else {
        window.__mountShell(component, props, document.getElementById('shell'))
        window.__shellMounted = true
      }
    })()
  </script>
</body>
</html>`
}

export async function run({ headless = true } = {}) {
  return withBrowserHarness(
    {
      prefix: 'review-shell-browser-',
      headless,
      async setup({ reviewDir, writeSurface, openSurface }) {
        await writeFile(join(reviewDir, 'index.html'), PAGE)
        const surface = await writeSurface(reviewDir, 'surface.json', {
          id: 'acceptance/surface',
          title: '外壳控件验收',
          feedback: 'surface-feedback.json',
        })
        const second = await writeSurface(reviewDir, 'second.json', {
          id: 'acceptance/second',
          title: '第二份面',
          feedback: 'second-feedback.json',
        })
        await openSurface(surface, SESSION)
        return { surface, second }
      },
      harnessHtml,
      async customRoutes(url, _request, response, { tools, second }) {
        if (url.pathname !== '/__hand-over') return false
        const receipt = await tools[0].execute({ surface: second }, { agent: { session: { id: SESSION } } })
        response.statusCode = 200
        response.setHeader('content-type', 'application/json; charset=utf-8')
        response.end(JSON.stringify(receipt ?? null))
        return true
      },
    },
    async ({ page, origin, consoleErrors }) => {
      await page.goto(`${origin}/`, { waitUntil: 'load' })
      await eventually('外壳渲染出来', async () => await page.evaluate(() => window.__shellMounted === true))
      await eventually('外壳里挂着审阅帧', async () => (await page.locator('#shell iframe').count()) === 1)
      await eventually('帧里的页面连上桥', async () => (await page.frameLocator('#shell iframe').locator('#status').textContent()) === 'ready')

      const controlsNow = () => page.evaluate(() => {
        const shell = document.getElementById('shell')
        const nodes = [...shell.querySelectorAll('button, input, select, textarea, form, a, [role="button"], [type="submit"]')]
        return nodes.map((node) => `${node.tagName.toLowerCase()}[${node.getAttribute('type') ?? ''}] ${(node.textContent ?? '').trim()} ${node.getAttribute('aria-label') ?? ''}`.trim())
      })

      const quietControls = await controlsNow()
      const quietLines = await page.evaluate(() => [...document.querySelectorAll('#shell [role="status"]')].map((n) => n.textContent))

      await page.evaluate(() => window.__setFailing(true))
      await page.evaluate(() => fetch('/__hand-over').then((r) => r.json()))
      const failureLine = await eventually('外壳把放置失败的原因写出来', async () => {
        const lines = await page.evaluate(() => [...document.querySelectorAll('#shell [role="status"]')].map((n) => n.textContent))
        const line = lines.find((text) => /放置失败/.test(text ?? '')) ?? ''
        return line.includes('右栏没有可用的控制器') ? line : null
      })
      const loudControls = await controlsNow()

      return { shellMounted: true, quietControls, quietLines, failureLine, loudControls, consoleErrors }
    },
  )
}

runIfMain(import.meta.url, run, (evidence) => Array.isArray(evidence.quietControls))
