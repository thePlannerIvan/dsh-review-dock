/**
 * P6 property & behavioral tests for dsh-review-dock client isolation:
 *  1. Cross-revision childNonce isolation across randomized out-of-order delayed RPCs.
 *  2. Poller timer cleanup on conversation switch / tab unmount + clean resume on switch-back.
 *  3. Same conversation opening two distinct surface paths with identical `id` (`artifact/index`)
 *     keeps two independent tabs without replacing each other.
 */
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { core, skip } from './support/browser-core.mjs'
import { loadClient } from './support/panel-harness.mjs'
import { forAllAsync, gen } from './support/prop.mjs'
import { eventually, withBrowserHarness, writeSurface } from './browser/harness.mjs'

await loadClient()

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function findNode(node, tag) {
  if (!node || typeof node !== 'object') return null
  if (node.type === tag) return node
  for (const child of node.children ?? []) {
    const hit = findNode(child, tag)
    if (hit) return hit
  }
  return null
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

function createShellHarness({ onScreen = 'session-A', supportSubscribe = true } = {}) {
  const registration = globalThis.__reviewRegistration
  assert.ok(registration, 'client registration must be loaded')

  // Per-mounted-instance React hook store so multiple ReviewFrame tabs can coexist independently
  let activeInstance = null
  const fakeReact = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(initial) {
      const inst = activeInstance
      const idx = inst.sIdx++
      if (idx >= inst.states.length) {
        inst.states.push(typeof initial === 'function' ? initial() : initial)
      }
      return [
        inst.states[idx],
        (next) => {
          inst.states[idx] = typeof next === 'function' ? next(inst.states[idx]) : next
        },
      ]
    },
    useRef(initial) {
      const inst = activeInstance
      const idx = inst.rIdx++
      if (idx >= inst.refs.length) inst.refs.push({ current: initial })
      return inst.refs[idx]
    },
    useEffect(fn, deps) {
      const inst = activeInstance
      const idx = inst.eIdx++
      inst.pendingEffects.push({ idx, fn, deps })
    },
  }

  let screen = onScreen
  const screenListeners = new Set()
  const registered = {}
  const effectCleanups = []

  const mountedObj = {
    getSnapshot: () => screen,
    ...(supportSubscribe ? {
      subscribe(listener) {
        screenListeners.add(listener)
        return () => { screenListeners.delete(listener) }
      },
    } : {}),
  }

  const client = registration.factory((name) => (name === 'react' ? fakeReact : {}))
  const ctx = {
    effect(run) {
      const dispose = run()
      if (typeof dispose === 'function') effectCleanups.push(dispose)
      return dispose ?? (() => {})
    },
    slots: {
      inject(_name, fn) { return fn() },
      register(def, comp) { registered[def.name] = comp; return () => {} },
    },
    sidebarRightTabs: { register() { return () => {} } },
    sidebarRight: {
      mounted: mountedObj,
      tabsIn: () => [],
      openTab: () => {},
    },
    get: () => undefined,
  }
  client.apply(ctx)

  const ReviewFrame = registered['sidebar.right.pane.tab']
  assert.equal(typeof ReviewFrame, 'function')

  function depsChanged(prev, next) {
    if (prev === undefined || next === undefined) return true
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true
    }
    return false
  }

  function mountFrame({ sessionId, surface, tabId, childWindow }) {
    const inst = {
      states: [],
      refs: [],
      effects: [],
      sIdx: 0,
      rIdx: 0,
      eIdx: 0,
      pendingEffects: [],
      props: {
        sessionId,
        useTabInfo: () => ({
          tab: {
            id: tabId,
            navigation: { params: { surface, sessionId } },
            actions: { openTab: () => {} },
          },
        }),
      },
    }

    function render() {
      inst.sIdx = 0
      inst.rIdx = 0
      inst.eIdx = 0
      inst.pendingEffects = []
      activeInstance = inst
      let tree
      try {
        tree = ReviewFrame(inst.props)
      } finally {
        activeInstance = null
      }
      const iframe = findNode(tree, 'iframe')
      if (iframe && iframe.props?.ref) {
        iframe.props.ref.current = { contentWindow: childWindow }
      }
      for (const eff of inst.pendingEffects) {
        const prev = inst.effects[eff.idx]
        if (prev === undefined || depsChanged(prev.deps, eff.deps)) {
          if (prev?.cleanup) prev.cleanup()
          const cleanup = eff.fn()
          inst.effects[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : null }
        }
      }
      return tree
    }

    function unmount() {
      for (const slot of inst.effects) {
        if (slot?.cleanup) slot.cleanup()
      }
      inst.effects.length = 0
    }

    const tree = render()
    return { render, unmount, statusText: () => findStatusText(render()), tree }
  }

  return {
    mountFrame,
    switchScreen(next) {
      screen = next
      for (const listener of [...screenListeners]) listener()
    },
    disposePlugin() {
      for (const dispose of [...effectCleanups]) dispose()
      effectCleanups.length = 0
    },
  }
}

