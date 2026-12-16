// One-step project setup: writes a short CoLoop section into a folder's CLAUDE.md (and AGENTS.md if it exists).
// Used by `node mcp.js init` and by the Settings button (POST /api/setup). Safe to run twice.
const fs = require('fs');
const path = require('path');

const START = '<!-- coloop:start -->';
const END = '<!-- coloop:end -->';

const normalize = (p) => {
  let n = path.resolve(String(p || ''));
  const root = path.parse(n).root;
  while (n.length > root.length && /[\\/]$/.test(n)) n = n.slice(0, -1);
  return process.platform === 'win32' ? n.toLowerCase() : n;
};
const sameFolder = (a, b) => !!a && !!b && normalize(a) === normalize(b);

// The project whose folder matches. Archived ones only count when nothing else matches.
function findProjectByFolder(projects, folder) {
  const hits = (projects || []).filter((p) => !p.deletedAt && sameFolder(p.folder, folder));
  return hits.find((p) => p.status !== 'archived') || hits[0] || null;
}

function block(info = {}, eol = '\n') {
  const lines = [START, '## CoLoop',
    'This project is tracked on CoLoop (MCP server "coloop"). Follow the CoLoop instructions from the MCP server: call list_projects and get_project at the start of every session, and keep the board and PROGRESS.md in step.'];
  if (info.projectId) lines.push(`Project id \`${info.projectId}\`${info.projectName ? `, named "${String(info.projectName).replace(/[\r\n]+/g, ' ')}"` : ''}.`);
  lines.push(END);
  return lines.join(eol);
}

// Put the block into one file. Returns 'created', 'updated' or 'unchanged'. Text outside the markers is never touched.
function writeBlock(file, info) {
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, block(info) + '\n');
    return 'created';
  }
  const old = fs.readFileSync(file, 'utf8');
  const eol = old.includes('\r\n') ? '\r\n' : '\n';
  const text = block(info, eol);
  const s = old.indexOf(START);
  let next;
  if (s >= 0) {
    const e = old.indexOf(END, s + START.length);
    if (e < 0) throw new Error(`${path.basename(file)} has a "${START}" line but no "${END}" line. Fix or remove it, then run setup again.`);
    next = old.slice(0, s) + text + old.slice(e + END.length);
  } else {
    const gap = old === '' ? '' : old.endsWith(eol) ? eol : eol + eol;
    next = old + gap + text + eol;
  }
  if (next === old) return 'unchanged';
  fs.writeFileSync(file, next);
  return 'updated';
}

// setupFolder(folder, { projectId, projectName }) returns { ok, error } or { ok, folder, files: [{ file, result }] }.
function setupFolder(folder, info = {}) {
  const dir = path.resolve(String(folder || ''));
  let isDir = false;
  try { isDir = fs.statSync(dir).isDirectory(); } catch { /* missing */ }
  if (!folder || !isDir) return { ok: false, error: `That folder does not exist: ${folder || '(none given)'}` };
  const names = ['CLAUDE.md'];
  if (fs.existsSync(path.join(dir, 'AGENTS.md'))) names.push('AGENTS.md');
  const files = [];
  try {
    for (const file of names) files.push({ file, result: writeBlock(path.join(dir, file), info) });
  } catch (e) {
    return { ok: false, error: `Could not write to ${dir}: ${e.message}` };
  }
  return { ok: true, folder: dir, files };
}

// A short plain sentence for people, shared by the command and the dashboard.
function summarize(files) {
  if (files.every((f) => f.result === 'unchanged')) return `Already set up. Nothing was changed (${files.map((f) => f.file).join(', ')}).`;
  const word = { created: 'Created', updated: 'Updated', unchanged: 'Left as it was:' };
  return files.map((f) => `${word[f.result]} ${f.file}`).join('. ') + '.';
}

module.exports = { setupFolder, findProjectByFolder, sameFolder, summarize, block, START, END };
