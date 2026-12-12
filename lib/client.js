/**
 * Client half of dsh-review-dock: one native right-sidebar tab (`multiple: true`,
 * `keepMounted: true`) rendering a surface iframe (`sandbox="allow-scripts allow-same-origin"`)
 * and relaying `postMessage` bridge calls to the Host on behalf of the page.
 *
 * Security: parent → frame uses concrete `window.location.origin`; frame → parent
 * authenticates `event.source === frame.contentWindow` and per-load `childNonce`.
 * Tab ownership and placement live in `createPanel()`, keeping the React shell thin.
 */

globalThis.__ModuleLoader__?.load({
  id: 'dsh-review-dock',
  factory: (require) => {
    const React = require('react')

    /** Registry id and tab kind. Surfaces are scoped to the active DSH session. */
    const ID = 'dsh-review-dock'
    const KIND = 'review'

    const C = React.createElement
    const FONT = { fontSize: 12, lineHeight: 1.45, color: 'var(--dsw-alias-label-primary)' }
    const MUTED = { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' }

    /** DSH marks dark mode on body (or root) via `data-ds-dark-theme`. */
    function readHostTheme(doc = typeof document !== 'undefined' ? document : null) {
      if (!doc) return 'light'
      const dark = Boolean(
        doc.body?.hasAttribute?.('data-ds-dark-theme')
        || doc.documentElement?.hasAttribute?.('data-ds-dark-theme'),
      )
      return dark ? 'dark' : 'light'
    }

    /** Host metadata forwarded in `init.host`; populated from the Host's response. */
    let hostInfo = { name: 'dsh-review-dock', version: '' }

    /** Polling interval for `GET /api/review.current`. */
    const CURRENT_POLL_MS = 2000

    /** Grace window before treating a missing newly-placed tab as closed by the user. */
    const PLACED_GRACE_MS = 5000
    const STALE_HOST_CODE = 'STALE_HOST_RESTART_REQUIRED'

    function tagStaleError(error, value) {
      if (value && (value.code === STALE_HOST_CODE || value.staleHost === true)) {
        error.code = STALE_HOST_CODE
        error.staleHost = true
        error.loadedBuildHash = typeof value.loadedBuildHash === 'string' ? value.loadedBuildHash : ''
        error.diskBuildHash = typeof value.diskBuildHash === 'string' ? value.diskBuildHash : ''
      }
      return error
    }

    const keyOf = (sessionId, surface) => `${sessionId}\u0000${surface}`

    /**
     * Per-(sessionId, surface) render state: `revision` drives iframe reload URL,
     * `changed` triggers `review/changed` pokes, and `title` labels the tab chip.
     */
    function createSurfaceStore() {
      return {
        revisions: new Map(),
        titles: new Map(),
        changed: new Map(),
        latestBy: new Map(),
        staleInfo: { staleHost: false, staleReason: '', loadedBuildHash: '', diskBuildHash: '' },
        listeners: new Set(),
        notify() {
          for (const listener of Array.from(this.listeners)) listener()
        },
        setStale(next) {
          if (!next || next.staleHost !== true) return
          const reason = typeof next.staleReason === 'string' ? next.staleReason : ''
          const loadedBuildHash = typeof next.loadedBuildHash === 'string' ? next.loadedBuildHash : ''
          const diskBuildHash = typeof next.diskBuildHash === 'string' ? next.diskBuildHash : ''
          const changed = !this.staleInfo.staleHost || (reason !== '' && reason !== this.staleInfo.staleReason)
          this.staleInfo = {
            staleHost: true,
            staleReason: reason || this.staleInfo.staleReason,
            loadedBuildHash: loadedBuildHash || this.staleInfo.loadedBuildHash,
            diskBuildHash: diskBuildHash || this.staleInfo.diskBuildHash,
          }
          if (changed) this.notify()
        },
        revision(sessionId, surface) { return this.revisions.get(keyOf(sessionId, surface)) || 0 },
        title(sessionId, surface) { return this.titles.get(keyOf(sessionId, surface)) || '' },
        changedSeq(sessionId, surface) { return this.changed.get(keyOf(sessionId, surface)) || 0 },
        latest(sessionId) { return this.latestBy.get(sessionId) || '' },
        setLatest(sessionId, surface) {
          if (sessionId && surface) this.latestBy.set(sessionId, surface)
        },
        setRevision(sessionId, surface, revision, title) {
          if (!sessionId || !surface) return
          const key = keyOf(sessionId, surface)
          const step = Number(revision) || 0
          let moved = false
          if (this.revisions.get(key) !== step) {
            this.revisions.set(key, step)
            moved = true
          }
          if (typeof title === 'string' && title !== '' && this.titles.get(key) !== title) {
            this.titles.set(key, title)
            moved = true
          }
          // Notify even when path is unchanged so revision bump reloads the frame.
          if (moved) this.notify()
        },
        bumpChanged(sessionId, surface) {
          if (!sessionId || !surface) return
          const key = keyOf(sessionId, surface)
          this.changed.set(key, (this.changed.get(key) || 0) + 1)
          this.notify()
        },
      }
    }

    /**
     * Single derivation of tab conversation ownership (`seat` wins over opener `named`).
     * @param {{ seat?: string, named?: string }} facts
     */
    function conversationOf({ seat = '', named = '' } = {}) {
      const own = String(seat ?? '').trim()
      if (own !== '') return own
      return String(named ?? '').trim()
    }

    /** True when the layout seat and opener params name different conversations. */
    function isMisfiled({ seat = '', named = '' } = {}) {
      const own = String(seat ?? '').trim()
      const claimed = String(named ?? '').trim()
      return own !== '' && claimed !== '' && own !== claimed
    }

    /**
     * Single-line status footer below the frame: renders only failures or delivery
     * receipts, returning '' when healthy (no decorative status text).
     * @param {{ note?: string, problems?: Array<{kind: string, sessionId: string, reason: string}>, sessionId?: string }} input
     */
    function statusLine({ note = '', problems = [], sessionId = '' } = {}) {
      const parts = []
      for (const problem of Array.isArray(problems) ? problems : []) {
        if (problem?.sessionId !== String(sessionId ?? '')) continue
        // A `layout` problem means "cannot tell which tab was closed", not "the
        // panel is broken": it never blanks the page, so it does not take the line.
        const what = problem.kind === 'place' ? '放置失败' : problem.kind === 'poll' ? '轮询失败' : ''
        if (what === '') continue
        const reason = String(problem.reason ?? '').trim()
        const text = reason === '' ? what : `${what}：${reason}`
        if (!parts.includes(text)) parts.push(text)
      }
      const said = String(note ?? '').trim()
      if (said !== '' && !parts.includes(said)) parts.push(said)
      return parts.join('；')
    }

    /**
     * Sidebar state machine (no DOM/React): `observe` consumes `review.current`,
     * `place` opens/reuses a tab in its own conversation, `relay` dispatches bridge
     * calls through the Host's action table.
     */
    function createPanel({ host, fetch: send, endpoint, now = Date.now }) {
      const store = createSurfaceStore()
      const sessions = new Map()
      const adoptedByTab = new Map()
      const problems = new Map()
      const sendRequest = send ?? ((url, init) => globalThis.fetch(url, init))
      const endpointOf = endpoint ?? ((name) => new URL(`api/${name}`, globalThis.location.href).href)
      const actionTableMissing = '宿主没有提供动作表——可能是一份旧副本在应答'
      let actionTable = null

      const describe = (error) => String(error?.message ?? error)
      const problemKey = (kind, sessionId, surface) => `${kind}\u0000${sessionId}\u0000${surface}`
      const report = (kind, sessionId, surface, reason) => {
        const key = problemKey(kind, sessionId, surface)
        const held = problems.get(key)
        problems.set(key, { kind, sessionId, surface, reason })
        // Notify only when a failure appears or changes reason to avoid per-tick re-renders.
        if (held === undefined || held.reason !== reason) store.notify()
      }
      const settle = (kind, sessionId, surface) => {
        const key = problemKey(kind, sessionId, surface)
        if (!problems.delete(key)) return
        store.notify()
      }

      function stateOf(sessionId) {
        let state = sessions.get(sessionId)
        if (state === undefined) {
          state = {
            seen: new Map(),         // surface -> { revision, changed }
            placed: new Map(),       // surface -> { revision, at }
            parked: new Map(),       // surface -> { revision, reason }
            // Before the first probe, the panel's own placements are the only
            // evidence there is; only a failed or contradictory probe makes the
            // layout unknown.
            layout: { known: true, count: -1, reason: '' },
            lastCount: -1,
            pollMs: CURRENT_POLL_MS,
          }
          sessions.set(sessionId, state)
        }
        return state
      }

      function onScreen() {
        try {
          return String(host?.onScreen?.() ?? '').trim()
        } catch {
          return ''
        }
      }

      /** What is actually mounted in one conversation right now. */
      function mountedOf(sessionId) {
        try {
          const value = host?.mountedTabs?.(sessionId)
          const surfaces = value?.surfaces instanceof Set
            ? value.surfaces
            : new Set(Array.isArray(value?.surfaces) ? value.surfaces : [])
          return {
            placer: typeof value?.placer === 'function' ? value.placer : undefined,
            surfaces,
            unbound: Number(value?.unbound ?? 0) || 0,
          }
        } catch {
          return { placer: undefined, surfaces: new Set(), unbound: 0 }
        }
      }

      /** Open the right column for a conversation, never for another one. */
      function revealFor(sessionId) {
        if (onScreen() !== sessionId) return false
        try {
          host?.reveal?.()
          return true
        } catch {
          return false
        }
      }

      /**
       * Reconcile placed surfaces against layout tabs. Drop an unclaimed record only
       * when layout count matches mounted surfaces and the grace period has elapsed;
       * otherwise mark layout unknown to avoid opening duplicate tabs.
       */
      function reconcile(sessionId) {
        const state = stateOf(sessionId)
        let tabs
        try {
          if (typeof host?.reviewTabs !== 'function') throw new Error('宿主没有提供标签清单')
          tabs = host.reviewTabs(sessionId)
          if (!Array.isArray(tabs)) throw new Error('宿主回答的标签清单形状不对')
        } catch (error) {
          const reason = describe(error)
          state.layout = { known: false, count: state.lastCount, reason }
          report('layout', sessionId, '', reason)
          return state.layout
        }
        const count = tabs.filter((tab) => tab?.kind === KIND).length
        const mounted = mountedOf(sessionId)
        const claimed = mounted.surfaces
        let reason = ''
        let ambiguous = false
        if (count < state.placed.size) {
          if (claimed.size !== count) {
            ambiguous = true
          } else {
            const at = now()
            for (const [surface, held] of [...state.placed]) {
              if (claimed.has(surface) || at - held.at < PLACED_GRACE_MS) continue
              state.placed.delete(surface)
            }
          }
        }
        if (ambiguous) reason = '标签清单与挂载证据不一致，无法判断哪一份面被关掉'
        state.lastCount = count
        state.layout = { known: !ambiguous, count, reason }
        if (ambiguous) report('layout', sessionId, '', reason)
        else settle('layout', sessionId, '')
        return state.layout
      }

      /**
       * Place one surface's tab in its own conversation (never in another session).
       * Returns `{ status: 'opened' | 'already' | 'waiting' | 'failed', ... }`.
       */
      function place(request) {
        const sessionId = String(request?.sessionId ?? '').trim()
        const surface = String(request?.surface ?? '')
        const revision = Number(request?.revision ?? 0)
        if (sessionId === '' || surface === '') return { status: 'waiting', reason: 'no-target' }
        const state = stateOf(sessionId)
        const mounted = mountedOf(sessionId)
        const screen = onScreen() === sessionId

        if (mounted.surfaces.has(surface)) {
          // The surface has a mounted tab: opening another would show it twice.
          rememberPlacement(state, sessionId, surface, revision)
          return { status: 'already', mounted: true }
        }

        if (mounted.unbound > 0) {
          // Wait for a hand-opened empty tab to adopt its surface rather than duplicating it.
          state.parked.set(surface, { revision, reason: 'empty-tab' })
          return { status: 'waiting', reason: 'empty-tab' }
        }

        if (state.placed.has(surface)) {
          revealFor(sessionId)
          if (state.layout.known === false) {
            state.parked.set(surface, { revision, reason: 'layout-unknown' })
            return { status: 'waiting', reason: 'layout-unknown' }
          }
          rememberPlacement(state, sessionId, surface, revision)
          return { status: 'already', mounted: false }
        }

        if (mounted.placer === undefined && !screen) {
          state.parked.set(surface, { revision, reason: 'not-on-screen' })
          return { status: 'waiting', reason: 'not-on-screen' }
        }

        // Expand the right column for this conversation so the frame is non-zero size.
        if (screen) revealFor(sessionId)
        const options = { params: { surface, sessionId } }
        try {
          if (mounted.placer !== undefined) {
            mounted.placer(KIND, options)
            rememberPlacement(state, sessionId, surface, revision)
            return { status: 'opened', via: 'tab' }
          }
          if (typeof host?.openTab !== 'function') throw new Error('宿主没有提供开标签的入口')
          host.openTab(KIND, options)
          rememberPlacement(state, sessionId, surface, revision)
          return { status: 'opened', via: 'screen' }
        } catch (error) {
          const reason = describe(error)
          state.parked.set(surface, { revision, reason })
          report('place', sessionId, surface, reason)
          return { status: 'failed', reason }
        }
      }

      /** This conversation now holds a tab for `surface`; nothing is pending. */
      function rememberPlacement(state, sessionId, surface, revision) {
        state.placed.set(surface, { revision, at: now() })
        state.parked.delete(surface)
        settle('place', sessionId, surface)
      }

      function record(receipt, surface, result) {
        if (result.status === 'opened') receipt.placed.push({ surface, via: result.via })
        else if (result.status === 'waiting') receipt.waiting.push({ surface, reason: result.reason })
        else if (result.status === 'failed') receipt.failed.push({ surface, reason: result.reason })
        else if (result.status === 'already' && result.mounted === false) receipt.held.push({ surface })
      }

      /** Consume one `GET /api/review.current` answer (or `{ error }`) and reconcile placements/pokes. */
      function observe(sessionId, value) {
        const id = String(sessionId ?? '').trim()
        const receipt = {
          pollMs: CURRENT_POLL_MS,
          placed: [],
          held: [],
          waiting: [],
          failed: [],
          poked: [],
          layout: { known: false, count: -1, reason: '还没有清单' },
        }
        if (id === '') return receipt
        const state = stateOf(id)
        const pollFailure = typeof value?.error === 'string' ? value.error.trim() : ''
        if (pollFailure !== '') {
          // Nothing was placed or poked: this tick has no evidence at all.
          receipt.layout = { known: false, count: state.lastCount, reason: pollFailure }
          report('poll', id, '', pollFailure)
          return receipt
        }
        settle('poll', id, '')
        if (value?.staleHost === true) {
          store.setStale({
            staleHost: true,
            staleReason: value.staleReason,
            loadedBuildHash: value.loadedBuildHash,
            diskBuildHash: value.diskBuildHash,
          })
        }
        const reportedPollMs = Number(value?.pollMs)
        if (Number.isFinite(reportedPollMs) && reportedPollMs >= 500) state.pollMs = reportedPollMs
        receipt.pollMs = state.pollMs
        receipt.layout = reconcile(id)

        const attempted = new Set()
        const list = Array.isArray(value?.surfaces) ? value.surfaces : []
        for (const entry of list) {
          const surface = String(entry?.surface ?? '')
          if (surface === '') continue
          const revision = Number(entry?.revision ?? 0)
          const changedSeq = Number(entry?.changedSeq ?? 0)
          const title = typeof entry?.title === 'string' ? entry.title : ''
          let seen = state.seen.get(surface)
          if (seen === undefined) {
            seen = { revision: -1, changed: 0 }
            state.seen.set(surface, seen)
          }
          if (seen.revision !== revision) {
            // New surface, or the same one re-opened: step the frame's key.
            seen.revision = revision
            seen.changed = changedSeq
            store.setRevision(id, surface, revision, title)
            store.setLatest(id, surface)
            // A plain poll never revives a closed tab — only a revision step
            // brings it back, so the human's close wins until the Agent really
            // opens that surface again.
            record(receipt, surface, place({ sessionId: id, surface, revision }))
            attempted.add(surface)
          } else if (changedSeq > seen.changed) {
            seen.changed = changedSeq
            store.bumpChanged(id, surface)
            receipt.poked.push(surface)
          }
        }

        // Surfaces that were handed over but could not be placed yet (the
        // conversation was not on screen, the open failed, or the layout could
        // not say whether the tab was still there) are retried every tick.
        for (const [surface, held] of [...state.parked]) {
          if (attempted.has(surface)) continue
          record(receipt, surface, place({ sessionId: id, surface, revision: held.revision }))
        }
        return receipt
      }

      /** Fetch and cache `GET /api/review.actions`; surface explicit errors when missing. */
      function readActions() {
        if (actionTable !== null) return actionTable
        actionTable = Promise.resolve()
          .then(() => sendRequest(endpointOf('review.actions'), { cache: 'no-store' }))
          .then((response) => {
            if (response?.ok !== true) {
              throw new Error(`${actionTableMissing}（HTTP ${response?.status ?? '?'}）`)
            }
            return response.json()
          })
          .then((value) => {
            if (!Array.isArray(value?.actions)) {
              throw new Error(`${actionTableMissing}（回执里没有 actions）`)
            }
            return value.actions
          })
          .catch((error) => {
            actionTable = null
            const reason = describe(error)
            if (reason.includes(actionTableMissing)) throw new Error(reason)
            throw new Error(`${actionTableMissing}（${reason}）`)
          })
        return actionTable
      }

      /**
       * 转交一次请求：one bridge call, dispatched through the Host's own table.
       * Resolves to `{ value, note? }`; a refusal throws and the shell turns it
       * into the page's `result` with `ok: false`.
       */
      async function relay(request) {
        const method = String(request?.method ?? '')
        let actions
        try {
          actions = await readActions()
        } catch (error) {
          throw new Error(`无法读取动作表：${describe(error)}`)
        }
        const action = actions.find((entry) => entry?.name === method)
        if (action === undefined) throw new Error(`未知的桥方法：${method}`)
        return carry(action, {
          surface: String(request?.surface ?? ''),
          sessionId: String(request?.sessionId ?? ''),
          payload: request?.payload ?? {},
          submissionId: typeof request?.submissionId === 'string' ? request.submissionId : '',
          endpoint: endpointOf,
          fetch: sendRequest,
        })
      }

      /**
       * Resolve a tab's surface path: own navigation params win; an unbound manual
       * tab pins this conversation's newest surface once and stays fixed to it.
       */
      function surfaceForTab({ sessionId, tabId, named = '' } = {}) {
        const own = String(named ?? '').trim()
        if (own !== '') return own
        const id = String(tabId ?? '')
        if (id === '') return ''
        const held = adoptedByTab.get(id)
        if (held !== undefined) return held
        const latest = store.latest(String(sessionId ?? ''))
        if (latest === '') return ''
        adoptedByTab.set(id, latest)
        return latest
      }

      return {
        observe,
        place,
        relay,
        // Read surface for the shell. These are not actions: they only report
        // what the three actions decided.
        revision: (sessionId, surface) => store.revision(sessionId, surface),
        title: (sessionId, surface) => store.title(sessionId, surface),
        changedSeq: (sessionId, surface) => store.changedSeq(sessionId, surface),
        latest: (sessionId) => store.latest(sessionId),
        stale: () => store.staleInfo,
        subscribe(listener) {
          store.listeners.add(listener)
          return () => { store.listeners.delete(listener) }
        },
        surfaceForTab,
        problems: () => [...problems.values()],
      }
    }

    /**
     * Dispatch one bridge call according to its row in `GET /api/review.actions`.
     * @param action - action descriptor from the Host table.
     * @param context - `{ surface, sessionId, payload, submissionId, endpoint, fetch }`.
     */
    async function carry(action, context) {
      const send = context.fetch
      const endpoint = context.endpoint
      const surface = context.surface
      const payload = context.payload ?? {}
      const relay = action?.relay
      if (relay === undefined || typeof relay.kind !== 'string') {
        throw new Error(`动作 ${String(action?.name ?? '')} 没有说明转交方式`)
      }
      // The row says which fields travel; this is the only place they are read.
      // `write` takes `submissionId` ONLY from the outer transport envelope (`context.submissionId`),
      // never from the opaque business payload; `wake` may carry `submissionId` in its call payload.
      const envelopeSubmissionId = typeof context.submissionId === 'string' && context.submissionId !== ''
        ? context.submissionId
        : (action?.name === 'wake' && typeof payload?.submissionId === 'string' ? payload.submissionId : '')
      const source = {
        surface,
        sessionId: context.sessionId,
        payload: context.payload ?? null,
        submissionId: envelopeSubmissionId,
        unit: String(payload?.unit ?? ''),
        text: String(payload?.text ?? ''),
        rel: String(payload?.rel ?? ''),
        v: payload?.v === undefined || payload?.v === null ? '' : String(payload.v),
      }
      const endpointOf = (route) => endpoint(String(route).replace(/^\/api\//, ''))
      const queryOf = () => {
        const query = new URLSearchParams()
        for (const key of relay.query ?? []) {
          // `v` is a cache-buster and is omitted when absent, exactly as before.
          if (key === 'v' && source.v === '') continue
          query.set(key, source[key] ?? '')
        }
        return query
      }

      if (relay.kind === 'bytes') {
        const response = await send(`${endpointOf(action.route)}?${queryOf().toString()}`, { cache: 'no-store' })
        if (!response.ok) {
          if (response.status === 404 && payload?.optional === true) {
            return { value: { bytes: new ArrayBuffer(0), type: 'text/plain', missing: true } }
          }
          throw new Error(`资产未找到：${source.rel}（HTTP ${response.status}）`)
        }
        return {
          value: {
            bytes: await response.arrayBuffer(),
            type: response.headers.get('content-type') ?? 'application/octet-stream',
          },
        }
      }

      if (relay.kind === 'raw') {
        // The bridge hands over `{ rel, name, bytes }` as an ArrayBuffer; the
        // bytes go to the Host as the raw body, never base64. The Host re-checks
        // containment and never trusts `rel`.
        const bytes = payload?.bytes
        if (!(bytes instanceof ArrayBuffer)) {
          throw new Error('upload 需要 ArrayBuffer 字节（桥会先做 file.arrayBuffer()）')
        }
        const response = await send(`${endpointOf(action.route)}?${queryOf().toString()}`, {
          method: relay.method,
          headers: { 'Content-Type': 'application/octet-stream' },
          body: bytes,
        })
        const value = await response.json().catch(() => null)
        if (!response.ok || value?.ok === false) {
          throw tagStaleError(new Error(value?.error ?? `HTTP ${response.status}`), value)
        }
        return { value, note: `图片已上传（${Number(value?.bytes ?? bytes.byteLength)} 字节 → ${source.rel}）` }
      }

      const url = new URL(endpointOf(action.route))
      for (const [key, value] of queryOf().entries()) url.searchParams.set(key, value)
      const init = { method: relay.method, cache: 'no-store' }
      if (Array.isArray(relay.body)) {
        const body = {}
        for (const key of relay.body) body[key] = source[key]
        init.headers = { 'Content-Type': 'application/json' }
        init.body = JSON.stringify(body)
      }
      const response = await send(url.href, init)
      const value = await response.json().catch(() => null)
      if (relay.reply === 'wake') return interpretWake(response, value)
      if (action?.name === 'command' && response.status === 409 && (value?.code === STALE_HOST_CODE || value?.staleHost === true)) {
        return { value, note: String(value?.error ?? ''), staleHost: true }
      }
      // `command` answers HTTP 200 with a backend refusal in the body: that is a
      // result, not a lost bridge message, so only the transport status throws.
      if (!response.ok) throw tagStaleError(new Error(value?.error ?? `HTTP ${response.status}`), value)
      if (value?.staleHost === true) {
        return { value, note: String(value?.staleReason ?? value?.error ?? ''), staleHost: true }
      }
      return { value }
    }

    /** Map the four-state wake receipt (`queued`/`in-turn`, `duplicate`, `accepted-unverified`, error) to UI notes. */
    function interpretWake(response, value) {
      if (response.status === 409 && value?.state === 'duplicate') {
        const notice = '已写入；本次没有新增通知（同一次提交之前已送达）'
        return { value: { ...value, ok: true, duplicate: true, notice }, note: notice }
      }
      if (!response.ok || value?.ok === false) {
        throw tagStaleError(new Error(value?.error ?? `HTTP ${response.status}`), value)
      }
      if (value?.state === 'accepted-unverified') {
        const notice = typeof value?.warning === 'string' && value.warning !== ''
          ? value.warning
          : '已提交；但当前宿主无法核对是否送达'
        return { value: { ...value, ok: true, unverified: true, notice }, note: notice }
      }
      return {
        value,
        note: value?.verified?.equalsWakeText ? '已唤醒模型（已在会话日志里核对）' : '已唤醒模型',
      }
    }

    return {
      // Exported so the three actions and the relay can be driven outside a
      // browser (the behavior tests and the real-browser harness use this one
      // implementation; the React shell below uses the same object).
      createPanel,
      conversationOf,
      isMisfiled,
      statusLine,
      carry,
      // `layout` is required so `openRightbar` binds to the active session seat.
      inject: ['layout', 'slots', 'sidebarRightTabs', 'sidebarRight'],

      apply(ctx) {
        /**
         * The facts of one mounted tab, read once per render. `useTabInfo` is a
         * hook, so it is called once here and the plain values are handed to the
         * single conversation derivation used by the frame, the guard, the seat
         * and the poller.
         */
        function tabFacts(props) {
          let info = null
          try {
            info = props?.useTabInfo?.() ?? null
          } catch {
            /* no tab info available in this seat */
          }
          const params = info?.tab?.navigation?.params || {}
          return {
            seat: String(props?.sessionId ?? props?.session?.id ?? '').trim(),
            named: String(params?.sessionId ?? '').trim(),
            surface: typeof params?.surface === 'string' ? params.surface : '',
            tabId: String(info?.tab?.id ?? ''),
            tabActions: info?.tab?.actions,
          }
        }

        /**
         * What this conversation has mounted, in the plain shape the panel asks
         * for. This is facts about rendering, not placement decisions: the panel
         * decides what may be placed; the shell only reports what is on screen.
         */
        const seats = new Map()

        function seatOf(sessionId) {
          let seat = seats.get(sessionId)
          if (seat === undefined) {
            seat = { placers: new Set(), surfaces: new Map(), unbound: 0 }
            seats.set(sessionId, seat)
          }
          return seat
        }

        function firstPlacer(seat) {
          for (const place of seat.placers.values()) return place
          return undefined
        }

        /**
         * Register one mounted tab as: a placer for ITS conversation, a claim on
         * its surface (or an open, unbound tab), and nothing else. The returned
         * function withdraws all three.
         */
        function mountSeat(sessionId, { surface, openTab }) {
          const seat = seatOf(sessionId)
          if (typeof openTab === 'function') seat.placers.add(openTab)
          if (surface === '') {
            seat.unbound += 1
          } else {
            seat.surfaces.set(surface, (seat.surfaces.get(surface) ?? 0) + 1)
          }
          return () => {
            if (typeof openTab === 'function') seat.placers.delete(openTab)
            if (surface === '') {
              seat.unbound = Math.max(0, seat.unbound - 1)
            } else {
              const held = seat.surfaces.get(surface) ?? 0
              if (held <= 1) seat.surfaces.delete(surface)
              else seat.surfaces.set(surface, held - 1)
            }
            if (seat.placers.size === 0 && seat.surfaces.size === 0 && seat.unbound === 0) {
              seats.delete(sessionId)
            }
          }
        }

        const panel = createPanel({
          host: {
            onScreen: () => {
              try {
                return String(ctx.sidebarRight?.mounted?.getSnapshot?.() ?? '').trim()
              } catch {
                return ''
              }
            },
            // A missing probe must stay distinguishable from an empty layout:
            // undefined means "unknown", never zero.
            reviewTabs: (sessionId) => {
              if (typeof ctx.sidebarRight?.tabsIn !== 'function') {
                throw new Error('宿主没有提供标签清单（sidebarRight.tabsIn）')
              }
              return ctx.sidebarRight.tabsIn(sessionId)
            },
            mountedTabs: (sessionId) => {
              const seat = seats.get(sessionId)
              return {
                placer: seat === undefined ? undefined : firstPlacer(seat),
                surfaces: new Set(seat === undefined ? [] : seat.surfaces.keys()),
                unbound: seat?.unbound ?? 0,
              }
            },
            reveal: () => {
              ctx.get('layout')?.openRightbar?.(true, false)
            },
            openTab: (kind, options) => {
              if (typeof ctx.sidebarRight?.openTab !== 'function') {
                throw new Error('右侧栏控制器不可用')
              }
              ctx.sidebarRight.openTab(kind, options)
            },
          },
          endpoint: (name) => new URL(`api/${name}`, window.location.href).href,
          fetch: (url, init) => fetch(url, init),
        })

        /** Re-render on any store change; `read` decides what this component cares about. */
        function usePanelValue(read) {
          const [, force] = React.useState(0)
          React.useEffect(() => {
            const listener = () => force((n) => n + 1)
            return panel.subscribe(listener)
          }, [])
          return read()
        }

        /** 帧的 src 跟着 revision 走，Agent 每次交接都会真的重新取一次页面。 */
        const useRevision = (sessionId, surface) => usePanelValue(() => panel.revision(sessionId, surface))

        /** 标签名跟着面走：几个面同时开着时，「审阅 / 审阅 / 审阅」等于没有标签。 */
        const useSurfaceTitle = (sessionId, surface) => usePanelValue(() => panel.title(sessionId, surface))

        /** 只有这一个面的戳会让这一帧 re-key，别的面的变化不碰它。 */
        const useChanged = (sessionId, surface) => usePanelValue(() => panel.changedSeq(sessionId, surface))

        /** 人手开的一个空标签（没有 params）用它接上本对话最新的一份面。 */
        const useLatestSurface = (sessionId) => usePanelValue(() => panel.latest(sessionId))

        /**
         * Ref-counted conversation pollers: one 2s timer per active on-screen
         * conversation with mounted tabs. Off-screen or unmounted conversations
         * cancel and dispose their timers; `panel` keeps `seen` revisions in memory.
         */
        const pollStates = new Map()
        let pluginDisposed = false

        function pollState(sessionId) {
          let state = pollStates.get(sessionId)
          if (state === undefined) {
            state = { timer: null, busy: false, consumers: 0, pollMs: CURRENT_POLL_MS }
            pollStates.set(sessionId, state)
          }
          return state
        }

        function currentOnScreen() {
          try {
            return String(ctx.sidebarRight?.mounted?.getSnapshot?.() ?? '').trim()
          } catch {
            return ''
          }
        }

        function isPollingActive(sessionId) {
          if (pluginDisposed) return false
          const state = pollStates.get(sessionId)
          if (state === undefined || state.consumers <= 0) return false
          const screen = currentOnScreen()
          if (screen !== '' && screen !== sessionId) return false
          return true
        }

        function clearTimer(id) {
          if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
            window.clearTimeout(id)
          } else if (typeof clearTimeout === 'function' && (typeof window === 'undefined' || window.setTimeout === setTimeout)) {
            clearTimeout(id)
          }
        }

        function stopPolling(sessionId) {
          const state = pollStates.get(sessionId)
          if (state === undefined) return
          if (state.timer !== null) {
            const id = state.timer
            state.timer = null
            clearTimer(id)
          }
          if (state.consumers <= 0 && !state.busy) {
            pollStates.delete(sessionId)
          }
        }

        function schedulePoll(sessionId) {
          if (!isPollingActive(sessionId)) {
            stopPolling(sessionId)
            return
          }
          const state = pollStates.get(sessionId)
          if (state === undefined || state.timer !== null) return
          state.timer = window.setTimeout(() => {
            state.timer = null
            tick(sessionId)
          }, state.pollMs)
        }

        function tick(sessionId) {
          if (!isPollingActive(sessionId)) {
            stopPolling(sessionId)
            return
          }
          const state = pollStates.get(sessionId)
          if (state === undefined || state.busy) return
          state.busy = true
          if (typeof document !== 'undefined' && document.hidden) {
            state.busy = false
            schedulePoll(sessionId)
            return
          }
          const url = new URL('api/review.current', window.location.href)
          url.searchParams.set('sessionId', sessionId)
          fetch(url, { cache: 'no-store' })
            .then((response) => {
              if (!response.ok) throw new Error(`HTTP ${response.status}`)
              return response.json()
            })
            .then((value) => {
              const receipt = panel.observe(sessionId, value)
              const reportedPollMs = Number(receipt?.pollMs)
              if (Number.isFinite(reportedPollMs) && reportedPollMs >= 500) state.pollMs = reportedPollMs
            })
            .catch((error) => {
              panel.observe(sessionId, { error: String(error?.message ?? error) })
            })
            .finally(() => {
              state.busy = false
              schedulePoll(sessionId)
            })
        }

        function reconcilePollers() {
          for (const [sessionId, state] of [...pollStates]) {
            if (!isPollingActive(sessionId)) {
              stopPolling(sessionId)
            } else if (state.timer === null && !state.busy) {
              tick(sessionId)
            }
          }
        }

        function retainPolling(sessionId) {
          const state = pollState(sessionId)
          state.consumers += 1
          reconcilePollers()
          return () => {
            state.consumers = Math.max(0, state.consumers - 1)
            if (state.consumers <= 0) stopPolling(sessionId)
            reconcilePollers()
          }
        }

        function ReviewFrame(props) {
          // Each tab carries its OWN surface in its navigation params. There is no
          // shared "surface on screen" any more: that shared value was what made a
          // second `review_open` take the first review away from the human.
          const facts = tabFacts(props)
          const sessionId = conversationOf(facts)
          const latest = useLatestSurface(sessionId)
          // Own params win; a hand-opened tab pins the newest surface once.
          const surface = panel.surfaceForTab({ sessionId, tabId: facts.tabId, named: facts.surface })
          // A tab belongs to the conversation whose layout holds it, and the guard
          // reads the SAME derivation the frame does.
          const misplaced = isMisfiled(facts)
          const surfaceRevision = useRevision(sessionId, surface)
          const changedSeq = useChanged(sessionId, surface)
          const postRef = React.useRef(null)
          const frameRef = React.useRef(null)
          const childNonceRef = React.useRef('')
          const initSentRef = React.useRef(false)
          const lastRevisionRef = React.useRef(surfaceRevision)
          const [note, setNote] = React.useState('')
          const noteTimerRef = React.useRef(null)
          const clearNoteTimer = () => {
            if (noteTimerRef.current !== null) {
              clearTimeout(noteTimerRef.current)
              noteTimerRef.current = null
            }
          }
          const flashNote = (text, { persist = false } = {}) => {
            clearNoteTimer()
            setNote(text)
            if (!persist && text !== '' && typeof setTimeout === 'function') {
              noteTimerRef.current = setTimeout(() => {
                noteTimerRef.current = null
                setNote('')
              }, 3500)
            }
          }
          // The panel records WHY a placement or poll failed; re-render when that
          // list changes, so the reason is on screen and not only in a test.
          const problems = usePanelValue(() => panel.problems())
          const hostStale = usePanelValue(() => panel.stale())
          const line = statusLine({ note, problems, sessionId })

          // Invalidate the previous iframe's handshake nonce as soon as `surfaceRevision`
          // advances (before the new revision posts `hello`), closing the reload-gap window
          // where an in-flight RPC from the old revision could leak `flashNote` or `postMessage`.
          React.useEffect(() => {
            if (lastRevisionRef.current !== surfaceRevision) {
              lastRevisionRef.current = surfaceRevision
              childNonceRef.current = ''
              initSentRef.current = false
            }
          }, [surfaceRevision])

          React.useEffect(() => {
            const frame = frameRef.current
            if (frame === null || surface === '') return () => {}

            const endpoint = (name) => new URL(`api/${name}`, window.location.href).href
            const targetOrigin = window.location.origin === 'null' ? '*' : window.location.origin
            childNonceRef.current = ''
            initSentRef.current = false
            let live = true
            let lastTheme = null

            const post = (payload) => {
              const child = frame.contentWindow
              const activeNonce = childNonceRef.current
              if (child === null || activeNonce === '') return
              child.postMessage(Object.assign({ __review: true, nonce: activeNonce }, payload), targetOrigin)
            }
            const sendInit = (payload) => {
              const theme = readHostTheme()
              lastTheme = theme
              initSentRef.current = true
              post(Object.assign({}, payload, { theme }))
            }
            const settle = (id, ok, value, error, extra = null) => {
              if (!ok) post(Object.assign({ type: 'result', id, ok: false, error: String(error) }, extra || {}))
              else post({ type: 'result', id, ok: true, value })
            }

            const handleCall = async (data, callNonce) => {
              const method = String(data.method ?? '')
              try {
                // The panel owns the table lookup and the dispatch; the shell only
                // forwards the message and returns the answer to the page.
                const result = await panel.relay({
                  surface,
                  sessionId,
                  method,
                  payload: data.payload ?? {},
                  submissionId: typeof data.submissionId === 'string' ? data.submissionId : '',
                })
                if (!live || childNonceRef.current !== callNonce) return
                if (result.staleHost || result.value?.staleHost === true) {
                  const staleText = String(result.note || result.value?.staleReason || result.value?.error || '')
                  if (staleText !== '') flashNote(staleText, { persist: true })
                  post({
                    type: 'review/stale',
                    staleHost: true,
                    staleReason: staleText,
                    loadedBuildHash: String(result.value?.loadedBuildHash ?? ''),
                    diskBuildHash: String(result.value?.diskBuildHash ?? ''),
                  })
                } else if (result.note) {
                  flashNote(result.note, { persist: Boolean(result.value?.unverified || result.value?.duplicate) })
                }
                settle(data.id, true, result.value)
              } catch (error) {
                if (!live || childNonceRef.current !== callNonce) return
                const reason = String(error?.message ?? error)
                flashNote(`${method} 失败：${reason}`, { persist: true })
                const isStale = Boolean(error?.staleHost || error?.code === STALE_HOST_CODE)
                settle(
                  data.id,
                  false,
                  undefined,
                  reason,
                  isStale
                    ? {
                      code: STALE_HOST_CODE,
                      staleHost: true,
                      loadedBuildHash: String(error?.loadedBuildHash ?? ''),
                      diskBuildHash: String(error?.diskBuildHash ?? ''),
                    }
                    : null,
                )
              }
            }

            const onMessage = (event) => {
              // The only reliable check available to the parent.
              if (event.source !== frame.contentWindow) return
              const data = event.data
              if (data === null || typeof data !== 'object' || data.__review !== true) return
              if (data.type === 'hello') {
                const helloNonce = String(data.nonce ?? '')
                childNonceRef.current = helloNonce
                if (helloNonce === '') return
                initSentRef.current = false
                // `init` carries the Surface's own declarations; the Host adds
                // nothing of its own to them.
                fetch(`${endpoint('review.surface')}?surface=${encodeURIComponent(surface)}`, {
                  cache: 'no-store',
                })
                  .then((response) => response.json())
                  .then((value) => {
                    if (!live || childNonceRef.current !== helloNonce) return
                    // The Host reports its own name and version with every meta
                    // answer; the page is told what the Host actually is.
                    const reported = value?.host
                    if (typeof reported?.version === 'string' && reported.version !== '') {
                      hostInfo = { name: String(reported.name ?? ID), version: reported.version }
                    }
                    const info = value?.ok === true ? value.surface : null
                    const staleHost = Boolean(value?.staleHost || info?.staleHost)
                    const staleReason = String(value?.staleReason ?? info?.staleReason ?? '')
                    const loadedBuildHash = String(value?.loadedBuildHash ?? info?.loadedBuildHash ?? '')
                    const diskBuildHash = String(value?.diskBuildHash ?? info?.diskBuildHash ?? '')
                    const readOnlyCommands = info?.readOnlyCommands ?? info?.read_only_commands ?? value?.readOnlyCommands ?? value?.read_only_commands ?? null
                    if (staleHost && staleReason !== '') {
                      flashNote(staleReason, { persist: true })
                    }
                    sendInit({
                      type: 'init',
                      assetBase: new URL('.', window.location.href).href,
                      surface: info === null ? null : { id: info.id, title: info.title },
                      capabilities: Array.isArray(info?.capabilities) ? info.capabilities : [],
                      ...(readOnlyCommands ? { readOnlyCommands } : {}),
                      host: hostInfo,
                      staleHost,
                      ...(loadedBuildHash !== '' ? { loadedBuildHash } : {}),
                      ...(diskBuildHash !== '' ? { diskBuildHash } : {}),
                      ...(staleHost && staleReason !== '' ? { staleReason } : {}),
                    })
                  })
                  .catch((error) => {
                    if (!live || childNonceRef.current !== helloNonce) return
                    sendInit({
                      type: 'init',
                      assetBase: new URL('.', window.location.href).href,
                      surface: null,
                      capabilities: [],
                      host: null,
                    })
                    flashNote(`读 surface 元信息失败：${String(error?.message ?? error)}`, { persist: true })
                  })
                return
              }
              const activeNonce = childNonceRef.current
              if (activeNonce === '' || data.nonce !== activeNonce) return
              if (data.type === 'call') handleCall(data, activeNonce)
            }

            let themeObserver = null
            if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
              themeObserver = new MutationObserver(() => {
                if (!live || !initSentRef.current) return
                const nextTheme = readHostTheme()
                if (nextTheme === lastTheme) return
                lastTheme = nextTheme
                post({ type: 'review/theme', theme: nextTheme })
              })
              const observeOpts = { attributes: true, attributeFilter: ['data-ds-dark-theme'] }
              if (document.body) themeObserver.observe(document.body, observeOpts)
              if (document.documentElement) themeObserver.observe(document.documentElement, observeOpts)
            }

            postRef.current = post
            window.addEventListener('message', onMessage)
            return () => {
              live = false
              childNonceRef.current = ''
              initSentRef.current = false
              postRef.current = null
              clearNoteTimer()
              window.removeEventListener('message', onMessage)
              themeObserver?.disconnect()
            }
          }, [surface, sessionId])

          // This tab is mounted in THIS conversation: report the fact so the panel
          // can place more tabs here (through the tab's own actions), and so a
          // hand-opened empty tab parks the next surface instead of duplicating it.
          React.useEffect(() => {
            if (sessionId === '' || misplaced) return
            // Keep the framework's own call shape: `tab.actions.openTab` is a
            // member call, and the panel only knows the function.
            const actions = facts.tabActions
            const openTab = typeof actions?.openTab === 'function'
              ? (kind, options) => actions.openTab(kind, options)
              : undefined
            return mountSeat(sessionId, { surface, openTab })
          }, [sessionId, surface, misplaced, facts.tabActions])

          // One ref-counted poller per active on-screen conversation; unmounting
          // all tabs or switching off-screen cancels and disposes its timer.
          React.useEffect(() => {
            if (sessionId === '' || misplaced) return
            return retainPolling(sessionId)
          }, [sessionId, misplaced])

          // One poke per step. No payload: the Host only knows metadata moved, and
          // the page is the only side that can tell what that means.
          React.useEffect(() => {
            if (changedSeq === 0) return
            const post = postRef.current
            if (post !== null) post({ type: 'review/changed' })
          }, [changedSeq])

          React.useEffect(() => {
            if (!hostStale?.staleHost) return
            if (hostStale.staleReason) flashNote(hostStale.staleReason, { persist: true })
            const post = postRef.current
            if (post !== null) {
              post({
                type: 'review/stale',
                staleHost: true,
                staleReason: hostStale.staleReason || '',
                loadedBuildHash: hostStale.loadedBuildHash || '',
                diskBuildHash: hostStale.diskBuildHash || '',
              })
            }
          }, [hostStale?.staleHost, hostStale?.staleReason])

          if (misplaced) {
            return C(
              'div',
              { style: Object.assign({}, FONT, MUTED, { padding: 14 }) },
              '这个审阅标签属于另一个对话，不在这里显示；切回那个对话即可查看。',
            )
          }

          if (surface === '') {
            return C(
              'div',
              { style: Object.assign({}, FONT, MUTED, { padding: 14 }) },
              '这个标签还没有接上审阅面；一有审阅交接，它就会出现在这里。',

            )
          }

          // `r` 不参与服务端路由，只用来换 URL：revision 一动，帧就是一次真正的重新加载。
          const src = new URL(`api/review.page?surface=${encodeURIComponent(surface)}&r=${surfaceRevision}`, window.location.href).href
          return C(
            'div',
            {
              style: {
                position: 'relative',
                flex: 1,
                minHeight: 0,
                height: '100%',
                display: 'flex',
                flexDirection: 'column',
              },
            },
            C('iframe', {
              ref: frameRef,
              key: `${sessionId}:${surface}`,
              src,
              // Same-origin is required by embedded preview players that create their own
              // same-origin iframe. This makes the surface page
              // trusted code: it can reach this application's DOM, storage, and API.
              sandbox: 'allow-scripts allow-same-origin',
              title: 'review surface',
              style: { flex: 1, minHeight: 0, width: '100%', border: '0', background: 'transparent' },
            }),
            line === ''
              ? null
              : C(
                'div',
                {
                  // The status line says things the human must not miss (sent /
                  // unverified / failed) and, above all, the reason a tab or the
                  // polling could not reach the Host. A screen reader hears it too.
                  role: 'status',
                  'aria-live': 'polite',
                  style: Object.assign({}, MUTED, { flex: 'none', padding: '4px 8px' }),
                },
                line,
              ),
          )
        }

        /**
         * The tab chip says WHICH review it is. With one tab per surface, three
         * chips all reading 「审阅」 is the same as having no chip at all.
         */
        function ReviewTitle(props) {
          const facts = tabFacts(props)
          const sessionId = conversationOf(facts)
          const latest = useLatestSurface(sessionId)
          const title = useSurfaceTitle(
            sessionId,
            panel.surfaceForTab({ sessionId, tabId: facts.tabId, named: facts.surface }),
          )
          return C('span', { style: { whiteSpace: 'nowrap' } }, title !== '' ? title : '审阅')
        }

        ctx.effect(() => {
          const disposeType = ctx.sidebarRightTabs.register({
            id: ID,
            kind: KIND,
            title: () => '审阅',
            multiple: true, // one tab per surface path
            keepMounted: true, // preserve unsaved in-frame state across tab switches
            guide: [
              {
                id: 'review',
                order: 30,
                title: () => '审阅',
                description: () => '把审阅面放进右侧栏，逐项看内容并下决定',
              },
            ],
          })
          return () => disposeType?.()
        }, 'dsh-review-dock: tab type')

        ctx.effect(() => {
          pluginDisposed = false
          const disposeSlot = ctx.slots.inject('sidebar.right.pane.tab', () =>
            ctx.slots.register({ name: 'sidebar.right.pane.tab', key: ID }, ReviewFrame),
          )
          const unsubMounted = typeof ctx.sidebarRight?.mounted?.subscribe === 'function'
            ? ctx.sidebarRight.mounted.subscribe(() => reconcilePollers())
            : null
          const unsubActive = typeof ctx.sidebarRight?.onActiveSessionChange === 'function'
            ? ctx.sidebarRight.onActiveSessionChange(() => reconcilePollers())
            : null
          return () => {
            pluginDisposed = true
            try { unsubMounted?.() } catch { /* ignore */ }
            try { unsubActive?.() } catch { /* ignore */ }
            for (const sessionId of [...pollStates.keys()]) {
              const st = pollStates.get(sessionId)
              if (st) st.consumers = 0
              stopPolling(sessionId)
            }
            pollStates.clear()
            disposeSlot?.()
          }
        }, 'dsh-review-dock: tab body')

        ctx.effect(() => {
          return ctx.slots.inject('sidebar.right.pane.tab.title', () =>
            ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: ID }, ReviewTitle),
          )
        }, 'dsh-review-dock: tab title')

      },
    }
  },
})
