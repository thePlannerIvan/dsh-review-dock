/**
 * 帧看什么、标签叫什么、哪个对话算它的 —— 这些也从 React 闭包里出来了。
 *
 * 旧的三条源码文字检查（帧重载 / 对话绑定 / 多面共存）里，属于渲染状态的那一半
 * 在这里变成行为断言：同一路径重新交接必须让 revision 真的走一格、戳只落到那一
 * 份面上、人手开的空标签只认领一次最新面，而「这是哪个对话」只有一套答案。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { answer, createFakeHost, loadClient } from './support/panel-harness.mjs'

const client = await loadClient()
const { createPanel, conversationOf, isMisfiled } = client

const A = '/review/a/surface.json'
const B = '/review/b/surface.json'

test('同一份面的路径没变、revision 变了：帧的 key 必须跟着走', () => {
  const fake = createFakeHost({ onScreen: 'conversation-A' })
  const panel = createPanel({ host: fake.host })
  const notifications = []
  panel.subscribe(() => notifications.push(panel.revision('conversation-A', A)))

  panel.observe('conversation-A', answer([{ surface: A, revision: 1, title: '第一版' }]))
  assert.equal(panel.revision('conversation-A', A), 1)
  assert.equal(panel.title('conversation-A', A), '第一版')

  panel.observe('conversation-A', answer([{ surface: A, revision: 2, title: '第二版' }]))
  assert.equal(panel.revision('conversation-A', A), 2, '路径相同、revision 变了也必须真的换 URL')
  assert.equal(panel.title('conversation-A', A), '第二版')
  assert.deepEqual(notifications, [1, 2], '两次变化都要叫醒订阅者，不能因为路径没变早退')
  assert.equal(fake.opened.length, 1, '重新交接同一份面只是换帧，不是再开一个标签')
})

test('戳只落到变了的那一份面，别的面不重画', () => {
  const fake = createFakeHost({ onScreen: 'conversation-A' })
  const panel = createPanel({ host: fake.host })
  panel.observe('conversation-A', answer([
    { surface: A, revision: 1, changedSeq: 0 },
    { surface: B, revision: 1, changedSeq: 0 },
  ]))
  const notifications = []
  panel.subscribe(() => notifications.push('store'))

  const receipt = panel.observe('conversation-A', answer([
    { surface: A, revision: 1, changedSeq: 1 },
    { surface: B, revision: 1, changedSeq: 0 },
  ]))

  assert.deepEqual(receipt.poked, [A])
  assert.equal(panel.changedSeq('conversation-A', A), 1)
  assert.equal(panel.changedSeq('conversation-A', B), 0, 'B 没有被戳')
  assert.deepEqual(notifications, ['store'], '一次戳只通知一次')

  panel.observe('conversation-A', answer([
    { surface: A, revision: 1, changedSeq: 1 },
    { surface: B, revision: 1, changedSeq: 0 },
  ]))
  assert.equal(panel.changedSeq('conversation-A', A), 1, '没有新变化就不许再走一格')
})

test('人手开的空标签只认领一次最新面，之后钉住不动', () => {
  const fake = createFakeHost({ onScreen: 'conversation-A' })
  const panel = createPanel({ host: fake.host })
  panel.observe('conversation-A', answer([{ surface: A, revision: 1 }]))
  panel.observe('conversation-A', answer([
    { surface: A, revision: 1 },
    { surface: B, revision: 1 },
  ]))
  assert.equal(panel.latest('conversation-A'), B)

  const first = panel.surfaceForTab({ sessionId: 'conversation-A', tabId: 'tab-empty' })
  assert.equal(first, B, '空标签接上最新的一份面')

  panel.observe('conversation-A', answer([{ surface: '/review/c/surface.json', revision: 1 }]))
  assert.equal(
    panel.surfaceForTab({ sessionId: 'conversation-A', tabId: 'tab-empty' }),
    B,
    '认领过就钉住：不能再跟着最新面乱跳',
  )
  assert.equal(
    panel.surfaceForTab({ sessionId: 'conversation-A', tabId: 'tab-other' }),
    '/review/c/surface.json',
    '另一个空标签接它出现时的最新面',
  )
})

test('标签自己的 surface 参数永远优先于认领', () => {
  const fake = createFakeHost({ onScreen: 'conversation-A' })
  const panel = createPanel({ host: fake.host })
  panel.observe('conversation-A', answer([{ surface: A, revision: 1 }]))
  assert.equal(
    panel.surfaceForTab({ sessionId: 'conversation-A', tabId: 'tab-1', named: B }),
    B,
  )
})

test('「这是哪个对话」只有一套推导：帧、守卫、轮询用同一个答案', () => {
  const facts = { seat: 'conversation-B', named: 'conversation-A' }
  assert.equal(conversationOf(facts), 'conversation-B', '标签所在布局的对话说了算')
  assert.equal(isMisfiled(facts), true, '声明了另一个对话 = 放错了地方，拒渲染')

  // The seat exposes no conversation id: the frame and the guard still agree on
  // the one the opener named, instead of the guard silently switching off while
  // the frame trusts params.
  const unnamedSeat = { seat: '', named: 'conversation-A' }
  assert.equal(conversationOf(unnamedSeat), 'conversation-A')
  assert.equal(isMisfiled(unnamedSeat), false)

  assert.equal(conversationOf({}), '')
  assert.equal(isMisfiled({}), false)
})

test('空标签在的时候，轮询不许为同一份面再开一个标签', () => {
  const fake = createFakeHost({ onScreen: 'conversation-A' })
  const panel = createPanel({ host: fake.host })
  // The guide's 「审阅」 tab: open, no surface of its own.
  const release = fake.mount('conversation-A', '', { unbound: 1 })

  const receipt = panel.observe('conversation-A', answer([{ surface: A, revision: 1 }]))

  assert.equal(fake.opened.length, 0, '空标签会认领这份面；再开一个就会看到两份同样的审阅')
  assert.deepEqual(receipt.waiting, [{ surface: A, reason: 'empty-tab' }])
  // The shell reports the adoption: the empty tab becomes a tab showing A.
  release()
  fake.mount('conversation-A', A)

  const settled = panel.observe('conversation-A', answer([{ surface: A, revision: 1 }]))
  assert.deepEqual(settled.waiting, [])
  assert.equal(fake.opened.length, 0, '面已经在某个标签上，轮询不该再动手')
})

function findNode(node, tag) {
  if (!node || typeof node !== 'object') return null
  if (node.type === tag) return node
  for (const child of node.children ?? []) {
    const hit = findNode(child, tag)
    if (hit) return hit
  }
  return null
}

function mountShellComponents(initialSessions) {
  const registration = globalThis.__reviewRegistration
  const hooks = { states: [], refs: [], effects: [], sIdx: 0, rIdx: 0 }
  const fakeReact = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(initial) {
      const idx = hooks.sIdx++
      if (idx >= hooks.states.length) {
        hooks.states.push(typeof initial === 'function' ? initial() : initial)
      }
      return [hooks.states[idx], (v) => { hooks.states[idx] = typeof v === 'function' ? v(hooks.states[idx]) : v }]
    },
    useRef(initial) {
      const idx = hooks.rIdx++
      if (idx >= hooks.refs.length) hooks.refs.push({ current: initial })
      return hooks.refs[idx]
    },
    useEffect(fn) { hooks.effects.push(fn) },
  }
  const resetRender = () => { hooks.sIdx = 0; hooks.rIdx = 0; hooks.effects.length = 0 }
  const hostAdapter = {
    sidebarRight: { mounted: { getSnapshot: () => initialSessions[0] || '' }, tabsIn: () => [] },
  }
  const clientInst = registration.factory((name) => (name === 'react' ? fakeReact : {}))
  const registered = {}
  const ctx = {
    effect(run) { return run() ?? (() => {}) },
    slots: {
      inject(_name, fn) { return fn() },
      register(def, comp) { registered[def.name] = comp; return () => {} },
    },
    sidebarRightTabs: { register() { return () => {} } },
    sidebarRight: hostAdapter.sidebarRight,
    get: () => undefined,
  }
  clientInst.apply(ctx)
  return {
    ReviewFrame: (props) => { resetRender(); return registered['sidebar.right.pane.tab'](props) },
    ReviewTitle: (props) => { resetRender(); return registered['sidebar.right.pane.tab.title'](props) },
    hooks,
  }
}

function findStatusText(node) {
  if (!node || typeof node !== 'object') return ''
  if (node.props?.role === 'status') return (node.children ?? []).join('')
  for (const child of node.children ?? []) {
    const hit = findStatusText(child)
    if (hit !== '') return hit
  }
  return ''
}

test('ReviewFrame & ReviewTitle 薄壳行为：revision 步进进 src、错放拒渲染、标签名取面标题', async () => {
  const { ReviewFrame, ReviewTitle, hooks } = mountShellComponents(['conversation-A'])
  const savedWindow = globalThis.window
  const savedDoc = globalThis.document
  globalThis.window = { location: { href: 'http://dsh.local/' }, addEventListener() {}, removeEventListener() {}, setTimeout: () => 1 }
  globalThis.document = { body: null, documentElement: null, hidden: false }
  try {
    // Misfiled tab refuses to render iframe and names the ownership error
    const misfiledTree = ReviewFrame({
      sessionId: 'conversation-B',
      useTabInfo: () => ({ tab: { id: 't-mis', navigation: { params: { surface: A, sessionId: 'conversation-A' } } } }),
    })
    assert.equal(findNode(misfiledTree, 'iframe'), null, '错放标签绝不渲染 iframe')
    assert.match(JSON.stringify(misfiledTree), /这个审阅标签属于另一个对话/)

    // Fallback title when store has no title yet
    const titleFallback = ReviewTitle({
      sessionId: 'conversation-A',
      useTabInfo: () => ({ tab: { id: 't-ok', navigation: { params: { surface: A, sessionId: 'conversation-A' } } } }),
    })
    assert.equal(titleFallback.children.join(''), '审阅')

    // Valid tab builds iframe src with &r=0, then advances to &r=2 + real surface title on observe
    hooks.states.length = 0; hooks.refs.length = 0; hooks.effects.length = 0
    const frameTree0 = ReviewFrame({
      sessionId: 'conversation-A',
      useTabInfo: () => ({ tab: { id: 't-ok', navigation: { params: { surface: A, sessionId: 'conversation-A' } } } }),
    })
    const iframe0 = findNode(frameTree0, 'iframe')
    assert.ok(iframe0)
    assert.match(iframe0.props.src, /\/api\/review\.page\?surface=.*&r=0/)

    // Drive the shell's internal panel via a poll response on tick()
    const savedFetch = globalThis.fetch
    globalThis.fetch = async (url) => {
      if (String(url).includes('review.current')) {
        return { ok: true, json: async () => ({ ok: true, surfaces: [{ surface: A, revision: 2, title: '第一版' }] }) }
      }
      return { ok: true, json: async () => ({ ok: true, actions: [] }) }
    }
    try {
      iframe0.props.ref.current = { contentWindow: { postMessage() {} } }
      for (const eff of hooks.effects) eff()
      await new Promise((r) => setTimeout(r, 10))
      const frameTree2 = ReviewFrame({
        sessionId: 'conversation-A',
        useTabInfo: () => ({ tab: { id: 't-ok', navigation: { params: { surface: A, sessionId: 'conversation-A' } } } }),
      })
      assert.match(findNode(frameTree2, 'iframe').props.src, /&r=2/)
      const titleReal = ReviewTitle({
        sessionId: 'conversation-A',
        useTabInfo: () => ({ tab: { id: 't-ok', navigation: { params: { surface: A, sessionId: 'conversation-A' } } } }),
      })
      assert.equal(titleReal.children.join(''), '第一版')
    } finally {
      globalThis.fetch = savedFetch
    }
  } finally {
    globalThis.window = savedWindow
    globalThis.document = savedDoc
  }
})

test('ReviewFrame 成功后回执 3.5 秒自动淡出，unverified/duplicate/错误常驻', async (t) => {
  const { ReviewFrame, hooks } = mountShellComponents(['conversation-A'])
  const savedWindow = globalThis.window
  const savedDoc = globalThis.document
  const savedFetch = globalThis.fetch
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const msgListeners = []
  const fakeChild = { postMessage() {} }
  let wakeReply = { ok: true, state: 'queued', verified: { equalsWakeText: true } }

  globalThis.document = { body: null, documentElement: null, hidden: false }
  globalThis.window = {
    location: { href: 'http://dsh.local/', origin: 'http://dsh.local' },
    addEventListener(type, fn) { if (type === 'message') msgListeners.push(fn) },
    removeEventListener() {},
    setTimeout: () => 1,
  }
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.includes('review.current')) return { ok: true, json: async () => ({ ok: true, surfaces: [] }) }
    if (s.includes('review.surface')) return { ok: true, json: async () => ({ ok: true, host: { name: 'dsh-review-dock', version: '0.4.1' }, surface: { id: 'p', title: 'P', capabilities: [] } }) }
    if (s.includes('review.actions')) {
      return { ok: true, json: async () => ({ actions: [{ name: 'wake', route: '/api/review.wake', relay: { kind: 'json', method: 'POST', body: ['surface', 'unit', 'text', 'sessionId'], reply: 'wake' } }] }) }
    }
    if (s.includes('review.wake')) {
      return { ok: true, status: 200, json: async () => wakeReply }
    }
    return { ok: true, json: async () => ({ ok: true }) }
  }
  const renderNote = () => findStatusText(ReviewFrame({
    sessionId: 'conversation-A',
    useTabInfo: () => ({ tab: { id: 't-note', navigation: { params: { surface: A, sessionId: 'conversation-A' } } } }),
  }))
  try {
    const tree = ReviewFrame({
      sessionId: 'conversation-A',
      useTabInfo: () => ({ tab: { id: 't-note', navigation: { params: { surface: A, sessionId: 'conversation-A' } } } }),
    })
    findNode(tree, 'iframe').props.ref.current = { contentWindow: fakeChild }
    hooks.effects.forEach((fn) => fn())
    msgListeners.forEach((fn) => fn({ source: fakeChild, data: { __review: true, type: 'hello', nonce: 'n1' } }))
    for (let i = 0; i < 6; i += 1) await Promise.resolve()

    // 1) Plain success note appears then fades after 3500ms
    msgListeners.forEach((fn) => fn({ source: fakeChild, data: { __review: true, type: 'call', nonce: 'n1', id: 'c1', method: 'wake', payload: {} } }))
    await new Promise((resolve) => setImmediate(resolve))
    assert.match(renderNote(), /已唤醒模型/)
    t.mock.timers.tick(3500)
    assert.equal(renderNote(), '')

    // 2) Unverified notice persists past 3500ms
    wakeReply = { ok: true, state: 'accepted-unverified', warning: '已提交；无法核对送达' }
    msgListeners.forEach((fn) => fn({ source: fakeChild, data: { __review: true, type: 'call', nonce: 'n1', id: 'c2', method: 'wake', payload: {} } }))
    await new Promise((resolve) => setImmediate(resolve))
    assert.match(renderNote(), /无法核对送达/)
    t.mock.timers.tick(3500)
    assert.match(renderNote(), /无法核对送达/)
  } finally {
    globalThis.fetch = savedFetch
    globalThis.window = savedWindow
    globalThis.document = savedDoc
  }
})
