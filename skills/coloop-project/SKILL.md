---
name: coloop-project
description: How to start and build any project tracked on CoLoop (MCP server "coloop"). Use at the start of every session in a project that uses CoLoop, when setting up a new project on CoLoop, and whenever claiming, progressing, finishing or blocking a task, asking the owner a decision, running a CoLoop audit, or reaching a clean stopping point (a finished slice, stage or phase).
---

# Building a project on CoLoop

CoLoop is the owner's project board. The board and the project's progress file (`PROGRESS.md` or similar) are both sources of truth and must always agree. The owner watches the board, so keep it live while you work, not only at the end.

## A. Setting up a new project on CoLoop (once)
1. `list_projects`. If a project's folder matches the working directory, use it. Do not create a duplicate.
2. If none matches: `create_project` with `folder` set to the working directory and a plain name.
3. `set_plan`: short and plain. Overview, architecture, repo map. Base it on the project's spec (PRD or brief), never invent scope.
4. `add_milestone` per phase or stage. Then `add_tasks` under each milestone from the spec's checklist, one task per checkbox.
   - Every task needs a plain `detail`: one to three short sentences in everyday words, written for a non-technical owner (what it is and why it matters). File names, commit ids and code terms go in `files` and `links`, never in the detail. The board refuses tasks without one.
   - Owner gates ("Gate: Phase N passed") are tasks for the owner. Title them "Gate:" or set `owner_gate`.
   - Use `blocked_by` where a build task waits on another task or an outside answer.
   - Set `files` on tasks once known, so audits know where to look.
5. Connect the folder with one step instead of pasting text by hand: run `node mcp.js init` in the project folder (from the co-loop folder, `node mcp.js init "/path/to/project"`), or use the Add to project button on the board's Settings page. It writes a short CoLoop section into the folder's CLAUDE.md (and AGENTS.md if there is one) and is safe to run twice.
6. Note the project id and milestone ids in the progress file so the next session does not have to search.

## B. Session start rule (every session)
1. Read the progress file, then `list_projects` and `get_project` for this project.
2. `get_project` also returns `next` (up to 5 ready tasks), `currentMilestoneId` and `latestCheckpoint`. A fresh session can find its place from these without any handover.
3. Owner notes and directives come first. Act on each, then `fold_note` it.
4. Check `approval.canBuild`. If false, the plan is not approved: do not claim or start tasks. Tell the owner and wait (`ask_owner` with `wait: true` if needed).
5. If the project is paused or archived: stop and tell the owner. Only `post_update`, `ask_owner` and `post_checkpoint` work then.
6. Call `check_drift` with the full text of the progress file as `progress_text`. It compares the checkbox lines with the board and lists mismatches with a suggested fix for each. It only suggests: fix the board or the file yourself before new work.

## C. Working a task
1. `claim_task` before touching it. If another agent holds it, pick another. Never touch an owner gate (a task titled "Gate:" or flagged `owner_gate`): the board refuses claims, changes and deletes on it.
2. `update_task` to `doing`. Raise `progress` (0 to 100) as real steps finish, so the bar moves.
3. Long tasks: `post_update` with `task_id` in plain language every meaningful step, so nothing looks stale.
4. Finished: `update_task` to `review` with a short plain summary and links (files, commit hash, pull request). Set `files`.
   - If `approval.taskDone` is hands-on, everything goes to review and the owner approves. Use `done` only when the project is yolo or nothing needs checking.
5. Stuck: `blocked` with a note naming what is needed.
6. Tick the same item in the progress file at the same moment, with a short note.
7. Call `get_project` between tasks to catch new owner notes.

## D. Decisions, plan changes and gates
- Decisions only the owner can make (money, legal, scope, accounts, anything outside the spec): `ask_owner`. Give two or three options in plain sentences and mark your recommendation. Add `wait: true` when you cannot continue without the answer. Never guess.
- Design or plan changes: update with `set_plan` (edit, do not rewrite from scratch), then add or edit tasks and milestones to match, and log the decision in the progress file.
- New work found mid-task: `add_tasks` under the right milestone, with `blocked_by` if it depends on something.
- Owner gates are never closed by an agent. Move your work to review, post an update saying the gate is ready, and leave the gate alone.

## E. Audits
When the owner says "Audit CoLoop request a_xxx": `get_audit_request`, inspect the named folder yourself (read the code, run the tests), use the plan and each task's `files` as the map, then `submit_audit` with a verdict, findings with file and line, and what you checked. Change no project files during an audit. A plan that does not match the code is a finding.

## F. Clean stopping points and handoffs
A clean stopping point is a finished, tested slice, stage or phase, above all after a long session. The owner wants a break there: a clear picture of progress, and room to ask questions or make tweaks before the next slice, which then starts with fresh context. Prompt for it yourself, without being asked:
1. Stop. Do not start the next slice, even in an automatic mode. Finish the bookkeeping first: tests run, tasks in review, progress file and board in step.
2. Reflect in plain words, short enough to read in two minutes: what now works that did not before, how it was checked, what is not done or not proven, choices you made that the owner may want to change, and what the next slice would do.
3. Post it with `post_checkpoint` (`what_works`, `how_checked`, `not_done`, `choices`, `whats_next`). It appears under "Needs you" with Carry on and Start a fresh session. Also say it in chat if the owner is present, invite questions and tweaks, and recommend a fresh session.
4. An open checkpoint blocks `claim_task` on the project for up to 30 minutes, unless the owner turned the checkpoint pause off. So stop and wait for the answer. Read it later in `get_project` (`latestCheckpoint`). In an unattended session, `post_checkpoint` is how you leave the reflection, then stop.
5. Answer questions and make tweaks in this session, while the context is here. A bigger change of plan goes into the spec, the board and the handover.
6. If the owner chooses a fresh session, a handover is optional, because `get_project` already shows where to start. If you write one, keep it short: the CoLoop project id, the milestone id and the next task ids, and tell the new session to run the session start rule (B) first. If the owner would rather carry on here, carry on.
Do not do this in the middle of a task, after small edits, or again at the same stopping point once the owner has passed on it.

## Anti-patterns
- Rolling straight from one finished slice into the next without a checkpoint (F).
- Working on a task without claiming it, or leaving progress at 0 while working.
- Ticking the progress file but not the board, or the reverse. Skipping `check_drift` at session start.
- Writing a task detail full of file names and jargon instead of plain words.
- Touching, closing or working around an owner gate, or marking done when the project is hands-on.
- Starting work while `canBuild` is false.
- Writing a fresh plan over an existing one.
- Asking the owner in chat about something that should be an `ask_owner` on the board (in an unattended session).
