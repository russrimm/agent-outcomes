import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { readHistory, readOutcomes, copilotBoard, fetchRef, projectOf, recentTests, runsOf, testSummary } from '../scripts/copilot-board.mjs'
import { activeHours, activeMinutes, fmtTokens, formatSummary, inDays, mixRows, perDay, sessionStartHours } from '../hooks/band/board.ts'

test('formats large token counts in billions', () => {
  assert.equal(fmtTokens(1_200_000_000), '1.2B')
})

test('buckets starts in local time and ignores invalid timestamps', () => {
  const started = '2026-12-20T23:30:00Z'
  const date = new Date(started)
  const counts = sessionStartHours([{ started }, { started: 'invalid' }])
  assert.equal(counts[date.getDay()][date.getHours()], 1)
  assert.equal(counts.flat().reduce((a, b) => a + b, 0), 1)
})

test('exports summaries safely as Markdown and CSV', () => {
  const rows = [['Scope', '=cmd'], ['Tests', '3 passed, "ok"']]
  assert.equal(formatSummary(rows, 'csv'), '"Metric","Value"\n"Scope","\'=cmd"\n"Tests","3 passed, ""ok"""')
  assert.match(formatSummary(rows, 'md'), /- \*\*Tests:\*\* 3 passed, "ok"/)
})

