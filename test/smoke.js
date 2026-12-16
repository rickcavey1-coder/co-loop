// CoLoop smoke test. Runs isolated servers (temp data, ports 4479 to 4481) and drives the API and MCP bridge.
// Run: npm test
const { spawn } = require('child_process');
const http = require('http'); const path = require('path'); const os = require('os'); const fs = require('fs');
const assert = require('assert');
const PORT = 4479, BASE = `http://localhost:${PORT}`;
const root = path.join(__dirname, '..');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('COLOOP_')));
const dirs = [], procs = [];

function tmp() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'coloop-test-')); dirs.push(d); return d; }
function server(port, data, env = {}) {
  const p = spawn(process.execPath, [path.join(root, 'server.js')], { env: { ...clean, COLOOP_PORT: port, COLOOP_DATA: data, ...env }, stdio: 'ignore' });
  procs.push(p); return p;
}
async function up(base) { for (let i = 0; i < 40; i++) { try { await fetch(base + '/api/state'); return; } catch { await wait(150); } } throw new Error('server did not start: ' + base); }
const call = async (base, m, p, b, headers = {}) => {
  const r = await fetch(base + p, { method: m, headers: { 'Content-Type': 'application/json', ...headers }, body: m === 'GET' ? undefined : JSON.stringify(b || {}) });
  return [r.status, await r.json()];
};
const api = (m, p, b, h) => call(BASE, m, p, b, h);

function mcp(msgs, env = {}) {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [path.join(root, 'mcp.js')], { env: { ...clean, COLOOP_URL: BASE, COLOOP_AGENT: 'Smoke', ...env } });
    let out = ''; const want = msgs.filter((x) => x.id !== undefined).length;
    const timer = setTimeout(() => { c.kill(); reject(new Error('mcp timeout')); }, 15000);
    c.stdout.setEncoding('utf8');
    c.stdout.on('data', (d) => {
      out += d; const lines = out.split('\n').slice(0, -1);
      if (lines.length >= want) { clearTimeout(timer); c.kill(); resolve(lines.map((l) => JSON.parse(l)).sort((a, b) => a.id - b.id)); }
    });
    for (const x of msgs) c.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...x }) + '\n');
  });
}
const tool = async (name, args, env) => (await mcp([{ id: 1, method: 'tools/call', params: { name, arguments: args } }], env))[0].result;
const json = (r) => { assert.ok(!r.isError, r.content[0].text); return JSON.parse(r.content[0].text); };

