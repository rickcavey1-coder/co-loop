// CoLoop MCP bridge for AI agents (stdio, zero dependencies). Settings on the board shows how to connect each one.
// Claude Code:  claude mcp add coloop -s user -- node "/path/to/co-loop/mcp.js"
const BASE = process.env.COLOOP_URL || 'http://localhost:4477';
const ACTOR = process.env.COLOOP_AGENT || 'Claude Code';
const TOKEN = process.env.COLOOP_TOKEN || '';
const POLL_MS = Number(process.env.COLOOP_POLL_MS) || 3000;
const WAIT_MS = Number(process.env.COLOOP_WAIT_MS) || 10 * 60 * 1000;

const headers = { 'Content-Type': 'application/json', 'X-Coloop-Actor': encodeURIComponent(ACTOR),
  ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}) };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// If the board is local and not running, start it in the background and wait for it.
async function ensureServer() {
  const { spawn } = require('child_process');
  const path = require('path');
  spawn(process.execPath, [path.join(__dirname, 'server.js')], { detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, COLOOP_PORT: new URL(BASE).port || '4477' } }).unref();
  for (let i = 0; i < 20; i++) {
    await sleep(200);
    try { await fetch(BASE + '/api/state', { headers }); return; } catch { /* not up yet */ }
  }
}

