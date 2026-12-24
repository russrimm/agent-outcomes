// The task board: one self-contained HTML page built from the band's CSV ledgers.
// No server and no network: inline CSS, inline SVG and a few lines of script.

import { parseCsv, taskReader, snapshots, workerTotals } from './rows.mjs'
import { navigation } from './navigation.mjs'

export const duration = (minutes: number) =>
  minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`

// Agent time reads better with seconds while it is short.
export const elapsed = (ms: number) => {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
  return duration(Math.round(s / 60))
}

export const fmtTokens = (n: number) =>
  n < 1000 ? `${n}` : n < 1e6 ? `${+(n / 1e3).toFixed(1)}k` : n < 1e9 ? `${+(n / 1e6).toFixed(1)}M` : `${+(n / 1e9).toFixed(1)}B`

export type Usage = { name: string, calls: number, input: number, output: number, cacheRead: number | null, cacheWrite: number | null, reasoning?: number, cost: number | null, ttft?: number, ttftCount?: number }
type Share = { name: string, calls: number, tokens: number, ms: number, cost: number | null }
// One local day of a thread's activity. runs holds [start, length] pairs of minute numbers with a request running.
export type Day = { day: string, h?: number, agentMinutes: number, tokens: number, cost: number | null, turns: number, files?: number, usage?: Usage[], src?: Share[], effort?: Share[], runs?: number[] }

export type Task = {
  key: string
  started: string
  project: string
  name: string
  cost: number | null
  turns: number
  agentMinutes: number
  tokens: number
  reuse: number | null
  tests: string
  level: string
  model: string
  files?: number
  days?: Day[]
}

type Outcomes = { projects: { project: string, coverageFrom: string | null, collectedThrough: string | null, days: { day: string, commits: number, merged: number, releases: number }[] }[], collectedAt: string | null, fetched?: boolean }

export { parseCsv }

export function tasksFrom(text: string): Task[] {
  const [head, ...rows] = parseCsv(text)
  return rows.map(taskReader(head)).filter(Boolean)
}

type Worker = { started?: string, turns?: number, tokens?: number, agentMinutes?: number, id: string, agentType?: string, description?: string, model?: string, parentAgentId?: string }
type Activity = { kind?: string, project?: string, title?: string, agents?: Worker[], batch?: string, parent?: string }
type Thread = Task & Activity & { id?: string, snapshots?: Task[] }

// Only a unique transcript can expand an old eight-character ID. Never join chats by title or time.
function threads(tasks: Task[], metadata: string): Thread[] {
  let index: Record<string, Activity & { savedKey?: string, savedTotals?: string }> = {}
  try { if (metadata) index = JSON.parse(metadata) || {} } catch { /* The CSVs still work without the index. */ }
  const result: Thread[] = []
  for (const { id, rows: [main, ...others] } of snapshots(tasks, new Set(Object.keys(index)))) {
    if (!id) {
      result.push(others.length ? { ...main, snapshots: others } : main)
      continue
    }
    const { kind, project, title, batch, parent, agents, savedKey, savedTotals } = index[id] ?? {}
    const thread: Thread = { ...main, id }
    if (kind === 'chat' || kind === 'child' || kind === 'automated') thread.kind = kind
    if (typeof project === 'string' && project) thread.project = project
    if (typeof title === 'string' && title) thread.name = title
    if (typeof parent === 'string' && parent) thread.parent = parent
    if (kind !== 'chat' && typeof batch === 'string' && /^\d{8}-\d{6}$/.test(batch)) {
      thread.batch = batch
    }
    if (Array.isArray(agents)) {
      const workers = agents.filter(a => a && typeof a.id === 'string' && (!a.model || typeof a.model === 'string'))
      if (workers.length) thread.agents = savedKey === main.key && savedTotals === workerTotals(main) ? workers
        : workers.map(({ id, agentType, description, model, parentAgentId }) => ({ id, agentType, description, model, parentAgentId }))
    }
    if (others.length) thread.snapshots = others
    result.push(thread)
  }
  return result
}

// Also embedded in the standalone board, so this function only uses its arguments.
export function costSummary(tasks: Pick<Task, 'cost'>[]) {
  let total = 0, count = 0
  for (const task of tasks) {
    if (task.cost === null) continue
    total += task.cost
    count++
  }
  return { total: count || !tasks.length ? total : null, average: count ? total / count : null }
}

export function sessionStartHours(tasks: Pick<Task, 'started'>[]) {
  const counts = Array.from({ length: 7 }, () => Array(24).fill(0))
  for (const task of tasks) {
    const date = new Date(task.started)
    if (!Number.isNaN(date.getTime())) counts[date.getDay()][date.getHours()]++
  }
  return counts
}

// The helpers below are also embedded in the standalone board, so they only use their arguments and each other.

// A row's days of activity. A row without day detail (the Claude Code ledger) counts on the day it started.
export function daysOf(task: any): any[] {
  return task.days || [{ day: task.started.slice(0, 10), h: +task.started.slice(11, 13), agentMinutes: task.agentMinutes, tokens: task.tokens, cost: task.cost, turns: task.turns }]
}

// The rows active on these days. A row with day detail comes back as a copy holding only those days and their sums,
// so a thread that worked for a week counts on each day it worked, not only on the day it started.
export function inDays(list: any[], keys: string[]): any[] {
  const wanted = new Set(keys), out: any[] = []
  for (const task of list) {
    if (!task.days) {
      if (wanted.has(task.started.slice(0, 10))) out.push(task)
      continue
    }
    const hit = task.days.filter((d: any) => wanted.has(d.day))
    if (!hit.length) continue
    const sum = (field: string) => hit.reduce((n: number, d: any) => n + (d[field] || 0), 0)
    const priced = hit.filter((d: any) => d.cost != null)
    out.push(Object.assign(Object.create(task), {
      base: task.base || task, days: hit, agentMinutes: sum('agentMinutes'), tokens: sum('tokens'), turns: sum('turns'), files: sum('files'),
      // A day with no credit record is left out of the value and flagged, so a long thread keeps the value of its priced days.
      cost: priced.length ? priced.reduce((n: number, d: any) => n + d.cost, 0) : null, partial: priced.length < hit.length,
    }))
  }
  return out
}

// What pick returns for each day's record, added up per day of keys, in order.
export function perDay(list: any[], keys: string[], pick: (record: any) => number): number[] {
  const at = new Map(keys.map((key, i) => [key, i])), out = keys.map(() => 0)
  for (const task of list) {
    for (const d of daysOf(task)) {
      const i = at.get(d.day)
      if (i !== undefined) out[i] += pick(d)
    }
  }
  return out
}

// Minutes in which a model request was running somewhere in these rows, each counted once however many ran at the
// same time. Null when a day has no timestamps, because the total would then be too low.
export function activeMinutes(rows: any[]): number | null {
  const spans: number[][] = []
  for (const row of rows) {
    for (const d of daysOf(row)) {
      if (!d.runs) return null
      for (let i = 0; i < d.runs.length; i += 2) spans.push([d.runs[i], d.runs[i] + d.runs[i + 1]])
    }
  }
  spans.sort((a, b) => a[0] - b[0])
  let sum = 0, end = -Infinity
  for (const [from, to] of spans) {
    if (to > end) {
      sum += to - Math.max(from, end)
      end = to
    }
  }
  return sum
}

// Minutes of running requests per weekday and local hour, each minute counted once; null when a day has no timestamps.
export function activeHours(rows: any[]): number[][] | null {
  const minutes = new Set<number>()
  for (const row of rows) {
    for (const d of daysOf(row)) {
      if (!d.runs) return null
      for (let i = 0; i < d.runs.length; i += 2) {
        for (let m = d.runs[i]; m < d.runs[i] + d.runs[i + 1]; m++) minutes.add(m)
      }
    }
  }
  const counts = Array.from({ length: 7 }, () => Array(24).fill(0))
  for (const m of minutes) {
    const date = new Date(m * 60000)
    counts[date.getDay()][date.getHours()]++
  }
  return counts
}

// A sum that is unknown (null) as soon as one record lacks the field.
export function sumOf(items: any[], field: string): number | null {
  return items.some(item => item[field] == null) ? null : items.reduce((n, item) => n + item[field], 0)
}

// Entries with the same name, in the order each name first appears.
export function groupByName(entries: any[]): Map<string, any[]> {
  const groups = new Map()
  for (const entry of entries) {
    const list = groups.get(entry.name)
    if (list) list.push(entry)
    else groups.set(entry.name, [entry])
  }
  return groups
}

// Totals per name, largest first, each with its share of the known credit value (of requests when none is known).
export function mixRows(entries: any[]) {
  const rows = Array.from(groupByName(entries), ([name, list]) => {
    const priced = list.filter(item => item.cost != null)
    return { name, calls: sumOf(list, 'calls') || 0, ms: sumOf(list, 'ms') || 0, cost: priced.reduce((n, item) => n + item.cost, 0), known: priced.length > 0, partial: priced.length < list.length }
  })
  const cost = rows.reduce((n, row) => n + row.cost, 0), calls = rows.reduce((n, row) => n + row.calls, 0)
  return rows.map(row => ({ ...row, basis: cost > 0 ? 'credit value' : 'requests', share: cost > 0 ? row.cost / cost : calls ? row.calls / calls : 0 }))
    .sort((a, b) => b.share - a.share)
}

export function formatSummary(rows: string[][], format: string) {
  if (format === 'csv') {
    const cell = (value: string) => {
      let text = String(value)
      if (/^\s*[=+@-]/.test(text)) text = "'" + text
      return '"' + text.replace(/"/g, '""') + '"'
    }
    return [['Metric', 'Value'], ...rows].map(row => row.map(cell).join(',')).join('\n')
  }
  const plain = (value: string) => String(value).replace(/[\r\n]+/g, ' ').replace(/[|]/g, '\\|')
  return '# Agent Outcomes local summary\n\n' + rows.map(row => '- **' + plain(row[0]) + ':** ' + plain(row[1])).join('\n') + '\n'
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const day = (ms: number) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// Project colours, in sidebar order; the share card carries a gradient for each.
const PALETTE = ['#5fe08a', '#7c8cff', '#2fd4c0', '#ff8a3d', '#ff6fb5', '#ffd166', '#4cc3ff', '#b26bff']

const LIGHT = 'color-scheme:light;--bg:#f5f5f3;--panel:#fff;--card:#fff;--line:#ebeae6;--line2:#dedcd6;--text:#1d1c1a;--muted:#77756f;--faint:#a9a7a0;--track:#f2f1ed;--segOn:#fff;--tip:#1d1c1a;--tipText:#fff;--ok:#2f7d3b;--okbg:#e8f5e9;--bad:#b4401b;--badbg:#fcebe4;--warn:#946200;--warnbg:#fbf2d7;--nonebg:#f2f1ed;--empty:#eeede9;--tint:.12;--glow:.45;--shadow:0 1px 2px rgba(25,25,15,.05)'
const MONO_CSS = '"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace'

// Dark is the default; light (chosen, or the system's when "system" is chosen) keeps the same layout.
const CSS = `:root{color-scheme:dark;--bg:#060606;--panel:#0c0c0c;--card:linear-gradient(180deg,#0f0f0f,#090909);--line:#1c1c1b;--line2:#262624;--text:#f3f2ee;--muted:#8d8b84;--faint:#5e5c55;--track:#141413;--segOn:#1f1f1d;--tip:#050505;--tipText:#f3f2ee;--ok:#5fe08a;--okbg:#122016;--bad:#ff6b5b;--badbg:#2a1210;--warn:#f1c96b;--warnbg:#2a2412;--nonebg:#161615;--empty:#151514;--tint:.2;--glow:1;--shadow:inset 0 1px 0 rgba(255,255,255,.035),0 20px 50px rgba(0,0,0,.35)}
:root[data-theme=light]{${LIGHT}}
@media (prefers-color-scheme:light){:root[data-theme=system]{${LIGHT}}}
*{box-sizing:border-box}html,body{margin:0}body{background:var(--bg);color:var(--text);font:14px/1.5 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
.num{font-family:${MONO_CSS};font-variant-numeric:tabular-nums;letter-spacing:-.03em}
.app{display:grid;grid-template-columns:302px minmax(0,1fr);min-height:100vh}
.side{border-right:1px solid var(--line);padding:24px 16px;display:flex;flex-direction:column;gap:2px;position:sticky;top:0;height:100vh}
.brand{display:flex;align-items:center;gap:10px;font:600 15px/1 ${MONO_CSS};padding:0 10px 24px}
.side-label{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--faint);padding:6px 10px}
#projects{min-height:0;overflow-y:auto}
.nav-line{display:flex;align-items:center;border-radius:10px;min-width:0}
.nav-line:hover,.nav-line.on{background:var(--track)}
.nav-item,.toggle{background:none;color:var(--muted);font:inherit;border:0;cursor:pointer}
.nav-item{flex:1;min-width:0;display:flex;align-items:center;gap:9px;padding:8px 10px 8px 3px;text-align:left}
.nav-item .name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nav-line.on .nav-item,.nav-item:hover,.toggle:hover{color:var(--text)}
.nav-item .n{font:12px ${MONO_CSS};color:var(--muted)}
.indent,.toggle{flex:0 0 24px;width:24px}
.toggle{font:20px/1 sans-serif;height:32px;padding:0}
.toggle[aria-expanded=true]{transform:rotate(90deg)}
.branch{margin:1px 0 5px 12px;border-left:1px solid var(--line2);padding-left:5px;font-size:13px}
.branch .nav-item .name{display:-webkit-box;white-space:normal;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow-wrap:anywhere}
.branch .nav-item{padding-top:6px;padding-bottom:6px}
.nav-line[data-kind=agent] .name::before,.nav-line[data-kind=child] .name::before{content:"↳ ";color:var(--ok)}
.nav-line[data-kind=agent] .name::before{content:"◇ ";color:#7c8cff}
#projects .side-label{margin-top:20px;border-top:1px solid var(--line);padding-top:18px}
#title{overflow-wrap:anywhere;outline-offset:3px}.top>div:first-child{min-width:0}

.dot{width:8px;height:8px;border-radius:50%;flex:none;background:var(--c);box-shadow:0 0 10px var(--c)}
.side-foot{margin-top:auto;display:flex;align-items:center;gap:10px;font-size:12px;color:var(--faint);padding:12px 2px 0 10px;border-top:1px solid var(--line)}.foot-text{flex:1;min-width:0}.foot-sep{width:1px;align-self:stretch;margin:4px 0;background:var(--line)}
.theme{display:grid;place-items:center;width:34px;height:34px;flex:none;border:0;border-radius:9px;background:transparent;color:var(--muted);cursor:pointer}.theme:hover{background:var(--track);color:var(--text)}.theme svg{display:none}.theme[data-choice=system] .i-system,.theme[data-choice=light] .i-light,.theme[data-choice=dark] .i-dark{display:block}
main{padding:26px 32px 56px;min-width:0;max-width:1400px;width:100%;margin:0 auto}
.top{display:flex;justify-content:space-between;align-items:flex-end;gap:16px;margin-bottom:22px;flex-wrap:wrap}
.crumb{color:var(--faint);font-size:13px}.crumb b{color:var(--muted);font-weight:500}
h1{margin:2px 0 0;font-size:26px;font-weight:650;letter-spacing:-.02em}.top p{margin:2px 0 0;color:var(--muted)}
.actions{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.seg{display:inline-flex;background:var(--track);border:1px solid var(--line);border-radius:12px;padding:3px;flex:none}
.seg button{border:0;background:transparent;color:var(--muted);font:inherit;font-size:13px;padding:6px 12px;border-radius:9px;cursor:pointer}
.seg button.on{background:var(--segOn);color:var(--text);box-shadow:inset 0 1px 0 rgba(255,255,255,.06),0 0 0 1px var(--line2)}
.btn{border:1px solid var(--line2);background:var(--track);color:var(--text);font:inherit;font-size:13px;padding:8px 14px;border-radius:11px;cursor:pointer}.btn:hover{border-color:var(--faint)}
.card{background:var(--card);border:1px solid var(--line);border-radius:22px;box-shadow:var(--shadow)}
.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;margin-bottom:14px}
.kpi{padding:18px 20px 0;position:relative;overflow:hidden}
.kpi::after{content:"";position:absolute;left:0;right:0;bottom:0;height:75%;background:radial-gradient(120% 100% at 50% 135%,var(--k),transparent 70%);opacity:var(--tint);pointer-events:none}
.kpi-label{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:13px}
.kpi-label::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--k);box-shadow:0 0 10px var(--k)}
.kpi-value{font-size:30px;margin-top:4px;white-space:nowrap}
.delta{font:12px ${MONO_CSS};margin-left:8px;vertical-align:6px}.up{color:var(--ok)}.down{color:var(--bad)}
.kpi-note{color:var(--faint);font-size:12px}
.spark{display:block;width:calc(100% + 40px);height:58px;margin:10px -20px 0;position:relative;z-index:1}
.glow-line{opacity:calc(var(--glow) * .8)}
.chart-card{padding:22px 24px 18px;margin-bottom:14px}
.chart-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap}
.label{color:var(--muted);font-size:13px}.big{font-size:40px;line-height:1.15;margin-top:2px}
.chart-wrap{position:relative;margin-top:6px}
#stream{display:block;width:100%;height:340px;overflow:visible}
.axis{fill:var(--faint);font:11px ${MONO_CSS}}.base{stroke:var(--line2)}.empty-chart{fill:var(--faint);font-size:13px}
.glow{opacity:calc(var(--glow) * .14)}.top-line{stroke:var(--text);stroke-opacity:.35;fill:none}
.hover-line{stroke:var(--text);stroke-opacity:.5}
.tip{position:absolute;pointer-events:none;background:var(--tip);color:var(--tipText);border:1px solid var(--line2);border-radius:12px;padding:7px 11px;font-size:12px;transform:translate(-50%,calc(-100% - 12px));white-space:nowrap;box-shadow:0 10px 30px rgba(0,0,0,.35)}
.tip-date{opacity:.65}.tip-value{font:600 13px ${MONO_CSS}}
.legend{max-height:124px;overflow:auto;display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}
.chip{display:inline-flex;align-items:center;gap:8px;padding:6px 10px;border-radius:10px;background:var(--track);border:1px solid var(--line);color:var(--text);font:inherit;font-size:13px;cursor:pointer}
.chip .x{color:var(--faint)}.chip[aria-pressed=false]{opacity:.45}
.grid2{display:grid;grid-template-columns:minmax(0,1.45fr) minmax(340px,1fr);gap:14px;align-items:start}
.usage{padding:20px 22px;margin-bottom:14px}.usage .sub{margin:2px 0 14px}
.usage-totals{display:flex;flex-wrap:wrap;gap:12px 26px;margin:12px 0 18px}
.usage-total{min-width:120px}.usage-total .num{font-size:20px}
.usage-model{display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap;padding:10px 0;border-top:1px solid var(--line)}
.usage-model .name{overflow-wrap:anywhere}.usage-model .sub{margin:0;text-align:right}
.mix{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px 36px}
.mix h4{margin:0 0 4px;font-size:12px;font-weight:400;color:var(--faint);letter-spacing:.08em;text-transform:uppercase}
.mix-row{padding:10px 0;border-top:1px solid var(--line)}.mix-row .sub{margin:0}
.mix-head{display:flex;justify-content:space-between;align-items:baseline;gap:12px}.mix-head .name{overflow-wrap:anywhere}
.mix-bar{height:4px;border-radius:2px;background:var(--track);margin:7px 0 5px;overflow:hidden}.mix-bar i{display:block;height:100%;border-radius:2px;background:linear-gradient(90deg,#2fd4c0,#5fe08a)}
.sort{background:none;border:0;color:inherit;font:inherit;padding:0;cursor:pointer}.sort:hover{color:var(--text)}
th[aria-sort=descending] .sort::after{content:" ↓"}th[aria-sort=ascending] .sort::after{content:" ↑"}
.sub.warn{color:var(--warn)}
.card-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap}
.list{padding:20px 0 6px;margin-bottom:14px;overflow:hidden}
.list-head{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:0 22px 14px}
h3{margin:0;font-size:15px;font-weight:600}h3 .n{color:var(--faint);font-weight:400;margin-left:4px}
.search{display:flex;align-items:center;gap:8px;background:var(--track);border:1px solid var(--line);border-radius:10px;padding:6px 10px;width:220px;color:var(--faint)}
.search input{border:0;outline:0;background:transparent;color:var(--text);font:inherit;font-size:13px;width:100%}
.table-wrap{overflow:auto;max-height:55vh}
thead th{position:sticky;top:0;background:var(--panel);z-index:1}
button.task{background:none;color:inherit;font:inherit;cursor:pointer;border:none;padding:0;text-align:left;display:block;width:100%}
button.task:hover{color:var(--ok)}
.detail td{white-space:normal;background:var(--panel);padding:10px 24px 12px 38px;overflow-wrap:anywhere}
.detail .sub,.name .sub{color:var(--muted)}
.detail summary{cursor:pointer;padding:6px 0}
.detail .stats{font:12px ${MONO_CSS};color:var(--muted);margin-left:10px}
.detail .run{display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;font-weight:400;color:var(--faint);font-size:12px;padding:0 10px 10px;white-space:nowrap}
th:first-child,td:first-child{padding-left:22px}th:last-child,td:last-child{padding-right:22px}
td{padding:11px 10px;border-top:1px solid var(--line);white-space:nowrap;vertical-align:middle}
th.r,td.r{text-align:right}
td.name{white-space:normal;min-width:140px;width:100%;max-width:0}.task{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.sub{font-size:12px;color:var(--faint)}
.bar{height:3px;border-radius:2px;margin-top:6px;background:linear-gradient(90deg,var(--c),transparent)}
.pill{display:inline-flex;align-items:center;gap:6px;font-size:12px;padding:3px 9px;border-radius:999px;background:var(--nonebg);color:var(--muted)}
.pill i{width:6px;height:6px;border-radius:50%;background:currentColor}
.pill.ok{background:var(--okbg);color:var(--ok)}.pill.bad{background:var(--badbg);color:var(--bad)}.pill.warn{background:var(--warnbg);color:var(--warn)}
td.empty{text-align:center;color:var(--faint);padding:32px}
.heat{padding:20px 22px}.heat .sub{margin:2px 0 14px}
#heat{display:block;width:100%;height:auto}.cell-empty{fill:var(--empty)}.glow-cell{opacity:calc(var(--glow) * .45)}.day{fill:var(--faint);font:12px ${MONO_CSS}}
.heroes{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-top:20px}.hero-label{display:flex;align-items:center;gap:7px;color:var(--muted);font-size:12px}.hero-label i{font-style:normal;font-size:11px}.hero-value{font-size:30px;margin-top:4px;white-space:nowrap}.hero-sub{font-size:12px;color:var(--faint);margin-top:2px}.hero-sub b{color:var(--ok);font-weight:500;margin-right:6px}
#facts{margin-top:16px}.fact{display:flex;justify-content:space-between;gap:12px;padding:11px 0;border-top:1px solid var(--line);color:var(--muted)}.fact .num{color:var(--text)}
.hours-wrap{overflow:auto}.hours{width:auto;min-width:680px}.hours th,.hours td{padding:4px;text-align:center;border:0;min-width:24px}.hours th:first-child,.hours td:first-child{padding:4px;text-align:left}.hours td{font:11px ${MONO_CSS};color:var(--text);border-radius:3px}
footer{color:var(--faint);font-size:12px;margin-top:22px}
dialog{border:1px solid var(--line);border-radius:18px;padding:0;background:var(--panel);color:var(--text);box-shadow:0 24px 70px rgba(0,0,0,.4);width:min(840px,92vw)}
dialog::backdrop{background:rgba(0,0,0,.55)}
.dlg-head{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:14px 18px;border-bottom:1px solid var(--line)}
.dlg-actions{display:flex;gap:8px}.dlg-body{padding:18px}.dlg-body svg{width:100%;height:auto;display:block;border-radius:12px}
@media (max-width:1260px){.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:1100px){.grid2,.mix{grid-template-columns:minmax(0,1fr)}}
@media (max-width:860px){.app{grid-template-columns:minmax(0,1fr)}.side{position:static;height:auto;flex-direction:row;flex-wrap:wrap;align-items:center;border-right:0;border-bottom:1px solid var(--line)}
.side-label,.foot-text,.foot-sep{display:none}.side-foot{margin:0 0 0 auto;padding:0;border:0}.brand{padding:2px 10px}#projects{order:3;max-height:34vh;overflow:auto;width:100%}#projects .side-label{display:block}
main{padding:16px}.search{width:160px}.big{font-size:32px}}
@media (max-width:700px){
.table-wrap table,.table-wrap tbody{display:block}thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
tbody tr:not([hidden]){border-top:1px solid var(--line);display:flex;flex-wrap:wrap;align-items:center;padding:12px 16px;gap:8px 14px}
tbody tr td,tbody tr td:first-child,tbody tr td:last-child{padding:0;border:0;font-size:12px}
td.name{flex:0 0 100%;max-width:100%}.task{font-size:14px;white-space:normal;overflow-wrap:anywhere}
td.num::before{display:block;content:attr(data-label);color:var(--muted);font:11px/1.6 Inter,sans-serif;text-align:left}
.detail td{min-width:0;width:100%}td.r{text-align:left}.detail .stats{margin-left:0;display:block}
}
@media (max-width:520px){.kpis{gap:8px}.kpi{padding:12px 12px 0}.kpi-value{font-size:20px;white-space:normal}.delta{font-size:10px;vertical-align:3px;margin-left:4px}.kpi-note{font-size:11px}.spark{height:30px}
.top .actions{width:100%;justify-content:space-between}.list-head{flex-wrap:wrap}.search{width:100%}.seg button{padding:6px 9px}}`

// The page draws itself from the JSON block: project picker, period, charts and table need no reload.
// Names only ever reach the page as text (textContent), never as HTML.
const APP = `(function () {
  var D = JSON.parse(document.getElementById('board-data').textContent)
  var names = [], now = D.now, DAY = 86400000, NS = 'http://www.w3.org/2000/svg'
  var state = { metric: 'time', q: '', period: 7, hours: 'starts', hidden: Object.create(null), sort: { key: 'started', dir: -1 } }
  var opened = new Set()
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  var PALETTE = ${JSON.stringify(PALETTE)}
  // Each KPI its own colour pair, apart from the project colours: the line runs from one to the other.
  var KPI = [['sessions', '#4cc3ff', '#7c8cff'], ['time', '#2fd4c0', '#5fe08a'], ['cost', '#ffd166', '#ff8a3d'], ['tokens', '#ff6fb5', '#b26bff']]
  function byId(id) { return document.getElementById(id) }
  function h(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e }
  function svg(tag, attrs, parent) { var e = document.createElementNS(NS, tag); for (var k in attrs) e.setAttribute(k, attrs[k]); if (parent) parent.append(e); return e }
  function two(n) { return (n < 10 ? '0' : '') + n }
  function dayKey(ms) { var d = new Date(ms); return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) }
  // claude-opus-5-5 reads as Opus 5.5; a trailing date in the id is dropped.
  function modelName(m) { var p = m.replace(/^claude-/, '').split('-'); return p[0] ? p[0][0].toUpperCase() + p[0].slice(1) + (p.length > 1 ? '\\u00a0' + p.slice(1).filter(function (x) { return x.length < 3 }).join('.') : '') : '' }
  function shortDate(key) { return MONTHS[+key.slice(5, 7) - 1] + ' ' + +key.slice(8, 10) }
  function dur(min) { return min < 60 ? min + 'm' : Math.floor(min / 60) + 'h ' + (min % 60) + 'm' }
  function time(ms) { var s = Math.round(ms / 1000); return s < 60 ? s + 's' : s < 3600 ? Math.floor(s / 60) + 'm ' + (s % 60) + 's' : dur(Math.round(s / 60)) }
  function tok(n) { return n === null ? 'Unknown' : n < 1000 ? String(Math.round(n)) : n < 1e6 ? +(n / 1e3).toFixed(1) + 'k' : n < 1e9 ? +(n / 1e6).toFixed(1) + 'M' : +(n / 1e9).toFixed(1) + 'B' }
  function money(n) { return n === null ? 'Unknown' : '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) }
  // A credit value, marked + when part of it had no credit record.
  function worth(n, partial) { return money(n) + (n !== null && partial ? '+' : '') }
  // The value of the entries that have one, marked + when others do not.
  function entriesWorth(list) {
    var priced = list.filter(function (e) { return e.cost != null })
    return priced.length ? worth(priced.reduce(function (n, e) { return n + e.cost }, 0), priced.length < list.length) : 'Unknown'
  }
  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's') }
  function add(a, b) { return a + b }
  var METRICS = {
    sessions: { label: 'Threads', pick: function () { return 1 }, fmt: String },
    time: { label: 'Agent time', pick: function (t) { return t.agentMinutes * 60000 }, fmt: time },
    cost: { label: D.costLabel || 'Known cost', pick: function (t) { return t.cost ?? 0 }, fmt: money },
    tokens: { label: 'Tokens', pick: function (t) { return t.tokens }, fmt: tok }
  }
  function total(list, pick) { return list.map(pick).reduce(add, 0) }
  var costSummary = ${costSummary.toString()}
  var sessionStartHours = ${sessionStartHours.toString()}
  var formatSummary = ${formatSummary.toString()}
  var daysOf = ${daysOf.toString()}
  var inDays = ${inDays.toString()}
  var perDay = ${perDay.toString()}
  var activeMinutes = ${activeMinutes.toString()}
  var activeHours = ${activeHours.toString()}
  var sumOf = ${sumOf.toString()}
  var groupByName = ${groupByName.toString()}
  var mixRows = ${mixRows.toString()}
  function metricTotal(list, metric) {
    if (metric === METRICS.sessions && isOverview()) return threadCount(list)
    if (state.node.kind === 'agent' && !state.node.rows.length) return null
    if (metric === METRICS.tokens && list.some(function (t) { return t.tokens === null })) return null
    return metric === METRICS.cost ? costSummary(list).total : total(list, metric.pick)
  }
  function colorOf(name) { return PALETTE[colors.indexOf(name) % PALETTE.length] }
  function first(list) { return list.reduce(function (m, t) { return !m || t.started < m ? t.started : m }, '') }
  // A worker in a different worktree may predate the selected session snapshot.
  function span() {
    if (state.period) return state.period
    var f = tree.earliest
    return f ? Math.max(7, Math.round((Date.parse(dayKey(now)) - Date.parse(f.slice(0, 10))) / DAY) + 1) : 30
  }
  function days(n) {
    var date = new Date(now), out = []
    date.setHours(12, 0, 0, 0)
    for (var i = 0; i < n; i++) { out.push(dayKey(date)); date.setDate(date.getDate() - 1) }
    return out.reverse()
  }
  function avg(values, r) { return values.map(function (_, i) { var a = values.slice(Math.max(0, i - r), i + r + 1); return a.reduce(add, 0) / a.length }) }
  // Monotone cubic through the points (as d3's curveMonotoneX): flat at peaks and valleys, never past a point.
  function smooth(p) {
    var n = p.length, m = [], d = 'M' + p[0][0].toFixed(1) + ',' + p[0][1].toFixed(1)
    function slope(i) { return (p[i + 1][1] - p[i][1]) / (p[i + 1][0] - p[i][0]) }
    if (n < 3) return n < 2 ? d : d + 'L' + p[1][0].toFixed(1) + ',' + p[1][1].toFixed(1)
    for (var i = 1; i < n - 1; i++) {
      var s0 = slope(i - 1), s1 = slope(i)
      m[i] = (Math.sign(s0) + Math.sign(s1)) * Math.min(Math.abs(s0), Math.abs(s1), Math.abs(s0 + s1) / 4) || 0
    }
    m[0] = (3 * slope(0) - m[1]) / 2; m[n - 1] = (3 * slope(n - 2) - m[n - 2]) / 2
    for (i = 0; i < n - 1; i++) {
      var dx = (p[i + 1][0] - p[i][0]) / 3
      d += 'C' + (p[i][0] + dx).toFixed(1) + ',' + (p[i][1] + m[i] * dx).toFixed(1) + ' ' + (p[i + 1][0] - dx).toFixed(1) + ',' + (p[i + 1][1] - m[i + 1] * dx).toFixed(1) + ' ' + p[i + 1][0].toFixed(1) + ',' + p[i + 1][1].toFixed(1)
    }
    return d
  }
  function gradient(parent, id, x2, y2, stops) {
    var g = svg('linearGradient', { id: id, gradientUnits: 'userSpaceOnUse', x1: 0, y1: 0, x2: x2, y2: y2 }, parent)
    stops.forEach(function (s) { svg('stop', { offset: s[0], 'stop-color': s[1], 'stop-opacity': s[2] }, g) })
  }
  function blur(parent, id, sd) { svg('feGaussianBlur', { stdDeviation: sd }, svg('filter', { id: id, x: '-20%', y: '-50%', width: '140%', height: '200%' }, parent)) }

  function threadCount(list) { return new Set(list.map(function (t) { return t.root || t.base || t })).size }
  function isOverview() { return state.node.kind === 'home' || state.node.kind === 'project' }
  function scope() { return state.node.rows }
  function select(item) {
    state.node = item
    state.hidden = Object.create(null); state.q = byId('q').value = ''
    if (item.children.length) opened.add(item)
    render()
    window.scrollTo(0, 0)
  }

  function sidebar() {
    var nav = byId('projects'), scroll = nav.scrollTop, focus = document.activeElement
    var keys = days(span()), active = new Set(inDays(D.tasks, keys).map(function (t) { return t.base || t }))
    nav.textContent = ''
    function visible(item) {
      if (item === tree.home || item === state.node || (item.kind === 'all' && item.rows.length)) return true
      if (item.owner ? active.has(item.owner) || inDays(item.rows, keys).length : item.rows.some(function (t) { return active.has(t) })) return true
      return item.children.some(visible)
    }
    function entry(parent, item) {
      if (!visible(item)) return
      var children = item.children.filter(visible), expanded = opened.has(item)
      var line = h('div', 'nav-line' + (state.node === item ? ' on' : ''))
      line.dataset.kind = item.kind
      var label = h('button', 'nav-item')
      label.type = 'button'; label.title = item.label
      if (state.node === item) label.setAttribute('aria-current', 'page')
      if (children.length) {
        var toggle = h('button', 'toggle', '›')
        toggle.type = 'button'
        toggle.setAttribute('aria-expanded', String(expanded))
        toggle.setAttribute('aria-label', (expanded ? 'Collapse ' : 'Expand ') + item.label)
        toggle.onclick = function () {
          if (expanded) opened.delete(item); else opened.add(item)
          sidebar()
        }
        line.append(toggle)
      } else line.append(h('span', 'indent'))
      if (item.kind === 'project') {
        var dot = h('span', 'dot'); dot.style.setProperty('--c', colorOf(item.label)); label.append(dot)
      }
      label.append(h('span', 'name', item.label))
      var amount = children.length
      if (item.kind === 'home' || item.kind === 'project') amount = threadCount(inDays(item.rows, keys))
      if (item.kind === 'all') amount = active.size
      if (amount) label.append(h('span', 'n', String(amount)))
      label.onclick = function () { select(item) }
      line.append(label); parent.append(line)
      if (toggle && focus === item.toggle) toggle.focus({ preventScroll: true })
      if (focus === item.labelButton) label.focus({ preventScroll: true })
      item.toggle = toggle; item.labelButton = label
      if (expanded && children.length) {
        var group = h('div', 'branch'); parent.append(group)
        children.forEach(function (child) { entry(group, child) })
      }
    }
    entry(nav, tree.home)
    tree.projects.forEach(function (project) { entry(nav, project) })
    if (tree.more.some(visible)) nav.append(h('div', 'side-label', 'More activity'))
    tree.more.forEach(function (item) { entry(nav, item) })
    nav.scrollTop = scroll
  }

  function header() {
    var list = inDays(scope(), days(span())), item = state.node
    var workers = list.reduce(function (a, t) { return a + (t.agents || []).length }, 0)
    var overview = isOverview(), single = ['chat', 'child', 'agent', 'session', 'run'].includes(item.kind)
    var subchats = overview && list.filter(function (t) { return t.node.kind === 'child' }).length
    var bench = item.kind === 'benchmarks' || item.kind === 'batch'
    var firstMetric = METRICS.sessions
    firstMetric.label = overview ? 'Threads' : single ? 'Turns' : bench ? 'Runs' : 'Sessions'
    firstMetric.pick = single ? function (t) { return t.turns } : function () { return 1 }
    byId('crumb').textContent = tree.more.includes(item) ? item.label
      : ({chat: 'Thread', child: 'Subchat', agent: 'Subagent', session: 'Session', run: 'Benchmark run', batch: 'Benchmark series'})[item.kind] || 'Projects'
    byId('title').textContent = item.label
    var note = [overview ? plural(threadCount(list), 'thread') : single ? (item.owner || item.rows[0]).project : plural(list.length, bench ? 'run' : 'session'),
      subchats && plural(subchats, 'subchat'),
      workers && plural(workers, 'subagent')].filter(Boolean).join(' · ')
    if (item.kind === 'agent') note += item.fromLog ? ' · From the subagent log · Thread totals unchanged'
      : item.rows.length ? ' · Included in thread totals' : ' · No separate usage recorded'
    byId('subtitle').textContent = note
    byId('list-title').textContent = overview ? 'Threads' : item.kind === 'benchmarks' ? 'Benchmark series' : 'Activity'
    byId('item').firstChild.textContent = overview ? 'Thread' : item.kind === 'benchmarks' ? 'Series' : 'Activity'
  }


  function sparkline(values, i, k) {
    var W = 300, H = 58, s = svg('svg', { viewBox: '0 0 300 58', preserveAspectRatio: 'none', 'class': 'spark', 'aria-hidden': 'true' })
    var vals = values.length > 14 ? avg(values, 2) : values, max = Math.max.apply(null, vals.concat([0]))
    if (max <= 0) return s
    var defs = svg('defs', {}, s)
    gradient(defs, 'kl' + i, W, 0, [[0, k[1], 1], [1, k[2], 1]])
    gradient(defs, 'kf' + i, 0, H, [[0, k[2], .38], [1, k[1], 0]])
    blur(defs, 'kg' + i, 5)
    var line = smooth(vals.map(function (v, j) { return [j * W / Math.max(1, vals.length - 1), H - 6 - v / max * (H - 16)] }))
    svg('path', { d: line + 'L' + W + ',' + H + 'L0,' + H + 'Z', fill: 'url(#kf' + i + ')' }, s)
    svg('path', { d: line, fill: 'none', stroke: 'url(#kl' + i + ')', 'stroke-width': 2, filter: 'url(#kg' + i + ')', 'class': 'glow-line', 'vector-effect': 'non-scaling-stroke' }, s)
    svg('path', { d: line, fill: 'none', stroke: 'url(#kl' + i + ')', 'stroke-width': 1.8, 'vector-effect': 'non-scaling-stroke' }, s)
    return s
  }

  // The wall-clock counterpart of agent time: requests that ran in parallel are counted once.
  function activeNote(rows) {
    var minutes = activeMinutes(rows), agent = total(rows, METRICS.time.pick)
    if (!minutes || !agent) return null
    var ratio = agent / (minutes * 60000), note = h('div', 'kpi-note', time(minutes * 60000) + ' active' + (ratio >= 1.1 ? ' · ' + ratio.toFixed(1) + '× parallel' : ''))
    note.title = 'Active time counts each minute in which at least one model request was running. Agent time adds up every request, so parallel requests and subagents add together.'
    return note
  }

  function kpis() {
    var list = scope(), n = span(), keys = days(n), wrap = byId('kpis'); wrap.textContent = ''
    var cur = inDays(list, keys), prev = state.period ? inDays(list, days(2 * n).slice(0, n)) : []
    KPI.forEach(function (k, i) {
      var M = METRICS[k[0]], v = metricTotal(cur, M), p = metricTotal(prev, M)
      var card = h('div', 'card kpi'), value = h('div', 'kpi-value num', v === null ? 'Unknown' : M.fmt(v)); card.style.setProperty('--k', k[2])
      if (v !== null && p > 0) { var pct = Math.round((v - p) / p * 100); value.append(h('span', 'delta ' + (pct >= 0 ? 'up' : 'down'), (pct >= 0 ? '↑' : '↓') + Math.abs(pct) + '%')) }
      var note = !state.period ? 'all time' : v !== null && p > 0 ? 'vs previous ' + n + ' days' : 'last ' + n + ' days'
      var series = M === METRICS.sessions && isOverview() ? keys.map(function (day) { return threadCount(inDays(list, [day])) }) : perDay(list, keys, M.pick)
      card.append(h('div', 'kpi-label', M.label), value, h('div', 'kpi-note', note))
      var active = M === METRICS.time && activeNote(cur)
      if (active) card.append(active)
      card.append(sparkline(series, i, k))
      wrap.append(card)
    })
  }

  function chart() {
    var list = scope(), n = span(), keys = days(n), M = METRICS[state.metric], box = byId('stream'), tip = byId('tip'); tip.hidden = true
    var W = Math.max(320, Math.round(box.getBoundingClientRect().width) || 900), H = 340, top = 66, base = 282
    box.setAttribute('viewBox', '0 0 ' + W + ' ' + H); box.textContent = ''; box.onmousemove = box.onmouseleave = null
    var defs = svg('defs', {}, box); blur(defs, 'sglow', 10)
    var shown = names
    var projects = shown.filter(function (p) { return !state.hidden[p] })
    var cur = inDays(list, keys).filter(function (t) { return !state.hidden[t.project] })
    byId('chart-sub').textContent = M.label + (state.period ? ', last ' + n + ' days' : ', all time')
    var selectedTotal = metricTotal(cur, M)
    byId('chart-total').textContent = selectedTotal === null ? 'Unknown' : M.fmt(selectedTotal)
    legend(shown)
    var x = function (i) { return n > 1 ? i * W / (n - 1) : W / 2 }
    svg('line', { x1: 0, x2: W, y1: base + 22, y2: base + 22, 'class': 'base' }, box)
    for (var w = 0, step = Math.max(1, Math.ceil(n / 6)); w < n; w += step) svg('text', { x: x(w), y: H - 6, 'class': 'axis', 'text-anchor': w ? 'middle' : 'start' }, box).textContent = shortDate(keys[w])
    var raw = projects.map(function (p) { return perDay(cur.filter(function (t) { return t.project === p }), keys, M.pick) })
    // Real day values: the curve passes through them, nothing is spread to neighbouring days.
    var layers = raw
    var totals = keys.map(function (_, i) { return layers.reduce(function (a, r) { return a + r[i] }, 0) })
    var max = Math.max.apply(null, totals.concat([0]))
    if (max <= 0) {
      var message = state.node.kind === 'agent' && !state.node.rows.length ? 'No separate usage recorded' : 'No activity in this period'
      if (cur.length) message = selectedTotal === null ? 'No known prices in this period' : M.label + ' totals ' + M.fmt(selectedTotal)
      if (cur.length && M === METRICS.tokens) message = selectedTotal === null ? 'Token count unavailable' : tok(selectedTotal) + ' tokens'
      svg('text', { x: W / 2, y: (top + base) / 2, 'text-anchor': 'middle', 'class': 'empty-chart' }, box).textContent = message
      return
    }
    var dayHasPrice = new Map()
    if (M === METRICS.cost) cur.forEach(function (t) {
      daysOf(t).forEach(function (d) { dayHasPrice.set(d.day, dayHasPrice.get(d.day) || d.cost !== null) })
    })
    var y = function (v) { return base - v / max * (base - top) }, acc = keys.map(function () { return 0 }), shapes = []
    layers.forEach(function (r, li) {
      var lower = acc, upper = acc.map(function (a, i) { return a + r[i] }), c = colorOf(projects[li]); acc = upper
      gradient(defs, 'sf' + li, 0, base, [[0, c, .95], [1, c, .55]])
      var up = smooth(upper.map(function (v, i) { return [x(i), y(v)] })), low = smooth(lower.map(function (v, i) { return [x(i), y(v)] }).reverse())
      shapes.push({ d: up + 'L' + low.slice(1) + 'Z', fill: 'url(#sf' + li + ')', top: up })
    })
    var last = shapes[shapes.length - 1]
    svg('path', { d: last.top + 'L' + W + ',' + base + 'L0,' + base + 'Z', fill: '#5fe08a', filter: 'url(#sglow)', 'class': 'glow' }, box)
    shapes.forEach(function (s) { svg('path', { d: s.d, fill: s.fill }, box) })
    svg('path', { d: last.top, 'class': 'top-line', 'stroke-width': 1.2 }, box)
    // One dot per thread and day on the axis, at the hour that day's first request finished.
    cur.forEach(function (t) {
      daysOf(t).forEach(function (d) {
        var k = keys.indexOf(d.day), hour = (d.h || 12) / 24
        if (k >= 0) svg('circle', { cx: Math.min(W - 4, Math.max(4, x(k) + (hour - .5) * W / n)), cy: base + 22, r: 3.2, fill: colorOf(t.project) }, box)
      })
    })
    var hover = svg('line', { y1: top - 12, y2: base, 'class': 'hover-line', visibility: 'hidden' }, box)
    box.onmousemove = function (e) {
      var r = box.getBoundingClientRect(), i = Math.max(0, Math.min(n - 1, Math.round((e.clientX - r.left) / r.width * (n - 1))))
      hover.setAttribute('x1', x(i)); hover.setAttribute('x2', x(i)); hover.setAttribute('visibility', 'visible')
      tip.textContent = ''; tip.append(h('div', 'tip-date', shortDate(keys[i])), h('div', 'tip-value', M.fmt(dayHasPrice.get(keys[i]) === false ? null : totals[i])))
      tip.style.left = x(i) / W * r.width + 'px'; tip.style.top = y(totals[i]) / H * r.height + 'px'; tip.hidden = false
    }
    box.onmouseleave = function () { hover.setAttribute('visibility', 'hidden'); tip.hidden = true }
  }

  function legend(shown) {
    var box = byId('legend'); box.textContent = ''
    if (shown.length < 2) return
    shown.forEach(function (p) {
      var b = h('button', 'chip'), d = h('span', 'dot'); b.type = 'button'; b.setAttribute('aria-pressed', String(!state.hidden[p])); d.style.setProperty('--c', colorOf(p))
      b.append(d, document.createTextNode(p), h('span', 'x', state.hidden[p] ? '+' : '×'))
      b.addEventListener('click', function () { state.hidden[p] = !state.hidden[p]; chart(); usage(); mix(); outcomes(); hours(); card() })
      box.append(b)
    })
  }

  function pill(text) {
    var kind = /failed|errors?/.test(text) ? 'bad' : /passed/.test(text) ? 'ok' : /stale/.test(text) ? 'warn' : ''
    var p = h('span', 'pill ' + kind); p.append(h('i'), document.createTextNode(text || 'not run')); return p
  }

  function stats(t) {
    return h('span', 'stats', time(t.agentMinutes * 60000) + ' · ' + money(t.cost) + ' · ' + tok(t.tokens) + ' tokens · ' + plural(t.turns, 'turn'))
  }
  function snapshots(box, t) {
    if (!t.snapshots) return
    box.append(h('div', 'sub', 'Only the snapshot with the most turns is counted.'))
    t.snapshots.forEach(function (s) { var line = h('div', 'run', s.project); line.append(stats(s)); box.append(line) })
  }
  function summary(item, keys) {
    var rows = inDays(item.rows, keys)
    if (!rows.length) return
    var main = rows[0], agents = rows.flatMap(function (t) { return t.agents || [] })
    var tests = rows.every(function (t) { return t.tests === main.tests }) ? main.tests : 'mixed'
    var model = rows.every(function (t) { return t.model === main.model }) ? main.model : ''
    return { name: item.label, node: item, project: main.project, started: first(rows), model: model,
      turns: total(rows, function (t) { return t.turns }), agentMinutes: total(rows, function (t) { return t.agentMinutes }),
      tokens: total(rows, METRICS.tokens.pick), cost: costSummary(rows).total, partial: rows.some(function (t) { return t.partial }), tests: tests, level: main.level,
      files: total(rows, function (t) { return t.files || 0 }),
      snapshots: main.snapshots, runs: item.kind === 'batch' && rows.length, agents: agents.length ? agents : undefined }
  }

  // Unknown values (an unpriced thread) sort last in both directions; ties fall back to the newest first.
  var SORT = {
    started: function (t) { return t.started },
    time: function (t) { return t.agentMinutes },
    cost: function (t) { return t.cost },
    tokens: function (t) { return t.tokens },
    turns: function (t) { return t.turns }
  }
  function sortHeads() {
    document.querySelectorAll('[data-sort]').forEach(function (b) {
      b.parentNode.setAttribute('aria-sort', b.getAttribute('data-sort') === state.sort.key ? (state.sort.dir < 0 ? 'descending' : 'ascending') : 'none')
    })
  }

  function table() {
    var body = byId('rows'), q = state.q.trim().toLowerCase(), keys = days(span())
    body.textContent = ''; body.closest('.table-wrap').scrollTop = 0
    var item = state.node, rows = inDays(scope(), keys), list
    var grouped = isOverview() || item.kind === 'all' || item.kind === 'benchmarks'
    if (grouped) {
      var groups = new Set(rows.map(function (t) { return t.group || (t.root || t).node }))
      list = Array.from(groups, function (n) { return summary(n, keys) })
    } else list = rows
    function matches(n) {
      var active = inDays(n.rows, keys)
      if (active.some(rowMatches)) return true
      if ((active.length || (n.owner && !n.rows.length && inDays([n.owner], keys).length)) && n.label.toLowerCase().includes(q)) return true
      // Linked benchmark series have their own row and totals.
      return n.children.some(function (child) { return child.kind !== 'batch' && matches(child) })
    }
    function rowMatches(t) {
      return [t.name, t.project, t.workspace, t.model, modelName(t.model || '')].join(' ').toLowerCase().includes(q)
    }
    if (q) list = list.filter(function (t) {
      if (rowMatches(t)) return true
      if (!t.node) return false
      if (grouped) return matches(t.node)
      return t.node.label.toLowerCase().includes(q) || t.node.children.some(function (n) { return n.kind === 'agent' && matches(n) })
    })
    var pickSort = SORT[state.sort.key], dir = state.sort.dir
    list.sort(function (a, b) {
      var x = pickSort(a), y = pickSort(b)
      if (x === y) return b.started.localeCompare(a.started)
      if (x == null) return 1
      if (y == null) return -1
      return (x < y ? -1 : 1) * dir
    })
    byId('count').textContent = String(list.length)
    if (!list.length) {
      var text = !D.tasks.length ? 'No sessions yet. The band records a session after its first turn.' : 'No activity in this period.'
      if (item.kind === 'agent' && !item.rows.length) text = 'Separate usage is unavailable for this subagent.'
      if (item === tree.home && D.tasks.length && !rows.length) text = 'No confirmed chats in this period. See More activity for other sessions.'
      var tr = h('tr'), td = h('td', 'empty', q ? 'No matching activity.' : text)
      td.colSpan = 6; tr.append(td); body.append(tr); return
    }
    var max = Math.max.apply(null, list.map(function (t) { return t.agentMinutes })) || 1
    list.forEach(function (t) {
      var tr = h('tr'), name = h('td', 'name'), bar = h('div', 'bar'), tests = h('td')
      var parts = [t.project, shortDate(t.started.slice(0, 10)) + ', ' + t.started.slice(11), t.model && modelName(t.model)]
      if (t.agents) parts.push(plural(t.agents.length, 'subagent'))
      if (t.files) parts.push(plural(t.files, 'file'))
      if (t.runs) parts.push(plural(t.runs, 'run'))
      if (t.node && t.node.kind === 'child') parts.push('Subchat')
      var link = t.node && t.node !== state.node
      var task = h(link ? 'button' : 'div', 'task', t.node ? t.node.label : t.name)
      if (link) {
        task.type = 'button'
        task.onclick = function () {
          openPath(t.node)
          select(t.node)
          byId('title').focus()
        }
      }
      task.title = task.textContent; bar.style.setProperty('--c', colorOf(t.project)); bar.style.width = Math.max(4, t.agentMinutes / max * 100) + '%'
      name.append(task, h('div', 'sub', parts.filter(Boolean).join(' · ')), bar)
      tests.append(t.runs || !t.tests && t.level === 'import' ? h('span', 'sub', '–') : pill(t.tests))
      tr.append(name, h('td', 'r num', time(t.agentMinutes * 60000)), h('td', 'r num', worth(t.cost, t.partial)), h('td', 'r num', tok(t.tokens)), h('td', 'r num', String(t.turns)), tests)
      for (var i = 1; i < 5; i++) tr.cells[i].dataset.label = byId('item').parentNode.cells[i].textContent
      body.append(tr)
      if (t.snapshots) {
        var row = h('tr', 'detail'), box = h('td'), group = h('details')
        box.colSpan = 6; group.append(h('summary', '', 'Other saved snapshots · excluded from totals'))
        snapshots(group, t); box.append(group); row.append(box); body.append(row)
      }
    })
  }

  // Thermal ramp: a quiet indigo for a little agent time, through red to yellow for the most.
  var HEAT = [[0, [58, 48, 120]], [.4, [150, 45, 112]], [.65, [235, 72, 58]], [.85, [255, 140, 60]], [1, [255, 214, 102]]]
  function heatColor(a) {
    for (var i = 1; i < HEAT.length; i++) if (a <= HEAT[i][0]) {
      var lo = HEAT[i - 1], hi = HEAT[i], t = (a - lo[0]) / (hi[0] - lo[0])
      return 'rgb(' + lo[1].map(function (c, j) { return Math.round(c + (hi[1][j] - c) * t) }).join(',') + ')'
    }
    return 'rgb(255,214,102)'
  }
  function hex(cx, cy, r) {
    var d = ''
    for (var k = 0; k < 6; k++) { var a = Math.PI / 3 * k - Math.PI / 2; d += (k ? 'L' : 'M') + (cx + r * Math.cos(a)).toFixed(1) + ',' + (cy + r * Math.sin(a)).toFixed(1) }
    return d + 'Z'
  }

  // The last 12 weeks as a honeycomb: a column per week, a row per weekday, the colour is the day's agent time.
  // Reasoning is absent from older records, so it only counts where a record has it.
  function reasoning(list) { return list.some(function (e) { return e.reasoning != null }) ? list.reduce(function (n, e) { return n + (e.reasoning || 0) }, 0) : null }
  function usage() {
    var panel = byId('usage-panel')
    panel.hidden = !D.tasks.some(function (t) { return t.days })
    if (panel.hidden) return
    var rows = inDays(scope(), days(span())).filter(function (t) { return !state.hidden[t.project] })
    var entries = rows.flatMap(function (t) { return daysOf(t).flatMap(function (d) { return d.usage || [] }) })
    var totals = byId('usage-totals'), models = byId('usage-models'), note = byId('usage-note')
    totals.textContent = ''; models.textContent = ''
    note.textContent = 'Cache reads and writes are included in input; reasoning is shown separately and not added to totals. A + marks a credit value that leaves out requests with no credit record. Values reflect the selected scope and period.'
    if (!entries.length) { models.append(h('div', 'sub', 'No model usage recorded for this selection.')); return }
    if (rows.some(function (t) { return daysOf(t).some(function (d) { return !Array.isArray(d.usage) }) })) note.textContent += ' Some sessions lack a model breakdown.'
    var input = sumOf(entries, 'input'), cacheRead = sumOf(entries, 'cacheRead'), thought = reasoning(entries)
    var items = [['Model requests', sumOf(entries, 'calls'), 'count'], ['Input', input], ['Output', sumOf(entries, 'output')]]
    if (thought !== null) items.push(['Reasoning', thought])
    items.push(['Cache reads', cacheRead], ['Cache writes', sumOf(entries, 'cacheWrite')])
    if (cacheRead !== null && input) items.push(['Cache hit rate', cacheRead / input, 'percent'])
    items.forEach(function (item) {
      var value = item[1], box = h('div', 'usage-total')
      box.append(h('div', 'sub', item[0]), h('div', 'num', value === null ? 'Unknown' : item[2] === 'count' ? value.toLocaleString('en-US') : item[2] === 'percent' ? (value * 100).toFixed(1) + '%' : tok(value)))
      totals.append(box)
    })
    Array.from(groupByName(entries)).sort(function (a, b) { return sumOf(b[1], 'calls') - sumOf(a[1], 'calls') }).forEach(function (item) {
      var list = item[1], row = h('div', 'usage-model'), thought = reasoning(list)
      var firsts = list.reduce(function (n, e) { return n + (e.ttftCount || 0) }, 0), wait = list.reduce(function (n, e) { return n + (e.ttft || 0) }, 0)
      row.append(h('span', 'name', item[0]), h('span', 'sub', sumOf(list, 'calls').toLocaleString('en-US') + ' requests · ' +
        tok(sumOf(list, 'input')) + ' input · ' + tok(sumOf(list, 'output')) + ' output · ' + (thought === null ? '' : tok(thought) + ' reasoning · ') +
        tok(sumOf(list, 'cacheRead')) + ' cache read · ' + tok(sumOf(list, 'cacheWrite')) + ' cache write · ' + entriesWorth(list) + ' credit value' +
        (firsts ? ' · ' + (wait / firsts / 1000).toFixed(1) + ' s to first token' : '')))
      models.append(row)
    })
  }

  var SOURCES = { user: 'Your prompts', agent: 'Main agent', 'sub-agent': 'Subagents', compaction: 'Context compaction' }
  function sourceName(name) { return typeof SOURCES[name] === 'string' ? SOURCES[name] : name || 'Unknown' }
  function effortName(name) { return name || 'Not recorded' }
  function mixList(box, rows, label) {
    box.textContent = ''
    if (!rows.length) { box.append(h('div', 'sub', 'Not recorded for this selection.')); return }
    rows.forEach(function (r) {
      var row = h('div', 'mix-row'), head = h('div', 'mix-head'), bar = h('div', 'mix-bar'), fill = h('i')
      fill.style.width = Math.max(1, Math.round(r.share * 100)) + '%'; bar.append(fill)
      head.append(h('span', 'name', label(r.name)), h('span', 'num', r.known ? worth(r.cost, r.partial) : 'Unknown'))
      row.append(head, bar, h('div', 'sub', r.calls.toLocaleString('en-US') + ' requests · ' + time(r.ms) + ' · ' + Math.round(r.share * 100) + '% of ' + r.basis))
      box.append(row)
    })
  }
  // Who started each model request, and the reasoning effort it ran at, for the selected scope and period.
  function mix() {
    var panel = byId('mix-panel')
    panel.hidden = !D.tasks.some(function (t) { return t.days })
    if (panel.hidden) return
    var ds = inDays(scope(), days(span())).filter(function (t) { return !state.hidden[t.project] }).flatMap(daysOf)
    var src = ds.flatMap(function (d) { return d.src || [] }), effort = ds.flatMap(function (d) { return d.effort || [] })
    panel.hidden = !src.length && !effort.length
    if (panel.hidden) return
    mixList(byId('mix-src'), mixRows(src), sourceName)
    mixList(byId('mix-effort'), mixRows(effort), effortName)
  }

  function outcomes() {
    var panel = byId('outcomes-panel'), body = byId('outcomes-body')
    panel.hidden = !D.outcomes
    if (panel.hidden) return
    body.textContent = ''
    if (!isOverview()) { body.textContent = 'Repository outcomes are available at project or board level, not attributable to a session.'; return }
    var keys = days(span())
    var selected = new Set(inDays(scope(), keys).filter(function (t) { return !state.hidden[t.project] }).map(function (t) { return t.project.toLowerCase() }))
    var projects = D.outcomes.projects.filter(function (p) { return selected.has(p.project.toLowerCase()) })
    var records = projects.flatMap(function (p) { return p.days.filter(function (d) { return keys.indexOf(d.day) >= 0 }) })
    var totals = ['commits', 'merged', 'releases'].map(function (key) { return records.reduce(function (n, d) { return n + d[key] }, 0) })
    var covered = projects.filter(function (p) { return p.coverageFrom && p.collectedThrough && p.coverageFrom <= keys[keys.length - 1] && p.collectedThrough >= keys[0] })
    var behind = D.outcomes.collectedAt ? Math.floor((now - Date.parse(D.outcomes.collectedAt)) / DAY) : 0
    body.append(h('div', '', covered.length ? totals[0] + ' recorded commits · ' + totals[1] + ' merged PRs · ' + totals[2] + ' releases' : 'No matching data covers the selected period; ' + (behind > 2 ? 'the snapshot is older than the board.' : 'try a longer period.')))
    if (behind > 2) body.append(h('div', 'sub warn', 'This snapshot was collected ' + plural(behind, 'day') + ' before the board was generated. ' + (D.outcomes.fetched ? 'The data branch was fetched when the board was generated, so nothing newer has been published.' : 'Generate the board again with --fetch to update it.')))
    var ranges = projects.map(function (p) { return p.project + ': ' + (p.coverageFrom || 'unknown') + ' to ' + (p.collectedThrough || 'unknown') }).join('; ')
    body.append(h('div', 'sub', 'ProjectStatusPromoter local snapshot · collected ' + (D.outcomes.collectedAt || 'unknown') + ' · ' + projects.length + '/' + selected.size + ' projects matched · coverage: ' + (ranges || 'unknown') + '. Dates follow the source ledger. Counts are recorded events, potentially incomplete or stale; they do not imply Copilot caused the outcomes.'))
  }

  // Minutes under an hour, then hours: a cell is only a few characters wide.
  function shortSpan(minutes) { return minutes < 60 ? minutes + 'm' : (minutes < 600 ? (minutes / 60).toFixed(1) : Math.round(minutes / 60)) + 'h' }
  function hours() {
    var panel = byId('hours-panel'), body = byId('hours-body')
    panel.hidden = !D.tasks.some(function (t) { return t.days })
    if (panel.hidden) return
    var keys = days(span()), inPeriod = new Set(keys), busy = state.hours === 'active'
    var rows = inDays(scope(), keys).filter(function (t) { return !state.hidden[t.project] })
    var counts = busy ? activeHours(rows) : sessionStartHours(rows.filter(function (t) { return inPeriod.has(t.started.slice(0, 10)) }))
    byId('hours-title').textContent = busy ? 'Agent activity by weekday and hour' : 'Session starts by weekday and hour'
    byId('hours-note').textContent = busy ? 'Browser local time; each cell is the time in which at least one model request was running, added up over the selected period.' : 'Browser local time; counts session starts in the selected period, not hourly model usage.'
    body.textContent = ''
    if (!counts) {
      var empty = h('tr'), cell = h('td', 'empty', 'Request timestamps are not recorded for this selection.')
      cell.colSpan = 25; empty.append(cell); body.append(empty)
      return
    }
    var max = Math.max.apply(null, counts.flat().concat([0])), labels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    counts.forEach(function (row, day) {
      var tr = h('tr'), th = h('th', '', labels[day]); th.scope = 'row'; tr.append(th)
      row.forEach(function (n, hour) {
        var cell = h('td', '', n ? (busy ? shortSpan(n) : String(n)) : '·')
        cell.title = labels[day] + ' ' + two(hour) + ':00: ' + (busy ? time(n * 60000) + ' active' : plural(n, 'session start'))
        if (n) cell.style.backgroundColor = heatColor(n / max)
        tr.append(cell)
      })
      body.append(tr)
    })
  }

  function heat() {
    var s = byId('heat'), list = scope(), keys = days(84), vals = perDay(list, keys, METRICS.time.pick), max = Math.max.apply(null, vals.concat([0]))
    var r = 17, w = Math.sqrt(3) * r, left = 44, top = r + 2, firstDow = new Date(keys[0] + 'T12:00').getDay(), cols = Math.ceil((84 + firstDow) / 7); s.textContent = ''
    blur(svg('defs', {}, s), 'hglow', 6)
    var cells = keys.map(function (k, i) {
      var pos = i + firstDow, row = pos % 7
      return { k: k, v: vals[i], a: max ? vals[i] / max : 0, cx: left + Math.floor(pos / 7) * w + (row % 2 ? w / 2 : 0), cy: top + row * r * 1.5 }
    })
    cells.forEach(function (c) { if (c.a > .6) svg('path', { d: hex(c.cx, c.cy, r), fill: heatColor(c.a), filter: 'url(#hglow)', 'class': 'glow-cell' }, s) })
    cells.forEach(function (c) {
      var p = svg('path', c.v ? { d: hex(c.cx, c.cy, r - 2), fill: heatColor(c.a) } : { d: hex(c.cx, c.cy, r - 2), 'class': 'cell-empty' }, s)
      svg('title', {}, p).textContent = shortDate(c.k) + ': ' + (c.v ? time(c.v) : 'no session')
    })
    ;['Mon', 'Wed', 'Fri'].forEach(function (d, i) { svg('text', { x: 0, y: top + (1 + 2 * i) * r * 1.5 + 4, 'class': 'day' }, s).textContent = d })
    // Legend: the ramp from less to more, under the right edge.
    var right = left + cols * w + w / 2, ly = top + 6 * r * 1.5 + r + 20
    var end = right - 40
    svg('text', { x: end - 4 * 15 - 14, y: ly + 4, 'text-anchor': 'end', 'class': 'day' }, s).textContent = 'Less'
    ;[.1, .3, .55, .8, 1].forEach(function (a, i) { svg('path', { d: hex(end - (4 - i) * 15, ly, 6.5), fill: heatColor(a) }, s) })
    svg('text', { x: right, y: ly + 4, 'text-anchor': 'end', 'class': 'day' }, s).textContent = 'More'
    s.setAttribute('viewBox', '0 0 ' + Math.ceil(right + 2) + ' ' + Math.ceil(ly + 10))
    // Two heroes from the same twelve weeks: on how many days agents worked, and the run of days up to today.
    var active = vals.filter(function (v) { return v > 0 }).length, run = 0, longest = 0, streak = 0
    vals.forEach(function (v) { run = v > 0 ? run + 1 : 0; longest = Math.max(longest, run) })
    for (var j = vals[83] > 0 ? 83 : 82; j >= 0 && vals[j] > 0; j--) streak++
    byId('h-active').textContent = String(active)
    var share = byId('h-active-sub'); share.textContent = ''; share.append(h('b', '', Math.round(active / 84 * 100) + '%'), document.createTextNode('of the last 84 days'))
    byId('h-streak').textContent = plural(streak, 'day')
    byId('h-streak-sub').textContent = 'longest ' + plural(longest, 'day')
    var cur = inDays(list, days(span())), byDay = {}, best = null
    cur.forEach(function (t) {
      daysOf(t).forEach(function (d) { byDay[d.day] = (byDay[d.day] || 0) + d.agentMinutes })
      if (!best || t.agentMinutes > best.agentMinutes) best = t
    })
    var busiest = Object.keys(byDay).sort(function (a, b) { return byDay[b] - byDay[a] })[0], facts = byId('facts'); facts.textContent = ''
    if (isOverview()) {
      var groups = new Set(cur.map(function (t) { return t.root.node })), range = days(span())
      cur = Array.from(groups, function (n) { return summary(n, range) })
      best = cur.reduce(function (a,b) { return !a || b.agentMinutes > a.agentMinutes ? b : a }, null)
    }
    var averageCost = costSummary(cur).average, unit = isOverview() ? 'thread' : METRICS.sessions.label === 'Runs' ? 'run' : 'session'
    ;[['Busiest day', busiest ? shortDate(busiest) + ' · ' + time(byDay[busiest] * 60000) : '–'],
      ['Longest ' + unit, best ? time(best.agentMinutes * 60000) : '–'],
      ['Average per ' + unit, cur.length ? time(total(cur, METRICS.time.pick) / cur.length) : '–'],
      ['Average per priced ' + unit, averageCost === null ? '–' : money(averageCost)]].forEach(function (f) {
      var r = h('div', 'fact'); r.append(h('span', '', f[0]), h('span', 'num', f[1])); facts.append(r)
    })
  }

  // The share card: the numbers and the stream of what is on screen.
  function card() {
    var list = scope(), n = span(), keys = days(n), cur = inDays(list, keys).filter(function (t) { return !state.hidden[t.project] })
    var projects = names.filter(function (p) { return cur.some(function (t) { return t.project === p }) })
    var label = state.node.kind === 'project' ? state.node.label : isOverview() ? plural(projects.length, 'project') : byId('crumb').textContent
    byId('c-scope').textContent = label + ' · ' + (state.period ? 'last ' + n + ' days' : 'all time')
    ;['time', 'cost', 'tokens', 'sessions'].forEach(function (key) {
      var m = METRICS[key], value = metricTotal(cur, m)
      byId('c-' + key).textContent = value === null ? 'Unknown' : m.fmt(value)
    })
    byId('c-sessions').previousElementSibling.textContent = METRICS.sessions.label
    byId('c-cost').previousElementSibling.textContent = METRICS.cost.label
    byId('c-source').textContent = D.sourceLabel || 'measured in Claude Code'
    var g = byId('c-stream'), W = 1200, base = 600, topY = 380; g.textContent = ''
    var layers = projects.map(function (p) { return perDay(cur.filter(function (t) { return t.project === p }), keys, METRICS.time.pick) })
    var totals = keys.map(function (_, i) { return layers.reduce(function (a, r) { return a + r[i] }, 0) }), max = Math.max.apply(null, totals.concat([0]))
    if (max <= 0) return
    var x = function (i) { return n > 1 ? i * W / (n - 1) : W / 2 }, y = function (v) { return base - v / max * (base - topY) }, acc = keys.map(function () { return 0 }), shapes = []
    layers.forEach(function (r, li) {
      var lower = acc, upper = acc.map(function (a, i) { return a + r[i] }); acc = upper
      var up = smooth(upper.map(function (v, i) { return [x(i), y(v)] })), low = smooth(lower.map(function (v, i) { return [x(i), y(v)] }).reverse())
      shapes.push({ d: up + 'L' + low.slice(1) + 'Z', fill: 'url(#cf' + PALETTE.indexOf(colorOf(projects[li])) + ')', top: up })
    })
    svg('path', { d: shapes[shapes.length - 1].top + 'L' + W + ',' + base + 'L0,' + base + 'Z', fill: '#5fe08a', opacity: .18, filter: 'url(#cglow)' }, g)
    shapes.forEach(function (s) { svg('path', { d: s.d, fill: s.fill }, g) })
  }

  function openPath(item) {
    function find(n) {
      if (n === item) return true
      if (!n.children.some(find)) return false
      opened.add(n); return true
    }
    tree.projects.concat(tree.more).some(find)
  }
  function render() {
    names = Array.from(new Set(inDays(scope(), days(span())).map(function (t) { return t.project })))
    sidebar(); header(); kpis(); chart(); table(); usage(); mix(); outcomes(); hours(); heat(); card()
  }

  function download(blob, name) { var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click() }
  function summaryRows() {
    var keys = days(span()), rows = inDays(scope(), keys).filter(function (t) { return !state.hidden[t.project] })
    var active = activeMinutes(rows), files = total(rows, function (t) { return t.files || 0 })
    var result = [
      ['Scope', byId('crumb').textContent],
      ['Period', keys[0] + ' to ' + keys[keys.length - 1]],
      [METRICS.sessions.label, String(metricTotal(rows, METRICS.sessions))],
      ['Agent time', time(total(rows, METRICS.time.pick))]
    ]
    if (active) result.push(['Active time', time(active * 60000)])
    result.push([METRICS.cost.label, money(costSummary(rows).total)], ['Tokens (input + output)', tok(metricTotal(rows, METRICS.tokens))])
    if (files) result.push(['Files touched', String(files)])
    result.push(
      ['Test summaries', rows.filter(function (t) { return t.tests }).map(function (t) { return t.tests }).join('; ') || 'Unknown'],
      ['Notes', D.tasks.some(function (t) { return t.days })
        ? 'Local snapshot only. Usage is attributed to the local day each request finished. Test summaries may be stale or missing. Agent durations may overlap; active time counts overlapping requests once. Cost is not an invoice; days with missing credits are excluded and a + marks a total that leaves some out. Cache counts are included in input; reasoning is not added to totals.'
        : 'Local snapshot only. Test summaries may be stale or missing. Agent durations may overlap. Cost is not an invoice; missing credits are excluded. Cache counts are included in input.']
    )
    var ds = rows.flatMap(daysOf)
    groupByName(ds.flatMap(function (d) { return d.usage || [] })).forEach(function (items, name) {
      function sum(key) { var value = sumOf(items, key); return value === null ? 'Unknown' : String(value) }
      var thought = reasoning(items)
      result.push(['Model ' + name, sum('calls') + ' requests; ' + sum('input') + ' input; ' + sum('output') + ' output; ' + (thought === null ? '' : thought + ' reasoning; ') + sum('cacheRead') + ' cache read; ' + sum('cacheWrite') + ' cache write'])
    })
    ;[['Source ', ds.flatMap(function (d) { return d.src || [] }), sourceName], ['Reasoning effort ', ds.flatMap(function (d) { return d.effort || [] }), effortName]].forEach(function (group) {
      mixRows(group[1]).forEach(function (r) { result.push([group[0] + group[2](r.name), r.calls + ' requests; ' + time(r.ms) + '; ' + (r.known ? money(r.cost) : 'Unknown') + ' credit value']) })
    })
    if (!byId('outcomes-panel').hidden) result.push(['Repository outcomes', byId('outcomes-body').textContent])
    return result
  }
  function exportSummary(format) {
    var text = formatSummary(summaryRows(), format)
    download(new Blob([text], { type: format === 'csv' ? 'text/csv;charset=utf-8' : 'text/markdown;charset=utf-8' }), 'agent-outcomes-summary.' + format)
  }
  function cardText() { return new XMLSerializer().serializeToString(byId('card').cloneNode(true)) }
  function saveSvg() { download(new Blob([cardText()], { type: 'image/svg+xml' }), 'agent-outcomes-card.svg') }
  function savePng() {
    var img = new Image()
    img.onload = function () {
      try { var c = document.createElement('canvas'); c.width = 1200; c.height = 630; c.getContext('2d').drawImage(img, 0, 0); c.toBlob(function (b) { b ? download(b, 'agent-outcomes-card.png') : saveSvg() }) } catch (e) { saveSvg() }
    }
    img.onerror = saveSvg
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(cardText())
  }

  byId('q').addEventListener('input', function (e) { state.q = e.target.value; table() })
  document.querySelectorAll('[data-sort]').forEach(function (b) {
    b.addEventListener('click', function () {
      var key = b.getAttribute('data-sort')
      state.sort = { key: key, dir: state.sort.key === key ? -state.sort.dir : -1 }
      sortHeads(); table()
    })
  })
  document.querySelectorAll('[data-metric]').forEach(function (b) {
    b.addEventListener('click', function () { state.metric = b.getAttribute('data-metric'); document.querySelectorAll('[data-metric]').forEach(function (x) { x.classList.toggle('on', x === b) }); chart() })
  })
  document.querySelectorAll('[data-hours]').forEach(function (b) {
    b.addEventListener('click', function () {
      state.hours = b.getAttribute('data-hours')
      document.querySelectorAll('[data-hours]').forEach(function (x) { x.classList.toggle('on', x === b) })
      hours()
    })
  })
  document.querySelectorAll('[data-period]').forEach(function (b) {
    b.addEventListener('click', function () {
      state.period = +b.getAttribute('data-period'); state.hidden = Object.create(null)
      document.querySelectorAll('[data-period]').forEach(function (x) { x.classList.toggle('on', x === b) })
      render()
    })
  })
  var resizing; window.addEventListener('resize', function () { clearTimeout(resizing); resizing = setTimeout(chart, 120) })
  byId('share').addEventListener('click', function () { byId('share-dialog').showModal() })
  byId('share-close').addEventListener('click', function () { byId('share-dialog').close() })
  byId('save-png').addEventListener('click', savePng)
  byId('save-svg').addEventListener('click', saveSvg)
  byId('export-md').addEventListener('click', function () { exportSummary('md') })
  byId('export-csv').addEventListener('click', function () { exportSummary('csv') })
  var THEMES = ['dark', 'light', 'system']
  function applyTheme(choice) {
    document.documentElement.setAttribute('data-theme', choice)
    var b = byId('theme'), next = THEMES[(THEMES.indexOf(choice) + 1) % THEMES.length]
    b.setAttribute('data-choice', choice)
    b.setAttribute('aria-label', 'Theme: ' + choice + ', switch to ' + next)
    b.title = 'Theme: ' + choice
  }
  var saved = 'dark'
  try { saved = localStorage.getItem('agent-outcomes-theme') || localStorage.getItem('ponytail-board-theme') || 'dark' } catch (e) {}
  applyTheme(THEMES.indexOf(saved) >= 0 ? saved : 'dark')
  byId('theme').addEventListener('click', function () {
    var next = THEMES[(THEMES.indexOf(byId('theme').getAttribute('data-choice')) + 1) % THEMES.length]
    applyTheme(next)
    try { localStorage.setItem('agent-outcomes-theme', next) } catch (e) {}
  })

  var tree = (${navigation.toString()})(D.tasks)
  state.node = tree.home
  var colors = Array.from(new Set(tree.projects.map(function (n) { return n.label }).concat(D.tasks.map(function (t) { return t.project }))))
  var recent = new Set(inDays(tree.home.rows, days(state.period)).map(function (t) { return t.base || t }))
  var initial = tree.home.rows.find(function (t) { return recent.has(t) && t.node.kind === 'child' })
    || tree.home.rows.find(function (t) { return recent.has(t) && t.node.children.length })
    || tree.home.rows.find(function (t) { return recent.has(t) })
  if (initial) openPath(initial.node.kind === 'child' ? initial.node : initial.node.children[0] || initial.node)
  sortHeads()
  render()
})()`

// The share card stays dark in both themes: an image for X or LinkedIn, not part of the page's look.
// The page fills its numbers and stream.
const SANS = "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
const MONO = "'JetBrains Mono', ui-monospace, Menlo, monospace"
const cardStat = (y: number, label: string, id: string) =>
  `<text x="760" y="${y}" font-size="20" fill="#8d8b84">${label}</text><text id="${id}" x="1128" y="${y}" text-anchor="end" font-family="${MONO}" font-size="30" fill="#f3f2ee"></text>`
const CARD = `<svg id="card" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630" width="1200" height="630" font-family="${SANS}">
<defs>${PALETTE.map((c, i) => `<linearGradient id="cf${i}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${c}" stop-opacity=".95"/><stop offset="1" stop-color="${c}" stop-opacity=".55"/></linearGradient>`).join('')}<filter id="cglow" x="-20%" y="-50%" width="140%" height="200%"><feGaussianBlur stdDeviation="12"/></filter><radialGradient id="chalo" cx=".62" cy=".8" r=".6"><stop offset="0" stop-color="#5fe08a" stop-opacity=".16"/><stop offset="1" stop-color="#5fe08a" stop-opacity="0"/></radialGradient></defs>
<rect width="1200" height="630" fill="#070707"/><rect width="1200" height="630" fill="url(#chalo)"/>
<g id="c-stream"></g><rect y="600" width="1200" height="30" fill="#070707"/>
<text x="72" y="98" font-family="${MONO}" font-size="28" font-weight="600" fill="#f3f2ee">Agent Outcomes</text>
<text id="c-scope" x="1128" y="98" text-anchor="end" font-size="20" fill="#8d8b84"></text>
<text x="72" y="196" font-size="22" fill="#8d8b84">Agent time</text><text id="c-time" x="66" y="292" font-family="${MONO}" font-size="104" font-weight="600" letter-spacing="-5" fill="#f3f2ee"></text>
${cardStat(172, 'Known cost', 'c-cost')}${cardStat(228, 'Tokens', 'c-tokens')}${cardStat(284, 'Sessions', 'c-sessions')}
<text id="c-source" x="72" y="621" font-family="${MONO}" font-size="15" fill="#5e5c55">measured in Claude Code</text><text x="1128" y="621" text-anchor="end" font-family="${MONO}" font-size="15" fill="#5fe08a">Agent Outcomes</text></svg>`

// JSON inside a script block: "<" is escaped so no name can close the block.
const json = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

// Dark, light, system: CSS shows the icon of the current choice.
const THEME_BUTTON = '<button type="button" class="theme" id="theme" data-choice="dark" aria-label="Theme: dark" title="Theme: dark"><svg class="i-system" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg><svg class="i-light" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg><svg class="i-dark" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg></button>'

const SEARCH_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>'

export function boardHtml(tasks: Task[], now: number, metadata = '', footer = "Measured by ponytail's band in Claude Code. Cost is the API-priced cost Claude Code reports (/cost), not a bill. Subagent details never add to the saved total. Separate subagent prices are unavailable.", costLabel = 'Known cost', sourceLabel = 'measured in Claude Code', outcomes?: Outcomes): string {
  const seg = (attr: string, items: [string, string][], on: string) =>
    items.map(([value, label]) => `<button type="button" data-${attr}="${value}"${value === on ? ' class="on"' : ''}>${esc(label)}</button>`).join('')
  return `<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Agent Outcomes</title><style>${CSS}</style></head>
