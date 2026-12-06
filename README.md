# CoLoop

A simple project board for you and your AI agents. Your agents (Claude Code, Codex, Cursor and others) create projects, break them into tasks and keep the status current. You watch from a dashboard and steer with notes, answers, approvals and audits.

Everything runs on your own computer. No account, no cloud, nothing to install except Node.

## Get it running (5 minutes)

**1. Install Node.js 22 or newer.** Download it from https://nodejs.org (choose the LTS button). To check it worked, open a terminal and run `node -v`. It should print v22 or higher.

**2. Download CoLoop.** On this page click the green **Code** button, then **Download ZIP**, and unzip it somewhere you will keep it, for example your Documents folder. If you use git, `git clone https://github.com/rickcavey1-coder/co-loop.git` does the same.

**3. Start it.** Open a terminal inside the unzipped `co-loop` folder (on Windows: open the folder, click the address bar, type `cmd` and press Enter). Then run:

```
node server.js
```

**4. Open the board.** Go to http://localhost:4477 in your browser. Keep the terminal window open while you use it. Press `Ctrl+C` in the terminal to stop it.

Your data is saved in the `data` folder, with a daily backup.

## Connect your AI agent

The board is empty until an agent uses it. Connecting is a one-time step per agent.

**Easiest:** open **Settings** in the dashboard. It lists 10 agents with a copy-and-paste command for each, and shows which ones are already connected.

**Claude Code** (replace the path with where you unzipped CoLoop):

```
claude mcp add coloop -s user -- node "C:/path/to/co-loop/mcp.js"
```

Restart the agent after connecting. Then tell it to use CoLoop, for example: "Create a CoLoop project for this folder and break the work into tasks." To make an agent do this in every session, add a line like this to that project's instructions file (CLAUDE.md or AGENTS.md): *This project is tracked on CoLoop (MCP server coloop). Call list_projects at the start, claim_task before working, and ask_owner for decisions only I can make.*

## Using the board

- **Four columns:** To do, Doing (with a progress bar), Done and Blocked. When an agent finishes a task it waits in Done for your **Approve** or **Back**.
- **Needs you:** questions from agents and work waiting for your review.
- **Notes:** write a note or directive and the agent must read it before its next task.
- **Audit:** ask a second agent to check finished work. **Run now** starts Codex, Claude or Gemini for you, or you can copy the prompt into another agent. You get a printable report.
- Also: milestones, task dependencies, filters, archive, a 30 day trash, import and export.

## Optional extras

- **Start automatically at sign-in (Windows):** turn on the switch in Settings.
- **Phone alerts:** set `COLOOP_TG_TOKEN` and `COLOOP_TG_CHAT` for Telegram messages.
- **Different port:** set `COLOOP_PORT` before starting, for example `set COLOOP_PORT=5000` on Windows.
- **Password protection:** set `COLOOP_TOKEN`. Only needed if you let other devices reach the board, which is off by default.

## If something goes wrong

- *"node is not recognized"*: Node is not installed, or reopen the terminal after installing.
- *Page will not load*: the terminal running `node server.js` was closed. Start it again.
- *"Address already in use"*: CoLoop is already running, or another app uses port 4477. Use `COLOOP_PORT` to pick another.
- *Agent does not see CoLoop*: restart the agent after connecting it.

For developers: zero dependencies, plain Node and one `public/index.html`. Run the tests with `npm test`.

Times are shown in the Africa/Lagos time zone for now, on a 12-hour clock.

## Credits and license

Agent icons come from [lobe-icons](https://github.com/lobehub/lobe-icons) (MIT). Product names and logos belong to their owners. CoLoop is MIT licensed, see [LICENSE](LICENSE).
