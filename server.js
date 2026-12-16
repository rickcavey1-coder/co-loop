// CoLoop server. Zero dependencies. Run: node server.js  (http://localhost:4477)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn: spawnProc } = require('child_process');
const VERSION = require('./package.json').version;
const floorplan = require('./floorplan');
const setup = require('./setup');

const PORT = process.env.COLOOP_PORT || 4477;
const HOST = process.env.COLOOP_HOST || '127.0.0.1';
const TOKEN = process.env.COLOOP_TOKEN || '';
const TG_TOKEN = process.env.COLOOP_TG_TOKEN || '';
const TG_CHAT = process.env.COLOOP_TG_CHAT || '';
const TG_API = process.env.COLOOP_TG_API || 'https://api.telegram.org';
const DATA_DIR = process.env.COLOOP_DATA || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'coloop.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const PUBLIC = path.join(__dirname, 'public');
// Where the start-at-sign-in shortcut lives. COLOOP_STARTUP_DIR lets tests use a temp folder.
const STARTUP_DIR = process.env.COLOOP_STARTUP_DIR
  || (process.env.APPDATA ? path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup') : '');
const STARTUP_LINK = path.join(STARTUP_DIR, 'CoLoop.lnk');

if (!['127.0.0.1', 'localhost', '::1'].includes(HOST) && !TOKEN) {
  console.error(`Refusing to listen on ${HOST} without COLOOP_TOKEN. Set a token, or remove COLOOP_HOST.`);
  process.exit(1);
}

const STATUSES = ['todo', 'doing', 'review', 'done', 'blocked'];
const P_STATUSES = ['active', 'paused', 'done', 'archived'];
const PRIORITIES = ['low', 'med', 'high'];
const AUDIT_STATUSES = ['requested', 'submitted', 'cancelled'];
const VERDICTS = ['pass', 'notes', 'fail'];
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
const GATE_MODES = ['yolo', 'hands-on'];
const GATE_TITLE = /^\s*gate:/i;
const PLAN_STATUSES = ['draft', 'approved'];
const PLAN_FIELDS = ['overview', 'architecture', 'repoMap'];
const PLAN_MAX = 20000, PLAN_HISTORY = 4;
const DAY = 864e5, CLAIM_MS = 2 * 3600e3, PRESENCE_THROTTLE = 30e3;
// A checkpoint pauses new claims for this long, then stays on the board as a reminder. Fractions of a minute are fine (tests use them).
const CHECKPOINT_MS = (Number(process.env.COLOOP_CHECKPOINT_MINUTES) > 0 ? Number(process.env.COLOOP_CHECKPOINT_MINUTES) : 30) * 60e3;
const CHECKPOINT_ANSWERS = ['Carry on', 'Start a fresh session'];

const now = () => new Date().toISOString();
const STARTED = now();
const id = (p) => p + '_' + Math.random().toString(36).slice(2, 8);

// Additive migration: old stores load unchanged, new fields get defaults.
function migrate(raw) {
  const d = Object.assign({ projects: [], tasks: [], notes: [], events: [] }, raw);
  for (const p of d.projects) {
    p.milestones = p.milestones || [];
    p.lastAgentAt = p.lastAgentAt || null;
    p.deletedAt = p.deletedAt || null;
    p.plan = p.plan || null;
    // Checkpoint pause: hands-on holds new claims until the owner answers, yolo only shows the checkpoint under Needs you.
    p.checkpointMode = GATE_MODES.includes(p.checkpointMode) ? p.checkpointMode : 'hands-on';
    if (p.plan) {
      for (const k of PLAN_FIELDS) p.plan[k] = String(p.plan[k] || '');
      p.plan.status = PLAN_STATUSES.includes(p.plan.status) ? p.plan.status : 'draft';
      p.plan.version = Number(p.plan.version) || 1;
      p.plan.seenVersion = Number(p.plan.seenVersion) || 0;
      p.plan.history = Array.isArray(p.plan.history) ? p.plan.history.slice(-PLAN_HISTORY) : [];
    }
  }
  for (const t of d.tasks) {
    t.files = Array.isArray(t.files) ? t.files : [];
    t.summary = t.summary || '';
    t.blockNote = t.status === 'blocked' && typeof t.blockNote === 'string' ? t.blockNote.slice(0, 1000) : '';
    t.progress = Number.isFinite(t.progress) ? t.progress : 0;
    t.links = t.links || [];
    t.milestoneId = t.milestoneId || null;
    t.blockedBy = t.blockedBy || [];
    t.claimedAt = t.claimedAt || null;
    t.deletedAt = t.deletedAt || null;
    if (!t.statusAt) {
      const moved = d.events.filter((e) => e.taskId === t.id && e.text.endsWith(` to ${t.status}`)).pop();
      t.statusAt = moved ? moved.createdAt : t.updatedAt;
    }
  }
  for (const n of d.notes) n.seenAt = n.seenAt || null;
  d.audits = Array.isArray(d.audits) ? d.audits : [];
  // Owner gates: tasks only the owner may change. Older tasks titled "Gate: ..." are flagged once.
  for (const t of d.tasks) if (t.ownerGate === undefined) t.ownerGate = GATE_TITLE.test(t.title || '');
  // Approval gates: YOLO lets agents carry on, Hands-On waits for the owner. onboarded is the first-run welcome.
  const s = d.settings && typeof d.settings === 'object' ? d.settings : {}, a = s.approval || {};
  d.settings = { onboarded: s.onboarded === true, approval: {
    taskDone: GATE_MODES.includes(a.taskDone) ? a.taskDone : 'hands-on',
    planStart: GATE_MODES.includes(a.planStart) ? a.planStart : 'hands-on' } };
  // Agents that have talked to the board. Older stores are seeded from the activity history.
  if (!Array.isArray(d.agents)) {
    const last = new Map();
    for (const e of d.events) if (e.actor && !['me', 'agent'].includes(e.actor)) last.set(e.actor, e.createdAt);
    d.agents = [...last].map(([name, lastSeenAt]) => ({ name, client: '', lastSeenAt }));
  }
  return d;
}

fs.mkdirSync(DATA_DIR, { recursive: true });
let db = migrate(fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) : {});

const clients = new Set();
let saveTimer = null;
function flush() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 50);
  for (const res of clients) res.write('data: change\n\n');
}

/* backups and purge */
const lagosDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
function backup() {
  if (saveTimer) flush();
  if (!fs.existsSync(DB_FILE)) return;
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  fs.copyFileSync(DB_FILE, path.join(BACKUP_DIR, `coloop-${lagosDay()}.json`));
  const files = fs.readdirSync(BACKUP_DIR).filter((f) => /^coloop-\d{4}-\d\d-\d\d\.json$/.test(f)).sort();
  for (const f of files.slice(0, -7)) fs.unlinkSync(path.join(BACKUP_DIR, f));
}
function purge() {
  const old = (x) => x.deletedAt && Date.now() - new Date(x.deletedAt) > 30 * DAY;
  const gone = new Set(db.projects.filter(old).map((p) => p.id));
  const goneTasks = new Set(db.tasks.filter((t) => old(t) || gone.has(t.projectId)).map((t) => t.id));
  if (!gone.size && !goneTasks.size) return;
  db.projects = db.projects.filter((p) => !gone.has(p.id));
  db.tasks = db.tasks.filter((t) => !goneTasks.has(t.id));
  db.notes = db.notes.filter((n) => !gone.has(n.projectId));
  db.audits = db.audits.filter((a) => !gone.has(a.projectId));
  db.events = db.events.filter((e) => !gone.has(e.projectId));
  for (const t of db.tasks) t.blockedBy = t.blockedBy.filter((x) => !goneTasks.has(x));
  save();
}
function daily() {
  try { backup(); purge(); } catch (e) { console.error('daily maintenance failed:', e.message); }
}