test('P6-5: randomized delayed RPC responses across rapid revision reloads never contaminate newer childNonce or status note', async () => {
  const ACTIONS = [
    {
      name: 'draft',
      route: '/api/review.draft',
      relay: { kind: 'json', method: 'POST', body: ['surface', 'payload'], reply: 'value' },
    },
    {
      name: 'wake',
      route: '/api/review.wake',
      relay: { kind: 'json', method: 'POST', body: ['surface', 'unit', 'text', 'sessionId', 'submissionId'], reply: 'wake' },
    },
  ]

  const opGen = gen.choice(
    gen.constant({ type: 'reload' }),
    gen.record({
      type: gen.constant('call'),
      callId: gen.oneOf(['c1', 'c2']),
      method: gen.oneOf(['draft', 'wake']),
      fail: gen.boolean(),
    }),
    gen.record({
      type: gen.constant('stale-call'),
      callId: gen.oneOf(['c1', 'c2']),
    }),
    gen.record({
      type: gen.constant('settle'),
      pick: gen.integer(0, 5),
    }),
  )

  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    MutationObserver: globalThis.MutationObserver,
  }

  try {
    await forAllAsync(gen.array(opGen, { minLength: 8, maxLength: 24 }), async (ops) => {
      const msgListeners = []
      const posted = []
      const fakeChild = {
        postMessage(msg) {
          posted.push({ msg, seenAtNonce: currentNonce })
        },
      }
      const pendingFetches = []
      let currentNonce = ''
      let revSeq = 0
      let callSeq = 0
      const oldNonces = []
      const pendingByTag = new Map()
      let staleFetchCount = 0

      globalThis.document = { body: null, documentElement: null, hidden: false }
      globalThis.MutationObserver = undefined
      globalThis.window = {
        location: { href: 'http://dsh.local/', origin: 'http://dsh.local' },
        addEventListener(type, fn) { if (type === 'message') msgListeners.push(fn) },
        removeEventListener(type, fn) {
          const i = msgListeners.indexOf(fn)
          if (i >= 0) msgListeners.splice(i, 1)
        },
        setTimeout: () => 1,
        clearTimeout: () => {},
      }
      globalThis.fetch = (url, init = {}) => {
        const s = String(url)
        if (s.includes('review.current')) {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, surfaces: [] }) })
        }
        if (s.includes('review.actions')) {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ actions: ACTIONS }) })
        }
        if (s.includes('review.surface')) {
          const def = createDeferred()
          const helloNonce = currentNonce
          pendingFetches.push({
            kind: 'surface',
            originNonce: helloNonce,
            finish() {
              def.resolve({
                ok: true,
                status: 200,
                json: async () => ({
                  ok: true,
                  host: { name: 'dsh-review-dock', version: '0.4.1' },
                  surface: { id: 'p6/rev', title: `Rev-${helloNonce}`, capabilities: ['draft'] },
                }),
              })
            },
          })
          return def.promise
        }
        // Action call (`review.draft` or `review.wake`)
        const body = JSON.parse(init.body || '{}')
        const tag = body?.payload?.tag ?? body?.unit ?? ''
        const meta = pendingByTag.get(tag)
        if (!meta) {
          staleFetchCount += 1
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) })
        }
        const def = createDeferred()
        pendingFetches.push({
          kind: 'rpc',
          originNonce: meta.originNonce,
          tag,
          finish() {
            if (meta.fail) {
              def.resolve({
                ok: false,
                status: 500,
                json: async () => ({ ok: false, error: `fail-${meta.originNonce}-${tag}` }),
              })
            } else if (s.includes('review.wake')) {
              def.resolve({
                ok: true,
                status: 200,
                json: async () => ({
                  ok: true,
                  state: 'accepted-unverified',
                  warning: `note-${meta.originNonce}-${tag}`,
                }),
              })
            } else {
              def.resolve({
                ok: true,
                status: 200,
                json: async () => ({ ok: true, echoOrigin: meta.originNonce, tag }),
              })
            }
          },
        })
        return def.promise
      }

      const harness = createShellHarness({ onScreen: 'session-A' })
      const mounted = harness.mountFrame({
        sessionId: 'session-A',
        surface: '/tmp/rev-surface.json',
        tabId: 'tab-rev',
        childWindow: fakeChild,
      })

      const deliver = (data) => {
        for (const fn of [...msgListeners]) fn({ source: fakeChild, data })
      }
      const flushMicrotasks = async () => {
        for (let i = 0; i < 8; i += 1) await Promise.resolve()
      }

      const doReload = () => {
        if (currentNonce !== '') oldNonces.push(currentNonce)
        revSeq += 1
        currentNonce = `rev-${revSeq}`
        deliver({ __review: true, type: 'hello', nonce: currentNonce })
      }

      // Start with revision 1 connected
      doReload()
      await flushMicrotasks()

      for (const op of ops) {
        if (op.type === 'reload') {
          doReload()
          await flushMicrotasks()
        } else if (op.type === 'call') {
          callSeq += 1
          const tag = `t${callSeq}`
          pendingByTag.set(tag, { originNonce: currentNonce, fail: op.fail })
          const payload = op.method === 'wake' ? { unit: tag, text: tag } : { tag }
          deliver({
            __review: true,
            type: 'call',
            nonce: currentNonce,
            id: op.callId,
            method: op.method,
            payload,
          })
          await flushMicrotasks()
        } else if (op.type === 'stale-call' && oldNonces.length > 0) {
          const staleNonce = oldNonces[0]
          deliver({
            __review: true,
            type: 'call',
            nonce: staleNonce,
            id: op.callId,
            method: 'draft',
            payload: { tag: `stale-${staleNonce}` },
          })
          await flushMicrotasks()
        } else if (op.type === 'settle' && pendingFetches.length > 0) {
          const idx = op.pick % pendingFetches.length
          const item = pendingFetches.splice(idx, 1)[0]
          const beforeStatus = mounted.statusText()
          const postedBefore = posted.length
          item.finish()
          await flushMicrotasks()

          if (item.originNonce !== currentNonce) {
            assert.equal(
              posted.length,
              postedBefore,
              `stale ${item.kind} from ${item.originNonce} must NOT post any message after reload to ${currentNonce}`,
            )
            assert.equal(
              mounted.statusText(),
              beforeStatus,
              `stale ${item.kind} from ${item.originNonce} must NOT flash status note after reload to ${currentNonce}`,
            )
          }
        }
      }

      // Drain remaining pending fetches after unmount -> zero messages must be posted after unmount
      mounted.unmount()
      const postedAtUnmount = posted.length
      while (pendingFetches.length > 0) {
        pendingFetches.shift().finish()
      }
      await flushMicrotasks()
      assert.equal(posted.length, postedAtUnmount, 'delayed RPCs settling after unmount must not post messages')

      // Global post invariants across the whole trace
      assert.equal(staleFetchCount, 0, 'stale-nonce call messages must be rejected before relay')
      for (const entry of posted) {
        const { msg, seenAtNonce } = entry
        assert.equal(msg.nonce, seenAtNonce, 'every posted message must target only the currently active nonce')
        if (msg.type === 'result' && msg.ok && msg.value?.echoOrigin) {
          assert.equal(
            msg.value.echoOrigin,
            msg.nonce,
            `cross-revision contamination: response from ${msg.value.echoOrigin} stamped with ${msg.nonce}`,
          )
        }
        if (msg.type === 'result' && !msg.ok) {
          assert.ok(
            String(msg.error).includes(msg.nonce),
            `cross-revision error contamination: error "${msg.error}" stamped with ${msg.nonce}`,
          )
        }
        if (msg.type === 'init' && msg.surface?.title) {
          assert.equal(
            msg.surface.title,
            `Rev-${msg.nonce}`,
            `cross-revision init contamination: ${msg.surface.title} stamped with ${msg.nonce}`,
          )
        }
      }

      harness.disposePlugin()
    }, { runs: 40, name: 'p6-cross-revision-childNonce' })
  } finally {
    globalThis.window = saved.window
    globalThis.document = saved.document
    globalThis.fetch = saved.fetch
    globalThis.MutationObserver = saved.MutationObserver
  }
})

