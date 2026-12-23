---
name: ponytail-board
description: Generate and open the Agent Outcomes local GitHub Copilot usage dashboard.
---

# Agent Outcomes for GitHub Copilot

Run `node --experimental-strip-types` on `scripts/copilot-board.mjs` in the Agent Outcomes checkout. The command prints the local HTML path under `~/.config/agent-outcomes/`. Open that file in the Copilot app's browser canvas, or reload the existing canvas if it already points to that path.

If `PONYTAIL_OUTCOMES_REPO` is configured, the board also reads the existing local ProjectStatusPromoter data ref without fetching. The board reads the local Copilot session database and recent session logs and includes only sessions with recorded usage. Do not send the HTML, exports, or session titles to an external service. Credit values assume $0.01 per AI credit and are not invoices; test results are best-effort and may be stale. Time is summed model-request duration, not elapsed time. Tell the user when generation fails.
