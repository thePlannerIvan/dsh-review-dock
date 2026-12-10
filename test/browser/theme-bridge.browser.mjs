/**
 * 真浏览器验收：DSH 侧栏 iframe 无写死白底，宿主明暗主题（init + 实时切换）
 * 通过 review-bridge.js 透传写入 iframe 内 document.body 的 data-ds-dark-theme。
 * 单独跑：NODE_PATH=$(npm root -g) node test/browser/theme-bridge.browser.mjs
 */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { MICRO_REACT, runIfMain, withBrowserHarness } from './harness.mjs'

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

function harnessHtml({ surface }) {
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
      const registered = {}
      const ctx = {
        inject(_names, fn) { fn(ctx) },
        effect(run) { return run() || (() => {}) },
        get(name) { return name === 'layout' ? { openRightbar() {} } : undefined },
        logger: {},
        slots: {
          inject(_name, fn) { return fn() },
          register(definition, component) { registered[definition?.name ?? 'unknown'] = component; return () => {} },
        },
        sidebarRightTabs: { register() { return () => {} } },
        sidebarRight: {
          mounted: { getSnapshot: () => ${JSON.stringify(SESSION)} },
          tabsIn: () => [{ kind: 'review' }],
          openTab: () => {},
        },
      }
      window.__client.apply(ctx)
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
      window.__mountShell(registered['sidebar.right.pane.tab'], props, document.getElementById('shell'))
      window.__shellMounted = true
    })()
  </script>
</body>
</html>`
}

export async function run({ headless = true } = {}) {
  return withBrowserHarness(
    {
      prefix: 'review-theme-browser-',
      headless,
      async setup({ reviewDir, writeSurface, openSurface }) {
        await writeFile(join(reviewDir, 'index.html'), PAGE)
        const surface = await writeSurface(reviewDir, 'surface.json', {
          id: 'acceptance/theme',
          title: '暗色主题透传',
        })
        await openSurface(surface, SESSION)
        return { surface }
      },
      harnessHtml,
    },
    async ({ page, origin, consoleErrors }) => {
      await page.goto(`${origin}/`, { waitUntil: 'load' })
      await page.waitForFunction(() => window.__shellMounted === true, null, { timeout: 10000 })
      await page.frameLocator('#shell iframe').locator('#status').waitFor({ state: 'visible', timeout: 10000 })
      await page.waitForFunction(() => (
        document.querySelector('#shell iframe')?.contentDocument?.getElementById('status')?.textContent === 'ready'
      ), null, { timeout: 10000 })

      const readState = (includeIframeBg = false) => page.evaluate((withBg) => {
        const iframe = document.querySelector('#shell iframe')
        const doc = iframe.contentDocument
        const win = iframe.contentWindow
        return {
          ...(withBg ? {
            iframeBgStyle: iframe.style.background,
            iframeBgComputed: getComputedStyle(iframe).backgroundColor,
          } : {
            themeEvents: win.__themeEvents,
          }),
          bodyHasDark: doc.body.hasAttribute('data-ds-dark-theme'),
          bodyBg: getComputedStyle(doc.body).backgroundColor,
          bridgeTheme: win.__review?.theme,
          loadId: win.__loadId,
        }
      }, includeIframeBg)

      const initial = await readState(true)

      await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'))
      await page.waitForFunction(() => (
        document.querySelector('#shell iframe')?.contentDocument?.body?.hasAttribute('data-ds-dark-theme') === false
      ), null, { timeout: 5000 })
      const afterLight = await readState(false)

      await page.evaluate(() => document.documentElement.setAttribute('data-ds-dark-theme', ''))
      await page.waitForFunction(() => (
        document.querySelector('#shell iframe')?.contentDocument?.body?.hasAttribute('data-ds-dark-theme') === true
      ), null, { timeout: 5000 })
      const afterDarkOnRoot = await readState(false)

      return { initial, afterLight, afterDarkOnRoot, consoleErrors }
    },
  )
}

runIfMain(import.meta.url, run)
