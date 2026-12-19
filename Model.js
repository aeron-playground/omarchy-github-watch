// Pure logic for the GitHub watch plugin: no QML, no I/O, so it also runs in node and other apps.

var MAX_TARGETS = 20
var USER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/
var REPO_RE = /^[A-Za-z0-9._-]{1,100}$/
var COLUMNS = ["opened", "merged", "issues"]

function validUser(name) {
  return USER_RE.test(String(name || ""))
}

function validRepo(name) {
  var s = String(name || "")
  return REPO_RE.test(s) && s !== "." && s !== ".."
}

// "owner/repo" -> {owner, repo} or an error code.
function parseRepoPart(text) {
  var parts = text.split("/")
  if (parts.length !== 2) return { error: "format" }
  if (!validUser(parts[0])) return { error: "user" }
  if (!validRepo(parts[1])) return { error: "repo" }
  return { owner: parts[0], repo: parts[1] }
}

function parseTarget(text) {
  var s = String(text || "").replace(/\s+/g, " ").trim()
  if (s === "") return { ok: false, error: "empty" }

  if (s.charAt(0) === "@") {
    var m = /^@(\S+)(?: in (\S+))?$/.exec(s)
    if (!m) return { ok: false, error: "format" }
    if (!validUser(m[1])) return { ok: false, error: "user" }
    if (m[2] === undefined) {
      return { ok: true, target: { kind: "user", owner: "", repo: "", user: m[1], key: "@" + m[1].toLowerCase() } }
    }
    var inRepo = parseRepoPart(m[2])
    if (inRepo.error) return { ok: false, error: inRepo.error }
    return { ok: true, target: {
      kind: "user-in-repo", owner: inRepo.owner, repo: inRepo.repo, user: m[1],
      key: ("@" + m[1] + " in " + inRepo.owner + "/" + inRepo.repo).toLowerCase()
    } }
  }

  if (s.indexOf(" ") !== -1) return { ok: false, error: s.indexOf("/") !== -1 ? "repo" : "format" }
  var repo = parseRepoPart(s)
  if (repo.error) return { ok: false, error: repo.error }
  return { ok: true, target: {
    kind: "repo", owner: repo.owner, repo: repo.repo, user: "",
    key: (repo.owner + "/" + repo.repo).toLowerCase()
  } }
}

// The text form stored in settings, with the user's casing kept.
function targetText(target) {
  if (target.kind === "user") return "@" + target.user
  if (target.kind === "user-in-repo") return "@" + target.user + " in " + target.owner + "/" + target.repo
  return target.owner + "/" + target.repo
}

function addTarget(list, text) {
  var parsed = parseTarget(text)
  if (!parsed.ok) return parsed
  var current = list || []
  for (var i = 0; i < current.length; i++) {
    var existing = parseTarget(current[i])
    if (existing.ok && existing.target.key === parsed.target.key) return { ok: false, error: "duplicate" }
  }
  if (current.length >= MAX_TARGETS) return { ok: false, error: "limit" }
  return { ok: true, list: current.concat([targetText(parsed.target)]) }
}

// Reuses addTarget's checks, then moves the entry back to where it was.
function restoreTarget(list, text, index) {
  var added = addTarget(list, text)
  if (!added.ok) return (list || []).slice()
  var out = added.list.slice(0, -1)
  out.splice(Math.max(0, Math.min(index, out.length)), 0, added.list[added.list.length - 1])
  return out
}

function removeTarget(list, key) {
  var out = []
  var current = list || []
  for (var i = 0; i < current.length; i++) {
    var parsed = parseTarget(current[i])
    if (!parsed.ok || parsed.target.key !== key) out.push(current[i])
  }
  return out
}

function checkPath(target) {
  if (target.kind === "user") return "/users/" + target.user + "/events/public?per_page=1"
  return "/repos/" + target.owner + "/" + target.repo + "/events?per_page=1"
}

