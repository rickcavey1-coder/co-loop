# CoLoop PRD

Status: revised 16 Dec 2026 after Wale's review. Version 1.1 scope ("Owner loop"). Original draft 15 Dec 2026.

## 1. Summary

CoLoop is a lean project board for one owner and the AI agents who build for them. Agents start projects, break them into tasks and keep status current through an MCP bridge. The owner steers from a local dashboard with notes, directives, answers and reviews. v1.0 shipped on 06 Dec 2026 and is open source (MIT). Since then it gained audits, approval gates, a Plan tab, owner gates enforced on the server, and an optional Floorplan map.

v1.1 closes the gap between how the owner actually works (long build sessions, phase gates, fresh-session handoffs, a progress file in every repo) and what the board knows about. The goal is that a new agent session can pick up any project from the board alone, and the owner is never surprised by an agent stepping past a gate or a stopping point.

## 2. Who CoLoop is for

CoLoop is for **vibe coders**: mostly non-technical people who build software by directing an AI agent. They are new to coding, new to product development, and new to running a large project with AI. They do not know what a milestone, a commit or a pull request is, and they should not have to. They need an easy way to understand their whole project, and to manage it from start to finish with their agent, without learning a developer's vocabulary.

Wale is the first user and the model for this person. Every design choice is judged against them.

### 2.1 The Vibe Coder Test

Every feature, screen, message and piece of copy must pass these questions before it ships. If the answer to any is no, change the approach, not just the wording.

1. **Is this the best integration layer for this person?** Would a vibe coder reach it with a click, not a terminal command, a config file or a pasted snippet? Prefer a button over a command, a plain sentence over a setting, a default over a choice.
2. **Can they understand it without knowing the jargon?** No unexplained terms (commit, branch, MCP, gate, milestone, schema) in anything they read. If a term is unavoidable, say what it means in the same breath.
3. **Does it tell them what to do next?** Every screen and message ends in one clear next step, or says nothing is needed from them.
4. **Is it short?** Two plain sentences beat a paragraph. Detail is one tap away, never in the way.
5. **Does it protect them from mistakes?** Anything hard to undo asks first, in plain words, and says what will happen.

### 2.2 Where this applies

Internal touch-points (the product):
- The dashboard: labels, buttons, empty states, errors, confirmations.
- What agents write onto the board: task titles, task details, updates, questions, review summaries (see 5.9).
- The setup route (see 5.5).
- The instructions agents receive over MCP, which decide how the board reads.

External touch-points (what people perceive before and around the product):
- The landing page, the README, the demo, screenshots and download buttons.
- Release notes, the repo description, social and launch copy, error pages.
- Every one of these is written for a vibe coder first. Developer detail (architecture, API, MCP tool list) goes below the fold or on a separate page, never in the first screen.

Secondary users (agents, auditors) are served by the same board, but never at the cost of the owner's experience.

## 3. Problem

Real use on the OriAde build (147 tasks, 9 milestones) showed these gaps:

1. Agents carried the owner's working rules in a private skill, not in the product. Rules the board did not enforce were skipped on other machines.
2. Owner gates were only a convention. An agent could close "Gate: Phase N passed". (Fixed on 15 Dec 2026, commit c0254fb. The dashboard still does not show which tasks are gates.)
3. Long sessions end without a clear stopping point. The owner has to ask for a summary and a handoff.
4. The board and the project's PROGRESS.md drift apart, and nothing detects it.
5. A fresh session has to search the board to find where work stopped.
6. Setting a project up on CoLoop takes a pasted snippet and several tool calls. A vibe coder will not do this.
7. Task cards are mostly a title. Agents write terse, technical details (file names, commit ids), so a non-technical owner cannot tell what a task actually is or why it matters.
8. Floorplan (optional map) is built but not documented, not checked on phones, and review cards do not show what changed.
9. The landing page and README were written like developer tools. They do not yet speak to the real audience.

## 4. Users

- **Owner (primary): the vibe coder.** A non-technical or semi-technical person running one or more AI builds. Reads on desktop and phone, answers questions, approves work. Times shown in 12-hour AM/PM, in the owner's timezone (Africa/Lagos for Wale).
- **Agent (secondary):** Claude Code, Codex, Cursor, Gemini CLI and others over MCP. Needs short, unambiguous instructions delivered by the server, not by a private skill. Its output is read by the owner, so it must write for the owner.
- **Auditor agent:** reads the plan and per-task files, inspects the repo, submits a verdict.

## 5. Goals and non-goals

Goals for v1.1:
- G1. The server enforces every rule the owner treats as a hard rule (gates, plan approval, paused or archived, open checkpoints). Instructions only cover judgment calls.
- G2. A clean stopping point is a first-class thing on the board, not a chat habit.
- G3. A fresh session can resume a project from `get_project` alone.
- G4. Board and PROGRESS.md drift is detectable in one call.
- G5. Every task carries a plain-language Detail a non-technical owner can read in seconds.
- G6. Setting up a project takes one click.
- G7. Floorplan is shipped as a documented optional extra.
- G8. The landing page and README are rewritten for vibe coders, and the landing page is live.

