import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readHistory, readOutcomes, copilotBoard, recentTests, testSummary } from '../scripts/copilot-board.mjs'
import { fmtTokens, formatSummary, sessionStartHours } from '../hooks/band/board.ts'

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
    assert.deepEqual(history.tasks[0].usage, [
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
    assert.equal(partial.usage[0].cacheRead, null)
    assert.equal(partial.usage[0].cost, null)
    assert.equal(partial.usage[1].cost, 0.005)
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