function searchQuery(target, column, sinceIso) {
  var terms = []
  if (target.kind !== "user") terms.push("repo:" + target.owner + "/" + target.repo)
  if (target.kind !== "repo") terms.push("author:" + target.user)
  terms.push("is:public")
  if (column === "issues") terms.push("is:issue", "created:>=" + sinceIso)
  else if (column === "merged") terms.push("is:pr", "is:merged", "merged:>=" + sinceIso)
  else terms.push("is:pr", "created:>=" + sinceIso)
  return terms.join(" ")
}

function searchPath(target, column, sinceIso) {
  var sort = column === "merged" ? "updated" : "created"
  return "/search/issues?q=" + encodeURIComponent(searchQuery(target, column, sinceIso)) +
    "&sort=" + sort + "&order=desc&per_page=100"
}

function targetUrl(target) {
  if (target.kind === "user") return "https://github.com/" + target.user
  var base = "https://github.com/" + target.owner + "/" + target.repo
  if (target.kind === "user-in-repo") return base + "/pulls?q=" + encodeURIComponent("author:" + target.user.toLowerCase())
  return base
}

function searchHtmlUrl(target, column, sinceIso) {
  return "https://github.com/search?q=" + encodeURIComponent(searchQuery(target, column, sinceIso)) + "&type=issues"
}

var MAX_TITLE = 200
var MAX_LOGIN = 39
var ETAG_RE = /^(W\/)?"[^"\r\n]{1,200}"$/
var API_REPO_RE = /^https:\/\/api\.github\.com\/repos\/([^\/]+)\/([^\/]+)$/

// Cuts control chars and newlines so one item always stays one line.
function sanitizeText(value, maxLen) {
  if (value === null || value === undefined) return ""
  var s = String(value).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim()
  if (s.length > maxLen) s = s.slice(0, maxLen - 1) + "\u2026"
  return s
}

function validEtag(s) {
  return ETAG_RE.test(String(s || ""))
}

// Runs a command through `head`, so at most one byte over the cap ever reaches the desktop shell.
// The words are passed as arguments, so the script itself never changes.
function cappedCommand(command, maxBytes, seconds) {
  return ["timeout", String(seconds), "sh", "-c", 'n=$1; shift; "$@" | head -c "$n"', "sh", String(maxBytes + 1)].concat(command)
}