async function api(method, path, body) {
  const opts = { method, headers, body: method === 'GET' ? undefined : JSON.stringify({ ...body, actor: ACTOR }) };
  let r;
  try { r = await fetch(BASE + path, opts); } catch (e) {
    if (!/localhost|127\.0\.0\.1/.test(BASE)) throw e;
    await ensureServer();
    r = await fetch(BASE + path, opts);
  }
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

const priority = { type: 'string', enum: ['low', 'med', 'high'] };
const refProps = {
  milestone_id: { type: 'string', description: 'Milestone id from get_project (project.milestones). Empty string removes it.' },
  blocked_by: { type: 'array', items: { type: 'string' }, description: 'Task ids this task is waiting on' },
  files: { type: 'array', items: { type: 'string' }, description: 'Repo files this task touches or will touch (relative paths). The auditor starts from these.' },
};
const taskSchema = { type: 'object', properties: {
  title: { type: 'string' }, detail: { type: 'string' }, priority, agent: { type: 'string' },
  owner_gate: { type: 'boolean', description: 'Mark this as an owner gate: a decision or sign-off only the owner can claim, change, close or delete. Titles starting "Gate:" are flagged automatically.' }, ...refProps }, required: ['title'] };

function toApi({ milestone_id, blocked_by, owner_gate, block_reason, ...rest }) {
  if (owner_gate !== undefined) rest.ownerGate = owner_gate;
  if (milestone_id !== undefined) rest.milestoneId = milestone_id;
  if (blocked_by !== undefined) rest.blockedBy = blocked_by;
  if (block_reason !== undefined) rest.blockNote = block_reason;
  return rest;
}

async function waitForPlan(projectId) {
  const end = Date.now() + WAIT_MS;
  while (Date.now() < end) {
    await sleep(POLL_MS);
    let r;
    try { r = await api('GET', `/api/projects/${projectId}/plan`); } catch (e) {
      if (/not found/.test(e.message)) throw e;
      continue; // the board may be restarting
    }
    if (r.approval.canBuild) return { approved: true, message: 'The owner approved the plan. Break it into milestones and tasks, then start.' };
  }
  return { approved: false, message: 'Not approved yet. Stop here. Check get_project later (approval.canBuild).' };
}

async function waitForAnswer(projectId, noteId) {
  const end = Date.now() + WAIT_MS;
  while (Date.now() < end) {
    await sleep(POLL_MS);
    let view;
    try { view = await api('GET', `/api/projects/${projectId}?poll=${noteId}`); } catch (e) {
      if (/not found/.test(e.message)) throw e;
      continue; // the board may be restarting
    }
    const n = view.notes.find((x) => x.id === noteId);
    if (!n || n.status === 'withdrawn') return { answered: false, note_id: noteId, message: 'The question was withdrawn.' };
    if (n.status !== 'open') return { answered: true, note_id: noteId, answer: n.response, project_status: view.project.status };
  }
  return { answered: false, note_id: noteId, message: 'no answer yet. Check get_project later.' };
}

const tools = {
  list_projects: {
    description: 'List all CoLoop projects with status and task progress. Use this to find a project id.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const s = await api('GET', '/api/state');
      return s.projects.map((p) => {
        const ts = s.tasks.filter((t) => t.projectId === p.id);
        const open = s.notes.filter((n) => n.projectId === p.id && n.status === 'open' && n.from === 'me').length;
        return { id: p.id, name: p.name, status: p.status, goal: p.goal, folder: p.folder || '',
          progress: `${ts.filter((t) => t.status === 'done').length}/${ts.length} done`, unread_notes_from_owner: open };
      });
    },
  },
  create_project: {
    description: 'Start a new project on the CoLoop board with a goal and an initial breakdown of tasks.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, goal: { type: 'string' },
      folder: { type: 'string', description: 'Absolute path of the repo or folder this project lives in (your working directory)' },
      tasks: { type: 'array', items: taskSchema } }, required: ['name'] },
    run: (a) => api('POST', '/api/projects', a),
  },
  get_project: {
    description: 'Read one project: its plan, tasks, milestones, the owner\'s notes and directives, answers to your questions and recent activity. The approval field says whether you may build now (canBuild) and how finished tasks are handled. It also returns next (up to 5 ready tasks to start with), currentMilestoneId and latestCheckpoint, so a fresh session only needs list_projects and get_project to know where to begin. Call this before starting work and between tasks. If status is "paused" or "archived", stop work and tell the user.',
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' } }, required: ['project_id'] },
    run: (a) => api('GET', `/api/projects/${a.project_id}`),
  },
  set_plan: {
    description: 'Write or update the project plan that the owner reads on the project page and the auditor reads before auditing. Keep it short, plain and in markdown. overview: what the project is and who it is for, a few lines. architecture: how it is built (parts, data flow, key choices), short. repo_map: a short table or list of the main folders and files and what each is for. If the project has no plan, write one before you create milestones and tasks. If one exists, send only the parts that changed. The plan may need the owner\'s approval first (see approval in get_project). Set wait to true to wait for approval.',
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' },
      overview: { type: 'string' }, architecture: { type: 'string' }, repo_map: { type: 'string' },
      wait: { type: 'boolean', description: 'If the plan needs approval, wait up to about 10 minutes for the owner' } }, required: ['project_id'] },
    run: async ({ project_id, repo_map, wait, ...rest }) => {
      const body = { ...rest }; if (repo_map !== undefined) body.repoMap = repo_map;
      const r = await api('PUT', `/api/projects/${project_id}/plan`, body);
      if (r.approval.canBuild) return { ...r, message: 'Plan saved. You can break it into milestones and tasks and start.' };
      return wait ? { ...r, ...(await waitForPlan(project_id)) } : { ...r, message: r.approval.message };
    },
  },
  add_tasks: {
    description: 'Add one or more tasks to a project. Every task needs a detail: one to three short, plain sentences for a non-technical owner. The board refuses tasks without one.',
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, tasks: { type: 'array', items: taskSchema } }, required: ['project_id', 'tasks'] },
    run: (a) => api('POST', `/api/projects/${a.project_id}/tasks`, { tasks: a.tasks.map(toApi) }),
  },
  add_milestone: {
    description: 'Add a milestone to a project. Then set milestone_id on tasks to group them under it.',
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, title: { type: 'string' }, order: { type: 'number' } }, required: ['project_id', 'title'] },
    run: ({ project_id, ...rest }) => api('POST', `/api/projects/${project_id}/milestones`, rest),
  },
  claim_task: {
    description: 'Claim a task before working on it, so other agents leave it alone. Fails if another agent claimed it in the last 2 hours, or while the owner has a checkpoint waiting.',
    inputSchema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'] },
    run: (a) => api('POST', `/api/tasks/${a.task_id}/claim`, {}),
  },
  update_task: {
    description: 'Change a task: status (todo, doing, review, done, blocked), title, detail, priority, and an optional short progress note. Set progress (0 to 100) as you work on a task in doing. When the task is finished, move it to "review": it then sits in the Done column with Approve and Back buttons for the owner. Send a summary of what changed and links to the evidence.',
    inputSchema: { type: 'object', properties: { task_id: { type: 'string' },
      status: { type: 'string', enum: ['todo', 'doing', 'review', 'done', 'blocked'] },
      title: { type: 'string' }, detail: { type: 'string' }, priority,
      progress: { type: 'number', description: 'How far along a task in doing is, 0 to 100. The board shows it as a progress bar. Update it as you work.' },
      note: { type: 'string', description: 'Short progress note shown in the activity feed' },
      block_reason: { type: 'string', description: 'When status is blocked: why, in one or two plain sentences. The owner sees it on the task card. The board clears it when the task leaves blocked.' },
      summary: { type: 'string', description: 'What the owner should check, in plain language. Send it when moving to review.' },
      links: { type: 'array', items: { type: 'string' }, description: 'File paths, commit ids or pull request URLs to check' },
      ...refProps }, required: ['task_id'] },
    run: ({ task_id, ...rest }) => api('PATCH', `/api/tasks/${task_id}`, toApi(rest)),
  },
  post_update: {
    description: 'Post a short plain-language progress update to the project activity feed. Pass task_id to show the task is still moving.',
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, text: { type: 'string' }, task_id: { type: 'string' } }, required: ['project_id', 'text'] },
    run: (a) => api('POST', `/api/projects/${a.project_id}/events`, { text: a.text, taskId: a.task_id }),
  },
  fold_note: {
    description: 'After acting on an owner note or directive, mark it folded in and say in one line what changed.',
    inputSchema: { type: 'object', properties: { note_id: { type: 'string' }, response: { type: 'string' } }, required: ['note_id', 'response'] },
    run: (a) => api('PATCH', `/api/notes/${a.note_id}`, { status: 'folded', response: a.response }),
  },
  list_audit_requests: {
    description: 'List audit requests waiting for an auditor (status requested). Pass auditor to see only those addressed to you or to any agent.',
    inputSchema: { type: 'object', properties: { auditor: { type: 'string', description: 'Your name, for example Codex or Hermes' } } },
    run: (a) => api('GET', `/api/audits?status=requested${a.auditor ? '&auditor=' + encodeURIComponent(a.auditor) : ''}`),
  },
  get_audit_request: {
    description: 'Read an audit request the owner made: the task or project to audit, the summary and links the working agent left, the folder to inspect and any focus notes. Inspect the repo yourself, then call submit_audit.',
    inputSchema: { type: 'object', properties: { audit_id: { type: 'string' } }, required: ['audit_id'] },
    run: (a) => api('GET', `/api/audits/${a.audit_id}`),
  },
  submit_audit: {
    description: 'Submit your audit. Give a verdict (pass, notes for pass with notes, fail), a short summary, findings (severity critical/high/medium/low/info, title, detail, file, line) and the list of things you checked. CoLoop builds the report page from this and returns its path.',
    inputSchema: { type: 'object', properties: { audit_id: { type: 'string' },
      verdict: { type: 'string', enum: ['pass', 'notes', 'fail'] }, summary: { type: 'string' },
      findings: { type: 'array', items: { type: 'object', properties: { severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'] },
        title: { type: 'string' }, detail: { type: 'string' }, file: { type: 'string' }, line: { type: 'number' } }, required: ['title'] } },
      checked: { type: 'array', items: { type: 'string' }, description: 'What you looked at or ran, one line each' } }, required: ['audit_id', 'verdict'] },
    run: ({ audit_id, ...rest }) => api('POST', `/api/audits/${audit_id}/submit`, rest),
  },
  ask_owner: {
    description: 'Ask the owner a question. It appears under "Needs you" on the dashboard. Give two or three options in plain sentences and mark your recommendation, so the owner can pick instead of typing (they can still write their own answer). One decision per question. Set wait to true when you cannot continue without the answer: the call then waits up to about 10 minutes and returns it. Otherwise check get_project later.',
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, question: { type: 'string', description: 'One or two plain lines: what happens today and what is being decided' },
      options: { type: 'array', maxItems: 4, description: 'Two or three answers the owner can pick. Never include Decide later, the board adds it.', items: { type: 'object', properties: { label: { type: 'string', description: 'A plain sentence saying what would happen' }, detail: { type: 'string', description: 'Optional: one short line on the trade-off' } }, required: ['label'] } },
      recommended: { type: 'string', description: 'The label of the option you recommend. Shown as a tag, never preselected.' },
      if_later: { type: 'string', description: 'What waiting would hold up, shown beside Decide later' }, wait: { type: 'boolean' } }, required: ['project_id', 'question'] },
    run: async (a) => {
      const n = await api('POST', `/api/projects/${a.project_id}/notes`, { kind: 'question', from: 'agent', body: a.question, options: a.options, recommended: a.recommended, if_later: a.if_later });
      return a.wait ? waitForAnswer(a.project_id, n.id) : n;
    },
  },
  post_checkpoint: {
    description: 'Stop at a clean stopping point and hand the owner a short plain reflection. It appears under "Needs you" with two buttons: Carry on and Start a fresh session. Until the owner answers (up to 30 minutes), claim_task is refused on this project, unless the owner turned the checkpoint pause off for it. After posting, stop. Check get_project (latestCheckpoint) for the answer. Allowed on a paused project.',
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' },
      what_works: { type: 'string', description: 'What now works, in plain words' },
      how_checked: { type: 'string', description: 'How you checked it (tests, a run, a look at the screen)' },
      not_done: { type: 'string', description: 'What is not done or not proven yet' },
      choices: { type: 'string', description: 'Choices the owner may want to change' },
      whats_next: { type: 'string', description: 'What comes next if the owner says carry on' } }, required: ['project_id', 'what_works', 'whats_next'] },
    run: ({ project_id, ...rest }) => api('POST', `/api/projects/${project_id}/checkpoints`, rest),
  },
  check_drift: {
    description: 'Compare your progress file (PROGRESS.md or similar) with the board. Send the whole text of the file as progress_text. It reads the checkbox lines (- [ ] and - [x]) and matches tasks by id (t_xxxxxx) or by title. It returns a list of mismatches (a task ticked in one but not the other, a task missing on either side, or the plan changed) with a suggested fix for each. It changes nothing: you fix the board or the file yourself. Pass plan_version if your notes record which plan version you last read.',
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' },
      progress_text: { type: 'string', description: 'The full contents of the progress file' },
      plan_version: { type: 'number', description: 'Optional: the plan version your notes were written against' } }, required: ['project_id', 'progress_text'] },
    run: ({ project_id, progress_text, plan_version }) => api('POST', `/api/projects/${project_id}/drift`, { progress: progress_text, plan_version }),
  },
};