Non-goals:
- Multi-user accounts, teams or permissions (CoLoop stays single owner).
- A hosted or cloud version.
- Replacing the repo's own progress file. CoLoop reads it, never owns it.
- Any dependency. Node 22 built-ins and vanilla JS stay the rule.

## 6. Requirements

### 6.0 Shipped since v1.0 (context, not scope)
- **Owner gates enforced on the server** (c0254fb, 15 Dec 2026): agents get a 403 on claim, change and delete of a gate task.
- **MCP instruction rules** for drift, stopping points and handoffs (929cd3c).
- **Floorplan integration** (b082ab0, 15 Dec 2026), optional and invisible when absent:
  - `floorplan.js` reads `floorplan/plan.json` in a project folder, read-only, parsing defensively and ignoring bad files. CoLoop never calls Floorplan's own server.
  - Auto-import turns the plan's files, endpoints and open questions into tasks and Needs you questions, plus a "Gate:" task for public actions that change data. Imports are deduplicated by key, so importing twice adds nothing. A watcher re-checks every 8 seconds.
  - A Map tab appears once a project has a plan or a `floorplan/` folder. The map page is served with a sandbox header and cannot reach the CoLoop API.
  - One-click install card in Settings and on the Map tab. Not yet run against the real `claude` or `codex` commands.
  - MCP rule 12: run Floorplan if available, otherwise carry on.
  - Smoke tests cover import, dedup, the gate task, broken files, the map API and the sandbox header.

### 6.1 Owner gates in the dashboard (P1)
- Gate tasks (flagged `ownerGate`) show a lock icon and the plain label "Your call" with a short line such as "Only you can close this one." The internal word "gate" is explained once, in the task dialog, as "a checkpoint only you can pass".
- Agents never see an Approve or Done control on them. The owner sees a clear "Close this" action.
- The owner can flag or unflag any task from the task dialog.
- Acceptance: lock shows on all 9 live OriAde gates; unflagging works; no native prompt or confirm dialogs; the wording passes the Vibe Coder Test.

### 6.2 Checkpoint updates (P1)
- New update type `checkpoint` via `post_update` (or a new `post_checkpoint` tool, see section 10). Fields, all in plain words: what works now, how it was checked, what is not done or not proven, choices the owner may change, what comes next.
- A checkpoint appears under Needs you with two one-tap answers: "Carry on here" and "Start fresh". The owner can also type a free reply.
- **Decided (16 Dec 2026): an open checkpoint blocks `claim_task` on that project, and after 30 minutes it turns into a reminder.** While blocking, the refusal message points at the checkpoint and says what the owner needs to do. After 30 minutes without an answer the block lifts, the checkpoint stays under Needs you as a reminder, and the activity feed says the agent carried on because no answer came. The time limit is a setting, default 30 minutes.
- Acceptance: server tests prove the refusal and the 30-minute expiry (with an injectable clock); answering clears it; the text reads in two minutes.

### 6.3 Resume view in get_project (P1)
- `get_project` returns a `next` list (up to 5 ready tasks: unblocked, not claimed, in milestone order), the current milestone id, and the latest checkpoint.
- Acceptance: a fresh session needs only list_projects and get_project to know where to start.

### 6.4 Drift check (P2)
- New MCP tool `check_drift` takes the project id and the text of the project's progress file. It compares checkbox lines to task titles and returns: ticked in the file but open on the board, done on the board but unticked in the file, titles that match nothing.
- CoLoop never reads the file itself, so folder access stays with the agent.
- The owner sees drift as one plain line ("Your board and your progress file disagree on 3 tasks"), never as a diff.
- Acceptance: unit-style test with a sample file; tool count updated in the smoke test.

### 6.5 Setup in one step (P1)
- **Decided (16 Dec 2026): an "Add to project" button.** No terminal command is the primary route, because the audience will not use one.
- The button lives in Settings and on a project with no tracking yet. The owner picks a project folder (or the project already knows it). CoLoop writes the short pointer block into that folder's CLAUDE.md or AGENTS.md, with the project id and name filled in, and says in one plain line what it did.
- Running it twice does not duplicate the block. If the file does not exist, CoLoop creates it. If the folder cannot be written, the message says what to do next in plain words.
- `node mcp.js init` is a possible later extra for agents, not part of v1.1 scope unless it falls out of the same code for free.
- Acceptance: one click on a throwaway folder gives a working setup; second click changes nothing; the wording passes the Vibe Coder Test.

### 6.6 Skill in the repo (P2)
- Ship a generic `skills/coloop-project/SKILL.md` in the repo (no personal names or paths) so other users get the same routine. It points at the MCP instructions as the source of truth.
- Acceptance: file exists, no personal data, linked from the README.

### 6.7 Floorplan finish (P2)
- Run the one-click install against the real `claude` and `codex` commands, and add a smoke test for it.
- README section and landing-page mention, worded as an optional extra, in plain language ("a picture of your project").
- Map tab checked at phone width (375px) with no sideways page scroll.
- Review cards show a plain-English "what changed" list from the task's files and the latest Floorplan plan diff.
- Acceptance: browser check at 1280 and 375 wide, smoke tests still pass.