// Parses `gh api -i` or `curl -i` output; gh mixes LF and CRLF line ends.
function parseHttpResponse(raw, maxBytes) {
  var text = String(raw || "")
  if (text.trim() === "") return { ok: false, error: "no-response" }
  if (text.length > maxBytes) return { ok: false, error: "too-large" }

  while (true) {
    var status = /^HTTP\/[0-9.]+ (\d{3})/.exec(text)
    if (!status) return { ok: false, error: "bad-format" }
    var split = /\r?\n\r?\n/.exec(text)
    var head = split ? text.slice(0, split.index) : text
    var rest = split ? text.slice(split.index + split[0].length) : ""
    var code = parseInt(status[1], 10)
    // Skip 1xx and redirect blocks; curl -L prints every hop.
    if ((code < 200 || (code >= 300 && code < 400)) && /^HTTP\//.test(rest)) { text = rest; continue }

    var headers = {}
    var lines = head.split(/\r?\n/)
    for (var i = 1; i < lines.length; i++) {
      var colon = lines[i].indexOf(":")
      if (colon > 0) headers[lines[i].slice(0, colon).trim().toLowerCase()] = lines[i].slice(colon + 1).trim()
    }
    var body = null
    if (rest.trim() !== "") {
      try { body = JSON.parse(rest) } catch (e) { body = null }
    }
    return { ok: true, status: code, headers: headers, body: body, bodyText: rest }
  }
}

function pollIntervalMs(headers, prevMs) {
  var raw = headers ? headers["x-poll-interval"] : undefined
  if (raw !== undefined && /^\d+$/.test(String(raw)) && parseInt(raw, 10) > 0) return parseInt(raw, 10) * 1000
  return prevMs > 0 ? prevMs : 60000
}

function isRateLimited(status, headers, bodyText) {
  var h = headers || {}
  if (status === 429) return true
  if (status !== 403) return false
  return h["retry-after"] !== undefined || h["x-ratelimit-remaining"] === "0" || /rate limit/i.test(String(bodyText || ""))
}

function nextPause(status, headers, bodyText, prevBackoffMs, nowMs) {
  if (!isRateLimited(status, headers, bodyText)) return null
  var h = headers || {}
  var retry = parseInt(h["retry-after"], 10)
  if (!isNaN(retry) && retry >= 0) return { pausedUntilMs: nowMs + retry * 1000, backoffMs: prevBackoffMs || 0 }
  var reset = parseInt(h["x-ratelimit-reset"], 10)
  if (h["x-ratelimit-remaining"] === "0" && !isNaN(reset)) {
    var until = reset * 1000 > nowMs ? reset * 1000 : nowMs + 60000
    return { pausedUntilMs: until, backoffMs: prevBackoffMs || 0 }
  }
  var backoff = prevBackoffMs > 0 ? Math.min(prevBackoffMs * 2, 1800000) : 60000
  return { pausedUntilMs: nowMs + backoff, backoffMs: backoff }
}

function rateBucket(b) {
  if (!b || typeof b !== "object") return null
  var limit = Number(b.limit), remaining = Number(b.remaining), used = Number(b.used), reset = Number(b.reset)
  if ([limit, remaining, used, reset].some(isNaN)) return null
  return { limit: limit, remaining: remaining, used: used, resetMs: reset * 1000 }
}

function parseRateLimit(body) {
  var res = body && body.resources
  var core = rateBucket(res && res.core)
  var search = rateBucket(res && res.search)
  if (!core || !search) return null
  return { core: core, search: search }
}

function parseTime(s) {
  var ms = Date.parse(String(s || ""))
  return isNaN(ms) ? null : ms
}

// Search items -> small bounded records; links are rebuilt, never copied from the response.
function normalizeItems(body, max) {
  var out = []
  var items = body && body.items
  if (!items || typeof items.length !== "number") return out
  for (var i = 0; i < items.length && out.length < max; i++) {
    var it = items[i] || {}
    var repo = API_REPO_RE.exec(String(it.repository_url || ""))
    if (!repo || !validUser(repo[1]) || !validRepo(repo[2])) continue
    var number = Number(it.number)
    var created = parseTime(it.created_at)
    var updated = parseTime(it.updated_at)
    if (!(number > 0) || Math.floor(number) !== number || created === null || updated === null) continue
    var isPr = !!it.pull_request
    var merged = isPr ? parseTime(it.pull_request.merged_at) : null
    var fullName = repo[1] + "/" + repo[2]
    out.push({
      url: "https://github.com/" + fullName + (isPr ? "/pull/" : "/issues/") + number,
      repo: fullName,
      number: number,
      isPr: isPr,
      title: sanitizeText(it.title, MAX_TITLE),
      author: sanitizeText(it.user && it.user.login, MAX_LOGIN) || "ghost",
      createdMs: created,
      updatedMs: updated,
      mergedMs: merged
    })
  }
  return out
}

var STATE_VERSION = 1
var STALE_MS = 3600000
var WINDOW_MS = 7 * 24 * 3600000
var MAX_ITEMS = 100

function emptyState() {
  return { version: STATE_VERSION, lastSeenMs: 0, updatedMs: 0, pausedUntilMs: 0, backoffMs: 0, targets: {} }
}

function newTargetState() {
  return { etag: "", pollMs: 60000, nextAllowedMs: 0, notFound: 0, status: "ok", error: "", movedTo: "",
    columns: { opened: null, merged: null, issues: null } }
}

function clone(x) {
  return JSON.parse(JSON.stringify(x))
}

function num(x, fallback) {
  var n = Number(x)
  return typeof x === "number" && isFinite(n) ? n : fallback
}

function validItem(it) {
  if (!it || typeof it !== "object" || itemUrl(it) === "") return false
  if (typeof it.title !== "string" || typeof it.author !== "string" || typeof it.repo !== "string") return false
  if (!(it.number > 0) || !isFinite(it.createdMs) || !isFinite(it.updatedMs)) return false
  return it.mergedMs === null || isFinite(it.mergedMs)
}

function loadColumn(c) {
  if (!c || typeof c !== "object" || !(Array.isArray(c.items))) return null
  return { total: num(c.total, 0), items: c.items.filter(validItem).slice(0, MAX_ITEMS),
    searchedMs: num(c.searchedMs, 0), incomplete: c.incomplete === true }
}

function loadTargetState(t) {
  var out = newTargetState()
  if (!t || typeof t !== "object") return out
  out.etag = validEtag(t.etag) ? t.etag : ""
  out.pollMs = num(t.pollMs, 60000) > 0 ? num(t.pollMs, 60000) : 60000
  out.nextAllowedMs = num(t.nextAllowedMs, 0)
  out.notFound = num(t.notFound, 0)
  out.status = ["ok", "error", "notFound", "stopped", "moved"].indexOf(t.status) !== -1 ? t.status : "ok"
  out.movedTo = movedName(t.movedTo)
  out.error = sanitizeText(t.error, 80)
  var cols = t.columns || {}
  for (var i = 0; i < COLUMNS.length; i++) out.columns[COLUMNS[i]] = loadColumn(cols[COLUMNS[i]])
  return out
}

// Loads the state file; anything broken becomes empty, but a running pause is always kept.
function parseState(text, nowMs) {
  var data = null
  try { data = JSON.parse(String(text || "")) } catch (e) { data = null }
  var state = emptyState()
  if (!data || typeof data !== "object") return state
  var until = num(data.pausedUntilMs, 0)
  if (until > nowMs) {
    state.pausedUntilMs = until
    state.backoffMs = num(data.backoffMs, 0)
  }
  if (data.version !== STATE_VERSION) return state
  state.lastSeenMs = num(data.lastSeenMs, 0)
  state.updatedMs = num(data.updatedMs, 0)
  var targets = data.targets
  if (!targets || typeof targets !== "object" || Array.isArray(targets)) return state
  var count = 0
  for (var key in targets) {
    if (count >= MAX_TARGETS) break
    var parsed = parseTarget(key)
    if (!parsed.ok || parsed.target.key !== key) continue
    state.targets[key] = loadTargetState(targets[key])
    count++
  }
  return state
}

function serializeState(state) {
  return JSON.stringify(state)
}

function pruneState(state, keys) {
  var out = clone(state)
  out.targets = {}
  for (var i = 0; i < keys.length; i++) if (state.targets[keys[i]]) out.targets[keys[i]] = clone(state.targets[keys[i]])
  return out
}

// GitHub search wants seconds, not milliseconds, in the date.
// GitHub search dates take whole seconds.
function isoSeconds(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z")
}

function sinceIso(nowMs) {
  return isoSeconds(nowMs - WINDOW_MS)
}

function windowSince(windowKey, nowMs) {
  return isoSeconds(nowMs - (windowKey === "24h" ? 86400000 : WINDOW_MS))
}

function staleColumns(ts, nowMs) {
  var out = []
  for (var i = 0; i < COLUMNS.length; i++) {
    var c = ts.columns[COLUMNS[i]]
    if (!c || nowMs - c.searchedMs > STALE_MS) out.push(COLUMNS[i])
  }
  return out
}

function searchJobs(target, columns, nowMs) {
  var since = sinceIso(nowMs)
  var jobs = []
  for (var i = 0; i < columns.length; i++) {
    jobs.push({ type: "search", key: target.key, column: columns[i], path: searchPath(target, columns[i], since) })
  }
  return jobs
}

function planRefresh(state, targets, force, nowMs) {
  var out = clone(state)
  var jobs = []
  for (var i = 0; i < targets.length; i++) {
    var t = targets[i]
    if (!out.targets[t.key]) out.targets[t.key] = newTargetState()
    var ts = out.targets[t.key]
    if (ts.status === "stopped" || ts.status === "moved") continue
    if (force) { jobs = jobs.concat(searchJobs(t, COLUMNS, nowMs)); continue }
    if (ts.nextAllowedMs > nowMs) { jobs = jobs.concat(searchJobs(t, staleColumns(ts, nowMs), nowMs)); continue }
    jobs.push({ type: "check", key: t.key, path: checkPath(t), etag: ts.etag })
  }
  return { state: out, jobs: jobs }
}

function applyCheck(state, target, resp, nowMs) {
  if (!state.targets[target.key]) return { state: state, jobs: [] }
  var out = clone(state)
  var ts = out.targets[target.key]
  if (!resp || !resp.ok) {
    ts.status = "error"
    ts.error = resp && resp.error ? resp.error : "no-response"
    return { state: out, jobs: [] }
  }
  if (resp.status === 404) {
    ts.notFound += 1
    ts.status = ts.notFound >= 3 ? "stopped" : "notFound"
    return { state: out, jobs: [] }
  }
  if (resp.status !== 200 && resp.status !== 304) {
    ts.status = "error"
    ts.error = String(resp.status)
    return { state: out, jobs: [] }
  }
  ts.notFound = 0
  ts.status = "ok"
  ts.error = ""
  ts.pollMs = pollIntervalMs(resp.headers, ts.pollMs)
  ts.nextAllowedMs = nowMs + ts.pollMs
  if (resp.status === 200) {
    var etag = resp.headers ? resp.headers["etag"] : ""
    ts.etag = validEtag(etag) ? etag : ""
    // The events feed follows renames but search does not, so a moved repo would only fail.
    var moved = target.kind === "user" ? "" : feedRepoName(resp.body)
    if (moved !== "" && moved.toLowerCase() !== (target.owner + "/" + target.repo).toLowerCase()) {
      ts.status = "moved"
      ts.movedTo = moved
      return { state: out, jobs: [] }
    }
    return { state: out, jobs: searchJobs(target, COLUMNS, nowMs) }
  }
  var columns = staleColumns(ts, nowMs)
  // A person's own feed misses merges done by others, so merged is always re-checked.
  if (target.kind === "user" && columns.indexOf("merged") === -1) columns.push("merged")
  return { state: out, jobs: searchJobs(target, columns, nowMs) }
}

function movedName(name) {
  var s = String(name || "")
  return parseRepoPart(s).error ? "" : s
}

function feedRepoName(body) {
  return Array.isArray(body) && body.length > 0 && body[0] && body[0].repo ? movedName(body[0].repo.name) : ""
}

function applySearch(state, target, column, resp, nowMs) {
  if (!state.targets[target.key]) return state
  var out = clone(state)
  var ts = out.targets[target.key]
  var body = resp && resp.ok ? resp.body : null
  if (!resp || !resp.ok || resp.status !== 200 || !body || typeof body.total_count !== "number") {
    ts.status = "error"
    ts.error = resp && resp.ok ? String(resp.status) : (resp && resp.error ? resp.error : "no-response")
    // Forget the etag so the next check returns 200 and searches again.
    ts.etag = ""
    return out
  }
  ts.columns[column] = { total: body.total_count, items: normalizeItems(body, MAX_ITEMS), searchedMs: nowMs,
    incomplete: body.incomplete_results === true }
  return out
}

function markUpdated(state, nowMs) {
  var out = clone(state)
  out.updatedMs = nowMs
  return out
}

// Searches that never ran leave old numbers, so their targets must search on the next refresh.
function dropSearches(state, jobs) {
  var out = clone(state)
  for (var i = 0; i < jobs.length; i++) {
    if (jobs[i].type === "search" && out.targets[jobs[i].key]) out.targets[jobs[i].key].etag = ""
  }
  return out
}

// Counts what GitHub charges: a 304 and our own rate_limit calls are free.
function requestCost(job, resp) {
  if (!resp || !resp.ok || job.type === "rate" || resp.status === 304) return 0
  return 1
}

// A good answer that used the last request: wait for the reset, not for a 403.
function exhaustedPause(resp, nowMs) {
  if (!resp || !resp.ok || resp.status < 200 || resp.status > 299) return null
  var h = resp.headers || {}
  var reset = parseInt(h["x-ratelimit-reset"], 10)
  if (h["x-ratelimit-remaining"] !== "0" || isNaN(reset)) return null
  return { pausedUntilMs: reset * 1000 > nowMs ? reset * 1000 : nowMs + 60000, backoffMs: 0 }
}

function liveJobs(jobs, keys) {
  return jobs.filter(function(j) { return j.type === "rate" || keys.indexOf(j.key) !== -1 })
}

function isAuthFailure(resp) {
  return !!(resp && resp.ok && resp.status === 401)
}

// Refills the local search count when GitHub's minute window has passed; else says how long to wait.
function searchBudgetGate(budget, nowMs) {
  if (!budget || !budget.search) return { budget: budget, pauseUntilMs: 0 }
  var b = clone(budget)
  if (nowMs >= b.search.resetMs) {
    b.search.remaining = b.search.limit
    b.search.resetMs = nowMs + 60000
  }
  return { budget: b, pauseUntilMs: b.search.remaining < 3 ? b.search.resetMs : 0 }
}

function markSeen(state, nowMs) {
  var out = clone(state)
  out.lastSeenMs = nowMs
  return out
}

function applyPause(state, pause) {
  var out = clone(state)
  out.pausedUntilMs = pause.pausedUntilMs
  out.backoffMs = pause.backoffMs
  return out
}

function clearPause(state) {
  var out = clone(state)
  out.pausedUntilMs = 0
  out.backoffMs = 0
  return out
}

function eventTime(item, column) {
  return column === "merged" ? item.mergedMs : item.createdMs
}

// Search sorts merged by update time, so that is what bounds what we fetched.
function sortTime(item, column) {
  return column === "merged" ? item.updatedMs : item.createdMs
}

// Items in [startMs, now] and whether the count is exact or only a floor.
function countRange(col, column, startMs, nowMs) {
  var matching = []
  var minSort = Infinity
  for (var i = 0; i < col.items.length; i++) {
    var it = col.items[i]
    var t = eventTime(it, column)
    if (t !== null && t >= startMs) matching.push(it)
    minSort = Math.min(minSort, sortTime(it, column))
  }
  var fetchedAll = col.total <= col.items.length
  // GitHub marks timed-out searches as incomplete, so their totals are only a floor.
  var incomplete = col.incomplete === true
  if (!fetchedAll && startMs <= nowMs - WINDOW_MS) return { count: col.total, lowerBound: incomplete, items: matching }
  return { count: matching.length, lowerBound: incomplete || (!fetchedAll && !(minSort < startMs)), items: matching }
}

function authorCounts(items) {
  var counts = {}
  for (var i = 0; i < items.length; i++) counts[items[i].author] = (counts[items[i].author] || 0) + 1
  var out = []
  for (var login in counts) out.push({ login: login, count: counts[login] })
  out.sort(function(a, b) { return b.count - a.count || (a.login < b.login ? -1 : a.login > b.login ? 1 : 0) })
  return out
}

function seenStart(lastSeenMs, nowMs) {
  return Math.max(lastSeenMs || 0, nowMs - WINDOW_MS)
}

function summarize(targetState, window, lastSeenMs, nowMs) {
  var start = window === "24h" ? nowMs - 24 * 3600000 : nowMs - WINDOW_MS
  var newStart = seenStart(lastSeenMs, nowMs)
  var out = { lastMs: 0, seenCapped: (lastSeenMs || 0) < nowMs - WINDOW_MS }
  for (var i = 0; i < COLUMNS.length; i++) {
    var c = COLUMNS[i]
    var col = targetState && targetState.columns ? targetState.columns[c] : null
    if (!col) {
      out[c] = { count: 0, lowerBound: false, newCount: 0, newLowerBound: false, authors: [], items: [], missing: true }
      continue
    }
    var shown = countRange(col, c, start, nowMs)
    var fresh = countRange(col, c, newStart, nowMs)
    var items = shown.items.slice().sort(function(a, b) { return eventTime(b, c) - eventTime(a, c) })
    for (var j = 0; j < col.items.length; j++) {
      var t = eventTime(col.items[j], c)
      if (t !== null && t > out.lastMs) out.lastMs = t
    }
    out[c] = { count: shown.count, lowerBound: shown.lowerBound, newCount: fresh.count, newLowerBound: fresh.lowerBound,
      authors: authorCounts(shown.items), items: items, missing: false }
  }
  return out
}

// New items since Mark seen, each URL once, across every watched target and column.
function badge(state, targets, lastSeenMs, nowMs) {
  var start = seenStart(lastSeenMs, nowMs)
  var seen = {}
  var count = 0
  var lowerBound = false
  for (var i = 0; i < targets.length; i++) {
    var ts = state.targets ? state.targets[targets[i].key] : null
    if (!ts) continue
    for (var j = 0; j < COLUMNS.length; j++) {
      var col = ts.columns[COLUMNS[j]]
      if (!col) continue
      var r = countRange(col, COLUMNS[j], start, nowMs)
      if (r.lowerBound || r.count > r.items.length) lowerBound = true
      for (var k = 0; k < r.items.length; k++) {
        if (!seen[r.items[k].url]) { seen[r.items[k].url] = true; count++ }
      }
    }
  }
  return { count: count, lowerBound: lowerBound }
}

function ageParts(ms, nowMs) {
  var diff = Math.max(0, nowMs - ms)
  if (diff < 60000) return { n: 0, unit: "now" }
  if (diff < 3600000) return { n: Math.floor(diff / 60000), unit: "m" }
  if (diff < 48 * 3600000) return { n: Math.floor(diff / 3600000), unit: "h" }
  return { n: Math.floor(diff / (24 * 3600000)), unit: "d" }
}

// The only way an item link reaches the browser.
function itemUrl(item) {
  var url = item && typeof item.url === "string" ? item.url : ""
  return url.indexOf("https://github.com/") === 0 ? url : ""
}

// One newest-first list across the three columns for an expanded row.
function expandedItems(summary, max) {
  var lines = []
  var total = 0
  if (!summary) return { lines: lines, more: 0 }
  for (var i = 0; i < COLUMNS.length; i++) {
    var c = summary[COLUMNS[i]]
    if (!c || c.missing) continue
    total += c.count
    for (var j = 0; j < c.items.length; j++) {
      lines.push({ column: COLUMNS[i], item: c.items[j], timeMs: eventTime(c.items[j], COLUMNS[i]) })
    }
  }
  lines.sort(function(a, b) { return b.timeMs - a.timeMs })
  var shown = lines.slice(0, max)
  var moreByColumn = {}
  var moreLowerBound = false
  for (var k = 0; k < COLUMNS.length; k++) {
    var col = summary[COLUMNS[k]]
    if (!col || col.missing) continue
    var seen = shown.filter(function(l) { return l.column === COLUMNS[k] }).length
    if (col.count - seen <= 0) continue
    moreByColumn[COLUMNS[k]] = { count: col.count - seen, lowerBound: col.lowerBound }
    if (col.lowerBound) moreLowerBound = true
  }
  return { lines: shown, more: Math.max(0, total - shown.length), moreByColumn: moreByColumn, moreLowerBound: moreLowerBound }
}
