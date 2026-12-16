# CoLoop

A lean project board for you and your AI agents. Agents start projects, break them into tasks and keep status current through an MCP bridge. You steer from a dashboard with notes, directives, answers, reviews and audits.

- Zero dependencies. Node 22 built-ins only, plain JavaScript in a single `public/index.html`.
- Local first. Data is one JSON file (`data/coloop.json`), backed up daily.
- Works with any MCP client: Claude Code, Codex, Cursor, Windsurf, OpenCode and more (copyable snippets in the Settings page).

## What you get

- A board per project with four columns: To do, Doing (with a progress bar), Done and Blocked. Finished work waits in Done for your Approve or Back.
- A "Needs you" list: questions from agents, tasks waiting for review.
- Notes and directives that agents must read and fold in before their next task.
- Milestones, task dependencies, task claims so two agents do not collide.
- A plan page per project: agents write a short overview, architecture and repo map, and a roadmap ticks off as tasks finish. Auditors read the plan, so they know where to look.
- Approval gates in Settings: YOLO Mode lets agents run on their own, Hands-On Mode makes them wait for your OK. Set it separately for approving a plan before work starts and for marking tasks done. A first-run dialog asks you to pick both and connect an agent.
- Optional project map: add Floorplan (a free plugin for Claude Code and Codex) in one click from Settings. CoLoop then shows a Map tab, turns its plan into tasks, and turns its open questions into items on your "Needs you" list. Without it, CoLoop draws a simple map from the plan.
- Audits: ask a second agent to review finished work and get a printable report.
- Live updates, filters, archive, 30 day trash, import and export, optional Telegram alerts.

## Run it

**Easiest: let your AI agent do it.** Give your agent (Claude Code, Codex, Cursor and others) this repo link and ask it to install and run CoLoop:

```
https://github.com/rickcavey1-coder/co-loop
```

**Or do it yourself:**

1. Install Node.js 22 or newer from https://nodejs.org (the LTS button).
2. Click the green **Code** button on this page, choose **Download ZIP**, and unzip it. With git: `git clone https://github.com/rickcavey1-coder/co-loop.git`
3. Open a terminal in the `co-loop` folder and run:

```
node server.js
```

4. Open http://localhost:4477 in your browser. Keep the terminal open while you use it, and press `Ctrl+C` to stop.

Run the tests with `npm test`.

## Connect an agent

```
claude mcp add coloop -s user -- node "/path/to/co-loop/mcp.js"
```

The bridge starts the board for you if it is not running. Other agents: open Settings in the dashboard for ready made snippets.

Tell each project's agent to use CoLoop by adding something like this to its instructions (CLAUDE.md, AGENTS.md): "This project is tracked on CoLoop (MCP server coloop). Call list_projects at session start, claim_task before working, update tasks as you go, and ask_owner for decisions only the owner can make."

## Set up a project

Connect a project folder to CoLoop in one step. Either way, CoLoop finds or starts the project for that folder and writes a short CoLoop section into the folder's CLAUDE.md (and AGENTS.md if it has one). Running it twice is safe: it only ever changes its own section.

- **From the board:** open Settings, find "Add CoLoop to a project", press Select folder to pick it in a window on this computer (or type the path) and press Add to project.
- **From a terminal:** run `node mcp.js init "/path/to/your-project"` (leave the folder out to use the current one).

Restart your agent afterwards so it loads CoLoop.

CoLoop also ships a skill that teaches an agent the full routine (claiming tasks, progress, review, checkpoints). Copy the folder `skills/coloop-project` into your agent's skills directory (for Claude Code, `~/.claude/skills/`). The file is `skills/coloop-project/SKILL.md`.

## Optional: Floorplan project map

[Floorplan](https://github.com/haydenschmitty/floorplan) draws a map of a project and asks questions before your agent builds. It only runs in Claude Code and Codex, and it is not required.

- Add it from Settings (Project map) or from a project's Map tab. CoLoop runs the two install commands for you.
- Ask your agent for a floorplan. When a `floorplan/` folder appears in the project, CoLoop imports its plan as tasks, its questions as "Needs you" items, and a "Gate:" task if public actions can change data. Nothing is imported twice.
- CoLoop only reads those files. It never changes them or calls Floorplan.
- Agents Floorplan does not support still get a simple map drawn from the project plan.
- Add `floorplan/` to the project's .gitignore.

## Configuration

| Variable | Used by | Meaning |
| --- | --- | --- |
| `COLOOP_PORT` | server | Port, default 4477 |
| `COLOOP_DATA` | server | Data file path |
| `COLOOP_TOKEN` | server, mcp | Require this token on `/api` |
| `COLOOP_HOST` | server | Non-local bind address, only allowed with a token |
| `COLOOP_TG_TOKEN`, `COLOOP_TG_CHAT` | server | Telegram alerts |
| `COLOOP_URL` | mcp | Board URL, default http://localhost:4477 |
| `COLOOP_AGENT` | mcp | Agent name shown in activity. Give each agent its own |

By default the server binds to 127.0.0.1 with no auth, on purpose. Set a token before exposing it.

Start at sign-in on Windows: Settings has a switch, or run `powershell -ExecutionPolicy Bypass -File scripts\install-startup.ps1`.

## Known limits

- Times are shown in the Africa/Lagos time zone, 12-hour clock. A setting for this is on the wish list.
- The start-at-sign-in helper is Windows only.

## Credits

Agent icons come from [@lobehub/icons-static-svg](https://github.com/lobehub/lobe-icons) (MIT). Product names and logos belong to their owners.

## License

MIT, see [LICENSE](LICENSE).
