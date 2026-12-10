/**
 * 真浏览器验收：A 对话开面、切到 B 看不见、切回 A 还在。
 * 单独跑：NODE_PATH=$(npm root -g) node test/browser/panel-conversations.browser.mjs
 */
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { eventually, runIfMain, withBrowserHarness } from './harness.mjs'

const SESSION_A = 'session-A'
const SESSION_B = 'session-B'

const PAGE = `<!doctype html>
<html>
<body>
  <textarea id="note" placeholder="在这里写"></textarea>
  <div id="status">booting</div>
  <div id="born"></div>
  {{REVIEW_BRIDGE}}
  <script>
    (async () => {
      const status = document.getElementById('status')
      try {
        const review = await ReviewBridge.connect()
        window.__review = review
        window.__bornAt = String(Math.random())
        document.getElementById('born').textContent = window.__bornAt
        const surface = await review.readText('surface.json')
        status.textContent = typeof surface === 'string' && surface.length > 0 ? 'ready' : 'empty'
        window.__pageReady = true
      } catch (error) {
        status.textContent = 'failed: ' + error.message
      }
    })()
  </script>
</body>
</html>`

function harnessHtml() {
  return `<!doctype html>
<html>
<body>
  <div id="column-A" data-session="${SESSION_A}"><h1>conversation A</h1><div class="tabs"></div></div>
  <div id="column-B" data-session="${SESSION_B}"><h1>conversation B</h1><div class="tabs"></div></div>
  <script>
    window.__ModuleLoader__ = {
      load(registration) {
        window.__client = registration.factory(() => ({ createElement() {} }))
      },
    }
  </script>
  <script src="/client.js"></script>
  <script>
    (() => {
      const client = window.__client
      const sessions = [${JSON.stringify(SESSION_A)}, ${JSON.stringify(SESSION_B)}]
      const layouts = new Map(sessions.map((sessionId) => [sessionId, []]))
      const seats = new Map()
      const frames = []
      const receipts = {}
      let onScreen = ${JSON.stringify(SESSION_A)}
      let nextTab = 1

      const columnOf = (sessionId) => document.getElementById(sessionId === ${JSON.stringify(SESSION_A)} ? 'column-A' : 'column-B')
      function seatOf(sessionId) {
        let seat = seats.get(sessionId)
        if (seat === undefined) {
          seat = {
            surfaces: new Set(),
            placer: (kind, options) => {
              layouts.get(sessionId).push({ kind, id: 'tab-' + (nextTab++), params: options.params })
              render()
            },
          }
          seats.set(sessionId, seat)
        }
        return seat
      }

      const host = {
        onScreen: () => onScreen,
        reviewTabs: (sessionId) => layouts.get(sessionId).map((tab) => ({ kind: tab.kind })),
        mountedTabs: (sessionId) => {
          const seat = seats.get(sessionId)
          return { placer: seat?.placer, surfaces: new Set(seat === undefined ? [] : seat.surfaces), unbound: 0 }
        },
        reveal: () => {},
        openTab: (kind, options) => {
          if (!layouts.has(onScreen)) throw new Error('no conversation on screen')
          layouts.get(onScreen).push({ kind, id: 'tab-' + (nextTab++), params: options.params })
          render()
        },
      }

      const noActions = new URLSearchParams(window.location.search).has('no-actions')
      const panel = client.createPanel({
        host,
        endpoint: (name) => new URL('api/' + name, window.location.href).href,
        fetch: (url, init) => (noActions && String(url).includes('/api/review.actions')
          ? Promise.resolve({ ok: false, status: 503, json: async () => ({}) })
          : fetch(url, init)),
      })
      panel.subscribe(render)

      const surfaceOf = (tab) => panel.surfaceForTab({ sessionId: tab.sessionId, tabId: tab.id, named: tab.params?.surface ?? '' })

      function render() {
        for (const sessionId of sessions) {
          const column = columnOf(sessionId)
          column.style.display = sessionId === onScreen ? '' : 'none'
          const holder = column.querySelector('.tabs')
          const wanted = layouts.get(sessionId).filter((tab) => (tab.params?.surface ?? '') !== '')
          for (const entry of [...frames]) {
            if (entry.sessionId !== sessionId || wanted.some((tab) => tab.id === entry.tabId)) continue
            entry.frame.remove()
            frames.splice(frames.indexOf(entry), 1)
            seatOf(sessionId).surfaces.delete(entry.surface)
          }
          for (const tab of wanted) {
            const surface = surfaceOf({ ...tab, sessionId })
            const revision = panel.revision(sessionId, surface)
            const existing = frames.find((entry) => entry.tabId === tab.id)
            if (existing !== undefined) {
              if (existing.revision !== revision) {
                existing.revision = revision
                existing.frame.src = '/api/review.page?surface=' + encodeURIComponent(surface) + '&r=' + revision
              }
              continue
            }
            const frame = document.createElement('iframe')
            frame.className = 'review-frame'
            frame.dataset.tabId = tab.id
            frame.dataset.surface = surface
            frame.src = '/api/review.page?surface=' + encodeURIComponent(surface) + '&r=' + revision
            frame.style.width = '520px'
            frame.style.height = '260px'
            holder.append(frame)
            frames.push({ frame, tabId: tab.id, sessionId, surface, revision, nonce: '' })
            seatOf(sessionId).surfaces.add(surface)
          }
        }
        window.__state = () => ({
          onScreen,
          layouts: [...layouts.entries()].map(([sessionId, tabs]) => ({ sessionId, tabs: tabs.map((tab) => ({ id: tab.id, surface: tab.params?.surface ?? '' })) })),
          frames: frames.map((entry) => ({ tabId: entry.tabId, sessionId: entry.sessionId, surface: entry.surface, revision: entry.revision })),
          receipts,
        })
        window.__harnessReady = true
      }

      window.addEventListener('message', async (event) => {
        const entry = frames.find((candidate) => candidate.frame.contentWindow === event.source)
        if (entry === undefined) return
        const data = event.data
        if (data === null || typeof data !== 'object' || data.__review !== true) return
        const post = (payload) => entry.frame.contentWindow.postMessage(Object.assign({ __review: true, nonce: entry.nonce }, payload), '*')
        if (data.type === 'hello') {
          const helloNonce = String(data.nonce ?? '')
          entry.nonce = helloNonce
          if (helloNonce === '') return
          try {
            const meta = await (await fetch('/api/review.surface?surface=' + encodeURIComponent(entry.surface), { cache: 'no-store' })).json()
            if (entry.nonce !== helloNonce) return
            post({
              type: 'init',
              assetBase: new URL('.', window.location.href).href,
              surface: meta?.surface ? { id: meta.surface.id, title: meta.surface.title } : null,
              capabilities: Array.isArray(meta?.surface?.capabilities) ? meta.surface.capabilities : [],
              host: meta?.host ?? null,
            })
          } catch {
            if (entry.nonce !== helloNonce) return
            post({ type: 'init', assetBase: new URL('.', window.location.href).href, surface: null, capabilities: [], host: null })
          }
          return
        }
        if (entry.nonce === '' || data.nonce !== entry.nonce || data.type !== 'call') return
        const callNonce = entry.nonce
        try {
          const result = await panel.relay({
            sessionId: entry.sessionId,
            surface: entry.surface,
            method: data.method,
            payload: data.payload ?? {},
          })
          if (entry.nonce !== callNonce) return
          post({ type: 'result', id: data.id, ok: true, value: result.value })
        } catch (error) {
          if (entry.nonce !== callNonce) return
          post({ type: 'result', id: data.id, ok: false, error: String(error?.message ?? error) })
        }
      })

      async function poll(sessionId) {
        try {
          const response = await fetch('/api/review.current?sessionId=' + encodeURIComponent(sessionId), { cache: 'no-store' })
          if (response.ok) receipts[sessionId] = panel.observe(sessionId, await response.json())
        } catch { /* ignore */ }
      }
      setInterval(() => { for (const sessionId of sessions) poll(sessionId) }, 250)
      window.__switchTo = (sessionId) => { onScreen = sessionId; render() }
      render()
    })()
  </script>
</body>
</html>`
}