test('P6-5b: rev-1 RPC settling AFTER surfaceRevision bumps and BEFORE rev-2 sends hello leaks zero flashNote and zero postMessage', async () => {
  const ACTIONS = [
    {
      name: 'draft',
      route: '/api/review.draft',
      relay: { kind: 'json', method: 'POST', body: ['surface', 'payload'], reply: 'value' },
    },
    {
      name: 'wake',
      route: '/api/review.wake',
      relay: { kind: 'json', method: 'POST', body: ['surface', 'unit', 'text', 'sessionId', 'submissionId'], reply: 'wake' },
    },
  ]

  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    MutationObserver: globalThis.MutationObserver,
  }

  try {
    const msgListeners = []
    const posted = []
    const timers = new Map()
    let nextTimerId = 1
    let hostRevision = 1
    const fakeChild = { postMessage(msg) { posted.push(msg) } }
    const deferredWake = createDeferred()
    const deferredDraftFail = createDeferred()

    globalThis.document = { body: null, documentElement: null, hidden: false }
    globalThis.MutationObserver = undefined
    globalThis.window = {
      location: { href: 'http://dsh.local/', origin: 'http://dsh.local' },
      addEventListener(type, fn) { if (type === 'message') msgListeners.push(fn) },
      removeEventListener(type, fn) {
        const i = msgListeners.indexOf(fn)
        if (i >= 0) msgListeners.splice(i, 1)
      },
      setTimeout(fn, ms) {
        const id = nextTimerId++
        timers.set(id, { fn, ms })
        return id
      },
      clearTimeout(id) { timers.delete(id) },
    }
    globalThis.fetch = (url, init = {}) => {
      const s = String(url)
      if (s.includes('review.current')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            pollMs: 2000,
            surfaces: [{ surface: '/tmp/gap-surface.json', revision: hostRevision, title: `Gap-${hostRevision}` }],
          }),
        })
      }
      if (s.includes('review.actions')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ actions: ACTIONS }) })
      }
      if (s.includes('review.surface')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            host: { name: 'dsh-review-dock', version: '0.4.1' },
            surface: { id: 'p6/gap', title: `Gap-${hostRevision}`, capabilities: ['draft'] },
          }),
        })
      }
      if (s.includes('review.wake')) return deferredWake.promise
      if (s.includes('review.draft')) {
        const body = JSON.parse(init.body || '{}')
        if (body?.payload?.tag === 'rev1-fail') return deferredDraftFail.promise
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, tag: body?.payload?.tag }) })
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) })
    }

    const flushMicrotasks = async () => {
      for (let i = 0; i < 12; i += 1) await Promise.resolve()
    }
    const fireTimers = async () => {
      for (const [id, entry] of [...timers]) {
        timers.delete(id)
        entry.fn()
      }
      await flushMicrotasks()
    }
    const deliver = (data) => {
      for (const fn of [...msgListeners]) fn({ source: fakeChild, data })
    }

    const harness = createShellHarness({ onScreen: 'session-gap' })
    const mounted = harness.mountFrame({
      sessionId: 'session-gap',
      surface: '/tmp/gap-surface.json',
      tabId: 'tab-gap',
      childWindow: fakeChild,
    })
    await flushMicrotasks()
    mounted.render() // observes revision 1

    // Rev-1 handshakes and starts two in-flight RPCs (one warning wake, one failing draft)
    deliver({ __review: true, type: 'hello', nonce: 'rev-1' })
    await flushMicrotasks()
    assert.ok(posted.some((m) => m.type === 'init' && m.nonce === 'rev-1'))

    deliver({ __review: true, type: 'call', nonce: 'rev-1', id: 'c1', method: 'wake', payload: { unit: 'u1', text: 'go' } })
    deliver({ __review: true, type: 'call', nonce: 'rev-1', id: 'c2', method: 'draft', payload: { tag: 'rev1-fail' } })
    await flushMicrotasks()

    // Host bumps surfaceRevision 1 -> 2; poll delivers revision 2 and ReviewFrame re-renders BEFORE rev-2 sends hello!
    hostRevision = 2
    await fireTimers()
    const rev2Tree = mounted.render()
    const rev2Iframe = findNode(rev2Tree, 'iframe')
    assert.match(rev2Iframe.props.src, /&r=2/, 'ReviewFrame must advance iframe src to revision 2')

    const postedBeforeGap = posted.length
    assert.equal(mounted.statusText(), '', 'status note must be empty entering reload gap')

    // Now BOTH rev-1 RPCs settle during the reload gap BEFORE rev-2 posts hello!
    deferredWake.resolve({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, state: 'accepted-unverified', warning: 'STALE-REV1-WARNING' }),
    })
    deferredDraftFail.resolve({
      ok: false,
      status: 500,
      json: async () => ({ ok: false, error: 'STALE-REV1-ERROR' }),
    })
    await flushMicrotasks()

    assert.equal(posted.length, postedBeforeGap, 'rev-1 RPCs settling during reload gap must NOT postMessage')
    assert.equal(mounted.statusText(), '', 'rev-1 RPCs settling during reload gap must NOT leak flashNote onto rev-2 UI')

    // Once rev-2 finishes loading and sends hello, rev-2 RPCs still work cleanly
    deliver({ __review: true, type: 'hello', nonce: 'rev-2' })
    await flushMicrotasks()
    deliver({ __review: true, type: 'call', nonce: 'rev-2', id: 'c3', method: 'draft', payload: { tag: 'rev2-ok' } })
    await flushMicrotasks()
    const rev2Reply = posted.find((m) => m.type === 'result' && m.nonce === 'rev-2' && m.id === 'c3')
    assert.ok(rev2Reply?.ok, 'rev-2 RPC must settle normally after rev-2 hello')
    assert.equal(rev2Reply.value.tag, 'rev2-ok')

    mounted.unmount()
    harness.disposePlugin()
  } finally {
    globalThis.window = saved.window
    globalThis.document = saved.document
    globalThis.fetch = saved.fetch
    globalThis.MutationObserver = saved.MutationObserver
  }
})