/* notifications: silent unless both Telegram variables are set */
function notify(text) {
  if (!TG_TOKEN || !TG_CHAT) return;
  fetch(`${TG_API}/bot${TG_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: TG_CHAT, text }), signal: AbortSignal.timeout(10000) })
    .catch((e) => console.error('Telegram send failed:', e.cause?.code || e.name));
}

/* helpers */
function log(projectId, actor, text, taskId) {
  db.events.push({ id: id('e'), projectId, taskId: taskId || null, actor: actor || 'me', text, createdAt: now() });
  if (db.events.length > 3000) db.events = db.events.slice(-3000);
}
const liveProject = (pid) => db.projects.find((x) => x.id === pid && !x.deletedAt);
const liveTask = (tid) => db.tasks.find((x) => x.id === tid && !x.deletedAt && liveProject(x.projectId));
const liveTasks = (pid) => db.tasks.filter((t) => t.projectId === pid && !t.deletedAt);
function touch(projectId) {
  const p = liveProject(projectId);
  if (p) p.updatedAt = now();
}
// Any request from an agent on a project counts as presence. Throttled so polling does not spam saves.
function presence(p, actor) {
  if (actor === 'me' || !p) return;
  if (p.lastAgentAt && Date.now() - new Date(p.lastAgentAt) < PRESENCE_THROTTLE) return;
  p.lastAgentAt = now();
  save();
}
// Every bridge request names its agent (and newer bridges the MCP client app), which drives "connected" in Settings.
function seenAgent(name, client) {
  if (!name || name === 'me') return;
  name = name.slice(0, 80); client = client.slice(0, 80);
  let a = db.agents.find((x) => x.name === name && x.client === client)
    || (client && db.agents.find((x) => x.name === name && !x.client))
    || (!client && db.agents.find((x) => x.name === name));
  if (a && (!client || a.client === client) && Date.now() - new Date(a.lastSeenAt) < PRESENCE_THROTTLE) return;
  if (!a) db.agents.push(a = { name, client: '' });
  if (client) a.client = client;
  a.lastSeenAt = now();
  db.agents = db.agents.sort((x, y) => y.lastSeenAt.localeCompare(x.lastSeenAt)).slice(0, 50);
  save();
}
// Agents cannot write to a paused or archived project. Updates and questions are always allowed.
function locked(p, actor) {
  if (actor === 'me' || !['paused', 'archived'].includes(p.status)) return null;
  return [409, { error: `Project "${p.name}" is ${p.status}. Stop work on it and tell the user. Only post_update, ask_owner and post_checkpoint are allowed.` }];
}
const toLinks = (v) => (Array.isArray(v) ? v : v ? [v] : []).map((x) => String(x).trim()).filter(Boolean);

/* checkpoints: an agent stops at a clean stopping point and the owner answers Carry on or Start a fresh session */
const CP_FIELDS = [['what_works', 'whatWorks'], ['how_checked', 'howChecked'], ['not_done', 'notDone'], ['choices', 'choices'], ['whats_next', 'whatsNext']];
const checkpointsOf = (p) => db.notes.filter((n) => n.projectId === p.id && n.kind === 'checkpoint' && n.status !== 'withdrawn');
const checkpointBlocking = (n) => Date.now() - new Date(n.createdAt) < CHECKPOINT_MS;
// The checkpoint (if any) that stops agents from claiming tasks right now.
function checkpointBlock(p, actor) {
  if (actor === 'me' || p.checkpointMode === 'yolo') return null;
  const n = checkpointsOf(p).find((x) => x.status === 'open' && checkpointBlocking(x));
  if (!n) return null;
  return [409, { error: `The owner has a checkpoint waiting on "${p.name}". Stop and tell them, then wait until they choose Carry on or Start a fresh session. Do not start another task.` }];
}
function checkpointView(n) {
  const open = n.status === 'open';
  return { id: n.id, status: n.status, actor: n.actor, createdAt: n.createdAt, ...n.checkpoint,
    answer: n.answer || null, blocking: open && checkpointBlocking(n), reminder: open && !checkpointBlocking(n) };
}

function dependsOn(fromId, targetId, seen = new Set()) {
  if (fromId === targetId) return true;
  if (seen.has(fromId)) return false;
  seen.add(fromId);
  const t = db.tasks.find((x) => x.id === fromId);
  return !!t && t.blockedBy.some((x) => dependsOn(x, targetId, seen));
}
function checkRefs(projectId, b, selfId) {
  const p = liveProject(projectId);
  if (b.milestoneId && !p.milestones.some((m) => m.id === b.milestoneId)) return `milestone ${b.milestoneId} is not in this project`;
  if (b.blockedBy !== undefined) {
    if (!Array.isArray(b.blockedBy)) return 'blockedBy must be a list of task ids';
    for (const x of b.blockedBy) {
      if (!liveTasks(projectId).some((t) => t.id === x)) return `task ${x} is not in this project`;
      if (selfId && dependsOn(x, selfId)) return 'that dependency would create a loop';
    }
  }
  return null;
}
function unblockDependents(done, actor) {
  for (const t of liveTasks(done.projectId)) {
    if (t.status === 'done' || !t.blockedBy.includes(done.id)) continue;
    const waiting = t.blockedBy.some((x) => { const d = liveTask(x); return d && d.status !== 'done'; });
    if (!waiting) log(t.projectId, actor, `"${t.title}" is unblocked, nothing left to wait on`, t.id);
  }
}
function notifyStatus(t, actor) {
  if (actor === 'me' || !['review', 'blocked'].includes(t.status)) return;
  const p = liveProject(t.projectId);
  notify(t.status === 'review' ? `CoLoop: "${t.title}" is ready for your check (${p.name}).` : `CoLoop: "${t.title}" is blocked (${p.name}).`);
}

/* Questions can come with ready-made answers so the owner picks instead of typing. */
function cleanChoices(b) {
  const opts = (Array.isArray(b.options) ? b.options : []).slice(0, 4).map((o) => {
    const x = typeof o === 'string' ? { label: o } : o || {};
    return { label: String(x.label || '').trim().slice(0, 200), detail: String(x.detail || '').trim().slice(0, 400) };
  }).filter((o) => o.label);
  if (!opts.length) return {};
  const rec = String(b.recommended || '').trim().toLowerCase();
  const hit = opts.find((o) => o.label.toLowerCase() === rec);
  return { options: opts, recommended: hit ? hit.label : '', ifLater: String(b.if_later || '').trim().slice(0, 300) };
}
/* Plain-words rule: agents may not add a task without a Detail the owner can read. */
const NEEDS_DETAIL = 'Every task needs a detail: one to three short, plain sentences saying what it is and why it matters, with no file names or commit ids. Add it and try again.';
function detailRefusal(list, actor) {
  if (actor === 'me') return null;
  const bad = list.find((t) => !String((t && t.detail) || '').trim());
  return bad ? [400, { error: `${NEEDS_DETAIL} Task: "${String(bad.title || 'Untitled task').slice(0, 80)}"` }] : null;
}
const FP_DETAIL = 'Came from your project map. The agent will explain it in plain words when it picks it up.';
const clampPct = (v) => Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
const BLOCK_NOTE_MAX = 1000;
const cleanBlockNote = (v) => String(v == null ? '' : v).trim().slice(0, BLOCK_NOTE_MAX);
function addTask(projectId, t, actor) {
  const task = {
    id: id('t'), projectId, title: String(t.title || 'Untitled task'), detail: t.detail || '',
    status: STATUSES.includes(t.status) ? t.status : 'todo',
    priority: PRIORITIES.includes(t.priority) ? t.priority : 'med',
    agent: t.agent || '', createdBy: actor || 'me', createdAt: now(), updatedAt: now(), statusAt: now(),
    summary: t.summary || '', blockNote: t.status === 'blocked' ? cleanBlockNote(t.blockNote) : '', progress: clampPct(t.progress), links: toLinks(t.links), milestoneId: t.milestoneId || null,
    blockedBy: Array.isArray(t.blockedBy) ? t.blockedBy : [], claimedAt: null, deletedAt: null, files: toFiles(t.files),
    ownerGate: t.ownerGate === true || GATE_TITLE.test(String(t.title || '')),
  };
  db.tasks.push(task);
  notifyStatus(task, actor || 'me');
  return task;
}
const toFiles = (v) => [...new Set(toLinks(v).map((x) => x.slice(0, 300)))].slice(0, 50);

/* plan: the agent's short write-up (overview, architecture, repo map) that the owner approves and the auditor reads */
const planBlocksWork = (p) => !!p.plan && p.plan.status === 'draft' && db.settings.approval.planStart === 'hands-on';
function approvalHint(p) {
  const ap = db.settings.approval, plan = p.plan;
  const planState = !plan ? 'none' : plan.status;
  const canBuild = !planBlocksWork(p);
  return {
    taskDone: ap.taskDone, planStart: ap.planStart, plan: planState, canBuild,
    message: !plan ? 'No plan yet. Write one with set_plan first, then break it into milestones and tasks.'
      : planBlocksWork(p) ? 'The plan is waiting for the owner to approve it. Do not start building. Use ask_owner with wait: true if you need to continue.'
      : ap.taskDone === 'hands-on' ? 'Finished tasks go to review and the owner approves them. Moving to done is turned into review.'
      : 'You may move finished tasks straight to done.',
  };
}
function setPlan(p, b, actor) {
  const old = p.plan;
  const text = (k) => (b[k] === undefined ? (old ? old[k] : '') : String(b[k] || '').slice(0, PLAN_MAX));
  const next = { overview: text('overview'), architecture: text('architecture'), repoMap: text('repoMap') };
  if (old && PLAN_FIELDS.every((k) => old[k] === next[k])) return { plan: old, unchanged: true };
  const kept = !!old && old.status === 'approved';
  const auto = db.settings.approval.planStart === 'yolo' || actor === 'me';
  const approved = kept || auto;
  const history = old ? [...old.history, { version: old.version, at: old.updatedAt, by: old.updatedBy, ...Object.fromEntries(PLAN_FIELDS.map((k) => [k, old[k]])) }].slice(-PLAN_HISTORY) : [];
  const version = old ? old.version + 1 : 1;
  p.plan = { ...next, status: approved ? 'approved' : 'draft', version, updatedAt: now(), updatedBy: actor,
    approvedAt: kept ? old.approvedAt : auto ? now() : null,
    approvedBy: kept ? old.approvedBy : auto ? (actor === 'me' ? 'me' : 'auto (YOLO Mode)') : '',
    seenVersion: actor === 'me' ? version : old ? old.seenVersion : 0, history };
  return { plan: p.plan, created: !old };
}
function projectView(p) {
  return {
    approval: approvalHint(p),
    project: p,
    tasks: liveTasks(p.id),
    notes: db.notes.filter((n) => n.projectId === p.id),
    events: db.events.filter((e) => e.projectId === p.id).slice(-40),
  };
}
function resumeView(p) {
  // Where a fresh session should start: ready tasks in milestone order, the milestone in play, and the last checkpoint.
  const tasks = liveTasks(p.id);
  const isDone = (t) => t.status === 'done' || t.status === 'review';
  const order = new Map(p.milestones.map((m) => [m.id, m.order]));
  const rank = (t) => (order.has(t.milestoneId) ? order.get(t.milestoneId) : Infinity);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const held = (t) => t.claimedAt && t.agent && Date.now() - new Date(t.claimedAt) < CLAIM_MS;
  const ready = tasks
    .filter((t) => t.status === 'todo' && !t.ownerGate && !held(t) && (t.blockedBy || []).every((id) => !byId.has(id) || isDone(byId.get(id))))
    .map((t, i) => ({ t, i }))
    .sort((a, b) => rank(a.t) - rank(b.t) || a.i - b.i)
    .slice(0, 5)
    .map(({ t }) => ({ id: t.id, title: t.title, detail: t.detail, milestoneId: t.milestoneId || null, priority: t.priority }));
  const open = [...p.milestones].sort((a, b) => a.order - b.order).find((m) => tasks.some((t) => t.milestoneId === m.id && t.status !== 'done'));
  const cps = checkpointsOf(p);
  return { next: ready, currentMilestoneId: open ? open.id : null, latestCheckpoint: cps.length ? checkpointView(cps[cps.length - 1]) : null };
}
function stateView() {
  const projects = db.projects.filter((p) => !p.deletedAt);
  const live = new Set(projects.map((p) => p.id));
  return {
    projects,
    tasks: db.tasks.filter((t) => !t.deletedAt && live.has(t.projectId)),
    notes: db.notes.filter((n) => live.has(n.projectId)),
    events: db.events.filter((e) => live.has(e.projectId)),
    audits: db.audits.filter((a) => live.has(a.projectId)),
    trash: { projects: db.projects.filter((p) => p.deletedAt), tasks: db.tasks.filter((t) => t.deletedAt && live.has(t.projectId)) },
    telegram: !!(TG_TOKEN && TG_CHAT),
    agents: db.agents,
    settings: db.settings,
  };
}

/* start at sign-in (Windows): a shortcut in the user's Startup folder */
const autostart = () => {
  const supported = process.platform === 'win32' && !!STARTUP_DIR && fs.existsSync(STARTUP_DIR);
  return { supported, enabled: supported && fs.existsSync(STARTUP_LINK), path: supported ? STARTUP_LINK : '' };
};
function setAutostart(on) {
  if (!on) { fs.rmSync(STARTUP_LINK, { force: true }); return Promise.resolve([200, autostart()]); }
  const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'scripts', 'install-startup.ps1'), '-Dir', STARTUP_DIR];
  return new Promise((resolve) => execFile(shell, args, { windowsHide: true, timeout: 30000 }, (err, out, errOut) => {
    if (!err && autostart().enabled) return resolve([200, autostart()]);
    console.error('start at sign-in failed:', errOut || err?.message);
    resolve([500, { error: 'could not add the startup shortcut. Run scripts\\install-startup.ps1 yourself to see why.' }]);
  }));
}
/* Select folder (Windows): the board opens the folder window itself, because a browser never reveals a full path. One window at a time. */
const PICK_FOLDER_PS = [
  'Add-Type -AssemblyName System.Windows.Forms',
  '[System.Windows.Forms.Application]::EnableVisualStyles()',
  '$owner = New-Object System.Windows.Forms.Form',
  '$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.Opacity = 0',
  "$owner.StartPosition = 'CenterScreen'; $owner.Size = New-Object System.Drawing.Size(1, 1)",
  '$owner.Show(); $owner.Activate()',
  '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
  "$d.Description = 'Choose the project folder'; $d.ShowNewFolderButton = $true",
  '$start = $env:COLOOP_PICK_START',
  'if ($start -and (Test-Path -LiteralPath $start -PathType Container)) { $d.SelectedPath = $start }',
  '$r = $d.ShowDialog($owner)',
  '$owner.Close()',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  'if ($r -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }',
].join('; ');
const PICK_FAIL = [501, { error: 'Choosing a folder only works on Windows when the board runs on your own computer. Type the path instead.' }];
let pickerOpen = false;
function pickFolder(start) {
  if (pickerOpen) return Promise.resolve([409, { error: 'A folder window is already open.' }]);
  const stub = process.env.COLOOP_PICK_FOLDER_STUB;
  if (stub !== undefined) return Promise.resolve(stub === 'fail' ? PICK_FAIL : [200, { ok: true, folder: stub }]);
  if (process.platform !== 'win32') return Promise.resolve(PICK_FAIL);
  const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', PICK_FOLDER_PS];
  pickerOpen = true;
  return new Promise((resolve) => execFile(shell, args, { windowsHide: true, timeout: 5 * 60e3, env: { ...process.env, COLOOP_PICK_START: start } }, (err, out, errOut) => {
    pickerOpen = false;
    if (err) { console.error('select folder failed:', errOut || err.message); return resolve(PICK_FAIL); }
    resolve([200, { ok: true, folder: String(out || '').trim() }]);
  }));
}
/* one-click connect: add the CoLoop MCP server to an agent, by its own CLI or by merging its config file */
const HOME = process.env.COLOOP_HOME_DIR || require('os').homedir();
const APPDATA = process.env.COLOOP_HOME_DIR ? path.join(HOME, 'AppData', 'Roaming') : (process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'));
const mcpPath = () => path.join(__dirname, 'mcp.js').replace(/\\/g, '/');
function connectEnv(name) {
  const env = { COLOOP_AGENT: name };
  if (Number(PORT) !== 4477) env.COLOOP_URL = 'http://localhost:' + PORT;
  if (TOKEN) env.COLOOP_TOKEN = TOKEN;
  return env;
}
const stdioEntry = (env, extra) => ({ ...extra, command: 'node', args: [mcpPath()], env });
const CONNECTORS = {
  claude: { name: 'Claude Code', cli: 'claude', args: (env) => { const e = { ...env }; delete e.COLOOP_AGENT; return ['mcp', 'add', 'coloop', '-s', 'user', ...Object.entries(e).flatMap(([k, v]) => ['-e', `${k}=${v}`]), '--', 'node', mcpPath()]; } },
  codex: { name: 'Codex CLI', cli: 'codex', args: (env) => ['mcp', 'add', 'coloop', ...Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`]), '--', 'node', mcpPath()] },
  openclaw: { name: 'OpenClaw', cli: 'openclaw', args: (env) => ['mcp', 'add', 'coloop', '--command', 'node', '--arg', mcpPath(), ...Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`])] },
  gemini: { name: 'Gemini CLI', file: () => path.join(HOME, '.gemini', 'settings.json'), root: 'mcpServers', entry: (env) => stdioEntry(env) },
  antigravity: { name: 'Antigravity', file: () => path.join(HOME, '.gemini', 'config', 'mcp_config.json'), root: 'mcpServers', entry: (env) => stdioEntry(env) },
  cursor: { name: 'Cursor', file: () => path.join(HOME, '.cursor', 'mcp.json'), root: 'mcpServers', entry: (env) => stdioEntry(env, { type: 'stdio' }) },
  windsurf: { name: 'Windsurf (Devin Desktop)', file: () => path.join(HOME, '.codeium', 'windsurf', 'mcp_config.json'), root: 'mcpServers', entry: (env) => stdioEntry(env) },
  vscode: { name: 'GitHub Copilot (VS Code)', file: () => path.join(APPDATA, 'Code', 'User', 'mcp.json'), root: 'servers', entry: (env) => stdioEntry(env, { type: 'stdio' }) },
  opencode: { name: 'OpenCode', file: () => path.join(HOME, '.config', 'opencode', 'opencode.json'), root: 'mcp', entry: (env) => ({ type: 'local', command: ['node', mcpPath()], environment: env, enabled: true }) },
};
// Run a CLI by name on Windows or elsewhere without a shell (npm shims are .cmd files, so they go through cmd.exe).
function runCli(cli, args, opts) {
  const win = process.platform === 'win32';
  return new Promise((resolve) => execFile(win ? (process.env.ComSpec || 'cmd.exe') : cli, win ? ['/d', '/s', '/c', [cli, ...args].map((x) => /[\s"&|<>^()]/.test(x) ? `"${x.replace(/"/g, '\\"')}"` : x).join(' ')] : args,
    { windowsHide: true, timeout: 60000, windowsVerbatimArguments: win, ...opts }, (err, out, errOut) => resolve({ err, out: String(out || ''), errOut: String(errOut || '') })));
}
async function connectAgent(id) {
  const c = CONNECTORS[id];
  if (!c) return [400, { error: 'this agent has no one-click connect. Copy its snippet instead.' }];
  const env = connectEnv(c.name);
  if (c.cli) {
    const r = await runCli(c.cli, c.args(env));
    if (r.err && /ENOENT|not recognized|not found/i.test(`${r.err.message} ${r.errOut}`)) return [400, { error: `${c.name} is not installed on this computer (the ${c.cli} command was not found).` }];
    if (r.err && /already exists/i.test(r.out + r.errOut)) return [200, { ok: true, already: true, message: `${c.name} already has CoLoop. Restart it to pick up changes.` }];
    if (r.err) return [500, { error: `${c.cli} could not add CoLoop: ${(r.errOut || r.out || r.err.message).trim().slice(0, 300)}` }];
    return [200, { ok: true, message: `Added CoLoop to ${c.name}. Restart it to load the tools.` }];
  }
  const file = c.file();
  let cfg = {};
  if (fs.existsSync(file)) {
    try { cfg = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '') || '{}'); } catch { return [400, { error: `Could not read ${file} as plain JSON (comments?). Copy the snippet in by hand instead.` }]; }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return [400, { error: `${file} is not a JSON object. Copy the snippet in by hand instead.` }];
    fs.copyFileSync(file, file + '.coloop-bak');
  } else fs.mkdirSync(path.dirname(file), { recursive: true });
  const had = !!(cfg[c.root] && cfg[c.root].coloop);
  cfg[c.root] = { ...(cfg[c.root] || {}), coloop: c.entry(env) };
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  return [200, { ok: true, file, message: `${had ? 'Updated' : 'Added'} CoLoop in ${file}. Restart ${c.name} to load the tools.` }];
}

