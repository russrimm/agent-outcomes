# Agent Outcomes

Agent Outcomes is a local dashboard for GitHub Copilot session usage and repository outcomes. It shows model requests, tokens, estimated credit value, recent test summaries, and activity by day and hour. Export the selected view as Markdown or CSV, or save a share card.

## Get started

Use Node.js 22.13 or later in this checkout:

```powershell
node --experimental-strip-types scripts\copilot-board.mjs
```

Open the printed local HTML path in a browser or the GitHub Copilot app. Run the command again and refresh the page to update it.

The board reads local Copilot session records and recent logs. It includes only sessions with recorded local usage; test summaries can be stale. Credit values assume $0.01 per AI credit and are not invoices. Agent time is summed request duration and can include overlapping requests. Cache counts are included in input tokens.

For optional repository outcomes, set `PONYTAIL_OUTCOMES_REPO` to a local ProjectStatusPromoter checkout before generating the board. The dashboard reads its existing `origin/data` ref without fetching; `PONYTAIL_OUTCOMES_REF` can select another local ref. Counts and coverage depend on the snapshot's freshness and do not imply that Copilot caused the changes. See [installation and data details](INSTALL.md#agent-outcomes-local-copilot-board).

The generated HTML and exports can contain project and session names. Keep them local unless you explicitly intend to share them.

## Development

Run `npm run test:dashboard` for the local dashboard tests. The broader `npm test` suite also needs Python and pandas; CI installs pandas. To run the included Ponytail plugin component tests, first run `npm ci`, then `npm run test:plugin`. The plugin tests use the official Claude Code test runner and run on Windows in CI.

The inherited Ponytail plugin package is marked private to prevent accidentally publishing under its original npm identity. The repository can still be shared publicly; the package and plugin names remain unchanged for compatibility.

## Credits

Agent Outcomes builds on [Ponytail](https://github.com/DietrichGebert/ponytail) by Dietrich Gebert. Thanks for the awesome skill and the original dashboard that helped make this project possible. The included Ponytail plugin and commands remain available for compatibility; its original documentation is preserved in [README-PONYTAIL.md](README-PONYTAIL.md).

The original MIT copyright and permission notice remains in [LICENSE](LICENSE).