export async function run({ headless = true } = {}) {
  return withBrowserHarness(
    {
      prefix: 'review-panel-browser-',
      headless,
      async setup({ reviewDir, writeSurface, openSurface }) {
        await writeFile(join(reviewDir, 'index.html'), PAGE)
        const surface = await writeSurface(reviewDir, 'surface.json', {
          id: 'acceptance/panel-conversations',
          title: 'Panel conversations acceptance',
        })
        const opened = await openSurface(surface, SESSION_A)
        return { surface, feedbackFile: join(reviewDir, 'feedback.json'), opened }
      },
      harnessHtml,
    },
    async ({ browser, page, origin, feedbackFile, opened, consoleErrors }) => {
      await page.goto(`${origin}/`, { waitUntil: 'load' })
      await eventually('侧栏立起来', async () => await page.evaluate(() => window.__harnessReady === true))

      const noteA = page.frameLocator('#column-A iframe').locator('#note')
      await noteA.waitFor({ state: 'visible', timeout: 15000 })
      const statusA = page.frameLocator('#column-A iframe').locator('#status')
      await eventually('A 的页面拿到桥并读到自己的文件', async () => (await statusA.textContent()) === 'ready')
      const bornBefore = await page.frameLocator('#column-A iframe').locator('#born').textContent()

      const text = 'A 对话里写的批注'
      await noteA.fill(text)
      await eventually('A 里有一个审阅标签', async () => {
        const state = await page.evaluate(() => window.__state())
        return state.frames.filter((frame) => frame.sessionId === SESSION_A).length === 1
      })

      await page.waitForTimeout(900)
      const beforeSwitch = await page.evaluate(() => window.__state())
      await page.evaluate((sessionId) => window.__switchTo(sessionId), SESSION_B)
      await eventually('B 的栏出现', async () => await page.evaluate(() => window.__state().onScreen === 'session-B'))
      await page.waitForTimeout(900)
      const afterSwitch = await page.evaluate(() => window.__state())
      const aColumnVisibleInB = await page.locator('#column-A').isVisible()
      const bFrameCountInB = await page.locator('#column-B iframe').count()

      await page.evaluate((sessionId) => window.__switchTo(sessionId), SESSION_A)
      await eventually('A 的栏回来', async () => await page.evaluate(() => window.__state().onScreen === 'session-A'))
      await page.waitForTimeout(900)
      const afterReturn = await page.evaluate(() => window.__state())
      const noteAfter = await noteA.inputValue()
      const bornAfter = await page.frameLocator('#column-A iframe').locator('#born').textContent()
      const aFrameCountAfter = await page.locator('#column-A iframe').count()
      const receipts = await page.evaluate(() => window.__state().receipts)
      const feedbackExists = await readFile(feedbackFile, 'utf8').then(() => true).catch(() => false)

      const tableConsoleErrors = []
      const tablePage = await browser.newPage()
      tablePage.on('console', (m) => { if (m.type() === 'error') tableConsoleErrors.push(m.text()) })
      tablePage.on('pageerror', (e) => tableConsoleErrors.push(String(e?.message ?? e)))
      await tablePage.goto(`${origin}/?no-actions=1`, { waitUntil: 'load' })
      const tableStatus = tablePage.frameLocator('#column-A iframe').locator('#status')
      const tableFailure = await eventually('页面看到动作表失败的原因', async () => {
        const value = await tableStatus.textContent()
        return typeof value === 'string' && value.startsWith('failed:') ? value : null
      })
      await tablePage.close()

      return {
        beforeSwitch,
        afterSwitch,
        afterReturn,
        aColumnVisibleInB,
        bFrameCountInB,
        aFrameCountAfter,
        noteBefore: text,
        noteAfter,
        bornBefore,
        bornAfter,
        receipts,
        tableFailure,
        tableConsoleErrors,
        consoleErrors,
        feedbackExists,
        opened: { ok: opened.ok, tab: opened.tab },
      }
    },
  )
}

runIfMain(import.meta.url, run, (evidence) => evidence.noteAfter === evidence.noteBefore)
