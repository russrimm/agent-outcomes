# Agent Outcomes

A local dashboard for exploring GitHub Copilot session usage alongside repository outcomes. See which projects and models were active, review recent test summaries, and export a snapshot without running a web server.

> **Screenshots use fictional projects and usage.** The dashboard is a local snapshot, not an invoice or a measure of developer productivity.

![Agent Outcomes dashboard overview showing example project activity, credit value, and token usage](assets/agent-outcomes-overview.png)

## What you can explore

### Projects, threads, and trends

- Browse all projects or select a project and its recorded sessions in the sidebar. Search the activity table by session name.
- Choose the last **7, 30, or 90 days**, or all available history. Summary cards show threads, agent time, known credit value, and tokens; bounded periods include comparisons with the preceding period when available.
- Switch the trend chart between agent time, known credit value, and tokens. The activity calendar shows daily agent time, active days, streaks, and other summary statistics.
- Explore the weekday-by-hour matrix of session **starts** in your browser's local time. It does not represent usage throughout each hour.

### Models, usage, and tests

![Example model usage, repository outcomes, and session-start matrix](assets/agent-outcomes-details.png)

- View recorded requests, input and output tokens, cache reads and cache writes by model. Cache tokens are already included in input; do not add them again.
- See a best-effort test summary for a session when a recognizable completed test run appears in its recent local log. An absent result is unknown, and a displayed result can be stale.
- Credit value converts recorded AI credits at **$0.01 per credit**. It is an estimate, not a bill; it may include credits covered by a plan. Sessions with missing credit records are excluded from the known value.
- Agent time is the sum of model-request durations. Parallel requests can overlap, so it is not elapsed time. Usage is attributed to the session start date, and locally recorded turns can be incomplete.

### Repository outcomes

Optionally connect a local [ProjectStatusPromoter](https://github.com/russrimm/ProjectStatusPromoter) checkout to show recorded commits, merged pull requests, and releases alongside dashboard activity. The panel reports the snapshot's collection date and coverage. It reads an existing local Git ref and **does not fetch**; the snapshot may be incomplete or stale.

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

The default ref is `origin/data`. Set `AGENT_OUTCOMES_REF` to another **existing local ref** if needed. The previous `PONYTAIL_OUTCOMES_REPO` and `PONYTAIL_OUTCOMES_REF` names remain supported with a deprecation warning; the new names take precedence. The dashboard reads aggregate counts and coverage, not commit messages or pull request titles. Outcome dates follow the source ledger; the session-start matrix uses browser-local time, while period filtering uses the recorded session date.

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
