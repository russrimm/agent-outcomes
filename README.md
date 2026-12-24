# Agent Outcomes

A local dashboard for exploring GitHub Copilot session usage alongside repository outcomes. See which projects and models were active, review recent test summaries, and export a snapshot without running a web server.

> **Screenshots use fictional projects and usage.** The dashboard is a local snapshot, not an invoice or a measure of developer productivity.

![Agent Outcomes dashboard overview showing example project activity, credit value, token usage, and active time](assets/agent-outcomes-overview.png)

## What you can explore

### Projects, threads, and trends

- Browse all projects or select a project and its recorded sessions in the sidebar. Search the activity table by session name.
- Choose the last **7, 30, or 90 days**, or all available history. Summary cards show threads, agent time, known credit value, and tokens; bounded periods include comparisons with the preceding period when available. The agent time card also shows **active time**: the wall-clock time in which at least one model request was running.
- Switch the trend chart between agent time, known credit value, and tokens. The activity calendar shows daily agent time, active days, streaks, and other summary statistics.
- Explore the weekday-by-hour matrix in your browser's local time. **Starts** counts when sessions began; **Activity** shows how long model requests were running in each hour, so overnight and long-running work is visible.

### Models, usage, and tests

![Example model usage, request sources, repository outcomes, and agent activity by hour](assets/agent-outcomes-details.png)

- View recorded requests, input and output tokens, reasoning tokens, cache reads and cache writes, the cache hit rate, and the average time to the first token by model. Cache tokens are already included in input; do not add them again. Reasoning is shown separately and is not added to totals.
- See who started the work as a share of credit value: your prompts, the main agent, subagents, or context compaction, and the reasoning effort each request ran at.
- See a best-effort test summary for a session when a recognizable completed test run appears in its recent local log. An absent result is unknown, and a displayed result can be stale.
- Credit value converts recorded AI credits at **$0.01 per credit**. It is an estimate, not a bill; it may include credits covered by a plan. Days with missing credit records are excluded from the known value, and a thread or total that leaves some out is marked **+**.
- Agent time is the sum of model-request durations. Parallel requests and subagents overlap, so it is not elapsed time; active time counts each minute with at least one request running (concurrent threads count once). Usage is attributed to the local day each request finished, so a thread that works for several days appears on each of them, and locally recorded turns can be incomplete.
- Sort the thread table by start time, agent time, credit value, tokens, or turns. Each thread shows the distinct files the agent edited or created outside scratch folders; generated files count, so treat it as a volume signal. Copilot chats are grouped under **Chats**, worktrees join their repository when the folder name matches one, and temporary folders are grouped as **Scratch folders**.

### Repository outcomes

Optionally connect a local [ProjectStatusPromoter](https://github.com/russrimm/ProjectStatusPromoter) checkout to show recorded commits, merged pull requests, and releases alongside dashboard activity. The panel reports the snapshot's collection date and coverage, and warns when the snapshot is more than two days older than the board. It reads an existing local Git ref and **does not fetch** unless you ask it to (see below); the snapshot may be incomplete or stale.

Outcomes are shown by project and period. They do **not** establish that Copilot caused a commit, pull request, or release.

### Export and display

- Export the selected scope, period, and visible projects as **Markdown** or **CSV**. Table search filters the activity table only; it does not change the summary export.
- Create a share card and save it as **PNG** or **SVG**.
- Switch between dark, light, and system themes. The generated board is a self-contained HTML file.

## Get started

### Prerequisites

- Node.js **22.13 or later**.
- Local GitHub Copilot session records, including `~/.copilot/session-store.db`. Only sessions with locally recorded usage appear; cloud activity without local usage records is not included.
- Git and a local ProjectStatusPromoter checkout only if you want repository outcomes.

### Generate the board

From this checkout:

```powershell
node --experimental-strip-types scripts\copilot-board.mjs
```

Open the printed file in a browser or the GitHub Copilot app's browser panel. Run the command again and refresh the page to update the snapshot. The default output is `~/.config/agent-outcomes/copilot-board.html`. An older board at the previous location is not updated or removed.

The included dashboard skill is named `agent-outcomes`; `ponytail-board` remains available as a compatibility alias.

### Add repository outcomes (optional)

In PowerShell, point to your local ProjectStatusPromoter checkout before generating the board:

```powershell
$env:AGENT_OUTCOMES_REPO = 'C:\path\to\ProjectStatusPromoter'
node --experimental-strip-types scripts\copilot-board.mjs
```

The default ref is `origin/data`. Set `AGENT_OUTCOMES_REF` to another **existing local ref** if needed. Add `--fetch` to run `git fetch` for that remote-tracking ref first; if the fetch fails, the board warns and uses the snapshot already on disk.

```powershell
node --experimental-strip-types scripts\copilot-board.mjs --fetch
```

The previous `PONYTAIL_OUTCOMES_REPO` and `PONYTAIL_OUTCOMES_REF` names remain supported with a deprecation warning; the new names take precedence. The dashboard reads aggregate counts and coverage, not commit messages or pull request titles. Outcome dates follow the source ledger, while the board's days and hours use local time.

See [installation and data details](INSTALL.md#agent-outcomes-local-copilot-board) for more information.

## Privacy and limitations

The generator reads the local Copilot session database and recent logs without changing them. The generated HTML contains session titles and project names, and exports can contain names and outcome coverage. Keep these files local or review them carefully before sharing.

Test summaries come from recognizable completed test runs in the last MiB of each log; they are not a guarantee of current code status. Missing usage or test results are not assumed to be zero. Repository outcomes depend on the age and coverage of the local snapshot.

## Development

Run `npm run test:dashboard` for the dashboard tests. The broader `npm test` suite also needs Python and pandas; CI installs pandas. For the included Ponytail plugin component tests, run `npm ci` followed by `npm run test:plugin`. The plugin tests use the official Claude Code test runner and run on Windows in CI.

The inherited Ponytail plugin package is marked private to prevent accidentally publishing under its original npm identity. The repository can still be shared publicly; the package and plugin names remain unchanged for compatibility.

## Credits

Agent Outcomes builds on [Ponytail](https://github.com/DietrichGebert/ponytail) by Dietrich Gebert. Thanks for the awesome skill and the original dashboard that helped make this project possible. The included Ponytail plugin and commands remain available for compatibility; its original documentation is preserved in [README-PONYTAIL.md](README-PONYTAIL.md).

The original MIT copyright and permission notice remains in [LICENSE](LICENSE).