/* Floorplan (optional): when a project folder has a floorplan/ folder, read its plan and map and bring them in, quietly */
const FP_POLL = Number(process.env.COLOOP_FP_POLL) || 8000;
function syncFloorplan(p) {
  if (!p.folder || p.deletedAt || p.status !== 'active') return false;
  const fp = floorplan.read(p.folder);
  if (!fp || !fp.plan || (p.floorplan && p.floorplan.planAt === fp.planAt)) return false;
  const imp = floorplan.toImport(fp.plan);
  const seen = new Set((p.floorplan && p.floorplan.keys) || []);
  p.floorplan = { planAt: fp.planAt, keys: [...seen] };
  if (!imp || !imp.any) return true;
  const actor = 'Floorplan';
  let added = 0;
  if (!p.plan && imp.overview) { setPlan(p, { overview: imp.overview, architecture: '', repoMap: imp.repoMap }, actor); added++; }
  const fresh = (x) => !seen.has(x.key);
  const tasks = imp.tasks.filter(fresh), gates = imp.gates.filter(fresh), qs = imp.questions.filter(fresh);
  let ms = null;
  if (tasks.length) {
    ms = p.milestones.find((m) => m.title === 'From the map');
    if (!ms) { ms = { id: id('m'), title: 'From the map', order: p.milestones.reduce((a, x) => Math.max(a, x.order), 0) + 1 }; p.milestones.push(ms); }
  }
  for (const t of tasks) { addTask(p.id, { title: t.title, detail: t.detail || FP_DETAIL, files: t.files, milestoneId: ms.id }, actor); p.floorplan.keys.push(t.key); added++; }
  for (const g of gates) { addTask(p.id, { title: g.title, detail: g.detail || FP_DETAIL, ownerGate: true, priority: 'high' }, actor); p.floorplan.keys.push(g.key); added++; }
  for (const q of qs) {
    db.notes.push({ id: id('n'), projectId: p.id, kind: 'question', from: 'agent', actor, body: q.body, status: 'open', response: '', createdAt: now(), resolvedAt: null, seenAt: null });
    p.floorplan.keys.push(q.key); added++;
  }
  if (added) { log(p.id, actor, `brought in the project map: ${tasks.length} task${tasks.length === 1 ? '' : 's'}, ${qs.length} question${qs.length === 1 ? '' : 's'} for you${gates.length ? ', and something to double-check' : ''}`); touch(p.id); }
  return true;
}
function syncAllFloorplans() {
  let changed = false;
  for (const p of db.projects) { try { if (syncFloorplan(p)) changed = true; } catch (e) { console.error('map import failed:', e.message); } }
  if (changed) save();
}
const fpInstalled = () => {
  try { return /floorplan/i.test(fs.readFileSync(path.join(HOME, '.claude', 'plugins', 'installed_plugins.json'), 'utf8')); } catch { return false; }
};
const FP_INSTALL = {
  claude: { name: 'Claude Code', cli: 'claude', steps: [['plugin', 'marketplace', 'add', 'haydenschmitty/floorplan'], ['plugin', 'install', 'floorplan@floorplan']] },
  codex: { name: 'Codex', cli: 'codex', steps: [['plugin', 'marketplace', 'add', 'haydenschmitty/floorplan'], ['plugin', 'add', 'floorplan@floorplan']] },
};
function liveMapState(dir) {
  try {
    const st = JSON.parse(fs.readFileSync(path.join(dir, '.cache', 'server.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (st && st.pid && st.url) { process.kill(st.pid, 0); return st; }
  } catch { /* not running */ }
  return null;
}
async function openLiveMap(p) {
  const fp = floorplan.read(p.folder);
  const script = fp && path.join(fp.dir, 'serve.mjs');
  if (!script || !fs.existsSync(script)) return [404, { error: 'This project has no live map yet. Ask your agent to draw the floorplan first.' }];
  let st = liveMapState(fp.dir);
  if (!st) {
    try { spawnProc(process.execPath, [script, '--no-open', '--idle-exit', '120'], { cwd: p.folder, stdio: 'ignore', detached: true, windowsHide: true }).unref(); }
    catch (e) { return [500, { error: 'Could not start the map: ' + e.message }]; }
    for (let i = 0; i < 30 && !st; i++) { await new Promise((r) => setTimeout(r, 200)); st = liveMapState(fp.dir); }
  }
  if (!st) return [504, { error: 'The map did not start in time. Try again in a moment.' }];
  return [200, { url: st.url }];
}
async function installFloorplan(agent) {
  const f = FP_INSTALL[agent];
  if (!f) return [400, { error: 'pick claude or codex' }];
  for (const args of f.steps) {
    const r = await runCli(f.cli, args);
    const msg = `${r.err ? r.err.message : ''} ${r.out} ${r.errOut}`;
    if (r.err && /ENOENT|not recognized|not found/i.test(msg) && !/marketplace|plugin/i.test(r.errOut + r.out)) return [400, { error: `${f.name} is not installed on this computer, so the project map could not be added.` }];
    if (r.err && !/already/i.test(msg)) return [500, { error: `${f.name} could not add the project map: ${(r.errOut || r.out || r.err.message).trim().slice(0, 300)}` }];
  }
  return [200, { ok: true, message: `Added the project map to ${f.name}. Start a new chat there and it will draw the map for your next project.` }];
}

/* audit "Run now": start the auditor's own CLI in the project folder and let it submit through MCP */
const RUNNERS = {
  codex: { match: /codex/i, cli: 'codex', args: (p, dir) => ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '-c', 'mcp_servers.coloop.default_tools_approval_mode="approve"', ...(dir ? ['-C', dir] : []), p] },
  claude: { match: /claude/i, cli: 'claude', args: (p) => ['-p', p, '--allowedTools', 'mcp__coloop'] },
  gemini: { match: /gemini/i, cli: 'gemini', args: (p) => ['-p', p, '--yolo'] },
};
const runnerFor = (auditor) => Object.values(RUNNERS).find((r) => r.match.test(auditor || ''));
const RUN_DIR = path.join(DATA_DIR, 'audit-runs');
const RUNNING = new Set();
function startAuditRun(a) {
  const r = runnerFor(a.auditor);
  if (!r) return [400, { error: `CoLoop cannot start ${a.auditor} itself. Copy the prompt into its app instead.` }];
  const p = liveProject(a.projectId);
  const dir = p.folder && fs.existsSync(p.folder) ? p.folder : '';
  fs.mkdirSync(RUN_DIR, { recursive: true });
  const logFile = path.join(RUN_DIR, `${a.id}.log`);
  const out = fs.openSync(logFile, 'w');
  const prompt = `Audit CoLoop request ${a.id}: call the coloop MCP tool get_audit_request with audit_id ${a.id}, inspect the repo it points to, then call submit_audit with your verdict and findings. Do not change any files.`;
  const win = process.platform === 'win32';
  const args = r.args(prompt, dir);
  const { spawn } = require('child_process');
  const child = win
    ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', [r.cli, ...args].map((x) => /[\s"&|<>^()]/.test(x) ? `"${x.replace(/"/g, '\\"')}"` : x).join(' ')], { cwd: dir || undefined, windowsHide: true, windowsVerbatimArguments: true, stdio: ['ignore', out, out] })
    : spawn(r.cli, args, { cwd: dir || undefined, stdio: ['ignore', out, out] });
  a.runStartedAt = now(); a.runDone = false; a.runError = ''; RUNNING.add(a.id);
  child.on('error', (e) => { RUNNING.delete(a.id); a.runDone = true; a.runError = /ENOENT/.test(e.message) ? `${a.auditor} is not installed (command ${r.cli} not found)` : e.message; save(); });
  child.on('exit', (code) => { RUNNING.delete(a.id); a.runDone = true; if (code && a.status === 'requested') a.runError = `${r.cli} stopped with code ${code}. See ${logFile}`; save(); });
  log(a.projectId, 'me', `started ${a.auditor} on the audit of ${a.taskId ? 'a task' : 'the project'}`, a.taskId);
  return [200, a];
}
function infoView() {
  const files = fs.existsSync(BACKUP_DIR) ? fs.readdirSync(BACKUP_DIR).filter((f) => /^coloop-\d{4}-\d\d-\d\d\.json$/.test(f)).sort() : [];
  const last = files.length ? files[files.length - 1] : '';
  return {
    version: VERSION, port: Number(PORT), host: HOST, node: process.version, startedAt: STARTED,
    mcpPath: path.join(__dirname, 'mcp.js').replace(/\\/g, '/'), dataDir: DATA_DIR,
    backups: { count: files.length, lastAt: last ? fs.statSync(path.join(BACKUP_DIR, last)).mtime.toISOString() : null },
    tokenRequired: !!TOKEN, telegram: !!(TG_TOKEN && TG_CHAT), autostart: autostart(),
    connectable: Object.keys(CONNECTORS), runnable: Object.keys(RUNNERS),
    floorplan: { installable: Object.keys(FP_INSTALL), claude: fpInstalled() },
  };
}

// Imported ids and enums end up in the dashboard markup, so reject anything unexpected.
function importError(d) {
  if (!d || !['projects', 'tasks', 'notes', 'events'].every((k) => Array.isArray(d[k]))) return 'that file is not a CoLoop export';
  const okId = (v) => typeof v === 'string' && /^\w+$/.test(v);
  const optId = (v) => v === null || v === undefined || okId(v);
  const okSettings = d.settings === undefined || (d.settings && typeof d.settings === 'object'
    && (!d.settings.approval || [d.settings.approval.taskDone, d.settings.approval.planStart].every((v) => v === undefined || GATE_MODES.includes(v))));
  const ok = okSettings && d.projects.every((p) => okId(p.id) && P_STATUSES.includes(p.status) && (p.milestones || []).every((m) => okId(m.id))
      && (p.checkpointMode === undefined || GATE_MODES.includes(p.checkpointMode))
      && (!p.plan || (typeof p.plan === 'object' && PLAN_STATUSES.includes(p.plan.status))))
    && d.tasks.every((t) => okId(t.id) && okId(t.projectId) && STATUSES.includes(t.status) && PRIORITIES.includes(t.priority)
      && optId(t.milestoneId) && (t.blockedBy || []).every(okId))
    && d.notes.every((n) => okId(n.id) && okId(n.projectId))
    && d.events.every((e) => okId(e.projectId) && typeof e.text === 'string')
    && (d.audits === undefined || (Array.isArray(d.audits) && d.audits.every((a) => okId(a.id) && okId(a.projectId) && optId(a.taskId)
      && AUDIT_STATUSES.includes(a.status) && (a.verdict === '' || a.verdict === undefined || VERDICTS.includes(a.verdict)))));
  return ok ? null : 'that file has entries CoLoop cannot read';
}

/* audits: the owner asks another agent to check a finished task or project, the auditor submits a verdict and findings */
const auditPrompt = (a) => `Audit CoLoop request ${a.id}: call the coloop MCP tool get_audit_request with audit_id "${a.id}", inspect the repo it points to, then call submit_audit with your verdict and findings.`;
const liveAudit = (aid) => db.audits.find((x) => x.id === aid && liveProject(x.projectId));
function auditView(a) {
  const p = liveProject(a.projectId), t = a.taskId ? db.tasks.find((x) => x.id === a.taskId) : null;
  const pick = (x) => ({ id: x.id, title: x.title, detail: x.detail, status: x.status, agent: x.agent, summary: x.summary, links: x.links, files: x.files });
  const plan = p.plan ? { status: p.plan.status, version: p.plan.version, overview: p.plan.overview, architecture: p.plan.architecture, repoMap: p.plan.repoMap } : null;
  return { audit: a, prompt: auditPrompt(a), project: { id: p.id, name: p.name, goal: p.goal, folder: p.folder, status: p.status },
    plan, planNote: plan ? 'Use the plan and repo map as a guide to where to look, then verify everything against the real code. A plan that does not match the code is a finding.' : 'This project has no plan. Read the repo directly.',
    task: t ? pick(t) : null, tasks: t ? [] : liveTasks(p.id).map(pick) };
}
function cleanFindings(list) {
  return (Array.isArray(list) ? list : []).slice(0, 100).map((f) => ({
    severity: SEVERITIES.includes(f && f.severity) ? f.severity : 'info', title: String((f && f.title) || 'Finding').slice(0, 300),
    detail: String((f && f.detail) || '').slice(0, 5000), file: String((f && f.file) || '').slice(0, 500),
    line: Number.isFinite(Number(f && f.line)) && Number(f.line) > 0 ? Math.round(Number(f.line)) : null,
  })).sort((x, y) => SEVERITIES.indexOf(x.severity) - SEVERITIES.indexOf(y.severity));
}
const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const lagosTime = (iso) => iso ? new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', day: '2-digit', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(iso)).replace(/\b(am|pm)\b/, (m) => m.toUpperCase()) : '';
const VERDICT_LABEL = { pass: 'Pass', notes: 'Pass with notes', fail: 'Fail' };
function reportHtml(a) {
  const v = auditView(a), e = escHtml, scope = v.task ? `Task: ${v.task.title}` : `Project: ${v.project.name}`;
  const verdict = a.status === 'submitted' ? a.verdict : '';
  const body = a.status === 'requested' ? `<div class="wait"><b>Waiting for ${e(a.auditor)}.</b> Give the auditor this line:<pre>${e(v.prompt)}</pre></div>`
    : a.status === 'cancelled' ? '<div class="wait"><b>This audit request was cancelled.</b></div>' : `
    <div class="verdict ${e(verdict)}">${e(VERDICT_LABEL[verdict] || verdict)}</div>
    ${a.summary ? `<p class="sum">${e(a.summary)}</p>` : ''}
    <h2>Findings <span>${a.findings.length}</span></h2>
    ${a.findings.map((f) => `<div class="f ${e(f.severity)}"><div class="fh"><span class="sev">${e(f.severity)}</span><b>${e(f.title)}</b></div>
      ${f.file ? `<code>${e(f.file)}${f.line ? ':' + f.line : ''}</code>` : ''}${f.detail ? `<p>${e(f.detail)}</p>` : ''}</div>`).join('') || '<p class="muted">No findings.</p>'}
    <h2>What was checked <span>${a.checked.length}</span></h2>
    ${a.checked.length ? `<ul>${a.checked.map((c) => `<li>${e(c)}</li>`).join('')}</ul>` : '<p class="muted">The auditor did not list what it checked.</p>'}
    ${a.sentBackAt ? `<p class="muted">Sent back to the agent for rework on ${e(lagosTime(a.sentBackAt))}.</p>` : ''}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Audit report: ${e(scope)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Geist:wght@300..700&family=Geist+Mono:wght@400..600&family=Geist+Pixel&display=swap" rel="stylesheet"><style>
body{font:15px/1.55 "Geist",system-ui,Segoe UI,sans-serif;max-width:820px;margin:0 auto;padding:32px 20px 60px;color:#1c1b19;background:#fbfaf7}
h1{font:400 28px/1.2 "Geist Pixel","Geist Mono",ui-monospace,monospace;margin:4px 0 6px}h2{font-size:15px;margin:28px 0 10px;text-transform:uppercase;letter-spacing:.06em;color:#6b675e}h2 span{font-weight:400;color:#9a958a}
.top{font:12px "Geist Mono",ui-monospace,Consolas,monospace;color:#6b675e;display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}
.meta{color:#6b675e;font-size:13px}.muted{color:#8a857a}code,pre{font:12.5px "Geist Mono",ui-monospace,Consolas,monospace}pre{background:#f0ede6;padding:10px 12px;border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere}
code{background:#f0ede6;padding:2px 6px;border-radius:4px;overflow-wrap:anywhere}
.verdict{display:inline-block;font-weight:700;font-size:18px;padding:8px 18px;border-radius:8px;margin:14px 0;border:2px solid}
.verdict.pass{color:#2f7a2f;background:#eaf5ea}.verdict.notes{color:#8a6100;background:#fbf2dc}.verdict.fail{color:#b3261e;background:#fbe9e7}
.sum{white-space:pre-wrap}.f{border:1px solid #e2ded3;border-left-width:4px;border-radius:6px;padding:10px 14px;margin:10px 0;background:#fff;break-inside:avoid}
.f.critical,.f.high{border-left-color:#b3261e}.f.medium{border-left-color:#d98a00}.f.low{border-left-color:#4b86c5}.f.info{border-left-color:#aaa}
.fh{display:flex;gap:10px;align-items:baseline}.sev{font:600 11px "Geist Mono",ui-monospace,Consolas,monospace;text-transform:uppercase;color:#6b675e}.f p{margin:8px 0 0;white-space:pre-wrap}
.wait{border:1px dashed #b9b3a4;border-radius:8px;padding:14px 16px;margin:18px 0}ul{padding-left:20px}
.bar{margin-top:30px;display:flex;gap:10px}.bar button{font:inherit;padding:7px 14px;border:1px solid #b9b3a4;border-radius:6px;background:#fff;cursor:pointer}
@media print{.bar{display:none}body{background:#fff;padding:0}}
</style></head><body>
<div class="top"><span>COLOOP AUDIT REPORT</span><span>${e(a.id)}</span></div>
<h1>${e(scope)}</h1>
<div class="meta">${e(v.project.name)} · auditor ${e(a.status === 'submitted' && a.submittedBy ? a.submittedBy : a.auditor)} · requested ${e(lagosTime(a.createdAt))}${a.submittedAt ? ' · submitted ' + e(lagosTime(a.submittedAt)) : ''}</div>
${v.project.folder ? `<div class="meta">Folder: <code>${e(v.project.folder)}</code></div>` : ''}
${a.focus ? `<div class="meta">Focus asked for: ${e(a.focus)}</div>` : ''}
${body}
<div class="bar"><button onclick="print()">Print or save as PDF</button></div>
</body></html>`;
}

/* drift check: compare the checkbox lines of an agent's progress file with the board. Read-only, it only suggests fixes. */
const normTitle = (s) => String(s || '').toLowerCase().replace(/\bt_[a-z0-9]{6}\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
function parseProgress(text) {
  const out = [];
  String(text || '').split(/\r?\n/).forEach((line, i) => {
    const m = line.match(/^\s*[-*+]\s+\[([ xX])\]\s+(.+?)\s*$/);
    if (!m) return;
    const raw = m[2], idm = raw.match(/\bt_[a-z0-9]{6}\b/);
    out.push({ line: i + 1, ticked: m[1] !== ' ', taskId: idm ? idm[0] : '', title: raw.replace(/\bt_[a-z0-9]{6}\b/g, '').replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim().slice(0, 160), norm: normTitle(raw) });
  });
  return out;
}
function driftView(p, text, planVersion) {
  const items = parseProgress(text), tasks = liveTasks(p.id), used = new Set(), found = [];
  const sameTitle = (a, b) => !!a && !!b && (a === b || (Math.min(a.length, b.length) >= 12 && (a.includes(b) || b.includes(a))));
  const mine = items.map((it) => {
    let t = it.taskId ? tasks.find((x) => x.id === it.taskId && !used.has(x.id)) : null;
    if (!t) t = tasks.find((x) => !used.has(x.id) && sameTitle(normTitle(x.title), it.norm)) || null;
    if (t) used.add(t.id);
    return { it, t };
  });
  for (const { it, t } of mine) {
    if (!t) {
      found.push({ type: 'missing_on_board', title: it.title, fileLine: it.line, fileTicked: it.ticked,
        fix: `Add "${it.title}" to the board with add_tasks, or remove the line from the progress file if the work was dropped.` });
      continue;
    }
    const boardDone = t.status === 'done', boardReview = t.status === 'review';
    if (it.ticked && !boardDone && !boardReview)
      found.push({ type: 'ticked_mismatch', taskId: t.id, title: t.title, fileLine: it.line, fileTicked: true, boardStatus: t.status,
        fix: `The progress file says "${t.title}" is done but the board has it in ${t.status}. If it is finished, move it to review with update_task. If not, untick it in the file.` });
    else if (!it.ticked && boardDone)
      found.push({ type: 'ticked_mismatch', taskId: t.id, title: t.title, fileLine: it.line, fileTicked: false, boardStatus: t.status,
        fix: `The board has "${t.title}" done but the progress file still shows it open. Tick it in the file.` });
  }
  for (const t of tasks) if (!used.has(t.id))
    found.push({ type: 'missing_in_progress_file', taskId: t.id, title: t.title, boardStatus: t.status,
      fix: `Add "${t.title}" (${t.id}) to the progress file as a checkbox line, or delete it from the board if it is no longer planned.` });
  const pv = Number(planVersion);
  if (planVersion !== undefined && planVersion !== null && planVersion !== '' && Number.isFinite(pv) && p.plan && pv !== p.plan.version)
    found.push({ type: 'plan_changed', boardPlanVersion: p.plan.version, fileLine: null,
      title: `The board plan is version ${p.plan.version} but your notes are from version ${pv}.`,
      fix: 'Read the plan with get_project, then bring the progress file and your tasks in line with it.' });
  const mismatches = found.slice(0, 50);
  return { ok: !found.length, mismatches, total: found.length, checked: { fileItems: items.length, boardTasks: tasks.length },
    summary: found.length ? `${found.length} mismatch${found.length === 1 ? '' : 'es'} between the board and the progress file.` : 'The board and the progress file agree.' };
}

// One place that starts a project, for the board's POST /api/projects and for setup.
function startProject(b, actor) {
  const p = { id: id('p'), name: String(b.name || 'New project'), goal: b.goal || '', folder: b.folder || '', status: 'active',
    priority: PRIORITIES.includes(b.priority) ? b.priority : 'med', createdBy: actor, createdAt: now(), updatedAt: now(),
    milestones: [], lastAgentAt: actor === 'me' ? null : now(), deletedAt: null, checkpointMode: 'hands-on' };
  db.projects.push(p);
  log(p.id, actor, `started the project "${p.name}"`);
  (b.tasks || []).forEach((t) => addTask(p.id, { ...t, milestoneId: null, blockedBy: [] }, actor));
  if ((b.tasks || []).length) log(p.id, actor, `broke it into ${b.tasks.length} tasks`);
  return p;
}
const notFound = (what) => [404, { error: `${what} not found` }];
const ownerOnly = [403, { error: 'only the owner can do that' }];
const gateRefusal = (t) => [403, { error: `"${t.title}" is an owner gate. Only the owner can claim, change, close or delete it. Move your work to review, post an update saying the gate is ready, and leave the gate to the owner.` }];

const routes = [
  ['GET', /^\/api\/state$/, () => [200, stateView()]],
  ['GET', /^\/api\/info$/, () => [200, infoView()]],
  ['POST', /^\/api\/autostart$/, (m, b, { actor }) => {
    if (actor !== 'me') return ownerOnly;
    if (typeof b.enabled !== 'boolean') return [400, { error: 'send enabled: true or false' }];
    if (!autostart().supported) return [400, { error: 'start at sign-in is only available on Windows' }];
    return setAutostart(b.enabled);
  }],
  ['POST', /^\/api\/settings$/, (m, b, { actor }) => {
    if (actor !== 'me') return ownerOnly;
    const ap = b.approval || {};
    for (const k of ['taskDone', 'planStart']) if (ap[k] !== undefined && !GATE_MODES.includes(ap[k])) return [400, { error: `${k} must be yolo or hands-on` }];
    for (const k of ['taskDone', 'planStart']) if (ap[k] !== undefined) db.settings.approval[k] = ap[k];
    if (b.onboarded !== undefined) db.settings.onboarded = !!b.onboarded;
    return [200, db.settings];
  }],
  ['POST', /^\/api\/connect\/(\w+)$/, (m, b, { actor }) => {
    if (actor !== 'me') return ownerOnly;
    return connectAgent(m[1]);
  }],
  ['POST', /^\/api\/floorplan\/install$/, (m, b, { actor }) => {
    if (actor !== 'me') return ownerOnly;
    return installFloorplan(String(b.agent || ''));
  }],
  /* Start Floorplan's own map server for a project (it is what makes Ask work) and hand back its address. */
  ['POST', /^\/api\/projects\/(\w+)\/map\/open$/, async (m, b, { actor }) => {
    if (actor !== 'me') return ownerOnly;
    const p = liveProject(m[1]);
    if (!p) return notFound('project');
    return openLiveMap(p);
  }],
  ['GET', /^\/api\/projects\/(\w+)\/map$/, (m) => {
    const p = liveProject(m[1]);
    if (!p) return notFound('project');
    return [200, floorplan.mapView(floorplan.read(p.folder))];
  }],
  ['POST', /^\/api\/audits\/(\w+)\/run$/, (m, b, { actor }) => {
    if (actor !== 'me') return ownerOnly;
    const a = liveAudit(m[1]);
    if (!a) return notFound('audit');
    if (a.status !== 'requested') return [409, { error: `this audit is already ${a.status}` }];
    if (RUNNING.has(a.id)) return [409, { error: 'the auditor is already running' }];
    return startAuditRun(a);
  }],
  ['POST', /^\/api\/projects$/, (m, b, { actor }) => {
    const noDetail = detailRefusal(Array.isArray(b.tasks) ? b.tasks : [], actor); if (noDetail) return noDetail;
    return [201, projectView(startProject(b, actor))];
  }],
  /* Opens the Windows folder window on this computer and returns the chosen path (folder is '' when cancelled). */
  ['POST', /^\/api\/pick-folder$/, async (m, b, { actor }) => {
    if (actor !== 'me') return ownerOnly;
    return pickFolder(String(b.start || '').trim());
  }],
  /* One-step setup from the Settings page: find or start the project for a folder, then write the CoLoop section into its CLAUDE.md. */
  ['POST', /^\/api\/setup$/, (m, b, { actor }) => {
    if (actor !== 'me') return ownerOnly;
    const raw = String(b.folder || '').trim();
    if (!raw) return [400, { error: 'Type the full path of the project folder first.' }];
    if (!path.isAbsolute(raw)) return [400, { error: 'Use the full path of the folder, for example C:\\Users\\you\\my-project.' }];
    const folder = path.resolve(raw);
    let isDir = false;
    try { isDir = fs.statSync(folder).isDirectory(); } catch { /* missing */ }
    if (!isDir) return [400, { error: `That folder does not exist: ${raw}` }];
    let p = b.projectId ? liveProject(String(b.projectId)) : setup.findProjectByFolder(db.projects, folder);
    if (b.projectId && !p) return notFound('project');
    const created = !p;
    if (!p) p = startProject({ name: path.basename(folder) || folder, goal: 'Tracked on CoLoop.', folder }, actor);
    const r = setup.setupFolder(folder, { projectId: p.id, projectName: p.name });
    if (!r.ok) return [400, { error: r.error }];
    if (r.files.some((f) => f.result !== 'unchanged')) log(p.id, actor, 'added the CoLoop section to ' + r.files.map((f) => f.file).join(' and '));
    return [200, { ok: true, projectId: p.id, projectName: p.name, created, files: r.files, message: setup.summarize(r.files) }];
  }],
  ['GET', /^\/api\/projects\/(\w+)$/, (m, b, { actor, query }) => {
    const p = liveProject(m[1]);
    if (!p) return notFound('project');
    presence(p, actor);
    if (actor !== 'me') {
      // ?poll=<noteId> is the bridge waiting for one answer: it only counts as seeing that answer.
      const poll = query.get('poll');
      let changed = false;
      for (const n of db.notes) {
        if (n.projectId !== p.id || n.seenAt || n.status === 'withdrawn') continue;
        const readable = n.from === 'me' || n.status === 'answered';
        if (readable && (!poll || (n.id === poll && n.status === 'answered'))) { n.seenAt = now(); changed = true; }
      }
      if (changed) save();
    }
    return [200, { ...projectView(p), ...resumeView(p) }];
  }],
  ['PATCH', /^\/api\/projects\/(\w+)$/, (m, b, { actor }) => {
    const p = liveProject(m[1]);
    if (!p) return notFound('project');
    presence(p, actor);
    const no = locked(p, actor); if (no) return no;
    if (b.status !== undefined && !P_STATUSES.includes(b.status)) return [400, { error: 'unknown project status' }];
    if (b.priority !== undefined && !PRIORITIES.includes(b.priority)) return [400, { error: 'unknown priority' }];
    if (b.checkpointMode !== undefined) {
      if (actor !== 'me') return ownerOnly;
      if (!GATE_MODES.includes(b.checkpointMode)) return [400, { error: 'checkpointMode must be yolo or hands-on' }];
    }
    for (const k of ['name', 'goal', 'folder', 'status', 'priority', 'checkpointMode']) if (b[k] !== undefined && b[k] !== p[k]) {
      if (k === 'status') log(p.id, actor, `set the project to ${b[k]}`);
      if (k === 'checkpointMode') log(p.id, actor, b[k] === 'yolo' ? 'turned the checkpoint pause off (Yolo)' : 'turned the checkpoint pause on (Hands-On)');
      p[k] = b[k];
    }
    p.updatedAt = now();
    return [200, p];
  }],
  ['GET', /^\/api\/projects\/(\w+)\/plan$/, (m, b, { actor }) => {
    const p = liveProject(m[1]);
    if (!p) return notFound('project');
    presence(p, actor);
    return [200, { plan: p.plan, approval: approvalHint(p) }];
  }],
  ['PUT', /^\/api\/projects\/(\w+)\/plan$/, (m, b, { actor }) => {
    const p = liveProject(m[1]);
    if (!p) return notFound('project');
    presence(p, actor);
    const no = locked(p, actor); if (no) return no;
    if (!p.plan && !PLAN_FIELDS.some((k) => String(b[k] || '').trim())) return [400, { error: 'send at least an overview' }];
    const r = setPlan(p, b, actor);
    if (!r.unchanged) {
      log(p.id, actor, r.created ? `wrote the plan (${r.plan.status === 'draft' ? 'waiting for approval' : 'approved'})` : `updated the plan to version ${r.plan.version}`);
      if (r.plan.status === 'draft' && actor !== 'me') notify(`CoLoop: ${actor} wrote a plan for "${p.name}". It needs your approval.`);
      touch(p.id);
    }
    return [200, { plan: r.plan, approval: approvalHint(p), unchanged: !!r.unchanged }];
  }],
  ['POST', /^\/api\/projects\/(\w+)\/plan\/approve$/, (m, b, { actor }) => {
    if (actor !== 'me') return ownerOnly;
    const p = liveProject(m[1]);
    if (!p || !p.plan) return notFound('plan');
    if (p.plan.status !== 'approved') {
      p.plan.status = 'approved'; p.plan.approvedAt = now(); p.plan.approvedBy = 'me'; p.plan.seenVersion = p.plan.version;
      log(p.id, actor, 'approved the plan');
      touch(p.id);
    }
    return [200, p.plan];
  }],
  ['POST', /^\/api\/projects\/(\w+)\/plan\/seen$/, (m, b, { actor }) => {
    if (actor !== 'me') return ownerOnly;
    const p = liveProject(m[1]);
    if (!p || !p.plan) return notFound('plan');
    p.plan.seenVersion = p.plan.version;
    return [200, p.plan];
  }],
  ['DELETE', /^\/api\/projects\/(\w+)$/, (m, b, { actor }) => {
    const p = liveProject(m[1]);
    if (!p) return notFound('project');
    const no = locked(p, actor); if (no) return no;
    p.deletedAt = now();
    return [200, { ok: true }];
  }],
  ['POST', /^\/api\/projects\/(\w+)\/restore$/, (m, b, { actor }) => {
    if (actor !== 'me') return ownerOnly;
    const p = db.projects.find((x) => x.id === m[1] && x.deletedAt);
    if (!p) return notFound('deleted project');
    p.deletedAt = null; p.updatedAt = now();
    log(p.id, actor, 'restored the project from Trash');
    return [200, p];
  }],
  ['POST', /^\/api\/projects\/(\w+)\/milestones$/, (m, b, { actor }) => {
    const p = liveProject(m[1]);
    if (!p) return notFound('project');
    presence(p, actor);
    const no = locked(p, actor); if (no) return no;
    const title = String(b.title || '').trim();
    if (!title) return [400, { error: 'a milestone needs a title' }];
    const order = Number.isFinite(b.order) ? b.order : p.milestones.reduce((a, x) => Math.max(a, x.order), 0) + 1;
    const ms = { id: id('m'), title, order };
    p.milestones.push(ms);
    log(p.id, actor, `added the milestone "${title}"`);
    touch(p.id);
    return [201, ms];
  }],
  ['DELETE', /^\/api\/projects\/(\w+)\/milestones\/(\w+)$/, (m, b, { actor }) => {
    if (actor !== 'me') return ownerOnly;
    const p = liveProject(m[1]);
    const ms = p && p.milestones.find((x) => x.id === m[2]);
    if (!ms) return notFound('milestone');
    p.milestones = p.milestones.filter((x) => x !== ms);
    for (const t of db.tasks) if (t.milestoneId === ms.id) t.milestoneId = null;
    log(p.id, actor, `removed the milestone "${ms.title}"`);
    return [200, { ok: true }];
  }],
  ['POST', /^\/api\/projects\/(\w+)\/tasks$/, (m, b, { actor }) => {
    const p = liveProject(m[1]);
    if (!p) return notFound('project');
    presence(p, actor);
    const no = locked(p, actor); if (no) return no;
    const list = Array.isArray(b.tasks) ? b.tasks : [b];
    for (const t of list) { const bad = checkRefs(p.id, t); if (bad) return [400, { error: bad }]; }
    const noDetail = detailRefusal(list, actor); if (noDetail) return noDetail;
    const made = list.map((t) => addTask(p.id, t, actor));
    log(p.id, actor, made.length === 1 ? `added the task "${made[0].title}"` : `added ${made.length} tasks`);
    touch(p.id);
    return [201, made];
  }],
  ['PATCH', /^\/api\/tasks\/(\w+)$/, (m, b, { actor }) => {
    const t = liveTask(m[1]);
    if (!t) return notFound('task');
    const p = liveProject(t.projectId);
    presence(p, actor);
    const no = locked(p, actor); if (no) return no;
    if (actor !== 'me' && t.ownerGate) return gateRefusal(t);
    const bad = checkRefs(p.id, b, t.id);
    if (bad) return [400, { error: bad }];
    if (actor !== 'me' && b.detail !== undefined && !String(b.detail).trim()) return [400, { error: NEEDS_DETAIL }];
    let gateNote = '';
    if (actor !== 'me' && b.status && b.status !== t.status) {
      if (b.status === 'doing' && planBlocksWork(p)) return [409, { error: approvalHint(p).message }];
      if (b.status === 'done' && db.settings.approval.taskDone === 'hands-on') {
        b = { ...b, status: 'review' };
        gateNote = 'Hands-On Mode: the owner approves finished tasks, so this one is now in review. Add a summary and links.';
        if (b.status === t.status) gateNote = 'Hands-On Mode: this task is already waiting for the owner to approve it.';
      }
    }
    const warning = actor !== 'me' && t.agent && t.agent !== actor && t.status !== 'done' && t.claimedAt && Date.now() - new Date(t.claimedAt) < CLAIM_MS
      ? `Warning: ${t.agent} claimed this task recently. Check with the owner before working on it.` : '';
    if (b.status && b.status !== t.status && STATUSES.includes(b.status)) {
      log(t.projectId, actor, `moved "${t.title}" to ${b.status}`, t.id);
      // A task that leaves review for more work starts its next review with a clean sheet.
      if (t.status === 'review' && b.status !== 'done') { t.summary = ''; t.links = []; }
      t.status = b.status;
      t.statusAt = now();
      if (b.summary !== undefined) t.summary = String(b.summary);
      if (b.links !== undefined) t.links = toLinks(b.links);
      // The reason belongs to the block: set it when blocking, clear it when the task leaves Blocked.
      t.blockNote = t.status === 'blocked' ? cleanBlockNote(b.blockNote) : '';
      if (actor === 'me' && t.blockNote) log(t.projectId, actor, `blocked "${t.title}": ${t.blockNote}`, t.id);
      notifyStatus(t, actor);
      if (t.status === 'done') unblockDependents(t, actor);
    } else if (t.status === 'blocked' && b.blockNote !== undefined) {
      t.blockNote = cleanBlockNote(b.blockNote);
    }
    for (const k of ['title', 'detail', 'priority', 'agent', 'summary']) {
      if (b[k] === undefined) continue;
      if (k === 'priority' && !PRIORITIES.includes(b[k])) continue;
      t[k] = String(b[k]);
    }
    if (b.links !== undefined) t.links = toLinks(b.links);
    if (b.files !== undefined) t.files = toFiles(b.files);
    if (actor === 'me' && b.ownerGate !== undefined) t.ownerGate = b.ownerGate === true;
    if (b.progress !== undefined) t.progress = clampPct(b.progress);
    if (b.milestoneId !== undefined) t.milestoneId = b.milestoneId || null;
    if (b.blockedBy !== undefined) t.blockedBy = [...new Set(b.blockedBy)];
    if (b.note) log(t.projectId, actor, `on "${t.title}": ${b.note}`, t.id);
    t.updatedAt = now();
    touch(t.projectId);
    const note = [warning, gateNote].filter(Boolean).join(' ');
    return [200, note ? { ...t, warning: note } : t];
  }],
  ['POST', /^\/api\/tasks\/(\w+)\/claim$/, (m, b, { actor }) => {
    const t = liveTask(m[1]);
    if (!t) return notFound('task');
    const p = liveProject(t.projectId);
    presence(p, actor);
    const no = locked(p, actor); if (no) return no;
    if (actor !== 'me' && t.ownerGate) return gateRefusal(t);
    if (actor !== 'me' && planBlocksWork(p)) return [409, { error: approvalHint(p).message }];
    const held = checkpointBlock(p, actor); if (held) return held;
    if (t.claimedAt && t.agent && t.agent !== actor && t.status !== 'done' && Date.now() - new Date(t.claimedAt) < CLAIM_MS)
      return [409, { error: `"${t.title}" was claimed by ${t.agent} less than 2 hours ago. Pick another task.` }];
    t.agent = actor; t.claimedAt = now(); t.updatedAt = now();
    log(t.projectId, actor, `claimed "${t.title}"`, t.id);
    touch(t.projectId);
    return [200, t];
  }],
  ['DELETE', /^\/api\/tasks\/(\w+)$/, (m, b, { actor }) => {
    const t = liveTask(m[1]);
    if (!t) return notFound('task');
    const no = locked(liveProject(t.projectId), actor); if (no) return no;
    if (actor !== 'me' && t.ownerGate) return gateRefusal(t);
    t.deletedAt = now();
    log(t.projectId, actor, `moved "${t.title}" to Trash`, t.id);
    return [200, { ok: true }];
  }],
  ['POST', /^\/api\/tasks\/(\w+)\/restore$/, (m, b, { actor }) => {
    if (actor !== 'me') return ownerOnly;
    const t = db.tasks.find((x) => x.id === m[1] && x.deletedAt);
    if (!t) return notFound('deleted task');
    if (!liveProject(t.projectId)) return [409, { error: 'restore the project first' }];
    t.deletedAt = null; t.updatedAt = now();
    log(t.projectId, actor, `restored "${t.title}" from Trash`, t.id);
    return [200, t];
  }],
  ['POST', /^\/api\/projects\/(\w+)\/notes$/, (m, b, { actor }) => {
    const p = liveProject(m[1]);
    if (!p) return notFound('project');
    presence(p, actor);
    const from = actor === 'me' ? b.from || 'me' : 'agent';
    const kind = ['note', 'directive', 'question'].includes(b.kind) ? b.kind : 'note';
    if (kind !== 'question') { const no = locked(p, actor); if (no) return no; }
    const n = { id: id('n'), projectId: p.id, kind, from, actor: actor === 'me' ? from : actor, body: String(b.body || ''),
      status: 'open', response: '', createdAt: now(), resolvedAt: null, seenAt: null };
    if (kind === 'question') Object.assign(n, cleanChoices(b));
    db.notes.push(n);
    log(p.id, n.actor, from === 'me' ? `left a ${n.kind}` : 'asked you a question');
    if (from === 'agent' && kind === 'question') notify(`CoLoop: ${n.actor} asks about ${p.name}: ${n.body}`);
    touch(p.id);
    return [201, n];
  }],
  ['PATCH', /^\/api\/notes\/(\w+)$/, (m, b, { actor }) => {
    const n = db.notes.find((x) => x.id === m[1]);
    const p = n && liveProject(n.projectId);
    if (!p) return notFound('note');
    presence(p, actor);
    const no = locked(p, actor); if (no) return no;
    // Only the owner can close a checkpoint, otherwise an agent could unblock itself.
    if (n.kind === 'checkpoint' && actor !== 'me') return ownerOnly;
    if (b.status && !['open', 'folded', 'answered', 'withdrawn'].includes(b.status)) return [400, { error: 'unknown note status' }];
    if (b.response !== undefined) n.response = String(b.response);
    if (b.status) { n.status = b.status; n.resolvedAt = b.status === 'open' ? null : now(); }
    if (b.status === 'answered') n.seenAt = null;
    if (b.body !== undefined) n.body = String(b.body);
    if (b.status === 'folded') log(n.projectId, actor, `folded a note into the project${b.response ? ': ' + b.response : ''}`);
    if (b.status === 'answered') log(n.projectId, actor, 'answered a question');
    touch(n.projectId);
    return [200, n];
  }],
  /* An agent stops at a clean stopping point. The owner answers with Carry on or Start a fresh session. Allowed on a paused project, like post_update. */
  ['POST', /^\/api\/projects\/(\w+)\/checkpoints$/, (m, b, { actor }) => {
    const p = liveProject(m[1]);
    if (!p) return notFound('project');
    presence(p, actor);
    const cp = {};
    for (const [from, to] of CP_FIELDS) cp[to] = String(b[from] === undefined ? b[to] || '' : b[from] || '').trim().slice(0, 3000);
    if (!cp.whatWorks || !cp.whatsNext) return [400, { error: 'A checkpoint needs at least what_works and whats_next, in plain words.' }];
    // A newer checkpoint replaces any older one still waiting.
    for (const o of checkpointsOf(p)) if (o.status === 'open') { o.status = 'withdrawn'; o.resolvedAt = now(); o.response = 'Replaced by a newer checkpoint'; }
    const n = { id: id('n'), projectId: p.id, kind: 'checkpoint', from: 'agent', actor, body: cp.whatWorks.slice(0, 300), checkpoint: cp,
      status: 'open', response: '', answer: null, createdAt: now(), resolvedAt: null, seenAt: null, reminderAt: new Date(Date.now() + CHECKPOINT_MS).toISOString() };
    db.notes.push(n);
    log(p.id, actor, 'posted a checkpoint and stopped');
    notify(`CoLoop: ${actor} reached a stopping point on "${p.name}". Choose Carry on or Start a fresh session.`);
    touch(p.id);
    return [201, checkpointView(n)];
  }],
  ['POST', /^\/api\/checkpoints\/(\w+)\/answer$/, (m, b, { actor }) => {
    if (actor !== 'me') return ownerOnly;
    const n = db.notes.find((x) => x.id === m[1] && x.kind === 'checkpoint');
    const p = n && liveProject(n.projectId);
    if (!p) return notFound('checkpoint');
    const choice = CHECKPOINT_ANSWERS.find((c) => c.toLowerCase() === String(b.choice || '').trim().toLowerCase());
    if (!choice) return [400, { error: `choice must be "${CHECKPOINT_ANSWERS[0]}" or "${CHECKPOINT_ANSWERS[1]}"` }];
    if (n.status !== 'open') return [409, { error: 'this checkpoint is already answered' }];
    const text = String(b.text || '').trim().slice(0, 2000);
    n.status = 'answered'; n.resolvedAt = now(); n.seenAt = null;
    n.answer = { choice, text, at: n.resolvedAt };
    n.response = text ? `${choice}: ${text}` : choice;
    log(p.id, actor, `answered the checkpoint: ${choice}`);
    touch(p.id);
    return [200, checkpointView(n)];
  }],
  /* Read-only: compare an agent's progress file with the board and list what disagrees. Nothing is changed. */
  ['POST', /^\/api\/projects\/(\w+)\/drift$/, (m, b, { actor }) => {
    const p = liveProject(m[1]);
    if (!p) return notFound('project');
    presence(p, actor);
    const text = String(b.progress === undefined ? b.progress_text || '' : b.progress);
    if (!text.trim()) return [400, { error: 'send the contents of your progress file as progress' }];
    return [200, driftView(p, text.slice(0, 400000), b.plan_version)];
  }],
  ['POST', /^\/api\/projects\/(\w+)\/events$/, (m, b, { actor }) => {
    const p = liveProject(m[1]);
    if (!p) return notFound('project');
    presence(p, actor);
    const t = b.taskId ? liveTask(b.taskId) : null;
    if (t && t.projectId === p.id) t.updatedAt = now();
    log(p.id, actor === 'me' ? b.actor || 'agent' : actor, String(b.text || ''), t ? t.id : null);
    touch(p.id);
    return [201, { ok: true }];
  }],
  ['POST', /^\/api\/audits$/, (m, b, { actor }) => {
    if (actor !== 'me') return ownerOnly;
    const p = liveProject(b.projectId);
    if (!p) return notFound('project');
    const t = b.taskId ? liveTask(b.taskId) : null;
    if (b.taskId && (!t || t.projectId !== p.id)) return notFound('task');
    const a = { id: id('a'), projectId: p.id, taskId: t ? t.id : null, auditor: String(b.auditor || 'Any agent').slice(0, 80),
      focus: String(b.focus || '').slice(0, 2000), status: 'requested', verdict: '', summary: '', findings: [], checked: [],
      createdAt: now(), submittedAt: null, submittedBy: '', sentBackAt: null };
    db.audits.push(a);
    log(p.id, actor, `asked ${a.auditor} to audit ${t ? `"${t.title}"` : 'the project'}`, t ? t.id : null);
    touch(p.id);
    return [201, { ...a, prompt: auditPrompt(a) }];
  }],
  ['GET', /^\/api\/audits$/, (m, b, { actor, query }) => {
    const status = query.get('status'), who = (query.get('auditor') || '').toLowerCase();
    const list = db.audits.filter((a) => liveProject(a.projectId) && (!status || a.status === status)
      && (!who || a.auditor.toLowerCase().includes(who) || /^any/i.test(a.auditor)));
    return [200, list.map((a) => ({ id: a.id, projectId: a.projectId, taskId: a.taskId, auditor: a.auditor, status: a.status, verdict: a.verdict, focus: a.focus, createdAt: a.createdAt }))];
  }],
  ['GET', /^\/api\/audits\/(\w+)$/, (m, b, { actor }) => {
    const a = liveAudit(m[1]);
    if (!a) return notFound('audit');
    presence(liveProject(a.projectId), actor);
    return [200, auditView(a)];
  }],
  ['POST', /^\/api\/audits\/(\w+)\/submit$/, (m, b, { actor }) => {
    const a = liveAudit(m[1]);
    if (!a) return notFound('audit');
    presence(liveProject(a.projectId), actor);
    if (a.status !== 'requested') return [409, { error: `this audit is already ${a.status}` }];
    if (!VERDICTS.includes(b.verdict)) return [400, { error: 'verdict must be pass, notes or fail' }];
    a.verdict = b.verdict; a.summary = String(b.summary || '').slice(0, 10000);
    a.findings = cleanFindings(b.findings);
    a.checked = (Array.isArray(b.checked) ? b.checked : []).slice(0, 100).map((x) => String(x).slice(0, 500)).filter(Boolean);
    a.status = 'submitted'; a.submittedAt = now(); a.submittedBy = actor;
    const t = a.taskId && db.tasks.find((x) => x.id === a.taskId);
    log(a.projectId, actor, `submitted an audit of ${t ? `"${t.title}"` : 'the project'}: ${VERDICT_LABEL[a.verdict]}, ${a.findings.length} finding${a.findings.length === 1 ? '' : 's'}`, t ? t.id : null);
    notify(`CoLoop: ${actor} audited ${t ? `"${t.title}"` : liveProject(a.projectId).name}: ${VERDICT_LABEL[a.verdict]} (${a.findings.length} findings).`);
    touch(a.projectId);
    return [200, { ok: true, report: `/report/${a.id}` }];
  }],
  ['POST', /^\/api\/audits\/(\w+)\/cancel$/, (m, b, { actor }) => {
    if (actor !== 'me') return ownerOnly;
    const a = liveAudit(m[1]);
    if (!a) return notFound('audit');
    if (a.status !== 'requested') return [409, { error: `this audit is already ${a.status}` }];
    a.status = 'cancelled';
    log(a.projectId, actor, `cancelled an audit request to ${a.auditor}`, a.taskId);
    return [200, a];
  }],
  ['POST', /^\/api\/audits\/(\w+)\/send-back$/, (m, b, { actor }) => {
    if (actor !== 'me') return ownerOnly;
    const a = liveAudit(m[1]);
    if (!a) return notFound('audit');
    const t = a.taskId && liveTask(a.taskId);
    if (a.status !== 'submitted' || !t) return [409, { error: 'only a submitted task audit can send the task back' }];
    const lines = a.findings.map((f) => `- [${f.severity}] ${f.title}${f.file ? ` (${f.file}${f.line ? ':' + f.line : ''})` : ''}${f.detail ? `: ${f.detail}` : ''}`);
    if (t.status !== 'doing') { t.status = 'doing'; t.statusAt = now(); t.summary = ''; t.links = []; t.blockNote = ''; }
    t.updatedAt = now();
    a.sentBackAt = now();
    db.notes.push({ id: id('n'), projectId: t.projectId, kind: 'directive', from: 'me', actor: 'me', status: 'open', response: '', createdAt: now(), resolvedAt: null, seenAt: null,
      body: `Rework "${t.title}": the audit by ${a.submittedBy || a.auditor} came back ${VERDICT_LABEL[a.verdict]}. ${a.summary}\n${lines.join('\n')}\nFull report: /report/${a.id}`.trim() });
    log(t.projectId, actor, `sent "${t.title}" back to Doing with the audit findings`, t.id);
    touch(t.projectId);
    return [200, { ok: true }];
  }],
  ['POST', /^\/api\/import$/, (m, b, { actor }) => {
    if (actor !== 'me') return ownerOnly;
    const bad = importError(b.data);
    if (bad) return [400, { error: bad }];
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    fs.writeFileSync(path.join(BACKUP_DIR, 'before-import.json'), JSON.stringify(db, null, 2));
    const { projects, tasks, notes, events, audits } = b.data;
    db = migrate({ projects, tasks, notes, events, audits, agents: db.agents, settings: { ...b.data.settings, onboarded: true } });
    return [200, { ok: true, projects: projects.length }];
  }],
];

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { try { const b = Buffer.concat(chunks).toString('utf8'); resolve(b ? JSON.parse(b) || {} : {}); } catch { resolve({}); } });
  });
}
function authorized(req, url) {
  if (!TOKEN) return true;
  const given = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || url.searchParams.get('token') || '';
  const hash = (s) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(hash(given), hash(TOKEN));
}
function headerValue(req, name) {
  try { return decodeURIComponent(req.headers[name] || ''); } catch { return ''; }
}
const headerActor = (req) => headerValue(req, 'x-coloop-actor');

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) {
    if (!authorized(req, url)) return send(res, 401, { error: 'access token required' });
    if (url.pathname === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write('data: hello\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (url.pathname === '/api/export' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="coloop-export-${lagosDay()}.json"` });
      return res.end(JSON.stringify(db, null, 2));
    }
    seenAgent(headerActor(req), headerValue(req, 'x-coloop-client'));
    for (const [method, re, fn] of routes) {
      const m = url.pathname.match(re);
      if (!m || req.method !== method) continue;
      // Requiring JSON stops other websites from writing to the board with a plain form post.
      if (method !== 'GET' && !/application\/json/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'send JSON' });
      const body = method === 'GET' ? {} : await readBody(req);
      const actor = String(body.actor || headerActor(req) || 'me');
      const [code, out] = await fn(m, body, { actor, query: url.searchParams });
      if (method !== 'GET' && code < 300) save();
      return send(res, code, out);
    }
    return send(res, 404, { error: 'no such route' });
  }
  const rep = url.pathname.match(/^\/report\/(\w+)$/);
  if (rep) {
    if (!authorized(req, url)) { res.writeHead(401, { 'Content-Type': 'text/plain' }); return res.end('access token required (add ?token=...)'); }
    const a = liveAudit(rep[1]);
    if (!a) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('audit not found'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(reportHtml(a));
  }
  const mp = url.pathname.match(/^\/projects\/(\w+)\/map\.html$/);
  if (mp) {
    if (!authorized(req, url)) { res.writeHead(401, { 'Content-Type': 'text/plain' }); return res.end('access token required (add ?token=...)'); }
    const p = liveProject(mp[1]);
    const fp = p && floorplan.read(p.folder);
    const page = fp && fp.hasPage ? path.join(fp.dir, 'index.html') : '';
    if (!page || fs.statSync(page).size > 20 * 1024 * 1024) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('no map yet'); }
    // Sandboxed with no network: the map is another tool's page, so it can draw but not call out or reach the board.
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "sandbox allow-scripts; connect-src 'none'; form-action 'none'" });
    return fs.createReadStream(page).pipe(res);
  }
  const file = path.join(PUBLIC, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname));
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

http.createServer((req, res) => {
  handle(req, res).catch((e) => { console.error(e); if (!res.headersSent) send(res, 500, { error: 'server error' }); });
}).listen(PORT, HOST, () => {
  daily();
  setInterval(daily, DAY);
  syncAllFloorplans();
  setInterval(syncAllFloorplans, FP_POLL).unref();
  console.log(`CoLoop running at http://localhost:${PORT}`);
});