const INSTRUCTIONS = `CoLoop is the owner's project board. Keep it current as you work:
1. At the start, call list_projects. Use the project whose folder matches your working directory. If none matches, create_project with a task breakdown and folder set to your working directory. To connect a project folder in one step, the owner can run node mcp.js init in it or press Add to project on the Settings page: it finds or starts the project and writes a short CoLoop section into the folder's CLAUDE.md. It is safe to run twice.
2. Call get_project before work and between tasks. Its next list, currentMilestoneId and latestCheckpoint tell a fresh session where to start. Act on open owner notes and directives first, then fold_note each one. If the project is paused or archived, stop and tell the user. Writes are refused then, except post_update, ask_owner and post_checkpoint.
3. Call claim_task before you work on a task. If another agent holds it, pick another one.
4. Move tasks with update_task (doing when you start, blocked with a note if stuck). While a task is in doing, keep its progress (0 to 100) up to date so the board's progress bar grows. When it is finished, move it to review with a short summary and links (files, commit, pull request): the owner then approves it or sends it back. Use done only when nothing needs checking.
5. Post short plain-language updates with post_update, with task_id on long tasks so they do not look stale.
6. Use ask_owner for decisions only the owner can make. Add wait: true if you cannot continue without the answer. Whenever you can, give options (two or three plain sentences, your recommendation marked) so the owner picks instead of typing.
7. Use add_milestone and milestone_id to group larger work, and blocked_by when one task waits on another.
8. Audits: if the owner asks you to audit something ("Audit CoLoop request a_xxx"), call get_audit_request, inspect the folder it names yourself (read the code, run the tests), then call submit_audit with a verdict, findings with file and line, and what you checked. Do not change the project's files while auditing. The audit request includes the project plan: use it and each task's files as a map of where to look, then verify against the real code. A plan that does not match the code is a finding.
9. Plan: get_project shows the plan and an approval field. If the project has no plan, write one first with set_plan (short and plain: overview, architecture, repo map), then add milestones and tasks to match. If a plan exists, read it and update it with set_plan when the design changes. Do not rewrite it from scratch. If approval.canBuild is false the owner has not approved the plan yet: do not claim or start tasks, tell the user, and use set_plan or ask_owner with wait: true to wait. Set files on tasks (the repo files they touch) so audits can start there.
10. Owner gates (tasks titled "Gate:" or flagged owner_gate) belong to the owner: the board refuses agent claims, changes and deletes on them. Finish the work behind a gate, move your tasks to review, post an update saying the gate is ready, and leave the gate itself alone.
11. If approval.taskDone is hands-on, finished tasks always go to review and the owner approves them, even if you send done. If it is yolo, you may move finished tasks straight to done.
12. Project map (optional): if the Floorplan skill is available in your agent, run it once after set_plan so the project has a map, and refresh it after you finish a task. If the project folder has a floorplan/ folder, CoLoop imports its plan, questions and recent work by itself, so do not copy them in by hand. If Floorplan is not available, carry on without it: CoLoop draws a simple map from your repo map.
12. Keep the board and the project's own progress file (PROGRESS.md or similar) in step. At the start of a session compare them and fix any drift before new work: call check_drift with the contents of the progress file and fix each mismatch it lists. Tick a task in both at the same moment. When the plan changes, update it with set_plan and edit the tasks to match.
13. Clean stopping points: when a slice, stage or phase is finished and tested, above all after a long session, stop before starting the next one, even in an automatic mode. Finish the bookkeeping, then give the owner a short plain reflection: what now works, how it was checked, what is not done or not proven, choices they may want to change, and what comes next. Invite questions and tweaks, and recommend a fresh session. Post the same reflection to the board with post_checkpoint (what_works, how_checked, not_done, choices, whats_next). The owner answers Carry on or Start a fresh session. Until they do, claim_task is refused on the project (for up to 30 minutes, and never if the owner turned the checkpoint pause off), so stop and wait. Read the answer in get_project (latestCheckpoint). In an unattended session, post_checkpoint is how you leave the reflection, then stop. Do not do this mid-task or after small edits.
14. When you hand work to a fresh session, put the project id, the milestone id and the next task ids in the handover, and tell the new session to start with list_projects and get_project.
15. Every task needs a detail, and the board refuses a task without one. Write it for a non-technical owner: one to three short sentences saying what the task is and why it matters, in everyday words. Put file names, commit ids and code terms in files and links, never in the detail. Good: "Adds a simple login page so people can sign in with their email." Bad: "Refactor auth middleware, see a3f9c1e in src/auth.js." Write the review summary in the same plain style.`;

