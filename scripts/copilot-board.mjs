#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite'
import { closeSync, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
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

export function readHistory(file, logs = path.join(homedir(), '.copilot', 'session-state')) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const rows = db.prepare(`
      WITH usage AS (
        SELECT session_id, SUM(input_tokens + output_tokens) AS tokens,
               SUM(duration_ms) AS duration, SUM(total_nano_aiu) AS nano_aiu,
               SUM(CASE WHEN total_nano_aiu IS NULL OR total_nano_aiu < 0 THEN 1 ELSE 0 END) AS missing_credits,
               SUM(CASE WHEN input_tokens IS NULL OR output_tokens IS NULL OR duration_ms IS NULL
                            OR input_tokens < 0 OR output_tokens < 0 OR duration_ms < 0 THEN 1 ELSE 0 END) AS invalid
        FROM assistant_usage_events GROUP BY session_id
      ), turn_counts AS (
        SELECT session_id, COUNT(*) AS count FROM turns GROUP BY session_id
      )
      SELECT s.id, s.created_at, s.repository, s.cwd, s.summary,
             u.tokens, u.duration, u.nano_aiu, u.missing_credits, u.invalid, COALESCE(t.count, 0) AS turns
      FROM sessions s JOIN usage u ON u.session_id = s.id
      LEFT JOIN turn_counts t ON t.session_id = s.id
      ORDER BY s.created_at
    `).all()
    const omitted = db.prepare(`
      SELECT COUNT(*) AS count FROM sessions s
      WHERE NOT EXISTS (SELECT 1 FROM assistant_usage_events u WHERE u.session_id = s.id)
    `).get().count
    const models = new Map()
    for (const row of db.prepare(`
      SELECT session_id, model, COUNT(*) AS calls, SUM(input_tokens) AS input,
             SUM(output_tokens) AS output,
             CASE WHEN COUNT(cache_read_tokens) = COUNT(*) AND MIN(cache_read_tokens) >= 0
                  THEN SUM(cache_read_tokens) END AS cache_read,
             CASE WHEN COUNT(cache_write_tokens) = COUNT(*) AND MIN(cache_write_tokens) >= 0
                  THEN SUM(cache_write_tokens) END AS cache_write,
             CASE WHEN COUNT(total_nano_aiu) = COUNT(*) AND MIN(total_nano_aiu) >= 0
                  THEN SUM(total_nano_aiu) END AS nano_aiu
      FROM assistant_usage_events GROUP BY session_id, model
    `).all()) {
      if (![row.calls, row.input, row.output].every(value => Number.isSafeInteger(value) && value >= 0)) {
        throw new Error(`Invalid model usage record for session ${row.session_id}`)
      }
      const entries = models.get(row.session_id) || []
      entries.push({
        name: row.model || 'Unknown model', calls: row.calls, input: row.input, output: row.output,
        cacheRead: Number.isSafeInteger(row.cache_read) ? row.cache_read : null,
        cacheWrite: Number.isSafeInteger(row.cache_write) ? row.cache_write : null,
        cost: Number.isSafeInteger(row.nano_aiu) ? row.nano_aiu / 100_000_000_000 : null,
      })
      models.set(row.session_id, entries)
    }
    const tasks = rows.map(row => {
      if (!row.id || !row.created_at || row.invalid || !Number.isSafeInteger(row.tokens) || row.tokens < 0 ||
          !Number.isFinite(row.duration) || row.duration < 0 || !Number.isSafeInteger(row.turns)) {
        throw new Error(`Invalid local usage record for session ${row.id}`)
      }
      const project = row.repository || (row.cwd ? path.win32.basename(row.cwd.replace(/[\\/]+$/, '')) : '') || 'Unassigned'
      const validId = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(row.id)
      return {
        key: row.id, started: row.created_at, project, name: row.summary || 'Untitled session',
        cost: row.missing_credits || !Number.isSafeInteger(row.nano_aiu) ? null : row.nano_aiu / 100_000_000_000,
        turns: row.turns, agentMinutes: row.duration / 60000,
        tokens: row.tokens, reuse: null, tests: validId ? recentTests(path.join(logs, row.id, 'events.jsonl')) : '', level: 'import', model: '',
        usage: models.get(row.id),
      }
    })
    const metadata = Object.fromEntries(tasks.map(task => [task.key, {
      kind: 'chat', project: task.project, title: task.name,
    }]))
    return { tasks, metadata, omitted }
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

export function copilotBoard(history, now = Date.now()) {
  const footer = `Local GitHub Copilot history: ${history.omitted} sessions without usage records omitted. ` +
    'Tokens are input plus output. Cache reads and writes are included in input and must not be added again. ' +
    'Model request counts include subagent calls. Agent time is summed model-request duration, ' +
    'including parallel requests, attributed to the session start date. Known credit value converts 1 AI credit to $0.01; ' +
    'it is not a bill and may include plan credits. Missing credit records are excluded. Test results are the latest ' +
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
    if (repo) {
      if ((process.env.AGENT_OUTCOMES_REPO === undefined && process.env.PONYTAIL_OUTCOMES_REPO) ||
          (process.env.AGENT_OUTCOMES_REF === undefined && process.env.PONYTAIL_OUTCOMES_REF)) {
        console.warn('PONYTAIL_OUTCOMES_REPO and PONYTAIL_OUTCOMES_REF are deprecated; use AGENT_OUTCOMES_REPO and AGENT_OUTCOMES_REF.')
      }
      history.outcomes = readOutcomes(repo, ref || 'origin/data')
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
