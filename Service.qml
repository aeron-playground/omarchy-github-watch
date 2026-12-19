import QtQuick
import Quickshell
import Quickshell.Io
import "Model.js" as Model

// Runs GitHub requests one at a time and feeds each answer to the reducers in Model.js.
Item {
  id: root

  property var settings: ({})

  readonly property var targets: parseTargets(settings ? settings.targets : [])
  property string authMode: "unknown"
  property var state: Model.emptyState()
  property bool stateLoaded: false
  property bool busy: false
  readonly property real updatedMs: state.updatedMs || 0
  readonly property real pausedUntilMs: state.pausedUntilMs
  property real nextRefreshAtMs: 0
  property var budget: null
  property int lastRefreshCost: -1
  property bool authRejected: false

  readonly property string stateDir: (Quickshell.env("XDG_STATE_HOME") || (Quickshell.env("HOME") + "/.local/state")) + "/omarchy-github-watch"
  readonly property string tokenPath: (Quickshell.env("XDG_CONFIG_HOME") || (Quickshell.env("HOME") + "/.config")) + "/omarchy-github-watch/token"
  readonly property int maxBytes: 2000000

  property var _jobs: []
  property var _job: null
  property real _lastRequestMs: 0
  property real _lastSearchMs: 0
  property int _runCost: 0
  property real _runPollMs: 60000
  property bool _pending: false
  property bool _pendingForce: false
  property bool _authFresh: false
  property string _token: ""
  property bool _exited: false
  property bool _streamed: false

  function parseTargets(list) {
    var out = []
    var keys = {}
    var items = Array.isArray(list) ? list : []
    for (var i = 0; i < items.length && out.length < 20; i++) {
      var r = Model.parseTarget(items[i])
      if (r.ok && !keys[r.target.key]) { keys[r.target.key] = true; out.push(r.target) }
    }
    return out
  }

  function targetByKey(key) {
    for (var i = 0; i < targets.length; i++) if (targets[i].key === key) return targets[i]
    return null
  }

  function save() {
    if (stateLoaded) stateFile.setText(Model.serializeState(state) + "\n")
  }

  function markSeen() {
    state = Model.markSeen(state, Date.now())
    save()
  }

  // Returns why nothing started, or "started"; the IPC status call shows this.
  function refresh(force) {
    var now = Date.now()
    if (busy) return "busy"
    if (!stateLoaded) return "loading"
    if (now < state.pausedUntilMs) return "paused"
    if (now < nextRefreshAtMs) return "cooldown"
    if (targets.length === 0) return "no-targets"
    // "none" is checked again once per refresh, in case the user logged in since.
    if (authMode === "unknown" || (authMode === "none" && !_authFresh)) {
      _pending = true
      _pendingForce = force
      detectAuth()
      return "checking-login"
    }
    _authFresh = false
    busy = true
    _runPollMs = 60000
    _runCost = 0
    var keys = []
    for (var i = 0; i < targets.length; i++) keys.push(targets[i].key)
    state = Model.pruneState(state, keys)
    var plan = Model.planRefresh(state, targets, force, now)
    state = plan.state
    _jobs = [{ type: "rate", phase: "before" }].concat(plan.jobs).concat([{ type: "rate", phase: "after" }])
    pump()
    return "started"
  }

  function searchGapMs() {
    return authMode === "none" ? 7000 : 2500
  }

  function pump() {
    if (_job !== null) return
    // A target removed mid-run must not cost a request.
    _jobs = Model.liveJobs(_jobs, targets.map(function(t) { return t.key }))
    if (_jobs.length === 0) { finishRun(); return }
    var job = _jobs[0]
    var now = Date.now()
    var wait = Math.max(0, _lastRequestMs + 1000 - now)
    if (job.type === "search") {
      // Search allows a few calls per minute; when they run low, wait for the next minute.
      var gate = Model.searchBudgetGate(budget, now)
      budget = gate.budget
      wait = Math.max(wait, _lastSearchMs + searchGapMs() - now, gate.pauseUntilMs - now)
    }
    if (wait > 0) { pumpTimer.interval = wait; pumpTimer.restart(); return }
    _jobs.shift()
    startRequest(job)
  }

  function startRequest(job) {
    _job = job
    _exited = false
    _streamed = false
    _lastRequestMs = Date.now()
    if (job.type === "search") _lastSearchMs = _lastRequestMs
    var path = job.type === "rate" ? "/rate_limit" : job.path
    var etagArgs = job.etag ? ["-H", "If-None-Match: " + job.etag] : []
    if (authMode === "gh") {
      request.command = Model.cappedCommand(["gh", "api", "-i"].concat(etagArgs).concat([path]), maxBytes, 15)
    } else {
      request.command = Model.cappedCommand(["curl", "-sS", "-i", "-L", "--max-redirs", "3", "--proto", "=https", "--max-time", "10",
        "--max-filesize", String(maxBytes), "-H", "Accept: application/vnd.github+json",
        "-H", "X-GitHub-Api-Version: 2022-11-28"].concat(etagArgs)
        .concat(authMode === "token" ? ["--config", "-"] : []).concat(["https://api.github.com" + path]), maxBytes, 15)
    }
    request.stdinEnabled = authMode === "token"
    request.running = true
    watchdog.restart()
  }

  function requestDone() {
    if (!_exited || !_streamed || _job === null) return
    var job = _job
    // A cut answer is refused before its bytes are turned into text.
    var resp = requestOut.data.byteLength > maxBytes ? { ok: false, error: "too-large" } : Model.parseHttpResponse(requestOut.text, maxBytes)
    _job = null
    watchdog.stop()
    try {
      handleResponse(job, resp)
    } finally {
      Qt.callLater(pump)
    }
  }

  // A request that hangs or never starts must not leave the widget busy forever.
  function requestStuck() {
    if (_job === null) return
    var job = _job
    _job = null
    request.running = false
    _lastRequestMs = Date.now() // Gives the killed process a second to send its last signals.
    try {
      handleResponse(job, { ok: false, error: "timeout" })
    } finally {
      Qt.callLater(pump)
    }
  }

  function handleResponse(job, resp) {
    var now = Date.now()
    _runCost += Model.requestCost(job, resp)
    if (Model.isAuthFailure(resp)) {
      // Bad credentials: stop now, and ask GitHub itself before trusting this login again.
      authRejected = true
      abortRun()
      authMode = "unknown"
      tokenFile.path = ""
      return
    }
    authRejected = false
    if (resp.ok) {
      var pause = Model.nextPause(resp.status, resp.headers, resp.bodyText, state.backoffMs, now)
      if (pause) { state = Model.applyPause(state, pause); abortRun(); return }
    }
    if (job.type === "rate") {
      var b = resp.ok && resp.status === 200 ? Model.parseRateLimit(resp.body) : null
      if (b) budget = b
      return
    }
    var target = targetByKey(job.key)
    if (!target) return
    if (job.type === "check") {
      var r = Model.applyCheck(state, target, resp, now)
      state = r.state
      var ts = state.targets[target.key]
      if (ts) _runPollMs = Math.max(_runPollMs, ts.pollMs)
      // New searches go before the closing rate_limit job.
      var tail = _jobs.length > 0 && _jobs[_jobs.length - 1].type === "rate" ? [_jobs.pop()] : []
      _jobs = _jobs.concat(r.jobs).concat(tail)
    } else {
      state = Model.applySearch(state, target, job.column, resp, now)
      if (budget) budget.search.remaining = Math.max(0, budget.search.remaining - 1)
    }
    var spent = Model.exhaustedPause(resp, now)
    if (spent) { state = Model.applyPause(state, spent); abortRun() }
  }

  function finishRun() {
    if (!busy) return
    var now = Date.now()
    busy = false
    lastRefreshCost = _runCost
    nextRefreshAtMs = now + _runPollMs
    state = Model.markUpdated(Model.clearPause(state), now)
    save()
  }

  function abortRun() {
    if (busy) lastRefreshCost = _runCost
    busy = false
    state = Model.dropSearches(state, _jobs)
    _jobs = []
    nextRefreshAtMs = Math.max(nextRefreshAtMs, state.pausedUntilMs)
    save()
  }

  function detectAuth() {
    if (ghAuth.running || tokenStat.running) return
    // The offline check survives a boot without wifi. After a 401, ask GitHub itself.
    ghAuth.command = authRejected ? ["timeout", "10", "env", "gh", "auth", "status"]
      : ["timeout", "10", "env", "gh", "config", "get", "-h", "github.com", "user"]
    ghAuth.running = true
  }

  function authDecided(mode) {
    authMode = mode
    _authFresh = true
    if (!_pending) return
    _pending = false
    var force = _pendingForce
    Qt.callLater(function() { root.refresh(force) })
  }

  function statusJson() {
    return JSON.stringify({
      authMode: authMode, busy: busy, targets: targets.length, updatedMs: updatedMs,
      pausedUntilMs: state.pausedUntilMs, nextRefreshAtMs: nextRefreshAtMs, budget: budget,
      lastRefreshCost: lastRefreshCost, authRejected: authRejected, badge: Model.badge(state, targets, state.lastSeenMs, Date.now())
    })
  }

  Component.onCompleted: {
    mkdir.running = true
  }

  Process {
    id: mkdir
    command: ["mkdir", "-p", root.stateDir]
    onExited: stateFile.reload()
  }

  FileView {
    id: stateFile
    path: root.stateDir + "/state.json"
    atomicWrites: true
    printErrors: false
    onLoaded: {
      root.state = Model.parseState(text(), Date.now())
      root.stateLoaded = true
    }
    onLoadFailed: function(error) { root.stateLoaded = true }
  }

  Process {
    id: ghAuth
    onExited: function(code) {
      if (code === 0) root.authDecided("gh")
      else tokenStat.running = true
    }
  }

  Process {
    id: tokenStat
    command: ["stat", "-c", "%a", root.tokenPath]
    stdout: StdioCollector { id: tokenStatOut; waitForEnd: true }
    onExited: function(code) {
      root._token = ""
      if (code === 0 && tokenStatOut.text.trim() === "600") {
        tokenFile.path = root.tokenPath
        var t = String(tokenFile.text() || "").trim()
        if (/^[A-Za-z0-9_]{20,255}$/.test(t)) root._token = t
      }
      root.authDecided(root._token !== "" ? "token" : "none")
    }
  }

  FileView {
    id: tokenFile
    blockLoading: true
    printErrors: false
  }

  Process {
    id: request
    stdout: StdioCollector {
      id: requestOut
      waitForEnd: true
      onStreamFinished: { root._streamed = true; root.requestDone() }
    }
    onStarted: {
      if (root.authMode === "token") {
        request.write('header = "Authorization: Bearer ' + root._token + '"\n')
        request.stdinEnabled = false
      }
    }
    onExited: { root._exited = true; root.requestDone() }
  }

  Timer {
    id: watchdog
    interval: 30000
    repeat: false
    onTriggered: root.requestStuck()
  }

  Timer {
    id: pumpTimer
    repeat: false
    onTriggered: root.pump()
  }

  Timer {
    interval: Math.max(1, Number(root.settings && root.settings.autoRefreshMinutes) || 0) * 60000
    running: Number(root.settings && root.settings.autoRefreshMinutes) > 0
    repeat: true
    onTriggered: root.refresh(false)
  }
}