(async () => {
  // An old v0.1 store with stale backups: checks migration, backup creation and rotation.
  const DATA = tmp(), at = '2026-01-01T10:00:00.000Z';
  fs.writeFileSync(path.join(DATA, 'coloop.json'), JSON.stringify({
    projects: [{ id: 'p_old', name: 'Old', goal: '', folder: '', status: 'active', priority: 'med', createdBy: 'me', createdAt: at, updatedAt: at }],
    tasks: [{ id: 't_old', projectId: 'p_old', title: 'Legacy', detail: '', status: 'doing', priority: 'med', agent: '', createdBy: 'me', createdAt: at, updatedAt: at }],
    notes: [], events: [] }));
  fs.mkdirSync(path.join(DATA, 'backups'));
  for (let i = 1; i <= 8; i++) fs.writeFileSync(path.join(DATA, 'backups', `coloop-2020-01-0${i}.json`), '{}');

  // Fake Telegram endpoint.
  const sent = [];
  const tg = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { sent.push(JSON.parse(b).text); res.end('{}'); }); });
  await new Promise((r) => tg.listen(0, '127.0.0.1', r));
  const startup = tmp(); // stands in for the Windows Startup folder, the real one is never touched
  const HOME = tmp(), fakebin = tmp(); // a fake home for one-click connect, and a fake codex on PATH for audit Run now
  if (process.platform === 'win32') fs.writeFileSync(path.join(fakebin, 'codex.cmd'), '@echo %* > "%~dp0args.txt"\r\n');
  server(PORT, DATA, { COLOOP_HOME_DIR: HOME, PATH: fakebin + path.delimiter + (clean.PATH || clean.Path || ''), COLOOP_STARTUP_DIR: startup, COLOOP_FP_POLL: '300', COLOOP_TG_TOKEN: 'test', COLOOP_TG_CHAT: '1', COLOOP_TG_API: `http://127.0.0.1:${tg.address().port}` });
  await up(BASE);

  let [s, b] = await api('GET', '/api/state');
  assert.equal(b.tasks[0].blockedBy.length, 0); assert.equal(b.projects[0].milestones.length, 0);
  const backups = fs.readdirSync(path.join(DATA, 'backups')).sort();
  assert.equal(backups.length, 7, 'keeps 7 backups'); assert.ok(backups[6] > 'coloop-2025', 'backup file created');

  [s, b] = await api('POST', '/api/projects', { name: 'Smoke', folder: 'C:/x', tasks: [{ title: 'A' }, { title: 'B' }] });
  assert.equal(s, 201); assert.equal(b.tasks.length, 2); assert.equal(b.project.folder, 'C:/x');
  const pid = b.project.id, [tid, tid2] = b.tasks.map((t) => t.id);

  // Review summary, set through the bridge.
  let t = json(await tool('update_task', { task_id: tid, status: 'review', note: 'ready', summary: 'Check the form', links: ['src/a.js', 'https://example.com/pr/1'] }));
  assert.equal(t.status, 'review'); assert.equal(t.summary, 'Check the form'); assert.equal(t.links.length, 2);
  [s, t] = await api('PATCH', `/api/tasks/${tid}`, { status: 'doing' }); assert.equal(t.summary, '', 'send back clears the old summary');

  // Note receipts: only an agent reading the project marks it seen.
  let [, note] = await api('POST', `/api/projects/${pid}/notes`, { kind: 'directive', body: 'do X' });
  [s, b] = await api('GET', `/api/projects/${pid}`); assert.equal(b.notes[0].seenAt, null); assert.equal(b.project.lastAgentAt !== null, true);
  b = json(await tool('get_project', { project_id: pid })); assert.ok(b.notes[0].seenAt);
  [s, b] = await api('PATCH', `/api/notes/${note.id}`, { status: 'folded', response: 'done X' }); assert.equal(b.status, 'folded');

  const r = await mcp([
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'list_projects', arguments: {} } },
  ]);
  assert.ok(r[0].result.instructions.includes('claim_task'));
  const names = r[1].result.tools.map((x) => x.name);
  assert.ok(names.includes('claim_task') && names.includes('add_milestone') && names.includes('submit_audit') && names.includes('set_plan') && names.includes('post_checkpoint') && names.includes('check_drift') && names.length === 16);
  assert.ok(r[0].result.instructions.includes('node mcp.js init'));
  assert.ok(JSON.parse(r[2].result.content[0].text).some((p) => p.folder === 'C:/x'));

  // ask_owner wait: answer it from here while the bridge polls.
  const [, pending] = await api('POST', `/api/projects/${pid}/notes`, { kind: 'note', body: 'unrelated' });
  const asking = tool('ask_owner', { project_id: pid, question: 'Blue or green?', wait: true }, { COLOOP_POLL_MS: '100' });
  let q;
  for (let i = 0; i < 50 && !q; i++) { await wait(100); [, b] = await api('GET', '/api/state'); q = b.notes.find((n) => n.body === 'Blue or green?'); }
  await wait(250);
  [, b] = await api('GET', '/api/state'); assert.equal(b.notes.find((n) => n.id === pending.id).seenAt, null, 'polling does not mark other notes seen');
  await api('PATCH', `/api/notes/${q.id}`, { status: 'answered', response: 'Green' });
  assert.equal(json(await asking).answer, 'Green');
  const timeout = json(await tool('ask_owner', { project_id: pid, question: 'Anyone?', wait: true }, { COLOOP_POLL_MS: '50', COLOOP_WAIT_MS: '200' }));
  assert.equal(timeout.answered, false); assert.ok(timeout.message.startsWith('no answer yet'));

  // Claims.
  t = json(await tool('claim_task', { task_id: tid })); assert.equal(t.agent, 'Smoke'); assert.ok(t.claimedAt);
  const clash = await tool('claim_task', { task_id: tid }, { COLOOP_AGENT: 'Other' });
  assert.ok(clash.isError && clash.content[0].text.includes('claimed by Smoke'));
  assert.ok(json(await tool('update_task', { task_id: tid, note: 'peek' }, { COLOOP_AGENT: 'Other' })).warning.includes('Smoke'));

  // Milestones and dependencies.
  const ms = json(await tool('add_milestone', { project_id: pid, title: 'Beta' }));
  t = json(await tool('update_task', { task_id: tid2, milestone_id: ms.id, blocked_by: [tid] })); assert.deepEqual(t.blockedBy, [tid]); assert.equal(t.milestoneId, ms.id);
  [s] = await api('PATCH', `/api/tasks/${tid}`, { blockedBy: [tid2] }); assert.equal(s, 400, 'loops are refused');
  await api('PATCH', `/api/tasks/${tid}`, { status: 'done' });
  [, b] = await api('GET', `/api/projects/${pid}`); assert.ok(b.events.some((e) => e.text.includes('"B" is unblocked')));

  // Pause enforcement.
  await api('PATCH', `/api/projects/${pid}`, { status: 'paused' });
  for (const [name, args] of [['update_task', { task_id: tid2, status: 'doing' }], ['add_tasks', { project_id: pid, tasks: [{ title: 'C' }] }],
    ['claim_task', { task_id: tid2 }], ['add_milestone', { project_id: pid, title: 'No' }], ['fold_note', { note_id: pending.id, response: 'x' }]]) {
    const res = await tool(name, args); assert.ok(res.isError && res.content[0].text.includes('paused'), name + ' should be refused while paused');
  }
  json(await tool('post_update', { project_id: pid, text: 'stopping' }));
  json(await tool('ask_owner', { project_id: pid, question: 'Resume?' }));
  [s] = await api('PATCH', `/api/tasks/${tid2}`, { priority: 'high' }); assert.equal(s, 200, 'owner can still edit');

  // Archive.
  [s, b] = await api('PATCH', `/api/projects/${pid}`, { status: 'archived' }); assert.equal(b.status, 'archived');
  assert.ok((await tool('add_tasks', { project_id: pid, tasks: [{ title: 'C' }] })).isError);
  [s] = await api('PATCH', `/api/projects/${pid}`, { status: 'nonsense' }); assert.equal(s, 400);
  await api('PATCH', `/api/projects/${pid}`, { status: 'active' });

  // Notifications.
  json(await tool('update_task', { task_id: tid2, status: 'blocked' }));
  json(await tool('update_task', { task_id: tid2, status: 'review' }));
  await wait(300);
  for (const word of ['Blue or green?', 'is blocked', 'ready for your check']) assert.ok(sent.some((x) => x.includes(word)), 'telegram: ' + word);

  // Soft delete and restore.
  [s] = await api('DELETE', `/api/tasks/${tid2}`); assert.equal(s, 200);
  [, b] = await api('GET', '/api/state'); assert.ok(!b.tasks.some((x) => x.id === tid2) && b.trash.tasks.some((x) => x.id === tid2));
  [s] = await api('POST', `/api/tasks/${tid2}/restore`); assert.equal(s, 200);
  [s] = await api('DELETE', `/api/projects/${pid}`); assert.equal(s, 200);
  [s] = await api('GET', `/api/projects/${pid}`); assert.equal(s, 404);
  [, b] = await api('GET', '/api/state'); assert.ok(b.trash.projects.some((x) => x.id === pid) && !b.tasks.some((x) => x.projectId === pid));
  [s] = await api('POST', `/api/projects/${pid}/restore`); assert.equal(s, 200);
  [, b] = await api('GET', `/api/projects/${pid}`); assert.equal(b.tasks.length, 2);

  // Export, import and the JSON-only rule.
  const exported = await (await fetch(BASE + '/api/export')).json();
  [s] = await api('POST', '/api/import', { data: { projects: [] } }); assert.equal(s, 400);
  [s] = await api('POST', '/api/import', { data: { ...exported, projects: [{ id: "x'<", status: 'active' }] } }); assert.equal(s, 400);
  [s] = await api('POST', '/api/import', { data: exported }); assert.equal(s, 200);
  assert.ok(fs.existsSync(path.join(DATA, 'backups', 'before-import.json')));
  const plain = await fetch(BASE + '/api/projects', { method: 'POST', body: '{"name":"x"}' }); assert.equal(plain.status, 415);

  // Connected agents: recorded from the bridge, named by MCP client, and kept across an import.
  await mcp([{ id: 1, method: 'initialize', params: { clientInfo: { name: 'codex-mcp-client' } } },
    { id: 2, method: 'tools/call', params: { name: 'list_projects', arguments: {} } }], { COLOOP_AGENT: 'Codex' });
  [, b] = await api('GET', '/api/state');
  assert.ok(b.agents.some((a) => a.name === 'Codex' && a.client === 'codex-mcp-client'), 'client recorded');
  assert.ok(b.agents.some((a) => a.name === 'Smoke') && !b.agents.some((a) => a.name === 'me'));
  await api('POST', '/api/import', { data: exported });
  [, b] = await api('GET', '/api/state'); assert.ok(b.agents.some((a) => a.name === 'Codex'), 'import keeps agents');
  assert.equal((await fetch(BASE + '/icons/codex.svg')).headers.get('content-type'), 'image/svg+xml');

  // Settings info and start at sign-in.
  [s, b] = await api('GET', '/api/info'); assert.equal(s, 200); assert.ok(b.mcpPath.endsWith('/mcp.js') && b.backups.count > 0);
  [s] = await api('POST', '/api/autostart', { enabled: true, actor: 'Smoke' }); assert.equal(s, 403, 'agents cannot change startup');
  [s] = await api('POST', '/api/autostart', {}); assert.equal(s, 400);
  if (process.platform === 'win32') {
    assert.equal(b.autostart.enabled, false);
    [s, b] = await api('POST', '/api/autostart', { enabled: true }); assert.equal(s, 200, b.error); assert.equal(b.enabled, true);
    assert.ok(fs.existsSync(path.join(startup, 'CoLoop.lnk')));
    [s, b] = await api('POST', '/api/autostart', { enabled: false }); assert.equal(b.enabled, false);
    assert.ok(!fs.existsSync(path.join(startup, 'CoLoop.lnk')));
  }

  // Audits: owner requests, an auditor reads and submits through MCP, report page renders, failed audit sends the task back.
  [, b] = await api('POST', '/api/projects', { name: 'Audited', folder: 'C:/repo', tasks: [{ title: 'Ship <it>', status: 'review', summary: 'done' }] });
  const ap = b.project.id, at1 = b.tasks[0].id;
  [s] = await api('POST', '/api/audits', { projectId: ap, taskId: at1, auditor: 'Codex', actor: 'Smoke' }); assert.equal(s, 403, 'agents cannot request audits');
  [s, b] = await api('POST', '/api/audits', { projectId: ap, taskId: at1, auditor: 'Codex', focus: 'security' }); assert.equal(s, 201);
  const aid = b.id; assert.ok(b.prompt.includes(aid));
  let list = json(await tool('list_audit_requests', { auditor: 'codex' })); assert.ok(list.some((x) => x.id === aid));
  const req = json(await tool('get_audit_request', { audit_id: aid }));
  assert.equal(req.project.folder, 'C:/repo'); assert.equal(req.task.title, 'Ship <it>'); assert.equal(req.audit.focus, 'security');
  let page = await (await fetch(`${BASE}/report/${aid}`)).text(); assert.ok(page.includes('Waiting for Codex'));
  [s] = await api('POST', `/api/audits/${aid}/submit`, { verdict: 'maybe' }); assert.equal(s, 400);
  json(await tool('submit_audit', { audit_id: aid, verdict: 'fail', summary: 'Needs work', checked: ['read server.js'],
    findings: [{ severity: 'low', title: 'Nit', file: 'a.js', line: 3 }, { severity: 'high', title: '<script>alert(1)</script>', detail: 'bad', file: 'b.js', line: 9 }] }, { COLOOP_AGENT: 'Codex' }));
  [s] = await api('POST', `/api/audits/${aid}/submit`, { verdict: 'pass' }); assert.equal(s, 409, 'only one submission');
  page = await (await fetch(`${BASE}/report/${aid}`)).text();
  assert.ok(page.includes('Fail') && page.includes('b.js:9') && page.includes('read server.js'));
  assert.ok(!page.includes('<script>alert') && page.includes('&lt;script&gt;'), 'report escapes text');
  assert.ok(page.indexOf('b.js') < page.indexOf('a.js'), 'highest severity first');
  assert.equal((await fetch(`${BASE}/report/nope`)).status, 404);
  [, b] = await api('GET', '/api/state'); assert.equal(b.audits.find((x) => x.id === aid).status, 'submitted');
  [s] = await api('POST', `/api/audits/${aid}/send-back`, { actor: 'Smoke' }); assert.equal(s, 403);
  [s] = await api('POST', `/api/audits/${aid}/send-back`, {}); assert.equal(s, 200);
  [, b] = await api('GET', `/api/projects/${ap}`);
  assert.equal(b.tasks[0].status, 'doing'); assert.ok(b.notes.some((n) => n.kind === 'directive' && n.body.includes('alert(1)') && n.body.includes('b.js:9')));
  [, b] = await api('POST', '/api/audits', { projectId: ap, auditor: 'Hermes' });
  [s] = await api('POST', `/api/audits/${b.id}/cancel`, {}); assert.equal(s, 200);
  const exp2 = await (await fetch(BASE + '/api/export')).json(); assert.equal(exp2.audits.length, 2);
  await api('POST', '/api/import', { data: exp2 });
  [, b] = await api('GET', '/api/state'); assert.equal(b.audits.length, 2, 'import keeps audits');

  // One-click connect: merges into an agent's config file without losing what is there.
  [, b] = await api('GET', '/api/info'); assert.ok(b.connectable.includes('cursor') && b.runnable.includes('codex'));
  fs.mkdirSync(path.join(HOME, '.cursor')); fs.writeFileSync(path.join(HOME, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
  [s] = await api('POST', '/api/connect/cursor', { actor: 'Smoke' }); assert.equal(s, 403);
  [s, b] = await api('POST', '/api/connect/cursor', {}); assert.equal(s, 200, JSON.stringify(b));
  const cur = JSON.parse(fs.readFileSync(path.join(HOME, '.cursor', 'mcp.json'), 'utf8'));
  assert.ok(cur.mcpServers.other && cur.mcpServers.coloop.args[0].endsWith('mcp.js') && cur.mcpServers.coloop.env.COLOOP_AGENT === 'Cursor');
  assert.ok(fs.existsSync(path.join(HOME, '.cursor', 'mcp.json.coloop-bak')), 'backs up the old config');
  [s] = await api('POST', '/api/connect/gemini', {}); assert.equal(s, 200); // creates a missing file
  assert.ok(fs.existsSync(path.join(HOME, '.gemini', 'settings.json')));
  fs.mkdirSync(path.join(HOME, '.codeium', 'windsurf'), { recursive: true }); fs.writeFileSync(path.join(HOME, '.codeium', 'windsurf', 'mcp_config.json'), '{ // comment\n}');
  [s] = await api('POST', '/api/connect/windsurf', {}); assert.equal(s, 400, 'refuses a config it cannot parse');
  [s] = await api('POST', '/api/connect/hermes', {}); assert.equal(s, 400, 'no one-click for hermes');
  // Audit Run now.
  [, b] = await api('POST', '/api/audits', { projectId: ap, auditor: 'Any agent' });
  [s] = await api('POST', `/api/audits/${b.id}/run`, {}); assert.equal(s, 400, 'unknown auditor cannot be started');
  [, b] = await api('POST', '/api/audits', { projectId: ap, auditor: 'Codex' });
  [s] = await api('POST', `/api/audits/${b.id}/run`, { actor: 'Smoke' }); assert.equal(s, 403);
  if (process.platform === 'win32') {
    [s, b] = await api('POST', `/api/audits/${b.id}/run`, {}); assert.equal(s, 200, JSON.stringify(b)); assert.ok(b.runStartedAt);
    for (let i = 0; i < 30 && !fs.existsSync(path.join(fakebin, 'args.txt')); i++) await wait(200);
    const args = fs.readFileSync(path.join(fakebin, 'args.txt'), 'utf8'); assert.ok(args.includes('exec') && args.includes(b.id), 'codex got the audit prompt');
  }

  // Plan and approval gates.
  const B3 = 'http://localhost:4482'; // a brand new install
  server(4482, tmp()); await up(B3);
  [, b] = await call(B3, 'GET', '/api/state');
  assert.deepEqual(b.settings, { onboarded: false, approval: { taskDone: 'hands-on', planStart: 'hands-on' } }, 'fresh install: hands-on, not onboarded');
  [, b] = await call(B3, 'POST', '/api/settings', { approval: { taskDone: 'yolo' }, onboarded: true });
  assert.deepEqual(b, { onboarded: true, approval: { taskDone: 'yolo', planStart: 'hands-on' } }, 'settings save one gate at a time');
  [, b] = await api('GET', '/api/state'); assert.ok(b.settings.approval && typeof b.settings.onboarded === 'boolean');
  [s] = await api('POST', '/api/settings', { approval: { taskDone: 'yolo' }, actor: 'Smoke' }); assert.equal(s, 403, 'agents cannot change gates');
  [s] = await api('POST', '/api/settings', { approval: { planStart: 'reckless' } }); assert.equal(s, 400, 'bad mode rejected');
  [, b] = await api('POST', '/api/projects', { name: 'Planned', folder: 'C:/plan', tasks: [{ title: 'Build it' }] });
  const pp = b.project.id, pt = b.tasks[0].id;
  [, b] = await api('GET', `/api/projects/${pp}`); assert.equal(b.approval.plan, 'none'); assert.equal(b.approval.canBuild, true, 'no plan does not block');
  [s] = await api('PUT', `/api/projects/${pp}/plan`, { actor: 'Smoke' }); assert.equal(s, 400, 'empty plan rejected');
  let pr = json(await tool('set_plan', { project_id: pp, overview: 'A **small** app', architecture: '| a | b |\n|---|---|\n| 1 | 2 |', repo_map: '- src/ code' }));
  assert.equal(pr.plan.status, 'draft'); assert.equal(pr.plan.version, 1); assert.equal(pr.approval.canBuild, false);
  [s, b] = await api('POST', `/api/tasks/${pt}/claim`, { actor: 'Smoke' }); assert.equal(s, 409, 'draft plan blocks claims');
  [s] = await api('PATCH', `/api/tasks/${pt}`, { actor: 'Smoke', status: 'doing' }); assert.equal(s, 409, 'draft plan blocks doing');
  [s] = await api('POST', `/api/projects/${pp}/plan/approve`, { actor: 'Smoke' }); assert.equal(s, 403, 'agents cannot approve');
  [, b] = await api('GET', '/api/state'); assert.equal(b.projects.find((x) => x.id === pp).plan.overview, 'A **small** app');
  [s, b] = await api('POST', `/api/projects/${pp}/plan/approve`, {}); assert.equal(s, 200); assert.equal(b.status, 'approved');
  [s] = await api('POST', `/api/tasks/${pt}/claim`, { actor: 'Smoke' }); assert.equal(s, 200, 'approved plan lets agents build');
  pr = json(await tool('set_plan', { project_id: pp, overview: 'A small app for notes' }));
  assert.equal(pr.plan.status, 'approved', 'an agent edit keeps an approved plan approved'); assert.equal(pr.plan.version, 2);
  assert.ok(pr.plan.architecture.includes('| 1 | 2 |'), 'unsent parts are kept'); assert.equal(pr.plan.history.length, 1);
  pr = json(await tool('set_plan', { project_id: pp, overview: 'A small app for notes' })); assert.equal(pr.unchanged, true, 'same text is not a new version');
  [, b] = await api('GET', '/api/state'); assert.ok(b.projects.find((x) => x.id === pp).plan.seenVersion < 2);
  [s] = await api('POST', `/api/projects/${pp}/plan/seen`, {}); assert.equal(s, 200);
  [, b] = await api('GET', '/api/state'); assert.equal(b.projects.find((x) => x.id === pp).plan.seenVersion, 2);
  // Task done: Hands-On turns done into review, YOLO lets it through.
  [s, b] = await api('PATCH', `/api/tasks/${pt}`, { actor: 'Smoke', status: 'done', files: ['src/a.js', 'src/a.js', 'src/b.js'] });
  assert.equal(b.status, 'review'); assert.ok(b.warning.includes('Hands-On')); assert.deepEqual(b.files, ['src/a.js', 'src/b.js']);
  [, b] = await api('POST', '/api/settings', { approval: { taskDone: 'yolo' } }); assert.equal(b.approval.taskDone, 'yolo');
  [, b] = await api('PATCH', `/api/tasks/${pt}`, { actor: 'Smoke', status: 'done' }); assert.equal(b.status, 'done', 'YOLO lets agents finish');
  // YOLO plan start: an agent plan is approved on the spot.
  [, b] = await api('POST', '/api/settings', { approval: { planStart: 'yolo' } });
  [, b] = await api('POST', '/api/projects', { name: 'Fast', folder: 'C:/fast' });
  const fp = b.project.id;
  pr = json(await tool('set_plan', { project_id: fp, overview: 'Quick start' })); assert.equal(pr.plan.status, 'approved'); assert.equal(pr.approval.canBuild, true);
  // A draft written while Hands-On is on stops blocking when you flip to YOLO.
  await api('POST', '/api/settings', { approval: { planStart: 'hands-on' } });
  [, b] = await api('POST', '/api/projects', { name: 'Gated', folder: 'C:/gated', tasks: [{ title: 'Wait' }] });
  const gp = b.project.id, gt = b.tasks[0].id;
  json(await tool('set_plan', { project_id: gp, overview: 'Needs a yes' }));
  [s] = await api('POST', `/api/tasks/${gt}/claim`, { actor: 'Smoke' }); assert.equal(s, 409);
  await api('POST', '/api/settings', { approval: { planStart: 'yolo' } });
  [s] = await api('POST', `/api/tasks/${gt}/claim`, { actor: 'Smoke' }); assert.equal(s, 200, 'YOLO Mode stops a pending plan from blocking');
  await api('POST', '/api/settings', { approval: { planStart: 'hands-on', taskDone: 'hands-on' } });
  // The owner can write and edit a plan, and it counts as approved.
  [, b] = await api('POST', '/api/projects', { name: 'Mine', folder: 'C:/mine' });
  [s, b] = await api('PUT', `/api/projects/${b.project.id}/plan`, { overview: 'My own plan' }); assert.equal(b.plan.status, 'approved'); assert.equal(b.plan.approvedBy, 'me');
  // Owner gates: agents cannot claim, change, close or delete them. The owner can, and can flag or unflag any task.
  [, b] = await api('POST', '/api/projects', { name: 'Gates', folder: 'C:/gates', tasks: [{ title: 'Gate: Phase 1 passed (Wale)' }, { title: 'Plain work' }, { title: 'Flagged', ownerGate: true }] });
  const [og, pw, fg] = b.tasks.map((x) => x.id);
  assert.ok(b.tasks[0].ownerGate && !b.tasks[1].ownerGate && b.tasks[2].ownerGate, 'Gate: titles and the flag mark owner gates');
  await api('POST', '/api/settings', { approval: { planStart: 'yolo' } });
  [s, b] = await api('POST', `/api/tasks/${og}/claim`, { actor: 'Smoke' }); assert.equal(s, 403); assert.ok(b.error.includes('owner gate'));
  for (const body of [{ status: 'done' }, { status: 'review' }, { title: 'Gate: renamed' }, { ownerGate: false }]) {
    [s] = await api('PATCH', `/api/tasks/${og}`, { actor: 'Smoke', ...body }); assert.equal(s, 403, 'agent cannot change a gate: ' + JSON.stringify(body));
  }
  [s] = await api('DELETE', `/api/tasks/${fg}`, { actor: 'Smoke' }); assert.equal(s, 403, 'agent cannot delete a gate');
  [s] = await api('PATCH', `/api/tasks/${pw}`, { actor: 'Smoke', status: 'doing' }); assert.equal(s, 200, 'plain tasks are untouched');
  [s, b] = await api('PATCH', `/api/tasks/${og}`, { status: 'done' }); assert.equal(s, 200); assert.equal(b.status, 'done', 'the owner can close a gate');
  [s, b] = await api('PATCH', `/api/tasks/${fg}`, { ownerGate: false }); assert.equal(b.ownerGate, false, 'the owner can unflag');
  [s] = await api('PATCH', `/api/tasks/${fg}`, { actor: 'Smoke', status: 'doing' }); assert.equal(s, 200, 'an unflagged task is open to agents');
  await api('POST', '/api/settings', { approval: { planStart: 'hands-on' } });
  // Questions can carry pick-able options with a recommendation; junk is trimmed and an unknown recommendation is dropped.
  const qa = json(await tool('ask_owner', { project_id: pid, question: 'Which one?', options: [{ label: 'Do A', detail: 'quick' }, { label: 'Do B' }, { label: '  ' }], recommended: 'Do A', if_later: 'Nothing waits' }));
  assert.equal(qa.options.length, 2); assert.equal(qa.recommended, 'Do A'); assert.equal(qa.ifLater, 'Nothing waits');
  const qb = json(await tool('ask_owner', { project_id: pid, question: 'Which two?', options: ['X', 'Y'], recommended: 'Z' }));
  assert.equal(qb.options[0].label, 'X'); assert.equal(qb.recommended, '');
  const qc = json(await tool('ask_owner', { project_id: pid, question: 'Plain?' }));
  assert.equal(qc.options, undefined);

  // Plain Detail: agents may not add a task, or blank a Detail, without a readable explanation. The owner is not held to it.
  [, b] = await api('POST', '/api/projects', { name: 'Detail', folder: 'C:/detail' });
  const dp = b.project.id;
  [s, b] = await api('POST', `/api/projects/${dp}/tasks`, { actor: 'Smoke', tasks: [{ title: 'Has none' }] }); assert.equal(s, 400); assert.ok(b.error.includes('needs a detail'), 'agent task without Detail is refused');
  [s] = await api('POST', `/api/projects/${dp}/tasks`, { actor: 'Smoke', tasks: [{ title: 'Blank', detail: '   ' }] }); assert.equal(s, 400, 'whitespace is not a Detail');
  [s] = await api('POST', '/api/projects', { actor: 'Smoke', name: 'NoDetail', tasks: [{ title: 'X' }] }); assert.equal(s, 400, 'create_project tasks need a Detail');
  [s, b] = await api('POST', `/api/projects/${dp}/tasks`, { actor: 'Smoke', tasks: [{ title: 'Fine', detail: 'Adds a simple login page so you can sign in.' }] }); assert.equal(s, 201);
  [s] = await api('PATCH', `/api/tasks/${b[0].id}`, { actor: 'Smoke', detail: '' }); assert.equal(s, 400, 'agent cannot blank a Detail');
  [s] = await api('POST', `/api/projects/${dp}/tasks`, { tasks: [{ title: 'Owner adds' }] }); assert.equal(s, 201, 'the owner may add a task with no Detail');
  // Resume view: ready tasks only, in order, no gates, no claimed or blocked ones.
  [, b] = await api('POST', '/api/projects', { name: 'Resume', folder: 'C:/resume' });
  const rp = b.project.id;
  [, b] = await api('POST', `/api/projects/${rp}/milestones`, { title: 'Second', order: 2 }); const rm2 = b.id;
  [, b] = await api('POST', `/api/projects/${rp}/milestones`, { title: 'First', order: 1 }); const rm1 = b.id;
  [, b] = await api('POST', `/api/projects/${rp}/tasks`, { tasks: [{ title: 'Late', milestoneId: rm2 }, { title: 'Early', milestoneId: rm1 }, { title: 'Gate: ok', milestoneId: rm1 }] });
  const rEarly = b[1].id;
  [, b] = await api('POST', `/api/projects/${rp}/tasks`, { tasks: [{ title: 'Waits', milestoneId: rm1, blockedBy: [rEarly] }] });
  [, b] = await api('GET', `/api/projects/${rp}`);
  assert.deepEqual(b.next.map((x) => x.title), ['Early', 'Late']); assert.equal(b.currentMilestoneId, rm1); assert.equal(b.latestCheckpoint, null);
  // Checkpoints: an agent stops at a clean stopping point, new claims wait for the owner, and the owner answers Carry on or Start a fresh session.
  [, b] = await api('POST', '/api/projects', { name: 'Checkpoint', folder: 'C:/cp', tasks: [{ title: 'Cp one' }, { title: 'Cp two' }, { title: 'Cp three' }] });
  const cpp = b.project.id, [cpt1, cpt2, cpt3] = b.tasks.map((x) => x.id);
  [s, b] = await api('POST', `/api/projects/${cpp}/checkpoints`, { actor: 'Smoke', what_works: 'Login works' }); assert.equal(s, 400, 'a checkpoint needs whats_next');
  const cp = json(await tool('post_checkpoint', { project_id: cpp, what_works: 'Login works', how_checked: 'Ran the tests', not_done: 'Reset password', choices: 'Session length', whats_next: 'Build the dashboard' }));
  assert.equal(cp.status, 'open'); assert.equal(cp.blocking, true); assert.equal(cp.whatWorks, 'Login works'); assert.equal(cp.howChecked, 'Ran the tests'); assert.equal(cp.notDone, 'Reset password'); assert.equal(cp.whatsNext, 'Build the dashboard');
  [, b] = await api('GET', '/api/state'); const cpn = b.notes.find((x) => x.id === cp.id);
  assert.equal(cpn.kind, 'checkpoint'); assert.equal(cpn.status, 'open'); assert.ok(cpn.reminderAt);
  [s, b] = await api('POST', `/api/tasks/${cpt1}/claim`, { actor: 'Smoke' }); assert.equal(s, 409, 'an open checkpoint blocks claims'); assert.ok(b.error.includes('Carry on') && b.error.includes('Start a fresh session'));
  assert.ok((await tool('claim_task', { task_id: cpt1 })).isError, 'the bridge claim is refused too');
  [s] = await api('POST', `/api/tasks/${cpt1}/claim`, {}); assert.equal(s, 200, 'the owner is never blocked');
  [s] = await api('PATCH', `/api/notes/${cp.id}`, { actor: 'Smoke', status: 'answered', response: 'self' }); assert.equal(s, 403, 'an agent cannot answer its own checkpoint');
  [s] = await api('POST', `/api/checkpoints/${cp.id}/answer`, { actor: 'Smoke', choice: 'Carry on' }); assert.equal(s, 403, 'only the owner answers');
  [s] = await api('POST', `/api/checkpoints/${cp.id}/answer`, { choice: 'Maybe' }); assert.equal(s, 400, 'unknown choice');
  [s] = await api('PATCH', `/api/projects/${cpp}`, { actor: 'Smoke', checkpointMode: 'yolo' }); assert.equal(s, 403, 'an agent cannot turn the pause off');
  [s] = await api('PATCH', `/api/projects/${cpp}`, { checkpointMode: 'sometimes' }); assert.equal(s, 400);
  b = json(await tool('get_project', { project_id: cpp }));
  assert.equal(b.latestCheckpoint.id, cp.id); assert.equal(b.latestCheckpoint.status, 'open'); assert.equal(b.latestCheckpoint.blocking, true); assert.equal(b.latestCheckpoint.whatsNext, 'Build the dashboard');
  [s, b] = await api('POST', `/api/checkpoints/${cp.id}/answer`, { choice: 'carry on', text: 'Go ahead' }); assert.equal(s, 200); assert.equal(b.status, 'answered'); assert.equal(b.answer.choice, 'Carry on'); assert.equal(b.answer.text, 'Go ahead'); assert.equal(b.blocking, false);
  [s] = await api('POST', `/api/checkpoints/${cp.id}/answer`, { choice: 'Carry on' }); assert.equal(s, 409, 'already answered');
  [s] = await api('POST', `/api/tasks/${cpt2}/claim`, { actor: 'Smoke' }); assert.equal(s, 200, 'an answered checkpoint unblocks claims');
  b = json(await tool('get_project', { project_id: cpp })); assert.equal(b.latestCheckpoint.status, 'answered'); assert.equal(b.latestCheckpoint.answer.choice, 'Carry on');
  // Setting off (YOLO): the checkpoint still waits for the owner but does not hold claims.
  [s, b] = await api('PATCH', `/api/projects/${cpp}`, { checkpointMode: 'yolo' }); assert.equal(s, 200); assert.equal(b.checkpointMode, 'yolo');
  const cp2 = json(await tool('post_checkpoint', { project_id: cpp, what_works: 'Dashboard works', whats_next: 'Polish' }));
  assert.equal(cp2.status, 'open');
  [s] = await api('POST', `/api/tasks/${cpt3}/claim`, { actor: 'Smoke' }); assert.equal(s, 200, 'with the pause off an open checkpoint does not block');
  // A newer checkpoint replaces an older open one, and a paused project still accepts one.
  const cp3 = json(await tool('post_checkpoint', { project_id: cpp, what_works: 'Polished', whats_next: 'Ship' }));
  [, b] = await api('GET', '/api/state'); assert.equal(b.notes.find((x) => x.id === cp2.id).status, 'withdrawn'); assert.equal(b.notes.filter((x) => x.projectId === cpp && x.kind === 'checkpoint' && x.status === 'open').length, 1);
  await api('PATCH', `/api/projects/${cpp}`, { status: 'paused' });
  assert.ok(!(await tool('post_checkpoint', { project_id: cpp, what_works: 'Paused ok', whats_next: 'Wait' })).isError, 'post_checkpoint works while paused');
  b = json(await tool('get_project', { project_id: cpp })); assert.equal(b.latestCheckpoint.whatWorks, 'Paused ok'); assert.ok(cp3.id !== b.latestCheckpoint.id);
  [s] = await api('POST', `/api/checkpoints/${b.latestCheckpoint.id}/answer`, { choice: 'Start a fresh session' }); assert.equal(s, 200, 'the other answer works too');
  // After the time limit an open checkpoint stops blocking and shows as a reminder (a short limit on its own server).
  const BX = 'http://localhost:4483';
  server(4483, tmp(), { COLOOP_CHECKPOINT_MINUTES: '0.02' }); await up(BX);
  [, b] = await call(BX, 'POST', '/api/projects', { name: 'Expiry', folder: 'C:/exp', tasks: [{ title: 'Expiry one' }] });
  const ep = b.project.id, et = b.tasks[0].id;
  [s, b] = await call(BX, 'POST', `/api/projects/${ep}/checkpoints`, { actor: 'Smoke', what_works: 'A', whats_next: 'B' }); assert.equal(s, 201); assert.equal(b.blocking, true);
  [s] = await call(BX, 'POST', `/api/tasks/${et}/claim`, { actor: 'Smoke' }); assert.equal(s, 409, 'blocked inside the time limit');
  await wait(1500);
  [, b] = await call(BX, 'GET', `/api/projects/${ep}`); assert.equal(b.latestCheckpoint.status, 'open'); assert.equal(b.latestCheckpoint.blocking, false); assert.equal(b.latestCheckpoint.reminder, true);
  [s] = await call(BX, 'POST', `/api/tasks/${et}/claim`, { actor: 'Smoke' }); assert.equal(s, 200, 'an old checkpoint no longer blocks');

  // Drift check: the progress file against the board, read-only.
  [, b] = await api('POST', '/api/projects', { name: 'Drift', folder: 'C:/drift', tasks: [{ title: 'Build the login page' }, { title: 'Add the settings screen' }, { title: 'Write the user guide' }, { title: 'Send the weekly digest' }] });
  const dp2 = b.project.id, [dt1, dt2, dt3, dt4] = b.tasks.map((x) => x.id);
  await api('PATCH', `/api/tasks/${dt1}`, { status: 'done' }); await api('PATCH', `/api/tasks/${dt2}`, { status: 'doing' });
  const progress = ['# Progress', '- [ ] Build the login page', `- [x] ${dt2} Add the settings screen`, '- [x] Write the user guide', '- [ ] Invent a time machine', 'plain line, not a task'].join('\n');
  const before = JSON.stringify((await api('GET', `/api/projects/${dp2}`))[1].tasks);
  let dr = json(await tool('check_drift', { project_id: dp2, progress_text: progress }));
  assert.equal(dr.ok, false); assert.equal(dr.checked.fileItems, 4);
  const kinds = (t) => dr.mismatches.filter((x) => x.type === t);
  assert.ok(kinds('ticked_mismatch').some((x) => x.taskId === dt1 && x.fileTicked === false && x.boardStatus === 'done'), 'board done, file open');
  assert.ok(kinds('ticked_mismatch').some((x) => x.taskId === dt2 && x.fileTicked === true && x.boardStatus === 'doing'), 'file ticked, board still doing (matched by id)');
  assert.ok(kinds('ticked_mismatch').some((x) => x.taskId === dt3 && x.fileTicked === true), 'file ticked, board todo (matched by title)');
  assert.ok(kinds('missing_on_board').some((x) => x.title === 'Invent a time machine'), 'in the file but not on the board');
  assert.ok(kinds('missing_in_progress_file').some((x) => x.taskId === dt4), 'on the board but not in the file');
  assert.ok(dr.mismatches.every((x) => typeof x.fix === 'string' && x.fix.length > 10), 'every mismatch has a plain fix');
  assert.equal(JSON.stringify((await api('GET', `/api/projects/${dp2}`))[1].tasks), before, 'check_drift changes nothing');
  // A matching file is clean, review counts as ticked, and a plan from an older version is flagged.
  await api('PATCH', `/api/tasks/${dt3}`, { status: 'review' }); await api('PATCH', `/api/tasks/${dt2}`, { status: 'done' });
  await api('PATCH', `/api/tasks/${dt4}`, { status: 'done' });
  const clean2 = ['- [x] Build the login page', '- [x] Add the settings screen', '- [x] Write the user guide', '* [X] Send the weekly digest'].join('\r\n');
  dr = json(await tool('check_drift', { project_id: dp2, progress_text: clean2 })); assert.equal(dr.ok, true, JSON.stringify(dr.mismatches)); assert.equal(dr.total, 0);
  [s, b] = await api('POST', `/api/projects/${dp2}/drift`, { progress: clean2, plan_version: 1 }); assert.equal(s, 200); assert.equal(b.ok, true, 'no plan, no plan_changed');
  [s] = await api('PUT', `/api/projects/${dp2}/plan`, { overview: 'A small thing', architecture: 'One file', repoMap: 'src/' }); assert.equal(s, 200);
  [, b] = await api('GET', `/api/projects/${dp2}`);
  {
    dr = json(await tool('check_drift', { project_id: dp2, progress_text: clean2, plan_version: b.project.plan.version + 1 }));
    assert.ok(dr.mismatches.some((x) => x.type === 'plan_changed'), 'plan version drift is flagged');
    dr = json(await tool('check_drift', { project_id: dp2, progress_text: clean2, plan_version: b.project.plan.version })); assert.equal(dr.ok, true);
  }
  [s] = await api('POST', `/api/projects/${dp2}/drift`, { progress: '   ' }); assert.equal(s, 400, 'empty text is refused');
  [s] = await api('POST', '/api/projects/p_nope/drift', { progress: 'x' }); assert.equal(s, 404);

  // The auditor gets the plan, the repo map and per-task files.
  [, b] = await api('POST', '/api/audits', { projectId: pp, taskId: pt, auditor: 'Codex' });
  const pa = json(await tool('get_audit_request', { audit_id: b.id }));
  assert.equal(pa.plan.overview, 'A small app for notes'); assert.ok(pa.plan.repoMap.includes('src/')); assert.deepEqual(pa.task.files, ['src/a.js', 'src/b.js']); assert.ok(pa.planNote.includes('finding'));
  // Export and import keep the plan and the settings, and importing counts as onboarded.
  await api('POST', '/api/settings', { approval: { taskDone: 'yolo' }, onboarded: true });
  const exp = await (await fetch(`${BASE}/api/export`)).json();
  assert.ok(exp.settings && exp.projects.find((x) => x.id === pp).plan, 'export carries plan and settings');
  await api('POST', '/api/settings', { approval: { taskDone: 'hands-on' }, onboarded: false });
  [s] = await api('POST', '/api/import', { data: exp }); assert.equal(s, 200);
  [, b] = await api('GET', '/api/state');
  assert.equal(b.settings.approval.taskDone, 'yolo'); assert.equal(b.settings.onboarded, true); assert.equal(b.projects.find((x) => x.id === pp).plan.version, 2);
  await api('POST', '/api/settings', { approval: { taskDone: 'hands-on' } });

  // Auth off was everything above. Auth on:
  const B2 = 'http://localhost:4480';
  server(4480, tmp(), { COLOOP_TOKEN: 'secret-test' }); await up(B2);
  [s] = await call(B2, 'GET', '/api/state'); assert.equal(s, 401);
  [s] = await call(B2, 'GET', '/api/state', null, { Authorization: 'Bearer wrong' }); assert.equal(s, 401);
  [s] = await call(B2, 'GET', '/api/state', null, { Authorization: 'Bearer secret-test' }); assert.equal(s, 200);
  [s] = await call(B2, 'GET', '/api/state?token=secret-test'); assert.equal(s, 200);
  assert.equal((await fetch(B2 + '/')).status, 200, 'the page itself loads');
  json(await tool('list_projects', {}, { COLOOP_URL: B2, COLOOP_TOKEN: 'secret-test' }));
  assert.ok((await tool('list_projects', {}, { COLOOP_URL: B2 })).isError);

  // Floorplan (optional): its floorplan/ files are imported on their own, and a bad file is ignored.
  const fpDir = tmp(); fs.mkdirSync(path.join(fpDir, 'floorplan'));
  fs.writeFileSync(path.join(fpDir, 'floorplan', 'plan.json'), JSON.stringify({ schema: 'floorplan/plan@1', stack: ['Next.js'], assumptions: ['One user at first'],
    questions: [{ question: 'Should guests be able to book?', about: 'bookings' }],
    files: [{ path: 'app/page.tsx', description: 'Home page' }, { path: 'api/book.ts', description: 'Books a slot' }],
    endpoints: [{ method: 'POST', path: '/api/book', name: 'Book a slot', access: 'public', publicBecause: 'guests book' }, { method: 'GET', path: '/api/slots', access: 'public' }] }));
  fs.writeFileSync(path.join(fpDir, 'floorplan', 'architecture.json'), '{ not json');
  [s, b] = await api('POST', '/api/projects', { name: 'Mapped', folder: fpDir });
  const fpid = b.project.id; await wait(900);
  [s, b] = await api('GET', `/api/projects/${fpid}`);
  assert.equal(b.tasks.filter((x) => !x.ownerGate).length, 2, 'one task per part of the plan');
  assert.ok(b.tasks.some((x) => x.ownerGate && /^Gate:/.test(x.title) && /\/api\/book/.test(x.detail) && !/slots/.test(x.detail)), 'open data-changing action becomes an owner gate');
  assert.equal(b.notes.filter((n) => n.kind === 'question').length, 1, 'plan question reaches the owner');
  assert.ok(b.project.plan && /Next\.js/.test(b.project.plan.overview), 'plan overview imported');
  await wait(800); [s, b] = await api('GET', `/api/projects/${fpid}`);
  assert.equal(b.tasks.length, 3, 'importing twice adds nothing');
  [s, b] = await api('GET', `/api/projects/${fpid}/map`); assert.equal(s, 200); assert.equal(b.present, true); assert.equal(b.nodes.length, 0, 'broken architecture file is ignored');
  [s, b] = await api('GET', `/api/projects/${pid}/map`); assert.equal(b.present, false, 'no floorplan folder, no map');
  assert.equal((await fetch(BASE + `/projects/${fpid}/map.html`)).status, 404, 'no map page yet');
  fs.writeFileSync(path.join(fpDir, 'floorplan', 'index.html'), '<p>map</p>');
  const pg = await fetch(BASE + `/projects/${fpid}/map.html`); assert.equal(pg.status, 200); assert.match(pg.headers.get('content-security-policy'), /sandbox/);

  // Open the live map: owner only, and it starts Floorplan's own server (a fake one here) and returns its address.
  [s, b] = await api('POST', `/api/projects/${pid}/map/open`); assert.equal(s, 404, 'no floorplan, no live map');
  [s, b] = await api('POST', `/api/projects/${fpid}/map/open`, {}, { 'x-coloop-actor': 'Claude Code' }); assert.equal(s, 403, 'agents cannot start the live map');
  fs.writeFileSync(path.join(fpDir, 'floorplan', 'serve.mjs'), "import fs from 'node:fs';import path from 'node:path';import {fileURLToPath} from 'node:url';const h=path.dirname(fileURLToPath(import.meta.url));fs.mkdirSync(path.join(h,'.cache'),{recursive:true});fs.writeFileSync(path.join(h,'.cache','server.json'),JSON.stringify({pid:process.pid,url:'http://127.0.0.1:4999'}));setInterval(()=>{},1000);");
  [s, b] = await api('POST', `/api/projects/${fpid}/map/open`); assert.equal(s, 200); assert.equal(b.url, 'http://127.0.0.1:4999');
  try { process.kill(JSON.parse(fs.readFileSync(path.join(fpDir, 'floorplan', '.cache', 'server.json'), 'utf8')).pid); } catch { /* already gone */ }

  // One-step project setup: setupFolder, the Settings route and `node mcp.js init`. Only temp folders are written.
  const setup = require('../setup');
  const BLOCK = (id, name) => `<!-- coloop:start -->\n## CoLoop\nThis project is tracked on CoLoop (MCP server "coloop"). Follow the CoLoop instructions from the MCP server: call list_projects and get_project at the start of every session, and keep the board and PROGRESS.md in step.\nProject id \`${id}\`, named "${name}".\n<!-- coloop:end -->\n`;
  const sf = tmp();
  let sr = setup.setupFolder(sf, { projectId: 'p_abc', projectName: 'Demo' });
  assert.ok(sr.ok); assert.deepEqual(sr.files, [{ file: 'CLAUDE.md', result: 'created' }]);
  assert.equal(fs.readFileSync(path.join(sf, 'CLAUDE.md'), 'utf8'), BLOCK('p_abc', 'Demo'), 'exact block text');
  assert.equal(fs.existsSync(path.join(sf, 'AGENTS.md')), false, 'AGENTS.md is only touched when it exists');
  sr = setup.setupFolder(sf, { projectId: 'p_abc', projectName: 'Demo' });
  assert.deepEqual(sr.files, [{ file: 'CLAUDE.md', result: 'unchanged' }]); assert.match(setup.summarize(sr.files), /^Already set up/);
  // Existing text is kept, the block is appended once, a rename replaces only the block, and CRLF files stay CRLF.
  const mine = tmp(); fs.writeFileSync(path.join(mine, 'CLAUDE.md'), '# Mine\r\nkeep me\r\n'); fs.writeFileSync(path.join(mine, 'AGENTS.md'), 'agents rules');
  sr = setup.setupFolder(mine, { projectId: 'p_1', projectName: 'One' });
  assert.deepEqual(sr.files, [{ file: 'CLAUDE.md', result: 'updated' }, { file: 'AGENTS.md', result: 'updated' }]);
  fs.appendFileSync(path.join(mine, 'CLAUDE.md'), 'after the block\r\n');
  sr = setup.setupFolder(mine, { projectId: 'p_1', projectName: 'Renamed' });
  assert.deepEqual(sr.files.map((f) => f.result), ['updated', 'updated']);
  sr = setup.setupFolder(mine, { projectId: 'p_1', projectName: 'Renamed' });
  assert.deepEqual(sr.files.map((f) => f.result), ['unchanged', 'unchanged']);
  const txt = fs.readFileSync(path.join(mine, 'CLAUDE.md'), 'utf8');
  assert.ok(txt.startsWith('# Mine\r\nkeep me\r\n') && txt.endsWith('after the block\r\n'), 'text outside the markers is untouched');
  assert.equal(txt.split('coloop:start').length, 2, 'never duplicated'); assert.ok(txt.includes('named "Renamed"') && !txt.includes('named "One"'));
  assert.ok(!/[^\r]\n/.test(txt), 'line endings kept');
  assert.ok(fs.readFileSync(path.join(mine, 'AGENTS.md'), 'utf8').startsWith('agents rules'));
  assert.equal(setup.setupFolder(path.join(sf, 'nope')).ok, false); assert.match(setup.setupFolder(path.join(sf, 'nope')).error, /does not exist/);
  assert.equal(setup.setupFolder(path.join(sf, 'CLAUDE.md')).ok, false, 'a file is not a folder');
  const broken = tmp(); fs.writeFileSync(path.join(broken, 'CLAUDE.md'), 'x\n<!-- coloop:start -->\nhalf');
  assert.equal(setup.setupFolder(broken, { projectId: 'p_1' }).ok, false); assert.ok(fs.readFileSync(path.join(broken, 'CLAUDE.md'), 'utf8').endsWith('half'), 'a broken file is left alone');

  // POST /api/setup: owner only, starts the project when none matches, reuses it after.
  const web = tmp();
  [s, b] = await api('POST', '/api/setup', { folder: web }, { 'x-coloop-actor': 'Claude Code' }); assert.equal(s, 403, 'agents cannot run setup');
  [s, b] = await api('POST', '/api/setup', { folder: '' }); assert.equal(s, 400);
  [s, b] = await api('POST', '/api/setup', { folder: 'relative/path' }); assert.equal(s, 400);
  [s, b] = await api('POST', '/api/setup', { folder: path.join(web, 'missing') }); assert.equal(s, 400); assert.match(b.error, /does not exist/);
  const nBefore = (await api('GET', '/api/state'))[1].projects.length;
  [s, b] = await api('POST', '/api/setup', { folder: web }); assert.equal(s, 200); assert.equal(b.ok, true); assert.equal(b.created, true);
  assert.equal(b.projectName, path.basename(web)); assert.deepEqual(b.files, [{ file: 'CLAUDE.md', result: 'created' }]); assert.match(b.message, /Created CLAUDE\.md/);
  assert.ok(fs.readFileSync(path.join(web, 'CLAUDE.md'), 'utf8').includes(`Project id \`${b.projectId}\``));
  const webId = b.projectId;
  [, b] = await api('GET', '/api/state'); assert.equal(b.projects.length, nBefore + 1); assert.equal(b.projects.find((p) => p.id === webId).folder, path.resolve(web));
  [s, b] = await api('POST', '/api/setup', { folder: web.toUpperCase() === web ? web.toLowerCase() : web + path.sep });
  assert.equal(s, process.platform === 'win32' ? 200 : 400);
  [s, b] = await api('POST', '/api/setup', { folder: web }); assert.equal(s, 200); assert.equal(b.created, false); assert.equal(b.projectId, webId, 'reuses the project');
  assert.deepEqual(b.files, [{ file: 'CLAUDE.md', result: 'unchanged' }]); assert.match(b.message, /^Already set up/);
  [, b] = await api('GET', '/api/state'); assert.equal(b.projects.length, nBefore + 1, 'no duplicate project');
  [s, b] = await api('POST', '/api/setup', { folder: web, projectId: 'p_nope' }); assert.equal(s, 404);

  // node mcp.js init: against this test board only, never the real one.
  const initRun = (args) => new Promise((res) => {
    const c = spawn(process.execPath, [path.join(root, 'mcp.js'), 'init', ...args], { env: { ...clean, COLOOP_URL: BASE, COLOOP_AGENT: 'Smoke' } });
    let out = '', err = ''; c.stdout.on('data', (d) => (out += d)); c.stderr.on('data', (d) => (err += d)); c.on('close', (code) => res({ code, out, err }));
  });
  const cli = tmp(); fs.writeFileSync(path.join(cli, 'AGENTS.md'), '# agents\n');
  let ir = await initRun([cli]);
  assert.equal(ir.code, 0, ir.err); assert.match(ir.out, /Created CLAUDE\.md/); assert.match(ir.out, /Updated AGENTS\.md/); assert.match(ir.out, /just started on the board/); assert.match(ir.out, /restart your agent/i);
  const cliId = ir.out.match(/\((p_\w+)\)/)[1];
  assert.ok(fs.readFileSync(path.join(cli, 'CLAUDE.md'), 'utf8').includes(cliId));
  [, b] = await api('GET', '/api/state'); assert.equal(b.projects.find((p) => p.id === cliId).folder, path.resolve(cli));
  ir = await initRun([cli]);
  assert.equal(ir.code, 0, ir.err); assert.match(ir.out, /^Already set up/); assert.match(ir.out, /already on the board/); assert.ok(ir.out.includes(cliId));
  [, b] = await api('GET', '/api/state'); assert.equal(b.projects.filter((p) => p.folder === path.resolve(cli)).length, 1, 'init twice makes one project');
  ir = await initRun([path.join(cli, 'gone')]);
  assert.equal(ir.code, 1); assert.match(ir.err, /does not exist/); assert.ok(!/\n\s+at /.test(ir.err), 'no stack trace');

  // POST /api/pick-folder: owner only. The real Windows window is never opened here, COLOOP_PICK_FOLDER_STUB stands in for it.
  [s, b] = await api('POST', '/api/pick-folder', { start: web }, { 'x-coloop-actor': 'Claude Code' }); assert.equal(s, 403, 'agents cannot open the folder window');
  const pickBase = async (port, stub) => { server(port, tmp(), { COLOOP_PICK_FOLDER_STUB: stub }); const base = `http://localhost:${port}`; await up(base); return base; };
  [s, b] = await call(await pickBase(4484, web), 'POST', '/api/pick-folder', { start: '' }); assert.equal(s, 200); assert.equal(b.ok, true); assert.equal(b.folder, web, 'returns the chosen folder');
  [s, b] = await call(await pickBase(4485, ''), 'POST', '/api/pick-folder', {}); assert.equal(s, 200); assert.equal(b.ok, true); assert.equal(b.folder, '', 'cancelled gives an empty folder');
  [s, b] = await call(await pickBase(4486, 'fail'), 'POST', '/api/pick-folder', {}); assert.equal(s, 501); assert.match(b.error, /Type the path instead/); assert.ok(!/\n\s+at /.test(b.error), 'plain error');

  // Blocking a task keeps the reason (blockNote); leaving Blocked clears it.
  [, b] = await api('POST', `/api/projects/${pid}/tasks`, { title: 'Blk' }); const bid = b[0].id;
  assert.equal(b[0].blockNote, '', 'new tasks start without a reason');
  [s, t] = await api('PATCH', `/api/tasks/${bid}`, { blockNote: 'ignored while not blocked' }); assert.equal(t.blockNote, '', 'ignored when the task is not blocked');
  [s, t] = await api('PATCH', `/api/tasks/${bid}`, { status: 'blocked', blockNote: '  Needs the API key  ' });
  assert.equal(t.status, 'blocked'); assert.equal(t.blockNote, 'Needs the API key', 'trimmed and stored');
  [, b] = await api('GET', '/api/state'); assert.equal(b.tasks.find((x) => x.id === bid).blockNote, 'Needs the API key', 'state carries it');
  assert.ok(b.events.some((e) => e.taskId === bid && e.actor === 'me' && e.text === 'blocked "Blk": Needs the API key'), 'owner block is logged with the reason');
  [, b] = await api('GET', `/api/projects/${pid}`); assert.equal(b.tasks.find((x) => x.id === bid).blockNote, 'Needs the API key', 'get_project carries it');
  [s, t] = await api('PATCH', `/api/tasks/${bid}`, { progress: 10 }); assert.equal(t.blockNote, 'Needs the API key', 'unrelated edits keep it');
  [s, t] = await api('PATCH', `/api/tasks/${bid}`, { status: 'todo' }); assert.equal(t.status, 'todo'); assert.equal(t.blockNote, '', 'leaving Blocked clears it');
  [s, t] = await api('PATCH', `/api/tasks/${bid}`, { status: 'blocked' }); assert.equal(t.blockNote, '', 'blocking without a reason stores none');
  [s, t] = await api('PATCH', `/api/tasks/${bid}`, { status: 'blocked', blockNote: 'x'.repeat(1500) }); assert.equal(t.blockNote, 'x'.repeat(1000), 'over-long reason is cut to 1000');
  [s, t] = await api('PATCH', `/api/tasks/${bid}`, { status: 'doing', blockNote: 'stale' }); assert.equal(t.blockNote, '', 'cleared when it moves on');
  t = json(await tool('update_task', { task_id: bid, status: 'blocked', block_reason: 'Waiting on the owner for a login' }));
  assert.equal(t.blockNote, 'Waiting on the owner for a login', 'agents can give a reason through the bridge');
  [, b] = await api('GET', '/api/state'); assert.ok(!b.events.some((e) => e.actor === 'Smoke' && e.text.startsWith('blocked "Blk"')), 'only owner blocks add the reason line');
  [s, t] = await api('PATCH', `/api/tasks/${bid}`, { status: 'todo' }); assert.equal(t.blockNote, '');

  // Another host without a token is refused.
  const open = server(4481, tmp(), { COLOOP_HOST: '0.0.0.0' });
  assert.equal(await new Promise((res) => open.on('exit', res)), 1);

  tg.close();
  console.log('smoke: all checks passed');
})().catch((e) => { console.error('smoke FAILED:', e.stack || e.message); process.exitCode = 1; })
  .finally(async () => {
    procs.forEach((p) => p.kill()); await wait(200);
    dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
    process.exit();
  });
