'use strict';
/* Optional Floorplan support. Floorplan (github.com/haydenschmitty/floorplan) writes a gitignored
   floorplan/ folder into a project. CoLoop only reads those files, never calls Floorplan's own server,
   and never fails on a shape it does not know: unknown or older files just mean "no map yet". */
const fs = require('fs');
const path = require('path');

const MAX_FILE = 4 * 1024 * 1024;
const text = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n || 400) : '');
const arr = (v) => (Array.isArray(v) ? v : []);

function readJson(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_FILE) return null;
    const v = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    return v && typeof v === 'object' ? { v, at: st.mtimeMs } : null;
  } catch { return null; }
}

/* Everything Floorplan left in <folder>/floorplan, or null when it is not there. */
function read(folder) {
  if (!folder || typeof folder !== 'string') return null;
  const dir = path.join(folder, 'floorplan');
  try { if (!fs.statSync(dir).isDirectory()) return null; } catch { return null; }
  const plan = readJson(path.join(dir, 'plan.json'));
  const arch = readJson(path.join(dir, 'architecture.json'));
  const recent = readJson(path.join(dir, 'recent-work.json'));
  let htmlAt = 0;
  try { htmlAt = fs.statSync(path.join(dir, 'index.html')).mtimeMs; } catch { /* no map page yet */ }
  return {
    dir, hasPage: !!htmlAt, htmlAt,
    plan: plan && plan.v, planAt: plan ? plan.at : 0,
    arch: arch && arch.v, archAt: arch ? arch.at : 0,
    recent: recent && recent.v, recentAt: recent ? recent.at : 0,
  };
}

const topDir = (p) => { const s = String(p || '').replace(/\\/g, '/').replace(/^\.?\//, '').split('/'); return s.length > 1 ? s[0] : ''; };
const WRITES = /^(POST|PUT|PATCH|DELETE)$/i;

/* Turn a Floorplan plan into things CoLoop understands, in plain words. */
function toImport(plan) {
  if (!plan || typeof plan !== 'object') return null;
  const files = arr(plan.files).filter((f) => f && typeof f.path === 'string');
  const groups = new Map();
  for (const f of files) {
    const key = topDir(f.path) || 'the project root';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  const stack = arr(plan.stack).map((s) => text(typeof s === 'string' ? s : s && (s.name || s.label), 80)).filter(Boolean);
  const assumptions = arr(plan.assumptions).map((s) => text(typeof s === 'string' ? s : s && s.text, 300)).filter(Boolean);
  const overview = [
    text(plan.summary, 600),
    stack.length ? `Built with: ${stack.join(', ')}.` : '',
    assumptions.length ? `Assumptions we made:\n${assumptions.map((a) => `- ${a}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n');
  const repoMap = [...groups].map(([dir, fs_]) => `${dir === 'the project root' ? '(root)' : dir + '/'}\n${fs_.map((f) => `  ${f.path}${text(f.description, 120) ? ' : ' + text(f.description, 120) : ''}`).join('\n')}`).join('\n\n');
  const tasks = [...groups].map(([dir, fs_]) => ({
    key: 'g:' + dir,
    title: dir === 'the project root' ? 'Build the top-level files' : `Build the ${dir} part`,
    detail: fs_.map((f) => `- ${f.path}${text(f.description, 160) ? ': ' + text(f.description, 160) : ''}`).join('\n').slice(0, 2000),
    files: fs_.map((f) => f.path).slice(0, 50),
  }));
  const questions = arr(plan.questions).map((q) => (typeof q === 'string' ? { question: q } : q))
    .filter((q) => q && text(q.question)).map((q) => ({ key: 'q:' + text(q.question, 200), body: text(q.question, 600) + (text(q.about, 200) ? `\n(About: ${text(q.about, 200)})` : '') }));
  const open = arr(plan.endpoints).filter((e) => e && WRITES.test(String(e.method || '')) && ['public', 'webhook'].includes(String(e.access || '').toLowerCase()));
  const gates = open.length ? [{
    key: 'gate:open-actions',
    title: 'Gate: Decide who may use these actions',
    detail: 'These parts of the app change data and the plan lets anyone reach them. Check each one is meant to be open.\n' +
      open.map((e) => `- ${text(e.name || e.path, 100)} (${String(e.method).toUpperCase()} ${text(e.path, 120)})${text(e.publicBecause, 160) ? ': ' + text(e.publicBecause, 160) : ''}`).join('\n').slice(0, 2000),
  }] : [];
  return { overview, repoMap, tasks, questions, gates, any: files.length > 0 || questions.length > 0 };
}

/* The map view the dashboard draws itself. Works with or without Floorplan's own page. */
function mapView(fp) {
  const arch = fp && fp.arch;
  const nodes = arr(arch && arch.nodes).filter((n) => n && typeof n.id === 'string').slice(0, 200).map((n) => ({
    id: text(n.id, 80), label: text(n.label || n.id, 80), kind: text(n.kind, 40), parent: n.parent ? text(String(n.parent), 80) : '', summary: text(n.summary, 300),
  }));
  const recent = arr(fp && fp.recent && fp.recent.tasks).slice(-8).reverse().map((t) => ({ title: text(t && (t.title || t.request), 160), summary: text(t && t.summary, 400) })).filter((t) => t.title);
  return {
    present: !!fp, hasPage: !!(fp && fp.hasPage), nodes, recent,
    summary: text(arch && arch.project && arch.project.summary, 600),
    updatedAt: fp ? new Date(Math.max(fp.htmlAt, fp.archAt, fp.planAt) || 0).toISOString() : null,
  };
}

module.exports = { read, toImport, mapView };
