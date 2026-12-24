#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite'
import { closeSync, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { boardHtml } from '../hooks/band/board.ts'

const TEST_COMMAND = /\b(?:npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|bun\s+test|(?:npx\s+)?(?:jest|vitest)|pytest|python3?\s+-m\s+pytest|go\s+test|cargo\s+test|mvn\s+test|gradle\s+test|rspec|phpunit|dotnet\s+test|node(?:\s+--[\w-]+)*\s+--test|deno\s+test|make\s+test)\b/i

export function testSummary(text) {
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '')
  const count = (patterns) => {
    for (const pattern of patterns) {
      const match = clean.match(pattern)
      if (match) return Number(match[1])
    }
    return null
  }
  const failed = count([/\b(\d+)\s+(?:failed|failing)\b/i, /(?:ℹ |# )fail\s+(\d+)\b/i])
  const errors = count([/\b(\d+)\s+errors?\b/i])
  const passed = count([/\b(\d+)\s+(?:passed|passing)\b/i, /(?:ℹ |# )pass\s+(\d+)\b/i])
  if (failed > 0) return `${failed} failed`
  if (errors > 0) return `${errors} errors`
  if (passed > 0) return `${passed} passed`
  return ''
}

export function recentTests(file) {
  let fd
  try {
    fd = openSync(file, 'r')
  } catch (error) {
    if (error.code === 'ENOENT') return ''
    throw error
  }
  try {
    const size = fstatSync(fd).size
    // shortcut: only the last MiB of each log is read; use an incremental index for complete history.
    const start = Math.max(0, size - 1024 * 1024)
    const buffer = Buffer.alloc(size - start)
    const read = readSync(fd, buffer, 0, buffer.length, start)
    let lines = buffer.subarray(0, read).toString('utf8').split('\n')
    if (start) lines.shift()
    if (lines.at(-1)) lines.pop()
    let latestCall
    let latest = ''
    for (const line of lines) {
      if (!line.trim()) continue
      let event
      try { event = JSON.parse(line) } catch (error) {
        console.warn(`Skipping malformed event in ${file}: ${error.message}`)
        continue
      }
      const data = event.data || {}
      if (event.type === 'tool.execution_start' &&
          ['powershell', 'bash', 'shell'].includes(data.toolName) &&
          typeof data.arguments?.command === 'string' && TEST_COMMAND.test(data.arguments.command)) {
        latestCall = data.toolCallId
        latest = ''
      } else if (event.type === 'tool.execution_complete' && latestCall && latestCall === data.toolCallId) {
        latestCall = undefined
        const content = data.result?.content
        latest = typeof content === 'string' ? testSummary(content) : ''
        if (latest.endsWith('passed') && /completed with exit code (?!0\b)\d+/.test(content)) latest = ''
      }
    }
    return latest
  } finally {
    closeSync(fd)
  }
}

const CREDIT = 100_000_000_000 // nano AIU per $1: one AI credit is $0.01
const pad = n => String(n).padStart(2, '0')
// Days and times are local, the same way the board builds its own day keys.
export const localDay = ms => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` }
const localStart = ms => { const d = new Date(ms); return `${localDay(ms)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` }
// A sum that turns unknown (null) once one record is missing or negative.
const known = (sum, value) => sum === null || !Number.isSafeInteger(value) || value < 0 ? null : sum + value
const dollars = nano => Number.isSafeInteger(nano) ? nano / CREDIT : null
const columns = (db, table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name))
const rowsOf = statement => typeof statement.iterate === 'function' ? statement.iterate() : statement.all()
const slashes = text => (text || '').replace(/^\\\\\?\\/, '').replace(/\\/g, '/').replace(/\/+$/, '')
const SCRATCH = /\/(?:session-state|node_modules|\.git|\.copilot)\//

// Sessions without a GitHub repository still belong somewhere: chats together, worktrees with their repository.
export function projectOf({ repository, cwd }, repos = new Map(), temp = slashes(tmpdir())) {
  if (repository) return repository
  const folder = slashes(cwd), lower = folder.toLowerCase()
  if (lower.includes('/.copilot/chats/')) return 'Chats'
  const worktree = /\/copilot-worktrees\/([^/]+)\//i.exec(folder + '/')?.[1]
  const name = worktree ?? folder.split('/').pop()
  if (repos.get(name.toLowerCase())) return repos.get(name.toLowerCase())
  if (worktree) return worktree
  if (lower.startsWith(temp.toLowerCase() + '/')) return 'Scratch folders'
  return name || 'Unassigned'
}

// Run-length form of a set of minute numbers: [start, length, start, length, ...].
export function runsOf(minutes) {
  const runs = []
  for (const minute of [...minutes].sort((a, b) => a - b)) {
    if (runs.length && minute === runs.at(-2) + runs.at(-1)) runs[runs.length - 1]++
    else runs.push(minute, 1)
  }
  return runs
}

const emptySlice = day => ({ day, ms: 0, tokens: 0, nano: 0, missing: 0, turns: 0, files: 0, first: Infinity, minutes: new Set(), models: new Map(), sources: new Map(), efforts: new Map() })
const emptyModel = () => ({ calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, reasoning: 0, ttft: 0, ttftCount: 0 })
const count = n => Number.isSafeInteger(n) && n >= 0
function bump(map, name, e) {
  let item = map.get(name)
  if (!item) map.set(name, item = { calls: 0, tokens: 0, ms: 0, cost: 0 })
  item.calls++; item.tokens += e.input_tokens + e.output_tokens; item.ms += e.duration_ms; item.cost = known(item.cost, e.total_nano_aiu)
}
const shares = map => [...map].map(([name, item]) => ({ name, calls: item.calls, tokens: item.tokens, ms: item.ms, cost: dollars(item.cost) }))

// Usage is split by the local day each model request finished, so a thread that works for days shows on each of them.
export function readHistory(file, logs = path.join(homedir(), '.copilot', 'session-state')) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const sessions = db.prepare('SELECT id, created_at, repository, cwd, summary FROM sessions').all()
    const repos = new Map()
    for (const { repository } of sessions) {
      if (!repository) continue
      const name = repository.split('/').pop().toLowerCase()
      // A name two repositories share is ambiguous, so it matches neither.
      repos.set(name, repos.has(name) && repos.get(name) !== repository ? '' : repository)
    }
    const active = new Map(sessions.map(session => [session.id, { ...session, started: Date.parse(session.created_at), days: new Map(), seen: new Set(), untimed: false, firstEnd: Infinity }]))
    const have = columns(db, 'assistant_usage_events')
    const optional = ['created_at', 'initiator', 'reasoning_effort', 'reasoning_tokens', 'time_to_first_token_ms']
      .map(name => have.has(name) ? name : `NULL AS ${name}`).join(', ')
    const [hasSource, hasEffort] = [have.has('initiator'), have.has('reasoning_effort')]
    const used = new Set()
    for (const e of rowsOf(db.prepare(`
      SELECT session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, duration_ms, total_nano_aiu, ${optional}
      FROM assistant_usage_events ORDER BY rowid`))) {
      const session = active.get(e.session_id)
      if (!session) continue
      if (!session.created_at || !Number.isFinite(session.started) || !count(e.input_tokens) || !count(e.output_tokens) ||
          !Number.isFinite(e.duration_ms) || e.duration_ms < 0) {
        throw new Error(`Invalid local usage record for session ${e.session_id}`)
      }
      used.add(session.id)
      const end = Date.parse(e.created_at), timed = Number.isFinite(end)
      const day = localDay(timed ? end : session.started)
      let slice = session.days.get(day)
      if (!slice) session.days.set(day, slice = emptySlice(day))
      slice.ms += e.duration_ms; slice.tokens += e.input_tokens + e.output_tokens
      if (count(e.total_nano_aiu)) slice.nano += e.total_nano_aiu; else slice.missing++
      if (timed) {
        slice.first = Math.min(slice.first, end); session.firstEnd = Math.min(session.firstEnd, end)
        for (let minute = Math.floor((end - e.duration_ms) / 60000); minute <= Math.floor(end / 60000); minute++) slice.minutes.add(minute)
      } else session.untimed = true
      const name = e.model || 'Unknown model'
      let model = slice.models.get(name)
      if (!model) slice.models.set(name, model = emptyModel())
      model.calls++; model.input += e.input_tokens; model.output += e.output_tokens
      model.cacheRead = known(model.cacheRead, e.cache_read_tokens); model.cacheWrite = known(model.cacheWrite, e.cache_write_tokens)
      model.cost = known(model.cost, e.total_nano_aiu)
      if (e.reasoning_tokens > 0) model.reasoning += e.reasoning_tokens
      if (Number.isFinite(e.time_to_first_token_ms) && e.time_to_first_token_ms >= 0) { model.ttft += e.time_to_first_token_ms; model.ttftCount++ }
      if (hasSource) bump(slice.sources, e.initiator || '', e)
      if (hasEffort) bump(slice.efforts, e.reasoning_effort || '', e)
    }
    for (const session of active.values()) session.order = [...session.days.keys()].sort()
    // Turns and files carry only a timestamp: they land on the day of that date, or the next day the session worked.
    const place = (session, stamp) => {
      const day = Number.isFinite(stamp) ? localDay(stamp) : ''
      return session.days.get(session.order.find(key => key >= day) ?? session.order.at(-1))
    }
    const turnColumns = columns(db, 'turns')
    for (const turn of rowsOf(db.prepare(`SELECT session_id, ${turnColumns.has('timestamp') ? 'timestamp' : 'NULL AS timestamp'} FROM turns ORDER BY rowid`))) {
      if (used.has(turn.session_id)) place(active.get(turn.session_id), Date.parse(turn.timestamp)).turns++
    }
    const fileColumns = columns(db, 'session_files'), hasFiles = fileColumns.has('file_path')
    if (hasFiles) {
      const temp = slashes(tmpdir()).toLowerCase() + '/'
      for (const item of rowsOf(db.prepare(`SELECT session_id, file_path, ${fileColumns.has('first_seen_at') ? 'first_seen_at' : 'NULL AS first_seen_at'} FROM session_files ORDER BY rowid`))) {
        const normalized = slashes(item.file_path).toLowerCase()
        if (!used.has(item.session_id) || SCRATCH.test(normalized + '/') || normalized.startsWith(temp) || active.get(item.session_id).seen.has(normalized)) continue
        active.get(item.session_id).seen.add(normalized)
        place(active.get(item.session_id), Date.parse(item.first_seen_at)).files++
      }
    }
    const tasks = []
    for (const session of active.values()) {
      if (!used.has(session.id)) continue
      const raw = session.order.map(key => session.days.get(key))
      const sum = field => raw.reduce((n, slice) => n + slice[field], 0)
      const days = raw.map(slice => ({
        day: slice.day, ...(Number.isFinite(slice.first) && { h: new Date(slice.first).getHours() }),
        agentMinutes: slice.ms / 60000, tokens: slice.tokens, cost: slice.missing ? null : dollars(slice.nano), turns: slice.turns,
        ...(hasFiles && { files: slice.files }),
        usage: [...slice.models].map(([name, model]) => ({
          name, calls: model.calls, input: model.input, output: model.output, cacheRead: model.cacheRead, cacheWrite: model.cacheWrite,
          ...(have.has('reasoning_tokens') && { reasoning: model.reasoning }), cost: dollars(model.cost),
          ...(model.ttftCount && { ttft: model.ttft, ttftCount: model.ttftCount }),
        })),
        ...(have.has('initiator') && { src: shares(slice.sources) }),
        ...(have.has('reasoning_effort') && { effort: shares(slice.efforts) }),
        ...(!session.untimed && { runs: runsOf(slice.minutes) }),
      }))
      const validId = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(session.id)
      tasks.push({
        key: session.id, started: localStart(Math.min(session.started, session.firstEnd)), project: projectOf(session, repos),
        name: session.summary || 'Untitled session', cost: sum('missing') ? null : dollars(sum('nano')), turns: sum('turns'),
        agentMinutes: sum('ms') / 60000, tokens: sum('tokens'), reuse: null,
        tests: validId ? recentTests(path.join(logs, session.id, 'events.jsonl')) : '', level: 'import', model: '',
        ...(hasFiles && { files: sum('files') }), days,
      })
    }
    tasks.sort((a, b) => a.started.localeCompare(b.started))
    const metadata = Object.fromEntries(tasks.map(task => [task.key, {
      kind: 'chat', project: task.project, title: task.name,
    }]))
    return { tasks, metadata, omitted: sessions.length - tasks.length }
  } finally {
    db.close()
  }
}

export function readOutcomes(repo, ref = 'origin/data') {
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const files = git('ls-tree', '-r', '--name-only', ref).split('\n')
    .filter(name => /^repos\/\d+\/(?:repo\.json|days\/\d{4}-\d{2}-\d{2}\.json)$/.test(name))
  const specs = ['state.json', ...files]
  const output = execFileSync('git', ['-C', repo, 'cat-file', '--batch'], {
    input: specs.map(name => `${ref}:${name}\n`).join(''), maxBuffer: 64 * 1024 * 1024,
  })
  const records = new Map()
  let pos = 0
  for (const name of specs) {
    const end = output.indexOf(10, pos)
    if (end < 0) throw new Error('Incomplete ledger response')
    const header = output.subarray(pos, end).toString('utf8').match(/^[0-9a-f]+ blob (\d+)$/)
    if (!header) throw new Error(`Missing or invalid ledger file: ${name}`)
    const size = Number(header[1]), start = end + 1
    if (!Number.isSafeInteger(size) || start + size >= output.length || output[start + size] !== 10) throw new Error('Incomplete ledger blob')
    records.set(name, JSON.parse(output.subarray(start, start + size).toString('utf8')))
    pos = start + size + 1
  }
  const state = records.get('state.json')
  const projects = []
  for (const name of files.filter(file => file.endsWith('/repo.json'))) {
    const meta = records.get(name), prefix = name.replace('repo.json', 'days/')
    if (typeof meta.fullName !== 'string') continue
    const days = []
    for (const file of files.filter(item => item.startsWith(prefix))) {
      const row = records.get(file)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(row.day) || !Array.isArray(row.commits) ||
          !Array.isArray(row.prEvents) || !Array.isArray(row.releases)) throw new Error(`Invalid ledger day: ${file}`)
      days.push({ day: row.day, commits: row.commits.length, merged: row.prEvents.filter(event => event.action === 'merged').length, releases: row.releases.length })
    }
    projects.push({ project: meta.fullName, coverageFrom: meta.coverageFrom || state.coverageFrom || null, collectedThrough: state.collectedThrough?.[String(meta.id)] || null, days })
  }
  return { projects, collectedAt: state.lastCollectedAt || null }
}

// Opt-in (--fetch): the board otherwise only reads refs already on disk.
export function fetchRef(repo, ref) {
  const slash = ref.indexOf('/')
  if (slash < 1) throw new Error(`${ref} is not a remote-tracking ref such as origin/data`)
  execFileSync('git', ['-C', repo, 'fetch', '--quiet', ref.slice(0, slash), ref.slice(slash + 1)], {
    stdio: 'pipe', timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
}

export function copilotBoard(history, now = Date.now()) {
  const footer = `Local GitHub Copilot history: ${history.omitted} sessions without usage records omitted. ` +
    'Tokens are input plus output. Cache reads and writes are included in input and must not be added again; reasoning tokens are shown separately and are not added to totals. ' +
    'Model request counts include subagent calls. Usage is attributed to the local day each model request finished, using the time zone of the machine that generated this board. ' +
    'Agent time is summed model-request duration, so parallel requests add up. Active time counts each minute in which at least one request was running. ' +
    'Known credit value converts 1 AI credit to $0.01; it is not a bill and may include plan credits. Days with missing credit records are excluded, and a thread or total that leaves some out is marked +. ' +
    'Files touched counts distinct files the agent edited or created outside scratch folders, including generated ones. Test results are the latest ' +
    'recognizable test summary in the last MiB of each local session log, not a guarantee of current code status; missing results are unknown. ' +
    'Turns count locally recorded turns, which may be incomplete. This snapshot contains session titles and project names; refresh it to update.'
  return boardHtml(history.tasks, now, JSON.stringify(history.metadata), footer, 'Known credit value', 'measured in GitHub Copilot', history.outcomes)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const file = path.join(homedir(), '.copilot', 'session-store.db')
  const output = path.join(homedir(), '.config', 'agent-outcomes', 'copilot-board.html')
  try {
    const history = readHistory(file)
    const repo = process.env.AGENT_OUTCOMES_REPO ?? process.env.PONYTAIL_OUTCOMES_REPO
    const ref = process.env.AGENT_OUTCOMES_REF ?? process.env.PONYTAIL_OUTCOMES_REF
    const fetching = process.argv.includes('--fetch')
    if (fetching && !repo) console.warn('--fetch has no effect without AGENT_OUTCOMES_REPO.')
    if (repo) {
      if ((process.env.AGENT_OUTCOMES_REPO === undefined && process.env.PONYTAIL_OUTCOMES_REPO) ||
          (process.env.AGENT_OUTCOMES_REF === undefined && process.env.PONYTAIL_OUTCOMES_REF)) {
        console.warn('PONYTAIL_OUTCOMES_REPO and PONYTAIL_OUTCOMES_REF are deprecated; use AGENT_OUTCOMES_REPO and AGENT_OUTCOMES_REF.')
      }
      let fetched = false
      if (fetching) {
        try { fetchRef(repo, ref || 'origin/data'); fetched = true } catch (error) {
          console.warn(`Could not fetch ${ref || 'origin/data'}; using the snapshot already on disk: ${String(error.stderr || error.message).trim()}`)
        }
      }
      history.outcomes = readOutcomes(repo, ref || 'origin/data')
      if (fetched) history.outcomes.fetched = true
      const projects = new Set(history.tasks.map(task => task.project.toLowerCase()))
      history.outcomes.projects = history.outcomes.projects.filter(item => projects.has(item.project.toLowerCase()))
    }
    mkdirSync(path.dirname(output), { recursive: true })
    writeFileSync(output, copilotBoard(history), { mode: 0o600 })
    console.log(`Created ${output} (${history.tasks.length} sessions; ${history.omitted} without usage omitted).`)
  } catch (error) {
    console.error(`Could not create Copilot board: ${error.message}`)
    process.exitCode = 1
  }
}
