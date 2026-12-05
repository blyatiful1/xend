'use strict';
// The checkpoint, built for long sessions that compact often: files edited since the last
// compaction, verification commands, recent requests, the branch, the user's notes (/xend:checkpoint)
// and the architect plan. Deterministic text, no timestamps.
//
// Whatever is injected right after a compaction is re-read on every call until the next one, so a
// session that compacts often pays for it again and again: in 26 field sessions (issue #10) the
// full checkpoint re-injected after each compaction was the largest single cost, 9.0 M tokens over
// 67 compactions, much of it repeating Claude Code's own summary. So the checkpoint now travels in
// three ways:
//   - instructions(): PreCompact prints them, and Claude Code passes a PreCompact hook's stdout to
//     the summariser as instructions, so the facts land in the summary it re-injects anyway;
//   - delta(): after the compaction, only the items the summary does not mention are re-injected
//     (notes and plan always: they are the user's and the plan's exact state);
//   - render(): checkpoint.md, re-injected after /clear, where no summary exists.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { execFileSync } = require('child_process');
const plan = require('./plan.js');

const VERIFY_RE = /\b(pytest|unittest|jest|vitest|mocha|npm (run )?(test|lint|build|typecheck)|pnpm (run )?(test|lint|build)|yarn (run )?(test|lint|build)|go (test|build|vet)|cargo (test|build|check|clippy)|make (test|check|lint)|tsc|eslint|ruff|mypy|flake8|black|prettier|rspec|phpunit|dotnet (test|build)|mvn|gradle)\b/;

// Text Claude Code writes as a user message that the user did not type: its own compaction summary.
const SUMMARY_PREFIX = /^This session is being continued from a previous conversation/;
// /clear re-injects checkpoint.md; a compaction re-injects at most the facts() part. Every line is
// re-read on each later call, so both stay short: in the field data of 2 to 5 Dec 2026 an
// orchestrator had edited 44 files between two compactions and its "verification commands" were
// multi-line scripts, 2,576 characters in all, re-read about 200 times per compaction.
const MAX_FILES = 15;
const MAX_FACT_FILES = 8;
const MAX_COMMANDS = 4;
const MAX_COMMAND_CHARS = 120;

// The one line of a Bash command that runs a check, or null. A multi-line script counts only by
// that line, and a line too long to be a command someone would re-run is no verification command.
function verifyCommand(command) {
  for (const raw of String(command || '').split('\n')) {
    const line = raw.trim();
    if (!line || line.length > MAX_COMMAND_CHARS || line[0] === '#' || !VERIFY_RE.test(line)) continue;
    return line;
  }
  return null;
}

function recordTime(rec) {
  const t = rec && rec.timestamp ? Date.parse(rec.timestamp) : NaN;
  return Number.isFinite(t) ? t : null;
}

function isCompactBoundary(rec) {
  return rec && rec.type === 'system' && rec.subtype === 'compact_boundary';
}

function isCompactSummary(rec) {
  return !!(rec && (rec.isCompactSummary || rec.isVisibleInTranscriptOnly));
}

function userText(msg) {
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) return msg.content.filter((b) => b && b.type === 'text').map((b) => b.text).join(' ');
  return '';
}