<body>
<div class="app">
<aside class="side"><div class="brand">Agent Outcomes</div><div class="side-label">Projects</div><nav id="projects" aria-label="Projects and chats"></nav><div class="side-foot"><div class="foot-text">Local board<br>${esc(day(now))}</div><span class="foot-sep"></span>${THEME_BUTTON}</div></aside>
<main>
<div class="top"><div><div class="crumb">Board / <b id="crumb"></b></div><h1 tabindex="-1" id="title"></h1><p id="subtitle"></p></div>
<div class="actions"><div class="seg" role="group" aria-label="Period">${seg('period', [['7', '7d'], ['30', '30d'], ['90', '90d'], ['0', 'All']], '7')}</div><button type="button" class="btn" id="export-md">Export Markdown</button><button type="button" class="btn" id="export-csv">Export CSV</button><button type="button" class="btn" id="share">Share card</button></div></div>
<section class="kpis" id="kpis"></section>
<section class="card chart-card"><div class="chart-head"><div><div class="label" id="chart-sub"></div><div class="big num" id="chart-total"></div></div>
<div class="seg" role="group" aria-label="Metric">${seg('metric', [['time', 'Agent time'], ['cost', costLabel === 'Known cost' ? 'Cost' : costLabel], ['tokens', 'Tokens']], 'time')}</div></div>
<div class="chart-wrap"><svg id="stream" role="img" aria-label="Per project and day"></svg><div class="tip" id="tip" hidden></div></div><div class="legend" id="legend"></div></section>
<section class="card usage" id="usage-panel" hidden><h3>Models and token usage</h3><div class="sub" id="usage-note"></div><div class="usage-totals" id="usage-totals"></div><div id="usage-models"></div></section>
<section class="card usage" id="mix-panel" hidden><h3>Where usage came from</h3><div class="sub">Share of credit value by who started each model request and by the reasoning effort it ran at, for the selected scope and period. A + marks a total that leaves out requests with no credit record.</div><div class="mix"><div><h4>Request source</h4><div id="mix-src"></div></div><div><h4>Reasoning effort</h4><div id="mix-effort"></div></div></div></section>
<section class="card usage" id="outcomes-panel" hidden><h3>Repository outcomes</h3><div id="outcomes-body"></div></section>
<section class="card usage" id="hours-panel" hidden><div class="card-head"><div><h3 id="hours-title">Session starts by weekday and hour</h3><div class="sub" id="hours-note"></div></div><div class="seg" role="group" aria-label="Hours view">${seg('hours', [['starts', 'Starts'], ['active', 'Activity']], 'starts')}</div></div><div class="hours-wrap"><table class="hours" aria-label="Weekday and local hour"><thead><tr><th scope="col">Day</th>${Array.from({ length: 24 }, (_, i) => `<th scope="col">${String(i).padStart(2, '0')}</th>`).join('')}</tr></thead><tbody id="hours-body"></tbody></table></div></section>
<div class="grid2">
<section class="card list"><div class="list-head"><h3><span id="list-title">Threads</span><span class="n" id="count"></span></h3><label class="search">${SEARCH_ICON}<input id="q" type="search" placeholder="Search activity" aria-label="Search activity"></label></div>
<div class="table-wrap"><table><thead><tr><th id="item" aria-sort="none"><button type="button" class="sort" data-sort="started" title="Sort by start time">Thread</button></th><th class="r" aria-sort="none"><button type="button" class="sort" data-sort="time">Agent time</button></th><th class="r" aria-sort="none"><button type="button" class="sort" data-sort="cost">${esc(costLabel === 'Known cost' ? 'Cost' : costLabel)}</button></th><th class="r" aria-sort="none"><button type="button" class="sort" data-sort="tokens">Tokens</button></th><th class="r" aria-sort="none"><button type="button" class="sort" data-sort="turns">Turns</button></th><th>Tests</th></tr></thead><tbody id="rows"></tbody></table></div></section>
<section class="card heat"><h3>Activity</h3><div class="sub">Agent time per day, last 12 weeks</div><svg id="heat" role="img" aria-label="Agent time per day, last 12 weeks"></svg>
<div class="heroes"><div><div class="hero-label"><i style="color:#5fe08a">✦</i>Active days</div><div class="hero-value num" id="h-active"></div><div class="hero-sub" id="h-active-sub"></div></div>
<div><div class="hero-label"><i style="color:#ffd166">◆</i>Streak</div><div class="hero-value num" id="h-streak"></div><div class="hero-sub" id="h-streak-sub"></div></div></div><div id="facts"></div></section>
</div>
<footer>${esc(footer)}</footer>
</main></div>
<dialog id="share-dialog"><div class="dlg-head"><b>Share card</b><div class="dlg-actions"><button type="button" class="btn" id="save-png">Save PNG</button><button type="button" class="btn" id="save-svg">Save SVG</button><button type="button" class="btn" id="share-close">Close</button></div></div><div class="dlg-body">${CARD}</div></dialog>
<script type="application/json" id="board-data">${json({ now, tasks: threads(tasks, metadata), costLabel, sourceLabel, outcomes })}</script>
<script>${APP}</script></body></html>`
}