test('P6-6: poller timers drop to 0 for inactive/unmounted conversations and resume immediately on A -> B -> A switch-back', async () => {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    MutationObserver: globalThis.MutationObserver,
  }

  function installTimerSandbox({ supportSubscribe = true } = {}) {
    let nextTimerId = 1
    const timers = new Map() // id -> { fn, ms }
    const pollCounts = new Map() // sessionId -> count
    const revisions = new Map() // sessionId -> revision
    const inFlight = []

    globalThis.document = { body: null, documentElement: null, hidden: false }
    globalThis.MutationObserver = undefined
    globalThis.window = {
      location: { href: 'http://dsh.local/', origin: 'http://dsh.local' },
      addEventListener() {},
      removeEventListener() {},
      setTimeout(fn, ms) {
        const id = nextTimerId++
        timers.set(id, { fn, ms })
        return id
      },
      clearTimeout(id) {
        timers.delete(id)
      },
    }
    globalThis.fetch = (url) => {
      const parsed = new URL(String(url))
      if (parsed.pathname.endsWith('review.current')) {
        const sid = parsed.searchParams.get('sessionId') || ''
        pollCounts.set(sid, (pollCounts.get(sid) || 0) + 1)
        const def = createDeferred()
        const rev = revisions.get(sid) ?? 1
        inFlight.push({
          sessionId: sid,
          finish() {
            def.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                pollMs: 2000,
                surfaces: [{ surface: `/tmp/${sid}.json`, revision: rev, title: `Title-${sid}` }],
              }),
            })
          },
        })
        return def.promise
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) })
    }

    const harness = createShellHarness({ onScreen: 'session-A', supportSubscribe })
    const flushMicrotasks = async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve()
    }
    const drainFetches = async () => {
      while (inFlight.length > 0) {
        inFlight.shift().finish()
        await flushMicrotasks()
      }
    }
    const fireAllTimers = async () => {
      for (const [id, entry] of [...timers]) {
        timers.delete(id)
        entry.fn()
      }
      await flushMicrotasks()
    }

    return { harness, timers, pollCounts, revisions, inFlight, flushMicrotasks, drainFetches, fireAllTimers }
  }

  try {
    // 1) Explicit A -> B -> A lifecycle (with mounted.subscribe)
    {
      const env = installTimerSandbox({ supportSubscribe: true })
      const fakeChild = { postMessage() {} }
      const tabA = env.harness.mountFrame({
        sessionId: 'session-A',
        surface: '/tmp/session-A.json',
        tabId: 'tab-A1',
        childWindow: fakeChild,
      })
      await env.drainFetches()
      assert.equal(env.pollCounts.get('session-A'), 1, 'mounting A must start initial poll')
      assert.equal(env.timers.size, 1, 'active conversation A must have exactly 1 scheduled timer')

      // Switch A -> B (A stays mounted via keepMounted, B has no review tab yet)
      env.harness.switchScreen('session-B')
      assert.equal(env.timers.size, 0, 'switching A -> B must immediately cancel A timer (0 leaked pollers)')

      // Advance A's revision on Host while user is on B; A must NOT poll while off-screen
      env.revisions.set('session-A', 2)
      await env.fireAllTimers()
      await env.drainFetches()
      assert.equal(env.pollCounts.get('session-A'), 1, 'off-screen A must receive 0 polls while on B')

      // Switch back B -> A: A must immediately restart polling and deliver revision 2
      env.harness.switchScreen('session-A')
      await env.drainFetches()
      assert.equal(env.pollCounts.get('session-A'), 2, 'switching back to A must immediately poll A')
      assert.equal(env.timers.size, 1, 'active conversation A must hold 1 timer after resume')
      const iframeA = findNode(tabA.render(), 'iframe')
      assert.match(iframeA.props.src, /&r=2/, 'resumed poll must deliver revision 2 to A')

      // Mount a second tab in A -> still only 1 timer (ref-counted, no duplicate timers)
      const tabA2 = env.harness.mountFrame({
        sessionId: 'session-A',
        surface: '/tmp/session-A-second.json',
        tabId: 'tab-A2',
        childWindow: fakeChild,
      })
      await env.drainFetches()
      assert.equal(env.timers.size, 1, 'two tabs in same conversation must share 1 timer')

      // Unmount first tab -> second tab still keeps timer alive
      tabA.unmount()
      assert.equal(env.timers.size, 1, 'unmounting 1 of 2 tabs must keep poller alive')

      // Unmount last tab -> timers drop to 0
      tabA2.unmount()
      assert.equal(env.timers.size, 0, 'unmounting last tab must dispose poller (0 timers)')
      env.harness.disposePlugin()
    }

    // 2) Fallback lifecycle WITHOUT mounted.subscribe (inactive session stops on next tick / peer mount)
    {
      const env = installTimerSandbox({ supportSubscribe: false })
      const fakeChild = { postMessage() {} }
      const tabA = env.harness.mountFrame({
        sessionId: 'session-A',
        surface: '/tmp/session-A.json',
        tabId: 'tab-A',
        childWindow: fakeChild,
      })
      await env.drainFetches()
      assert.equal(env.timers.size, 1)

      env.harness.switchScreen('session-B')
      // Even without subscribe, firing the pending timer must detect off-screen and stop without fetching
      await env.fireAllTimers()
      assert.equal(env.inFlight.length, 0, 'off-screen timer tick must not fetch review.current')
      assert.equal(env.timers.size, 0, 'off-screen timer must not reschedule itself')
      tabA.unmount()
      env.harness.disposePlugin()
    }

    // 3) Randomized state-machine property test across 3 conversations
    const sessions = ['session-A', 'session-B', 'session-C']
    const opGen = gen.choice(
      gen.record({ type: gen.constant('mount'), session: gen.oneOf(sessions) }),
      gen.record({ type: gen.constant('unmount'), session: gen.oneOf(sessions) }),
      gen.record({ type: gen.constant('switch'), session: gen.oneOf(sessions) }),
      gen.constant({ type: 'tick' }),
    )

    await forAllAsync(gen.array(opGen, { minLength: 8, maxLength: 24 }), async (ops) => {
      const env = installTimerSandbox({ supportSubscribe: true })
      const fakeChild = { postMessage() {} }
      const mountedBySession = new Map(sessions.map((s) => [s, []]))
      let screen = 'session-A'
      let tabSeq = 0

      for (const op of ops) {
        if (op.type === 'mount') {
          tabSeq += 1
          const tab = env.harness.mountFrame({
            sessionId: op.session,
            surface: `/tmp/${op.session}-${tabSeq}.json`,
            tabId: `tab-${tabSeq}`,
            childWindow: fakeChild,
          })
          mountedBySession.get(op.session).push(tab)
        } else if (op.type === 'unmount') {
          const list = mountedBySession.get(op.session)
          if (list.length > 0) list.pop().unmount()
        } else if (op.type === 'switch') {
          screen = op.session
          env.harness.switchScreen(screen)
        } else if (op.type === 'tick') {
          const countsBefore = new Map(sessions.map((s) => [s, env.pollCounts.get(s) || 0]))
          await env.fireAllTimers()
          for (const s of sessions) {
            if (s !== screen) {
              assert.equal(
                env.pollCounts.get(s) || 0,
                countsBefore.get(s),
                `inactive conversation ${s} must never poll while ${screen} is on screen`,
              )
            }
          }
        }
        await env.drainFetches()
        const expectedTimers = mountedBySession.get(screen).length > 0 ? 1 : 0
        assert.equal(
          env.timers.size,
          expectedTimers,
          `active timer count mismatch (screen=${screen}, mounted=${mountedBySession.get(screen).length})`,
        )
      }

      // Unmount everything -> 0 timers remain
      for (const list of mountedBySession.values()) {
        while (list.length > 0) list.pop().unmount()
      }
      await env.drainFetches()
      assert.equal(env.timers.size, 0, 'all unmounted -> 0 active timers')
      env.harness.disposePlugin()
    }, { runs: 30, name: 'p6-poller-lifecycle' })
  } finally {
    globalThis.window = saved.window
    globalThis.document = saved.document
    globalThis.fetch = saved.fetch
    globalThis.MutationObserver = saved.MutationObserver
  }
})

