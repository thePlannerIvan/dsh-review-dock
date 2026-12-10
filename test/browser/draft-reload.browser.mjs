/**
 * 真浏览器验收：写 → 刷新 → 字还在。
 * 单独跑：NODE_PATH=$(npm root -g) node test/browser/draft-reload.browser.mjs
 */
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { eventually, loadPlaywright, runIfMain, withBrowserHarness } from './harness.mjs'

export { loadPlaywright }

const PAGE = `<!doctype html>
<html>
<body>
  <textarea id="editor" placeholder="在这里写"></textarea>
  <div id="status">booting</div>
  {{REVIEW_BRIDGE}}
  <script>
    (async () => {
      const status = document.getElementById('status')
      const editor = document.getElementById('editor')
      try {
        const review = await ReviewBridge.connect()
        window.__review = review
        const saved = await review.draftRead()
        if (saved && saved.draft && typeof saved.draft.text === 'string') {
          editor.value = saved.draft.text
          status.textContent = 'restored'
        } else {
          status.textContent = 'empty'
        }
        let timer = null
        editor.addEventListener('input', () => {
          clearTimeout(timer)
          timer = setTimeout(async () => {
            try {
              await review.draft({ text: editor.value })
              status.textContent = 'saved'
            } catch (error) {
              status.textContent = 'save-failed: ' + error.message
            }
          }, 80)
        })
        window.__pageReady = true
      } catch (error) {
        status.textContent = 'connect-failed: ' + error.message
      }
    })()
  </script>
</body>
</html>`

function harnessHtml({ surface }) {
  return `<!doctype html>
<html>
<body>
  <h1>harness</h1>
  <div id="relay">waiting</div>
  <iframe id="frame" src="/api/review.page?surface=${encodeURIComponent(surface)}" style="width:640px;height:360px"></iframe>
  <script>
    window.__ModuleLoader__ = {
      load(registration) {
        window.__client = registration.factory(() => ({ createElement() {} }))
      },
    }
  </script>
  <script src="/client.js"></script>
  <script>
    (async () => {
      const frame = document.getElementById('frame')
      const relayNote = document.getElementById('relay')
      const surface = ${JSON.stringify(surface)}
      const tablePromise = fetch('/api/review.actions').then((response) => response.json())
      const metaPromise = fetch('/api/review.surface?surface=' + encodeURIComponent(surface)).then((response) => response.json())
      window.__relayErrors = []
      let nonce = ''
      const post = (payload) => frame.contentWindow.postMessage(Object.assign({ __review: true, nonce }, payload), '*')
      window.addEventListener('message', async (event) => {
        if (event.source !== frame.contentWindow) return
        const data = event.data
        if (!data || data.__review !== true) return
        const table = await tablePromise
        const meta = await metaPromise
        const capabilities = Array.isArray(meta?.surface?.capabilities) ? meta.surface.capabilities : []
        if (data.type === 'hello') {
          nonce = String(data.nonce || '')
          post({
            type: 'init',
            assetBase: new URL('.', window.location.href).href,
            surface: meta?.surface ? { id: meta.surface.id, title: meta.surface.title } : null,
            capabilities,
            host: meta?.host ?? null,
          })
          return
        }
        if (data.type !== 'call' || data.nonce !== nonce) return
        const action = (table.actions || []).find((entry) => entry.name === data.method)
        try {
          if (!action) throw new Error('表里没有这个动作：' + data.method)
          const result = await window.__client.carry(action, {
            surface,
            sessionId: 'harness-session',
            payload: data.payload || {},
            endpoint: (name) => new URL('api/' + name, window.location.href).href,
            fetch: (url, init) => fetch(url, init),
          })
          relayNote.textContent = data.method + ' ok'
          post({ type: 'result', id: data.id, ok: true, value: result.value })
        } catch (error) {
          window.__relayErrors.push(data.method + ': ' + String((error && error.message) || error))
          relayNote.textContent = data.method + ' failed'
          post({ type: 'result', id: data.id, ok: false, error: String((error && error.message) || error) })
        }
      })
      window.__harnessReady = true
    })()
  </script>
</body>
</html>`
}

export async function run({ headless = true } = {}) {
  return withBrowserHarness(
    {
      prefix: 'review-browser-',
      headless,
      async setup({ reviewDir, writeSurface }) {
        await writeFile(join(reviewDir, 'index.html'), PAGE)
        const surface = await writeSurface(reviewDir, 'surface.json', {
          id: 'acceptance/draft-reload',
          title: 'Draft reload acceptance',
          draft: 'draft.json',
          capabilities: ['draft'],
        })
        return {
          surface,
          draftFile: join(reviewDir, 'draft.json'),
          feedbackFile: join(reviewDir, 'feedback.json'),
        }
      },
      harnessHtml,
    },
    async ({ page, origin, draftFile, feedbackFile, consoleErrors }) => {
      await page.goto(`${origin}/`, { waitUntil: 'load' })
      const editor = page.frameLocator('#frame').locator('#editor')
      const status = page.frameLocator('#frame').locator('#status')
      await editor.waitFor({ state: 'visible', timeout: 15000 })
      await eventually('页面拿到桥', async () => (await status.textContent()) === 'empty')

      const text = '刷新之后这句话还在'
      await editor.fill(text)
      await eventually('草稿落盘', async () => {
        const saved = JSON.parse(await readFile(draftFile, 'utf8').catch(() => 'null'))
        return saved?.text === text
      })
      await eventually('页面显示已保存', async () => (await status.textContent()) === 'saved')

      await page.reload({ waitUntil: 'load' })
      const reloaded = page.frameLocator('#frame').locator('#editor')
      await reloaded.waitFor({ state: 'visible', timeout: 15000 })
      const restored = await eventually('刷新后取回草稿', async () => {
        const value = await reloaded.inputValue()
        return value === text ? value : null
      })
      const restoredStatus = await page.frameLocator('#frame').locator('#status').textContent()
      const relayErrors = await page.evaluate(() => window.__relayErrors ?? [])
      const feedbackExists = await readFile(feedbackFile, 'utf8').then(() => true).catch(() => false)

      return {
        restored,
        restoredStatus,
        relayErrors,
        consoleErrors,
        feedbackExists,
        draft: JSON.parse(await readFile(draftFile, 'utf8')),
      }
    },
  )
}

runIfMain(import.meta.url, run, (evidence) => evidence.restored !== undefined)