### 6.8 Landing page, README and launch (P1)
- **Rework all external copy for vibe coders** (G8). The landing page, README, demo and download buttons lead with what the person gets ("See your whole AI build on one page. Know what is done, what is stuck and what needs you.") before any mention of MCP, Node or architecture. Developer detail moves below the fold or to a separate section.
- Add a short "Is this for me?" line: for people building with an AI agent who are not developers.
- **Hosting:** the page is static, so it goes on **cPanel** shared hosting. Wale will tell us when cPanel is set up; until then this is blocked on him. Deliverable: `site/` ready to upload, plus a plain upload checklist (File Manager or FTP, to `public_html`).
- Self-host Geist fonts, check Firefox and Safari, run a contrast audit.
- Try connecting the other 9 agents for real. Test Telegram against the live service. Turn on start at sign-in if wanted.

### 6.9 Task Detail, always in plain words (P1)
Every task has a Detail, and the Detail is written for the owner.

- **Always present.** The server refuses to create a task through `add_tasks` or `create_project` with an empty Detail, and the refusal says why in one line. Tasks that arrive without one (for example from Floorplan import) get a plain default built from the title, flagged so the agent fills it in.
- **Simple, short, non-technical.** One to three short sentences. Say what this task is, and why it matters or what the owner will notice when it is done. No file names, commit ids, function names or acronyms in the Detail. Those go in the task's Files and Links fields, which exist for that.
- **Good and bad:** Good: "People can now open the board on a phone without scrolling sideways." Bad: "Refactor grid CSS to use minmax at max-width 480 in index.html."
- **Shown first.** The dashboard shows the Detail on the card (two lines, tap for more) and at the top of the task dialog, above Files and Links.
- **Instructed.** The MCP instructions gain one rule with the good and bad example above, and `add_tasks` and `update_task` tool descriptions say Detail is required and written for a non-technical reader.
- **Keeps up.** When a task is moved to review, the summary is also plain words ("what you should check"). If the task's meaning changes, the agent updates the Detail.
- **Backfill.** All existing tasks on the CoLoop and OriAde boards get a plain Detail rewrite, starting with this project's 23 tasks, several of which currently lead with commit ids.
- Acceptance: a test proves an empty Detail is refused; a check at 375px shows the Detail on cards without breaking the layout; the owner reads five random tasks and understands each without asking.

## 7. Success measures

- An agent that ignores the gate rule cannot close a gate (already true, keep it true).
- A fresh session starts correctly from get_project alone, in two tool calls.
- Zero drift findings on the OriAde board and its PROGRESS.md at each phase gate.
- The owner reads a checkpoint in under two minutes and replies with one tap.
- 100 percent of tasks have a Detail the owner can read without asking what it means.
- A new vibe coder goes from download to a tracked project in under five minutes with no terminal command beyond starting the board.
- Smoke test stays green and zero runtime dependencies.

## 8. Risks

- **Instruction bloat:** the MCP instructions grow with every rule. Keep hard rules on the server and cap the instruction text.
- **Drift check false positives:** title matching is fuzzy. Return suggestions, never auto-fix.
- **Floorplan schema is pre-1.0:** parse defensively, ignore bad files (already the rule).
- **A blocking checkpoint could stall an unattended agent:** handled by the 30-minute expiry into a reminder (6.2).
- **Required Detail could make agents write filler:** the rule must say what good looks like, and the owner can send a task back for a vague Detail. Review a sample after the first week.
- **Plain-language drift:** copy drifts back toward jargon over time. The Vibe Coder Test is part of every review, and the audit prompt checks it.
- **Existing sessions use old tool text:** open sessions need a restart after each MCP change.
- **Writing into a user's CLAUDE.md:** the Add to project button changes a file the owner may care about. It only appends a marked block, never rewrites the file, and says what it did.

## 9. Plan

Four milestones, each ending in an owner gate:
1. **Owner gates and resume:** "Your call" lock badge, `next` list, required plain Detail (6.9) so every later task is written the new way.
2. **Checkpoints and drift:** checkpoint flow in the dashboard with the 30-minute expiry, `check_drift`.
3. **Setup and skill:** "Add to project" button, repo skill, README rewritten for vibe coders.
4. **Floorplan finish and launch:** Floorplan docs, phone check, review-card changes, landing page rewritten and uploaded to cPanel (when Wale is ready).

## 10. Decisions

Decided:
1. **Scope:** the PRD is the scope, reworked around the vibe coder audience (16 Dec 2026).
2. **Checkpoints block claims, then turn into a reminder after 30 minutes** (16 Dec 2026).
3. **Setup route:** an "Add to project" button (16 Dec 2026).
4. **Landing page host:** cPanel. Wale will say when it is set up (16 Dec 2026).
5. **Task Detail** is required, short and non-technical (16 Dec 2026).

Still open:
1. Checkpoint shape: a new `post_checkpoint` tool, or a `checkpoint` type on `post_update`? Recommendation: a separate `post_checkpoint` tool with plain named fields, because agents fill named fields more reliably than a free-form type, and the tool description can carry the plain-language rules.