test('P6-7: same conversation opening two distinct surface paths with identical id ("artifact/index") renders two independent tabs (real Chromium)', { skip, timeout: 120000 }, async () => {
  process.env.DSH_REVIEW_CORE_DIR = core
  const SESSION = 'session-same-id'

  const makePage = (label) => `<!doctype html>
<html><body>
  <h1 id="label">${label}</h1>
  <div id="born"></div>
  <div id="status">booting</div>
  {{REVIEW_BRIDGE}}
  <script>
    window.__born = Math.random().toString(36).slice(2)
    document.getElementById('born').textContent = window.__born
    ReviewBridge.connect().then(() => { document.getElementById('status').textContent = 'ready' })
  </script>
</body></html>`

  const harnessHtml = () => `<!doctype html>
<html><body>
  <div id="tabs"></div>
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
      const layout = []
      const frames = []
      let nextTab = 1
      const seat = {
        surfaces: new Set(),
        placer(kind, options) {
          layout.push({ kind, id: 'tab-' + (nextTab++), params: options.params })
          render()
        },
      }
      const host = {
        onScreen: () => ${JSON.stringify(SESSION)},
        reviewTabs: () => layout.map((t) => ({ kind: t.kind })),
        mountedTabs: () => ({ placer: seat.placer, surfaces: new Set(seat.surfaces), unbound: 0 }),
        reveal: () => {},
        openTab(kind, options) {
          layout.push({ kind, id: 'tab-' + (nextTab++), params: options.params })
          render()
        },
      }
      const panel = client.createPanel({
        host,
        endpoint: (name) => new URL('api/' + name, window.location.href).href,
        fetch: (url, init) => fetch(url, init),
      })
      panel.subscribe(render)

      function render() {
        const holder = document.getElementById('tabs')
        for (const tab of layout) {
          const surface = panel.surfaceForTab({ sessionId: ${JSON.stringify(SESSION)}, tabId: tab.id, named: tab.params?.surface ?? '' })
          const rev = panel.revision(${JSON.stringify(SESSION)}, surface)
          const title = panel.title(${JSON.stringify(SESSION)}, surface)
          const existing = frames.find((f) => f.tabId === tab.id)
          if (existing) {
            existing.titleEl.textContent = title
            if (existing.rev !== rev) {
              existing.rev = rev
              existing.frame.src = '/api/review.page?surface=' + encodeURIComponent(surface) + '&r=' + rev
            }
            continue
          }
          const wrap = document.createElement('div')
          wrap.className = 'tab-wrap'
          wrap.dataset.tabId = tab.id
          wrap.dataset.surface = surface
          const titleEl = document.createElement('div')
          titleEl.className = 'tab-title'
          titleEl.textContent = title
          const frame = document.createElement('iframe')
          frame.src = '/api/review.page?surface=' + encodeURIComponent(surface) + '&r=' + rev
          frame.style.width = '400px'
          frame.style.height = '180px'
          wrap.append(titleEl, frame)
          holder.append(wrap)
          frames.push({ tabId: tab.id, surface, rev, frame, titleEl, nonce: '' })
          seat.surfaces.add(surface)
        }
        window.__tabsState = () => frames.map((f) => ({ tabId: f.tabId, surface: f.surface, rev: f.rev, title: f.titleEl.textContent }))
      }

      window.addEventListener('message', async (event) => {
        const entry = frames.find((f) => f.frame.contentWindow === event.source)
        if (!entry) return
        const data = event.data
        if (!data || data.__review !== true) return
        if (data.type === 'hello') {
          const helloNonce = String(data.nonce ?? '')
          entry.nonce = helloNonce
          const meta = await (await fetch('/api/review.surface?surface=' + encodeURIComponent(entry.surface), { cache: 'no-store' })).json()
          if (entry.nonce !== helloNonce) return
          entry.frame.contentWindow.postMessage({
            __review: true,
            nonce: helloNonce,
            type: 'init',
            assetBase: new URL('.', window.location.href).href,
            surface: meta?.surface ? { id: meta.surface.id, title: meta.surface.title } : null,
            capabilities: Array.isArray(meta?.surface?.capabilities) ? meta.surface.capabilities : [],
            host: meta?.host ?? null,
          }, '*')
        }
      })

      async function poll() {
        const res = await fetch('/api/review.current?sessionId=' + encodeURIComponent(${JSON.stringify(SESSION)}), { cache: 'no-store' })
        if (res.ok) panel.observe(${JSON.stringify(SESSION)}, await res.json())
      }
      window.__pollNow = poll
      poll()
      setInterval(poll, 200)
    })()
  </script>
</body></html>`

  const evidence = await withBrowserHarness(
    {
      prefix: 'review-same-id-tabs-',
      async setup({ root, openSurface }) {
        const dirA = join(root, 'proj-a')
        const dirB = join(root, 'proj-b')
        await mkdir(dirA, { recursive: true })
        await mkdir(dirB, { recursive: true })
        await writeFile(join(dirA, 'index.html'), makePage('项目 A 首页'))
        await writeFile(join(dirB, 'index.html'), makePage('项目 B 首页'))
        const surfaceA = await writeSurface(dirA, 'review-surface.json', {
          id: 'artifact/index',
          title: '项目 A',
          project_root: '..',
        })
        const surfaceB = await writeSurface(dirB, 'review-surface.json', {
          id: 'artifact/index',
          title: '项目 B',
          project_root: '..',
        })
        const rA = await openSurface(surfaceA, SESSION)
        const rB = await openSurface(surfaceB, SESSION)
        return { surfaceA, surfaceB, rA, rB }
      },
      harnessHtml,
      async customRoutes(url, _req, res, { openSurface, surfaceA }) {
        if (url.pathname !== '/__reopen-a') return false
        const receipt = await openSurface(surfaceA, SESSION)
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(receipt))
        return true
      },
    },
    async ({ page, origin, surfaceA, surfaceB, rA, rB, consoleErrors }) => {
      assert.equal(rA.id, 'artifact/index')
      assert.equal(rB.id, 'artifact/index')

      await page.goto(`${origin}/`, { waitUntil: 'load' })
      await eventually('两个同 id 审阅面各自立起独立标签与就绪页面', async () => {
        const state = await page.evaluate(() => {
          const wraps = [...document.querySelectorAll('.tab-wrap')]
          if (wraps.length !== 2) return null
          const ready = wraps.every((w) => w.querySelector('iframe')?.contentDocument?.getElementById('status')?.textContent === 'ready')
          if (!ready) return null
          return wraps.map((w) => ({
            surface: w.dataset.surface,
            title: w.querySelector('.tab-title').textContent,
            label: w.querySelector('iframe').contentDocument.getElementById('label').textContent,
            born: w.querySelector('iframe').contentDocument.getElementById('born').textContent,
          }))
        })
        return state
      })

      const before = await page.evaluate(() => ({
        tabs: window.__tabsState(),
        frames: [...document.querySelectorAll('.tab-wrap')].map((w) => ({
          surface: w.dataset.surface,
          label: w.querySelector('iframe').contentDocument.getElementById('label').textContent,
          born: w.querySelector('iframe').contentDocument.getElementById('born').textContent,
        })),
      }))

      // Re-open surfaceA -> only surfaceA's revision bumps and reloads; surfaceB's iframe stays untouched!
      await page.evaluate(() => fetch('/__reopen-a').then((r) => r.json()))
      await eventually('重开项目 A 只刷新 A 的 revision', async () => {
        const tabs = await page.evaluate(() => window.__tabsState())
        const a = tabs.find((t) => t.surface === surfaceA)
        const b = tabs.find((t) => t.surface === surfaceB)
        if (!a || !b || a.rev !== 2) return false
        const bornNow = await page.evaluate((sA) => {
          const wrap = [...document.querySelectorAll('.tab-wrap')].find((w) => w.dataset.surface === sA)
          const doc = wrap?.querySelector('iframe')?.contentDocument
          return doc?.getElementById('status')?.textContent === 'ready' ? doc.getElementById('born')?.textContent : null
        }, surfaceA)
        return bornNow && bornNow !== before.frames.find((f) => f.surface === surfaceA).born
      })

      const after = await page.evaluate(() => ({
        tabs: window.__tabsState(),
        frames: [...document.querySelectorAll('.tab-wrap')].map((w) => ({
          surface: w.dataset.surface,
          label: w.querySelector('iframe').contentDocument.getElementById('label').textContent,
          born: w.querySelector('iframe').contentDocument.getElementById('born').textContent,
        })),
      }))

      return { surfaceA, surfaceB, before, after, consoleErrors }
    },
  )

  assert.equal(evidence.before.tabs.length, 2, 'two distinct paths with identical id must open 2 independent tabs')
  assert.deepEqual(evidence.before.tabs.map((t) => t.title), ['项目 A', '项目 B'])
  assert.deepEqual(evidence.before.frames.map((f) => f.label), ['项目 A 首页', '项目 B 首页'])

  assert.equal(evidence.after.tabs.length, 2, 're-opening surfaceA must not open a 3rd tab or replace surfaceB')
  const aAfter = evidence.after.tabs.find((t) => t.surface === evidence.surfaceA)
  const bAfter = evidence.after.tabs.find((t) => t.surface === evidence.surfaceB)
  assert.equal(aAfter.rev, 2)
  assert.equal(bAfter.rev, 1, 'surfaceB revision must stay untouched')
  assert.equal(
    evidence.after.frames.find((f) => f.surface === evidence.surfaceB).born,
    evidence.before.frames.find((f) => f.surface === evidence.surfaceB).born,
    'surfaceB document must remain untouched when surfaceA reloads',
  )
  assert.deepEqual(evidence.consoleErrors, [])
})