// opts.since: a time in ms; tool calls recorded before it are left out (the previous PreCompact).
// Edited files are also reset at every compaction boundary, so they are the current segment's.
// Verification commands and requests are not: both stay useful across compactions and are short.
async function fromTranscript(transcriptPath, opts) {
  opts = opts || {};
  const since = opts.since || 0;
  const edited = new Map();
  const commands = [];
  const prompts = [];
  let compactions = 0;
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return { edited: [], commands: [], prompts: [], compactions: 0 };
  const rl = readline.createInterface({ input: fs.createReadStream(transcriptPath, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line || line[0] !== '{') continue;
    let rec;
    try { rec = JSON.parse(line); } catch (_) { continue; }
    if (isCompactBoundary(rec)) { compactions++; edited.clear(); continue; }
    // a subagent's records (older Claude Code wrote them into the parent's transcript) are its own
    if (rec.isSidechain === true) continue;
    const msg = rec.message;
    if (!msg) continue;
    if (rec.type === 'assistant' && Array.isArray(msg.content)) {
      const t = recordTime(rec);
      for (const b of msg.content) {
        if (!b || b.type !== 'tool_use' || !b.input) continue;
        if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(b.name)) {
          if (since && t !== null && t < since) continue;
          const f = b.input.file_path || b.input.notebook_path;
          if (f) edited.set(f, (edited.get(f) || 0) + 1);
        } else if (b.name === 'Bash' && typeof b.input.command === 'string' && verifyCommand(b.input.command)) {
          const c = verifyCommand(b.input.command);
          const i = commands.indexOf(c);
          if (i !== -1) commands.splice(i, 1);
          commands.push(c);
        }
      }
    } else if (rec.type === 'user' && !rec.isMeta && !isCompactSummary(rec)) {
      const text = userText(msg).trim();
      if (!text || text.startsWith('<') || text.startsWith('[') || SUMMARY_PREFIX.test(text)) continue;
      prompts.push(text.replace(/\s+/g, ' ').slice(0, 200));
    }
  }
  return {
    edited: Array.from(edited.entries()).map(([f, n]) => ({ file: f, edits: n })),
    commands: commands.slice(-MAX_COMMANDS),
    prompts: prompts.slice(-3),
    compactions,
  };
}