test('imports only outcome counts from a local ledger snapshot', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'agent-outcomes-ledger-'))
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${path.join(dir, 'no-hooks')}`, ...args], { stdio: 'pipe' })
  try {
    git('init', '-q')
    mkdirSync(path.join(dir, 'repos', '42', 'days'), { recursive: true })
    writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ lastCollectedAt: '2026-12-03', collectedThrough: { 42: '2026-12-02' } }))
    writeFileSync(path.join(dir, 'repos', '42', 'repo.json'), JSON.stringify({ id: 42, fullName: 'owner/repo', coverageFrom: '2026-12-01' }))
    writeFileSync(path.join(dir, 'repos', '42', 'days', '2026-12-02.json'), JSON.stringify({ day: '2026-12-02', commits: [{ message: 'private' }], prEvents: [{ action: 'merged' }, { action: 'opened' }], releases: [] }))
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
    const data = readOutcomes(dir, 'HEAD')
    assert.deepEqual(data.projects[0], { project: 'owner/repo', coverageFrom: '2026-12-01', collectedThrough: '2026-12-02', days: [{ day: '2026-12-02', commits: 1, merged: 1, releases: 0 }] })
    assert.doesNotMatch(JSON.stringify(data), /private/)
    assert.match(copilotBoard({ tasks: [], metadata: {}, omitted: 0, outcomes: data }), /Repository outcomes/)
    assert.throws(() => readOutcomes(dir, 'missing-ref'))
    const home = path.join(dir, 'home')
    mkdirSync(path.join(home, '.copilot'), { recursive: true })
    const db = new DatabaseSync(path.join(home, '.copilot', 'session-store.db'))
    db.exec(`
      CREATE TABLE sessions (id TEXT, created_at TEXT, repository TEXT, cwd TEXT, summary TEXT);
      CREATE TABLE turns (session_id TEXT);
      CREATE TABLE assistant_usage_events (session_id TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, duration_ms INTEGER, total_nano_aiu INTEGER);
      INSERT INTO sessions VALUES ('12345678-1234-1234-1234-123456789abc', '2026-12-02T10:00:00Z', 'owner/repo', NULL, 'Example');
      INSERT INTO assistant_usage_events VALUES ('12345678-1234-1234-1234-123456789abc', 'model-a', 1, 1, 0, 0, 1, 1);
    `)
    db.close()
    const env = { ...process.env, HOME: home, USERPROFILE: home }
    for (const key of ['AGENT_OUTCOMES_REPO', 'AGENT_OUTCOMES_REF', 'PONYTAIL_OUTCOMES_REPO', 'PONYTAIL_OUTCOMES_REF']) delete env[key]
    const run = variables => spawnSync(process.execPath, [
      '--experimental-strip-types', fileURLToPath(new URL('../scripts/copilot-board.mjs', import.meta.url)),
    ], { env: { ...env, ...variables }, encoding: 'utf8' })
    const output = path.join(home, '.config', 'agent-outcomes', 'copilot-board.html')
    const modern = run({ AGENT_OUTCOMES_REPO: dir, AGENT_OUTCOMES_REF: 'HEAD', PONYTAIL_OUTCOMES_REPO: 'invalid', PONYTAIL_OUTCOMES_REF: 'invalid' })
    assert.equal(modern.status, 0, modern.stderr)
    assert.doesNotMatch(modern.stderr, /deprecated/)
    assert.match(readFileSync(output, 'utf8'), /"commits":1,"merged":1,"releases":0/)
    const legacy = run({ PONYTAIL_OUTCOMES_REPO: dir, PONYTAIL_OUTCOMES_REF: 'HEAD' })
    assert.equal(legacy.status, 0, legacy.stderr)
    assert.match(legacy.stderr, /deprecated/)
    assert.match(readFileSync(output, 'utf8'), /"commits":1,"merged":1,"releases":0/)
    const disabled = run({ AGENT_OUTCOMES_REPO: '', PONYTAIL_OUTCOMES_REPO: 'invalid' })
    assert.equal(disabled.status, 0, disabled.stderr)
    assert.doesNotMatch(disabled.stderr, /deprecated/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('builds a board from recorded usage and known test results', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'agent-outcomes-copilot-'))
  const file = path.join(dir, 'history.db')
  try {
    const db = new DatabaseSync(file)
    db.exec(`
      CREATE TABLE sessions (id TEXT, created_at TEXT, repository TEXT, cwd TEXT, summary TEXT);
      CREATE TABLE turns (session_id TEXT);
      CREATE TABLE assistant_usage_events (session_id TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, duration_ms INTEGER, total_nano_aiu INTEGER);
      INSERT INTO sessions VALUES ('12345678-1234-1234-1234-123456789abc', '2026-12-01T10:00:00Z', 'owner/repo', NULL, 'Fix <issue>');
      INSERT INTO sessions VALUES ('missing', '2026-12-01T10:00:00Z', NULL, NULL, NULL);
      INSERT INTO turns VALUES ('12345678-1234-1234-1234-123456789abc');
      INSERT INTO assistant_usage_events VALUES ('12345678-1234-1234-1234-123456789abc', 'model-a', 100, 25, 60, 10, 30000, 1000000000);
      INSERT INTO assistant_usage_events VALUES ('12345678-1234-1234-1234-123456789abc', 'model-b', 50, 5, 20, 0, 60000, 500000000);
    `)
    db.close()
    const logDir = path.join(dir, '12345678-1234-1234-1234-123456789abc')
    mkdirSync(logDir)
    writeFileSync(path.join(logDir, 'events.jsonl'), [
      { type: 'tool.execution_start', data: { toolCallId: '1', toolName: 'powershell', arguments: { command: 'node --test test.js' } } },
      { type: 'tool.execution_complete', data: { toolCallId: '1', result: { content: 'ℹ pass 4\nℹ fail 0' } } },
    ].map(JSON.stringify).join('\n') + '\n')
    const history = readHistory(file, dir)
    assert.equal(history.omitted, 1)
    assert.equal(history.tasks.length, 1)
    assert.equal(history.tasks[0].tokens, 180)
    assert.equal(history.tasks[0].agentMinutes, 1.5)
    assert.equal(history.tasks[0].turns, 1)
    assert.equal(history.tasks[0].cost, 0.015)
    assert.equal(history.tasks[0].tests, '4 passed')
    assert.equal(history.tasks[0].days.length, 1)
    assert.equal(history.tasks[0].days[0].runs, undefined)
    assert.deepEqual(history.tasks[0].days[0].usage, [
      { name: 'model-a', calls: 1, input: 100, output: 25, cacheRead: 60, cacheWrite: 10, cost: 0.01 },
      { name: 'model-b', calls: 1, input: 50, output: 5, cacheRead: 20, cacheWrite: 0, cost: 0.005 },
    ])
    const html = copilotBoard(history, Date.parse('2026-12-02T00:00:00Z'))
    assert.match(html, /1 sessions without usage records omitted/)
    assert.match(html, /Known credit value/)
    assert.match(html, /not a bill/)
    assert.match(html, /<title>Agent Outcomes<\/title>/)
    assert.doesNotMatch(html, /pt-logo/)
    assert.match(html, /Models and token usage/)
    assert.match(html, /Cache reads and writes are included in input/)
    assert.match(html, /measured in GitHub Copilot/)
    assert.doesNotMatch(html, /Measured by ponytail's band in Claude Code/)
    assert.doesNotMatch(html, /Fix <issue>/)
    const copilotDir = path.join(dir, '.copilot')
    mkdirSync(copilotDir)
    copyFileSync(file, path.join(copilotDir, 'session-store.db'))
    const { PONYTAIL_OUTCOMES_REPO, PONYTAIL_OUTCOMES_REF, AGENT_OUTCOMES_REPO, AGENT_OUTCOMES_REF, ...env } = process.env
    const stdout = execFileSync(process.execPath, [
      '--experimental-strip-types', fileURLToPath(new URL('../scripts/copilot-board.mjs', import.meta.url)),
    ], { env: { ...env, HOME: dir, USERPROFILE: dir }, encoding: 'utf8' })
    const output = path.join(dir, '.config', 'agent-outcomes', 'copilot-board.html')
    assert.ok(stdout.includes(`Created ${output} (`))
    assert.ok(existsSync(output))
    assert.equal(existsSync(path.join(dir, '.config', 'ponytail', 'copilot-board.html')), false)
    const invalid = new DatabaseSync(file)
    invalid.exec("INSERT INTO assistant_usage_events VALUES ('12345678-1234-1234-1234-123456789abc', 'model-a', 1, 5, NULL, 0, 60000, NULL)")
    invalid.close()
    const partial = readHistory(file, dir).tasks[0]
    assert.equal(partial.cost, null)
    assert.equal(partial.days[0].usage[0].cacheRead, null)
    assert.equal(partial.days[0].usage[0].cost, null)
    assert.equal(partial.days[0].usage[1].cost, 0.005)
    const broken = new DatabaseSync(file)
    broken.exec("INSERT INTO assistant_usage_events VALUES ('12345678-1234-1234-1234-123456789abc', 'model-a', NULL, 5, 0, 0, 60000, 0)")
    broken.close()
    assert.throws(() => readHistory(file, dir), /Invalid local usage record/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reports only recognizable completed test summaries', () => {
  assert.equal(testSummary('2 failed, 12 passed'), '2 failed')
  assert.equal(testSummary('ℹ pass 3\nℹ fail 0'), '3 passed')
  assert.equal(testSummary('could not start tests'), '')
  const dir = mkdtempSync(path.join(tmpdir(), 'ponytail-log-'))
  const file = path.join(dir, 'events.jsonl')
  try {
    const event = (type, data) => JSON.stringify({ type, data })
    writeFileSync(file, [
      event('tool.execution_start', { toolCallId: '1', toolName: 'powershell', arguments: { command: 'pytest' } }),
      event('tool.execution_complete', { toolCallId: '1', result: { content: '3 passed' } }),
      event('tool.execution_start', { toolCallId: '2', toolName: 'powershell', arguments: { command: 'pytest' } }),
      event('tool.execution_complete', { toolCallId: '2', result: { content: 'still running' } }),
    ].join('\n') + '\n')
    assert.equal(recentTests(file), '')
    writeFileSync(file, [
      event('tool.execution_start', { toolCallId: '1', toolName: 'powershell', arguments: { command: 'pytest' } }),
      event('tool.execution_start', { toolCallId: '2', toolName: 'powershell', arguments: { command: 'pytest' } }),
      event('tool.execution_complete', { toolCallId: '1', result: { content: '3 passed' } }),
    ].join('\n') + '\n')
    assert.equal(recentTests(file), '')
    writeFileSync(file, [
      event('tool.execution_start', { toolCallId: '3', toolName: 'powershell', arguments: { command: 'pytest' } }),
      event('tool.execution_complete', { toolCallId: '3', result: { content: '3 passed\n<shellId: 3 completed with exit code 1>' } }),
    ].join('\n') + '\n')
    assert.equal(recentTests(file), '')
    assert.equal(recentTests(path.join(dir, 'missing')), '')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('splits a session by the local day each request finished', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'agent-outcomes-days-'))
  const file = path.join(dir, 'history.db')
  const at = (day, hour, minute, second = 0) => new Date(2026, 11, day, hour, minute, second).toISOString()
  const minute = (day, hour, min) => Math.floor(new Date(2026, 11, day, hour, min).getTime() / 60000)
  const id = '12345678-1234-1234-1234-123456789abc'
  try {
    const db = new DatabaseSync(file)
    db.exec(`
      CREATE TABLE sessions (id TEXT, created_at TEXT, repository TEXT, cwd TEXT, summary TEXT);
      CREATE TABLE turns (session_id TEXT, timestamp TEXT);
      CREATE TABLE session_files (session_id TEXT, file_path TEXT, first_seen_at TEXT);
      CREATE TABLE assistant_usage_events (session_id TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, duration_ms INTEGER, total_nano_aiu INTEGER, created_at TEXT, initiator TEXT, reasoning_effort TEXT, reasoning_tokens INTEGER, time_to_first_token_ms INTEGER);
      INSERT INTO sessions VALUES ('${id}', '${at(1, 10, 0)}', 'owner/repo', NULL, 'Long running');
      INSERT INTO sessions VALUES ('no-usage', '${at(1, 10, 0)}', NULL, NULL, NULL);
      INSERT INTO assistant_usage_events VALUES ('${id}', 'model-a', 100, 20, 10, 0, 30000, 1000000000, '${at(1, 10, 5, 30)}', 'user', 'high', 40, 1000);
      INSERT INTO assistant_usage_events VALUES ('${id}', 'model-a', 100, 20, 10, 0, 30000, 1000000000, '${at(1, 10, 5, 50)}', 'sub-agent', 'high', 10, 3000);
      INSERT INTO assistant_usage_events VALUES ('${id}', 'model-a', 100, 20, 10, 0, 60000, 1000000000, '${at(1, 10, 7, 10)}', 'agent', 'max', NULL, NULL);
      INSERT INTO assistant_usage_events VALUES ('${id}', 'model-a', 100, 20, 10, 0, 60000, NULL, '${at(3, 9, 0)}', 'agent', NULL, 5, 2000);
      INSERT INTO turns VALUES ('${id}', '${at(1, 10, 0)}');
      INSERT INTO turns VALUES ('${id}', '${at(2, 12, 0)}');
      INSERT INTO turns VALUES ('${id}', '${at(4, 8, 0)}');
    `)
    const insertFile = db.prepare('INSERT INTO session_files VALUES (?, ?, ?)')
    for (const [name, when] of [
      ['C:\\work\\repo\\a.ts', at(1, 10, 6)],
      ['c:\\work\\repo\\A.ts', at(1, 10, 6)],
      ['C:\\Users\\me\\.copilot\\session-state\\x\\plan.md', at(1, 10, 6)],
      ['C:\\work\\repo\\node_modules\\pkg\\index.js', at(1, 10, 6)],
      [path.join(tmpdir(), 'scratch.txt'), at(1, 10, 6)],
      ['\\\\?\\C:\\work\\repo\\b.ts', at(3, 8, 59)],
    ]) insertFile.run(id, name, when)
    db.close()
    const history = readHistory(file, dir)
    assert.equal(history.omitted, 1)
    const [task] = history.tasks
    assert.deepEqual([task.started, task.project, task.tokens, task.agentMinutes, task.cost, task.turns, task.files], ['2026-12-01T10:00:00', 'owner/repo', 480, 3, null, 3, 2])
    assert.deepEqual(task.days, [
      {
        day: '2026-12-01', h: 10, agentMinutes: 2, tokens: 360, cost: 0.03, turns: 1, files: 1,
        usage: [{ name: 'model-a', calls: 3, input: 300, output: 60, cacheRead: 30, cacheWrite: 0, reasoning: 50, cost: 0.03, ttft: 4000, ttftCount: 2 }],
        src: [{ name: 'user', calls: 1, tokens: 120, ms: 30000, cost: 0.01 }, { name: 'sub-agent', calls: 1, tokens: 120, ms: 30000, cost: 0.01 }, { name: 'agent', calls: 1, tokens: 120, ms: 60000, cost: 0.01 }],
        effort: [{ name: 'high', calls: 2, tokens: 240, ms: 60000, cost: 0.02 }, { name: 'max', calls: 1, tokens: 120, ms: 60000, cost: 0.01 }],
        // Overlapping and back-to-back requests make one run of three minutes.
        runs: [minute(1, 10, 5), 3],
      },
      {
        // The turn from Dec 2 and the one after the last request land on the next day the session worked.
        day: '2026-12-03', h: 9, agentMinutes: 1, tokens: 120, cost: null, turns: 2, files: 1,
        usage: [{ name: 'model-a', calls: 1, input: 100, output: 20, cacheRead: 10, cacheWrite: 0, reasoning: 5, cost: null, ttft: 2000, ttftCount: 1 }],
        src: [{ name: 'agent', calls: 1, tokens: 120, ms: 60000, cost: null }],
        effort: [{ name: '', calls: 1, tokens: 120, ms: 60000, cost: null }],
        runs: [minute(3, 8, 59), 2],
      },
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('groups sessions without a repository by where they ran', () => {
  const repos = new Map([['atlas', 'owner/Atlas'], ['shared', '']])
  const project = cwd => projectOf({ repository: null, cwd }, repos, '/tmp')
  assert.equal(projectOf({ repository: 'owner/x', cwd: '/anywhere' }, repos, '/tmp'), 'owner/x')
  assert.equal(project('\\\\?\\C:\\Users\\me\\.copilot\\chats\\2026-12-22\\idea-1'), 'Chats')
  assert.equal(project('D:\\repos\\copilot-worktrees\\Atlas\\feature-x'), 'owner/Atlas')
  assert.equal(project('D:\\repos\\copilot-worktrees\\Unknown\\feature-x'), 'Unknown')
  assert.equal(project('\\\\wsl.localhost\\Ubuntu\\home\\me\\repos\\Atlas'), 'owner/Atlas')
  assert.equal(project('/tmp/probe'), 'Scratch folders')
  assert.equal(project('D:\\repos\\Shared'), 'Shared')
  assert.equal(project('D:\\work\\AgentMap\\'), 'AgentMap')
  assert.equal(project(null), 'Unassigned')
  assert.deepEqual(runsOf(new Set([5, 3, 4, 9, 10, 20])), [3, 3, 9, 2, 20, 1])
})

test('counts a thread on each day it worked and overlapping minutes once', () => {
  const thread = {
    started: '2026-12-01T10:00:00', project: 'p', agentMinutes: 5, tokens: 30, cost: 1, turns: 2,
    days: [
      { day: '2026-12-01', agentMinutes: 2, tokens: 10, cost: 0.5, turns: 1, files: 1, runs: [100, 3] },
      { day: '2026-12-03', agentMinutes: 3, tokens: 20, cost: null, turns: 1, runs: [101, 5] },
    ],
  }
  const claude = { started: '2026-12-03 09:00', agentMinutes: 7, tokens: 5, cost: 2, turns: 1 }
  const [row] = inDays([thread], ['2026-12-03'])
  assert.deepEqual([row.agentMinutes, row.tokens, row.cost, row.turns, row.base, row.days.length], [3, 20, null, 1, thread, 1])
  // A day with no credit record is left out and flagged; the priced days of the same thread still count.
  assert.deepEqual([row.partial, inDays([thread], ['2026-12-01'])[0].partial], [true, false])
  const [both] = inDays([thread], ['2026-12-01', '2026-12-03'])
  assert.deepEqual([both.cost, both.partial, both.agentMinutes], [0.5, true, 5])
  assert.equal(inDays([thread], ['2026-12-02']).length, 0)
  assert.deepEqual(inDays([claude], ['2026-12-03']), [claude])
  assert.deepEqual(perDay([thread, claude], ['2026-12-01', '2026-12-02', '2026-12-03'], day => day.agentMinutes), [2, 0, 10])
  assert.equal(activeMinutes([thread]), 6)
  assert.equal(activeMinutes([thread, claude]), null)
  assert.deepEqual(mixRows([{ name: 'a', calls: 2, ms: 10, cost: 3 }, { name: 'a', calls: 1, ms: 5, cost: null }, { name: 'b', calls: 1, ms: 1, cost: 1 }])
    .map(({ name, calls, ms, known, partial, basis, share }) => ({ name, calls, ms, known, partial, basis, share })), [
    { name: 'a', calls: 3, ms: 15, known: true, partial: true, basis: 'credit value', share: 0.75 },
    { name: 'b', calls: 1, ms: 1, known: true, partial: false, basis: 'credit value', share: 0.25 },
  ])
  assert.equal(mixRows([{ name: 'a', calls: 3, ms: 1, cost: null }])[0].basis, 'requests')
  const when = new Date(2026, 11, 3, 8, 59)
  const worked = { started: '2026-12-03T08:59:00', days: [{ day: '2026-12-03', runs: [Math.floor(when.getTime() / 60000), 2] }] }
  const hours = activeHours([worked])
  assert.deepEqual([hours[when.getDay()][8], hours[when.getDay()][9], hours.flat().reduce((a, b) => a + b, 0)], [1, 1, 2])
  assert.equal(activeHours([{ ...worked, days: [{ day: '2026-12-03' }] }]), null)
})

test('the page script is valid JavaScript', () => {
  const html = copilotBoard({ tasks: [], metadata: {}, omitted: 0 })
  assert.doesNotThrow(() => new vm.Script(/<script>([\s\S]*)<\/script>/.exec(html)[1]))
})

test('a session ID whose last group is all digits still keeps its chat identity', () => {
  const id = 'b4a40905-e34f-4474-90b6-050946348135'
  const task = { key: id, started: '2026-12-01T10:00:00', project: 'owner/repo', name: 'Digits', cost: 1, turns: 1, agentMinutes: 1, tokens: 1, reuse: null, tests: '', level: 'import', model: '', days: [] }
  const html = copilotBoard({ tasks: [task], metadata: { [id]: { kind: 'chat', project: 'owner/repo', title: 'Digits' } }, omitted: 0 })
  const [thread] = JSON.parse(/<script type="application\/json" id="board-data">([\s\S]*?)<\/script>/.exec(html)[1]).tasks
  assert.deepEqual([thread.id, thread.kind], [id, 'chat'])
})

test('fetches the ledger ref only when asked', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'agent-outcomes-fetch-'))
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${path.join(dir, 'no-hooks')}`, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
  try {
    const origin = path.join(dir, 'origin'), clone = path.join(dir, 'clone')
    mkdirSync(origin)
    git(origin, 'init', '-q')
    git(origin, 'checkout', '-q', '-b', 'data')
    writeFileSync(path.join(origin, 'state.json'), '1')
    git(origin, 'add', '.')
    git(origin, 'commit', '-qm', 'one')
    execFileSync('git', ['clone', '-q', origin, clone], { stdio: 'pipe' })
    const first = git(clone, 'rev-parse', 'origin/data')
    writeFileSync(path.join(origin, 'state.json'), '2')
    git(origin, 'commit', '-qam', 'two')
    assert.equal(git(clone, 'rev-parse', 'origin/data'), first)
    fetchRef(clone, 'origin/data')
    assert.equal(git(clone, 'rev-parse', 'origin/data'), git(origin, 'rev-parse', 'data'))
    assert.throws(() => fetchRef(clone, 'data'), /not a remote-tracking ref/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
