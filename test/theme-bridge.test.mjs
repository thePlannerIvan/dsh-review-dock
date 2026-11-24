/**
 * 暗色主题透传：
 * 1. ReviewFrame iframe 不写死白底；
 * 2. init 携带宿主的 theme: 'dark' | 'light'；
 * 3. MutationObserver 监听宿主 data-ds-dark-theme 变更并实时 postMessage review/theme；
 * 4. 真 Chromium 下 DSH 宿主切换明暗，iframe 内 document.body 自动同步 data-ds-dark-theme 且不重载。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { run } from './browser/theme-bridge.browser.mjs'
import { core, skip } from './support/browser-core.mjs'
import { loadClient } from './support/panel-harness.mjs'

function findElement(node, tag) {
  if (!node || typeof node !== 'object') return null
  if (node.type === tag) return node
  for (const child of node.children ?? []) {
    const found = findElement(child, tag)
    if (found) return found
  }
  return null
}

function makeFakeElement(attrs = {}) {
  const map = new Map(Object.entries(attrs).map(([k, v]) => [k, String(v)]))
  return {
    hasAttribute: (k) => map.has(k),
    getAttribute: (k) => (map.has(k) ? map.get(k) : null),
    setAttribute: (k, v) => map.set(k, String(v ?? '')),
    removeAttribute: (k) => map.delete(k),
  }
}

test('ReviewFrame 不写死 #fff 白底，在 init 传 theme 并在 data-ds-dark-theme 切换时实时推 review/theme', async () => {
  await loadClient()
  const registration = globalThis.__reviewRegistration
  assert.ok(registration, 'loadClient must load client registration')

  const hooks = { states: [], refs: [], effects: [] }
  const fakeReact = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(initial) {
      const idx = hooks.states.length
      hooks.states.push(typeof initial === 'function' ? initial() : initial)
      return [hooks.states[idx], () => {}]
    },
    useRef(initial) {
      const ref = { current: initial }
      hooks.refs.push(ref)
      return ref
    },
    useEffect(fn) {
      hooks.effects.push(fn)
    },
  }
  const client = registration.factory((name) => (name === 'react' ? fakeReact : {}))

  const registered = {}
  const ctx = {
    effect(runEffect) { return runEffect() ?? (() => {}) },
    slots: {
      inject(_name, fn) { return fn() },
      register(def, comp) { registered[def.name] = comp; return () => {} },
    },
    sidebarRightTabs: { register() { return () => {} } },
    sidebarRight: { mounted: { getSnapshot: () => 's1' }, tabsIn: () => [] },
    get: () => undefined,
  }
  client.apply(ctx)

  const ReviewFrame = registered['sidebar.right.pane.tab']
  assert.equal(typeof ReviewFrame, 'function')

  // Save & mock browser globals around render/effects
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    MutationObserver: globalThis.MutationObserver,
  }
  const posted = []
  const msgListeners = []
  const observers = []
  const fakeChild = { postMessage: (msg, origin) => posted.push({ msg, origin }) }
  const fakeBody = makeFakeElement({ 'data-ds-dark-theme': '' })
  const fakeRoot = makeFakeElement()
  globalThis.document = { body: fakeBody, documentElement: fakeRoot, hidden: false }
  globalThis.window = {
    location: { href: 'http://dsh.local/', origin: 'http://dsh.local' },
    addEventListener(type, fn) { if (type === 'message') msgListeners.push(fn) },
    removeEventListener(type, fn) {
      const i = msgListeners.indexOf(fn)
      if (i >= 0) msgListeners.splice(i, 1)
    },
    setTimeout: () => 1,
  }
  globalThis.fetch = async (url) => {
    if (String(url).includes('review.surface')) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          host: { name: 'dsh-review-dock', version: '0.4.0' },
          surface: { id: 'demo/theme', title: 'Theme Demo', capabilities: [] },
        }),
      }
    }
    return { ok: true, json: async () => ({ ok: true, surfaces: [] }) }
  }
  globalThis.MutationObserver = class {
    constructor(cb) {
      this.cb = cb
      this.observed = []
      this.disconnected = false
      observers.push(this)
    }
    observe(target, opts) { this.observed.push({ target, opts }) }
    disconnect() { this.disconnected = true }
    trigger() { if (!this.disconnected) this.cb([]) }
  }

  try {
    const tree = ReviewFrame({
      sessionId: 's1',
      useTabInfo: () => ({
        tab: { id: 't1', navigation: { params: { surface: '/tmp/s.json', sessionId: 's1' } } },
      }),
    })
    const iframe = findElement(tree, 'iframe')
    assert.ok(iframe, 'ReviewFrame must render an iframe')
    const bg = String(iframe.props?.style?.background ?? '').toLowerCase()
    assert.notEqual(bg, '#fff', 'iframe style.background must not hardcode #fff')
    assert.notEqual(bg, '#ffffff', 'iframe style.background must not hardcode #ffffff')
    assert.equal(bg, 'transparent')

    // Wire ref to fake iframe element and run mount effects
    iframe.props.ref.current = { contentWindow: fakeChild }
    const cleanups = hooks.effects.map((fn) => fn()).filter((c) => typeof c === 'function')

    // Send hello from iframe -> host must reply with init carrying theme: 'dark'
    for (const fn of msgListeners) {
      fn({ source: fakeChild, data: { __review: true, type: 'hello', nonce: 'n123' } })
    }
    await new Promise((r) => setTimeout(r, 10))
    const initMsg = posted.find((entry) => entry.msg?.type === 'init')
    assert.ok(initMsg, 'host must send init message')
    assert.equal(initMsg.msg.nonce, 'n123')
    assert.equal(initMsg.msg.theme, 'dark')

    // Toggle parent body off -> review/theme { theme: 'light' }
    fakeBody.removeAttribute('data-ds-dark-theme')
    assert.ok(observers.length >= 1, 'host must observe theme attribute mutations')
    for (const obs of observers) obs.trigger()
    assert.deepEqual(
      posted.filter((entry) => entry.msg?.type === 'review/theme').map((entry) => entry.msg),
      [{ __review: true, nonce: 'n123', type: 'review/theme', theme: 'light' }],
    )

    // Toggle documentElement on -> review/theme { theme: 'dark' }
    fakeRoot.setAttribute('data-ds-dark-theme', '')
    for (const obs of observers) obs.trigger()
    assert.deepEqual(
      posted.filter((entry) => entry.msg?.type === 'review/theme').map((entry) => entry.msg),
      [
        { __review: true, nonce: 'n123', type: 'review/theme', theme: 'light' },
        { __review: true, nonce: 'n123', type: 'review/theme', theme: 'dark' },
      ],
    )

    // Unmount disconnects observers
    for (const cleanup of cleanups) cleanup()
    assert.equal(observers.every((obs) => obs.disconnected), true)

    // Light initial state -> init sends theme: 'light'
    fakeBody.removeAttribute('data-ds-dark-theme')
    fakeRoot.removeAttribute('data-ds-dark-theme')
    posted.length = 0
    msgListeners.length = 0
    hooks.states.length = 0
    hooks.refs.length = 0
    hooks.effects.length = 0
    const lightTree = ReviewFrame({
      sessionId: 's1',
      useTabInfo: () => ({
        tab: { id: 't2', navigation: { params: { surface: '/tmp/s.json', sessionId: 's1' } } },
      }),
    })
    findElement(lightTree, 'iframe').props.ref.current = { contentWindow: fakeChild }
    const lightCleanups = hooks.effects.map((fn) => fn()).filter((c) => typeof c === 'function')
    for (const fn of msgListeners) {
      fn({ source: fakeChild, data: { __review: true, type: 'hello', nonce: 'n456' } })
    }
    await new Promise((r) => setTimeout(r, 10))
    const lightInit = posted.find((entry) => entry.msg?.type === 'init')
    assert.equal(lightInit?.msg?.nonce, 'n456')
    assert.equal(lightInit?.msg?.theme, 'light')
    for (const cleanup of lightCleanups) cleanup()
  } finally {
    globalThis.window = saved.window
    globalThis.document = saved.document
    globalThis.fetch = saved.fetch
    globalThis.MutationObserver = saved.MutationObserver
  }
})

test('宿主明暗主题通过 init 与 review/theme 实时透传进 iframe（真浏览器）', { skip, timeout: 120000 }, async () => {
  process.env.DSH_REVIEW_CORE_DIR = core
  const evidence = await run()

  assert.notEqual(evidence.initial.iframeBgStyle, '#fff')
  assert.notEqual(evidence.initial.iframeBgStyle, 'rgb(255, 255, 255)')
  assert.equal(evidence.initial.iframeBgComputed, 'rgba(0, 0, 0, 0)')
  assert.equal(evidence.initial.bodyHasDark, true)
  assert.equal(evidence.initial.bodyBg, 'rgb(24, 24, 26)')
  assert.equal(evidence.initial.bridgeTheme, 'dark')

  assert.equal(evidence.afterLight.bodyHasDark, false)
  assert.equal(evidence.afterLight.bodyBg, 'rgb(255, 255, 255)')
  assert.equal(evidence.afterLight.bridgeTheme, 'light')
  assert.deepEqual(evidence.afterLight.themeEvents, ['light'])
  assert.equal(evidence.afterLight.loadId, evidence.initial.loadId, '切主题不应重载 iframe')

  assert.equal(evidence.afterDarkOnRoot.bodyHasDark, true)
  assert.equal(evidence.afterDarkOnRoot.bodyBg, 'rgb(24, 24, 26)')
  assert.equal(evidence.afterDarkOnRoot.bridgeTheme, 'dark')
  assert.deepEqual(evidence.afterDarkOnRoot.themeEvents, ['light', 'dark'])
  assert.equal(evidence.afterDarkOnRoot.loadId, evidence.initial.loadId, '切主题不应重载 iframe')
  assert.deepEqual(evidence.consoleErrors, [])
})