function gitBranch(cwd) {
  try {
    return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch (_) { return ''; }
}

// A path inside the project is written relative to it: shorter on every re-read, and a Windows
// absolute path tokenises badly.
function relPath(file, cwd) {
  if (!cwd || !file) return String(file || '');
  const r = path.relative(cwd, file);
  return r && !r.startsWith('..') && !path.isAbsolute(r) ? r : String(file);
}

function render(data, cwd) {
  const lines = ['# xend checkpoint'];
  const branch = data.branch !== undefined ? data.branch : (cwd ? gitBranch(cwd) : '');
  if (branch) lines.push('Branch: ' + branch);
  if (data.prompts.length) {
    lines.push('Recent requests:');
    for (const p of data.prompts) lines.push('- ' + p);
  }
  if (data.edited.length) {
    lines.push(data.sinceCompaction ? 'Files edited since the last compaction:' : 'Files edited this session:');
    for (const e of data.edited.slice(0, MAX_FILES)) lines.push('- ' + relPath(e.file, cwd) + (e.edits > 1 ? ' (' + e.edits + ' edits)' : ''));
    if (data.edited.length > MAX_FILES) lines.push('- ... ' + (data.edited.length - MAX_FILES) + ' more');
  }
  if (data.commands.length) {
    lines.push('Verification commands used:');
    for (const c of data.commands) lines.push('- ' + c);
  }
  // Plan.json survives on disk regardless; this is only so /clear and compaction (which re-inject
  // the checkpoint, not the plan file) keep the architect plan visible too.
  if (data.plan) {
    lines.push('Plan:');
    for (const l of plan.statusLines(data.plan)) lines.push(l);
  }
  // Notes stays last: pre-compact.js re-extracts it from the *previous* checkpoint.md with
  // /\nNotes:\n([\s\S]*)$/, which greedily captures to end-of-file.
  if (data.notes) lines.push('Notes:\n' + data.notes.trim());
  return lines.join('\n') + '\n';
}

// The structured part of a checkpoint that instructions() and delta() work from (checkpoint.json).
// Requests are left out: the compaction summary's own job is what the user asked for.
// Files: the most edited first (stable for ties), at most MAX_FACT_FILES; the rest only counted.
function facts(data, cwd) {
  const branch = data.branch !== undefined ? data.branch : (cwd ? gitBranch(cwd) : '');
  const files = data.edited.map((e, i) => ({ e, i })).sort((a, b) => (b.e.edits - a.e.edits) || (a.i - b.i)).map((x) => x.e);
  return {
    branch: branch || '',
    sinceCompaction: !!data.sinceCompaction,
    files: files.slice(0, MAX_FACT_FILES).map((e) => ({ path: relPath(e.file, cwd), edits: e.edits })),
    moreFiles: Math.max(0, files.length - MAX_FACT_FILES),
    commands: data.commands.map(verifyCommand).filter(Boolean).slice(-MAX_COMMANDS),
    notes: data.notes ? String(data.notes).trim() : '',
    plan: data.plan ? plan.statusLines(data.plan) : [],
  };
}

function filesLabel(f) {
  return f.sinceCompaction ? 'Files edited since the last compaction' : 'Files edited this session';
}

function fileList(files, more) {
  return files.map((f) => f.path + (f.edits > 1 ? ' (' + f.edits + ' edits)' : '')).join(', ') + (more ? ', and ' + more + ' more' : '');
}

// PreCompact stdout: Claude Code gives it to the summariser as instructions (cap 10,000 characters).
// Only facts a summary tends to blur; empty when there are none.
function instructions(f) {
  if (!f) return '';
  const lines = [];
  if (f.files.length) lines.push(filesLabel(f) + ': ' + fileList(f.files, f.moreFiles));
  if (f.commands.length) lines.push('Verification commands used: ' + f.commands.map((c) => '`' + c + '`').join('; '));
  if (!lines.length) return '';
  if (f.branch) lines.unshift('Branch: ' + f.branch);
  const text = 'xend checkpoint: keep these facts in the summary, with paths and commands written exactly as given here.\n' + lines.join('\n');
  return text.slice(0, 4000);
}

function norm(s) {
  return String(s || '').replace(/\\/g, '/').replace(/\s+/g, ' ').toLowerCase();
}

// The checkpoint items `summary` does not mention; '' when it mentions them all. A file counts as
// mentioned when its path or its file name appears, a command when it, or its first 40 characters,
// does. summary null (none to compare with) keeps every item. Notes and plan are always kept.
function delta(f, summary) {
  if (!f) return '';
  const hay = norm(summary);
  const has = (s) => !!s && hay.includes(norm(s));
  const lines = [];
  if (f.branch && !has(f.branch)) lines.push('Branch: ' + f.branch);
  const files = f.files.filter((x) => !has(x.path) && !has(norm(x.path).split('/').pop()));
  if (files.length) lines.push(filesLabel(f) + (summary != null ? ' that the summary does not name' : '') + ': ' + fileList(files, f.moreFiles));
  const cmds = f.commands.filter((c) => !has(c) && !has(c.slice(0, 40)));
  if (cmds.length) lines.push('Verification commands used: ' + cmds.map((c) => '`' + c + '`').join('; '));
  if (f.plan && f.plan.length) lines.push('Plan:\n' + f.plan.join('\n'));
  if (f.notes) lines.push('Notes:\n' + f.notes);
  return lines.join('\n');
}

// The compaction summary Claude Code wrote into the transcript, if it is newer than `since` (ms);
// else null. Reads only the file's tail, since a multi-day transcript can be very large.
function lastSummary(transcriptPath, since, tailBytes) {
  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const size = fs.fstatSync(fd).size;
    const n = Math.min(size, tailBytes || 4 * 1024 * 1024);
    const buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, size - n);
    const lines = buf.toString('utf8').split('\n');
    if (n < size) lines.shift(); // a partial first line
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line || line[0] !== '{' || line.indexOf('isCompactSummary') === -1) continue;
      let rec;
      try { rec = JSON.parse(line); } catch (_) { continue; }
      if (!rec.isCompactSummary || !rec.message) continue;
      const t = recordTime(rec);
      if (since && (t === null || t < since - 2000)) return null; // the previous compaction's
      const text = userText(rec.message);
      return text.trim() ? text : null;
    }
  } catch (_) {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {}
  }
  return null;
}

// Merge the PostToolUse edit log (exact, not subject to transcript write lag). Rows a subagent
// wrote, and rows older than `since` (ms), are left out.
function mergeEdits(data, editsFile, since) {
  let text = '';
  try { text = fs.readFileSync(editsFile, 'utf8'); } catch (_) { return data; }
  const counts = new Map(data.edited.map((e) => [e.file, e.edits]));
  const seen = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (!r.file || r.agent) continue;
      if (since && typeof r.ts === 'number' && r.ts < since) continue;
      seen.set(r.file, (seen.get(r.file) || 0) + 1);
    } catch (_) {}
  }
  for (const [f, n] of seen) counts.set(f, Math.max(counts.get(f) || 0, n));
  data.edited = Array.from(counts.entries()).map(([file, edits]) => ({ file, edits }));
  return data;
}

module.exports = { fromTranscript, render, facts, instructions, delta, lastSummary, gitBranch, mergeEdits, relPath, verifyCommand, MAX_FACT_FILES, MAX_COMMANDS };