function reply(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'); }
function fail(id, code, message) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n'); }

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    // Tell the board which app connected. Best effort: a board that is down is started by the first tool call.
    if (params?.clientInfo?.name) headers['X-Coloop-Client'] = encodeURIComponent(params.clientInfo.name);
    fetch(BASE + '/api/state', { headers, signal: AbortSignal.timeout(2000) }).then((r) => r.arrayBuffer()).catch(() => {});
    return reply(id, { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} },
      serverInfo: { name: 'coloop', version: '1.0.0' }, instructions: INSTRUCTIONS });
  }
  if (id === undefined) return; // notifications
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') {
    return reply(id, { tools: Object.entries(tools).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })) });
  }
  if (method === 'tools/call') {
    const t = tools[params?.name];
    if (!t) return fail(id, -32602, 'Unknown tool');
    try {
      const out = await t.run(params.arguments || {});
      return reply(id, { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
    } catch (e) {
      const down = e.message === 'fetch failed' || e.cause?.code === 'ECONNREFUSED';
      const msg = down ? `CoLoop is not reachable at ${BASE}. Ask the owner to start it (node server.js in the co-loop folder).` : `CoLoop error: ${e.message}`;
      return reply(id, { isError: true, content: [{ type: 'text', text: msg }] });
    }
  }
  return fail(id, -32601, 'Method not found');
}

// node mcp.js init [folder]: connect a project folder to CoLoop in one step, then exit. Normal MCP use is unchanged.
async function init(arg) {
  const fs = require('fs');
  const path = require('path');
  const { setupFolder, findProjectByFolder, summarize } = require('./setup');
  const folder = path.resolve(arg || process.cwd());
  let isDir = false;
  try { isDir = fs.statSync(folder).isDirectory(); } catch { /* missing */ }
  if (!isDir) { console.error(`That folder does not exist: ${folder}`); return 1; }
  let p, created = false;
  try {
    const s = await api('GET', '/api/state');
    p = findProjectByFolder(s.projects, folder);
    if (!p) {
      p = (await api('POST', '/api/projects', { name: path.basename(folder) || folder, goal: 'Tracked on CoLoop.', folder })).project;
      created = true;
    }
  } catch (e) {
    const down = e.message === 'fetch failed' || e.cause?.code === 'ECONNREFUSED';
    console.error(down ? `CoLoop is not reachable at ${BASE}. Start it with node server.js in the co-loop folder, then try again.` : `CoLoop error: ${e.message}`);
    return 1;
  }
  const r = setupFolder(folder, { projectId: p.id, projectName: p.name });
  if (!r.ok) { console.error(r.error); return 1; }
  console.log(summarize(r.files));
  console.log(`Project: ${p.name} (${p.id}), ${created ? 'just started on the board' : 'already on the board'}.`);
  console.log('If your agent was already open in this folder, restart your agent so it loads CoLoop. If it is not connected to CoLoop yet, open Settings on the board.');
  return 0;
}

if (process.argv[2] === 'init') {
  init(process.argv[3]).then((code) => process.exit(code), (e) => { console.error(`CoLoop error: ${e.message}`); process.exit(1); });
} else {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) { try { handle(JSON.parse(line)); } catch { /* ignore bad line */ } }
    }
  });
}
