'use strict';
// Long sessions that compact often (issue #10): the checkpoint goes to the summariser through
// PreCompact, PostCompact keeps the summary, and SessionStart(compact) re-injects only what the
// summary lacks. Nothing of this runs inside a subagent.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const checkpoint = require('../scripts/lib/checkpoint.js');

const SCRIPTS = path.join(__dirname, '..', 'scripts');

function mk(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

// One state dir per test, shared by the hooks of that test, as in a real session.
function runner() {
  const env = Object.assign({}, process.env, {
    XEND_STATE_DIR: mk('xend-cmp-state-'),
    XDG_CONFIG_HOME: mk('xend-cmp-xdg-'),
    CLAUDE_CONFIG_DIR: mk('xend-cmp-home-'),
    HOME: mk('xend-cmp-realhome-'),
  });
  for (const k of ['NODE_TEST_CONTEXT', 'CLAUDE_PROJECT_DIR', 'XEND_PROFILE', 'XEND_CHECKPOINT', 'XEND_CHECKPOINT_AFTER_COMPACT']) delete env[k];
  const run = (script, input, extra) => {
    const r = spawnSync(process.execPath, [path.join(SCRIPTS, script)], { input: JSON.stringify(input), encoding: 'utf8', env: Object.assign({}, env, extra) });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const stateFiles = () => {
    const out = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(path.join(d, e.name)) : out.push(e.name); };
    walk(env.XEND_STATE_DIR);
    return out.sort();
  };
  return { run, stateFiles, env };
}

function transcript(dir, recs) {
  const f = path.join(dir, 't.jsonl');
  fs.writeFileSync(f, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return f;
}

const iso = (ms) => new Date(ms).toISOString();
const edit = (file, t) => ({ type: 'assistant', timestamp: iso(t), message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: file, old_string: 'a', new_string: 'b' } }] } });
const bash = (command, t) => ({ type: 'assistant', timestamp: iso(t), message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } });
const user = (text, t, extra) => Object.assign({ type: 'user', timestamp: iso(t), message: { role: 'user', content: text } }, extra || {});

test('checkpoint: files edited are those since the last compaction; summaries and sidechains are not requests', async () => {
  const d = mk('xend-cmp-');
  const t0 = Date.now() - 60000;
  const f = transcript(d, [
    user('Build the importer', t0),
    edit(path.join(d, 'old.js'), t0 + 1),
    bash('npm test', t0 + 2),
    { type: 'system', subtype: 'compact_boundary', timestamp: iso(t0 + 3) },
    user('This session is being continued from a previous conversation that ran out of context. Summary: ...', t0 + 4, { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
    user('This session is being continued from a previous conversation, without the flag', t0 + 5),
    Object.assign(edit(path.join(d, 'side.js'), t0 + 6), { isSidechain: true }),
    edit(path.join(d, 'src', 'new.js'), t0 + 7),
    user('Now add retries', t0 + 8),
  ]);
  const data = await checkpoint.fromTranscript(f);
  assert.deepEqual(data.edited.map((e) => e.file), [path.join(d, 'src', 'new.js')]);
  assert.deepEqual(data.commands, ['npm test']);
  assert.deepEqual(data.prompts, ['Build the importer', 'Now add retries']);
  assert.equal(data.compactions, 1);
  // paths inside the project are written relative to it
  const fx = checkpoint.facts(Object.assign(data, { branch: 'main' }), d);
  assert.deepEqual(fx.files, [{ path: path.join('src', 'new.js'), edits: 1 }]);
  // the edit log: subagent rows and rows before `since` are left out
  const log = path.join(d, 'edits.jsonl');
  fs.writeFileSync(log, [
    { ts: t0, file: path.join(d, 'early.js') },
    { ts: t0 + 10, file: path.join(d, 'late.js') },
    { ts: t0 + 11, file: path.join(d, 'worker.js'), agent: 'a1' },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const merged = checkpoint.mergeEdits({ edited: [] }, log, t0 + 5);
  assert.deepEqual(merged.edited.map((e) => e.file), [path.join(d, 'late.js')]);
});

test('checkpoint: delta keeps only what the summary does not mention, plus notes and plan', () => {
  const f = { branch: 'feat/x', files: [{ path: 'src/a.js', edits: 2 }, { path: 'lib\\b.py', edits: 1 }, { path: 'docs/c.md', edits: 1 }], moreFiles: 0,
    commands: ['npm test --silent', 'python3 -m pytest -q tests/test_b.py'], notes: 'keep the v1 API', plan: [] };
  const summary = 'Work on branch feat/x. Edited src/a.js and lib/b.py; ran `npm test --silent`.';
  const out = checkpoint.delta(f, summary);
  assert.doesNotMatch(out, /src\/a\.js|lib.b\.py|feat\/x|npm test/);
  assert.match(out, /docs\/c\.md/);
  assert.match(out, /pytest -q tests\/test_b\.py/);
  assert.match(out, /Notes:\nkeep the v1 API/);
  // a summary that names everything and no notes: nothing at all
  assert.equal(checkpoint.delta(Object.assign({}, f, { notes: '' }), summary + ' docs/c.md, python3 -m pytest -q tests/test_b.py'), '');
  // no summary to compare with: every item
  assert.match(checkpoint.delta(f, null), /src\/a\.js \(2 edits\)/);
  // the summariser's instructions name the files and commands, and are empty without either
  assert.match(checkpoint.instructions(f), /^xend checkpoint: keep these facts in the summary/);
  assert.equal(checkpoint.instructions({ branch: 'm', files: [], moreFiles: 0, commands: [], notes: 'n', plan: [] }), '');
});

test('checkpoint: lastSummary reads the newest summary from the transcript tail, and only a fresh one', () => {
  const d = mk('xend-cmp-');
  const t0 = Date.now();
  const f = transcript(d, [
    user('old summary', t0 - 100000, { isCompactSummary: true }),
    user('x'.repeat(5000), t0 - 50000),
    user('new summary text', t0, { isCompactSummary: true }),
  ]);
  assert.equal(checkpoint.lastSummary(f, t0 - 1000), 'new summary text');
  assert.equal(checkpoint.lastSummary(f, t0 + 60000), null);
  assert.equal(checkpoint.lastSummary(path.join(d, 'missing.jsonl'), 0), null);
});

test('compaction flow: PreCompact feeds the summariser, PostCompact keeps the summary, SessionStart re-injects only the gap', () => {
  const { run } = runner();
  const d = mk('xend-cmp-proj-');
  const t0 = Date.now() - 1000;
  const tp = transcript(d, [user('Fix the parser', t0), edit(path.join(d, 'parser.js'), t0 + 1), edit(path.join(d, 'lexer.js'), t0 + 2), bash('npm test', t0 + 3)]);
  const base = { session_id: 'long-1', cwd: d, transcript_path: tp };

  const instr = run('pre-compact.js', Object.assign({ hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: null }, base));
  assert.match(instr, /^xend checkpoint: keep these facts in the summary/);
  assert.match(instr, /parser\.js, lexer\.js/);
  assert.doesNotMatch(instr, new RegExp(d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))); // relative paths
  assert.doesNotMatch(instr.trim(), /^\{/); // plain text, never parsed as hook JSON

  run('post-compact.js', Object.assign({ hook_event_name: 'PostCompact', trigger: 'auto', compact_summary: 'The user asked to fix the parser; parser.js was changed and `npm test` passes.' }, base));
  const out = JSON.parse(run('session-start.js', Object.assign({ hook_event_name: 'SessionStart', source: 'compact' }, base)));
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.match(ctx, /Context was reset \(compact\)/);
  assert.match(ctx, /Checkpoint items the compaction summary does not mention:\nFiles edited this session that the summary does not name: lexer\.js/);
  assert.doesNotMatch(ctx, /parser\.js|npm test|Fix the parser/);
});

// Claude Code's real order (seen in the field, 2 to 5 Dec 2026): PreCompact, SessionStart(compact),
// PostCompact, and only then the summary in the transcript. SessionStart cannot see the summary, so
// the gap goes out with the next main-thread tool result.
const bashUse = (id, extra) => Object.assign({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: id,
  tool_input: { command: 'ls' }, tool_response: { stdout: 'ok', stderr: '', interrupted: false } }, extra || {});
const ctxOf = (out) => (out ? (JSON.parse(out).hookSpecificOutput || {}).additionalContext || '' : '');

test('compaction flow, real hook order: SessionStart defers, PostCompact works out the gap, the next tool result carries it once', () => {
  const { run, env } = runner();
  const d = mk('xend-cmp-proj-');
  const t0 = Date.now() - 1000;
  const tp = transcript(d, [edit(path.join(d, 'a.js'), t0), bash('npm test', t0 + 1)]);
  const base = { session_id: 'long-2', cwd: d, transcript_path: tp };
  const sdir = () => fs.readdirSync(env.XEND_STATE_DIR).map((n) => path.join(env.XEND_STATE_DIR, n)).find((p) => fs.existsSync(path.join(p, 'checkpoint.json')));

  run('pre-compact.js', Object.assign({ hook_event_name: 'PreCompact', trigger: 'auto' }, base));
  let ctx = JSON.parse(run('session-start.js', Object.assign({ hook_event_name: 'SessionStart', source: 'compact' }, base))).hookSpecificOutput.additionalContext;
  assert.match(ctx, /Context was reset \(compact\)/);
  assert.doesNotMatch(ctx, /Checkpoint/);
  run('post-compact.js', Object.assign({ hook_event_name: 'PostCompact', trigger: 'auto', compact_summary: 'The user fixed a.js.' }, base));
  // a subagent's tool result never takes it
  assert.equal(run('post-tool-use.js', Object.assign({}, base, bashUse('s1', { agent_id: 'w1' }))), '');
  ctx = ctxOf(run('post-tool-use.js', Object.assign({}, base, bashUse('b1'))));
  assert.match(ctx, /^\[xend\] Checkpoint items the compaction summary does not mention:\nVerification commands used: `npm test`$/);
  assert.equal(run('post-tool-use.js', Object.assign({}, base, bashUse('b2'))), '');

  // no PostCompact (an older Claude Code): the summary is read from the transcript when the tool runs
  run('pre-compact.js', Object.assign({ hook_event_name: 'PreCompact', trigger: 'auto' }, base));
  run('session-start.js', Object.assign({ hook_event_name: 'SessionStart', source: 'compact' }, base));
  fs.appendFileSync(tp, JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: iso(Date.now()) }) + '\n' +
    JSON.stringify(user('Summary: a.js edited, npm test green.', Date.now() + 1, { isCompactSummary: true })) + '\n');
  assert.equal(run('post-tool-use.js', Object.assign({}, base, bashUse('b3'))), '');

  // no summary anywhere: every item, under its own header; an Agent launch carries it as well
  fs.appendFileSync(tp, JSON.stringify(edit(path.join(d, 'z.js'), Date.now() + 5)) + '\n');
  run('pre-compact.js', Object.assign({ hook_event_name: 'PreCompact', trigger: 'auto' }, base));
  const later = Date.now() + 120000;
  run('session-start.js', Object.assign({ hook_event_name: 'SessionStart', source: 'compact' }, base));
  const pf = path.join(sdir(), 'pending-checkpoint.json');
  fs.writeFileSync(pf, JSON.stringify(Object.assign(JSON.parse(fs.readFileSync(pf, 'utf8')), { ts: later })));
  ctx = ctxOf(run('agent-launch.js', Object.assign({}, base, { hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id: 'g1',
    tool_input: { prompt: 'do x', subagent_type: 'general-purpose' }, tool_response: { status: 'async_launched', agentId: 'ag1' } })));
  assert.match(ctx, /^\[xend\] Checkpoint from before the compaction:\nFiles edited since the last compaction: z\.js\nVerification commands used: `npm test`$/);

  // each compaction is logged once, where it was resolved
  const rows = fs.readFileSync(path.join(sdir(), 'compactions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => [r.summaryFrom, r.at]), [['post-compact', 'tool'], ['transcript', 'tool'], [null, 'tool']]);
  assert.equal(rows[1].injectedChars, 0);

  // XEND_CHECKPOINT_AFTER_COMPACT=full injects at once and ignores the summary; off injects nothing, now or later
  ctx = JSON.parse(run('session-start.js', Object.assign({ hook_event_name: 'SessionStart', source: 'compact' }, base), { XEND_CHECKPOINT_AFTER_COMPACT: 'full' })).hookSpecificOutput.additionalContext;
  assert.match(ctx, /Checkpoint from before the compaction:/);
  ctx = JSON.parse(run('session-start.js', Object.assign({ hook_event_name: 'SessionStart', source: 'compact' }, base), { XEND_CHECKPOINT_AFTER_COMPACT: 'off' })).hookSpecificOutput.additionalContext;
  assert.doesNotMatch(ctx, /Checkpoint/);
  assert.equal(run('post-tool-use.js', Object.assign({}, base, bashUse('b4'))), '');
});

test('compaction flow: a pending checkpoint is dropped by /clear and rides along with an edit note', () => {
  const { run } = runner();
  const d = mk('xend-cmp-proj-');
  const tp = transcript(d, [edit(path.join(d, 'b.js'), Date.now() - 1000)]);
  const base = { session_id: 'long-4', cwd: d, transcript_path: tp };
  run('pre-compact.js', Object.assign({ hook_event_name: 'PreCompact', trigger: 'auto' }, base));
  run('session-start.js', Object.assign({ hook_event_name: 'SessionStart', source: 'compact' }, base));
  run('post-compact.js', Object.assign({ hook_event_name: 'PostCompact', trigger: 'auto', compact_summary: 'Nothing about files.' }, base));
  const ctx = ctxOf(run('record-edit.js', Object.assign({}, base, { hook_event_name: 'PostToolUse', tool_name: 'Write', tool_use_id: 'w1', tool_input: { file_path: path.join(d, 'c.js') } })));
  assert.match(ctx, /does not mention:\nFiles edited this session that the summary does not name: b\.js$/);
  run('pre-compact.js', Object.assign({ hook_event_name: 'PreCompact', trigger: 'auto' }, base));
  run('session-start.js', Object.assign({ hook_event_name: 'SessionStart', source: 'compact' }, base));
  run('session-start.js', Object.assign({ hook_event_name: 'SessionStart', source: 'clear' }, base));
  assert.equal(run('post-tool-use.js', Object.assign({}, base, bashUse('b5'))), '');
});

test('checkpoint: field shape stays small (44 files, multi-line scripts as commands)', () => {
  const script = 'B=/d/data\ncat > notes.md <<EOF\nCI ON PULL REQUESTS: ' + 'x'.repeat(900) + ' run pytest later\nEOF\ncd app && npm test --silent';
  assert.equal(checkpoint.verifyCommand(script), 'cd app && npm test --silent');
  assert.equal(checkpoint.verifyCommand('echo "pytest ' + 'y'.repeat(200) + '"'), null);
  const edited = Array.from({ length: 44 }, (_, i) => ({ file: 'src/f' + i + '.js', edits: i === 30 ? 9 : 1 }));
  const f = checkpoint.facts({ edited, commands: [script, 'npm test', 'pytest -q', 'tsc --noEmit', 'cargo test', 'go test ./...'], branch: '' });
  assert.equal(f.files.length, checkpoint.MAX_FACT_FILES);
  assert.equal(f.files[0].path, 'src/f30.js'); // the most edited first
  assert.equal(f.moreFiles, 44 - checkpoint.MAX_FACT_FILES);
  assert.equal(f.commands.length, checkpoint.MAX_COMMANDS);
  assert.ok(f.commands.every((c) => c.length <= 120 && !c.includes('\n')));
  assert.ok(checkpoint.delta(f, null).length < 500, 'the whole gap stays under 500 characters');
});

test('subagents: no block, no checkpoint, no summary and no state written when they compact (agent_id or a Windows subagents path)', () => {
  const { run, stateFiles } = runner();
  const d = mk('xend-cmp-proj-');
  const tp = transcript(d, [edit(path.join(d, 'a.js'), Date.now())]);
  const main = { session_id: 'orch-1', cwd: d, transcript_path: tp };
  run('pre-compact.js', Object.assign({ hook_event_name: 'PreCompact', trigger: 'auto' }, main));
  const before = stateFiles();
  for (const sub of [{ agent_id: 'agent-7' }, { transcript_path: 'C:\\Users\\u\\.claude\\projects\\p\\orch-1\\subagents\\agent-7.jsonl' }]) {
    const input = Object.assign({}, main, sub);
    assert.equal(run('pre-compact.js', Object.assign({ hook_event_name: 'PreCompact', trigger: 'auto' }, input)), '');
    assert.equal(run('post-compact.js', Object.assign({ hook_event_name: 'PostCompact', trigger: 'auto', compact_summary: 'sub summary' }, input)), '');
    assert.equal(run('session-start.js', Object.assign({ hook_event_name: 'SessionStart', source: 'compact' }, input)), '');
  }
  assert.deepEqual(stateFiles(), before);
  // the main thread still gets its block after its own compaction, and the checkpoint with its next tool result
  const ctx = JSON.parse(run('session-start.js', Object.assign({ hook_event_name: 'SessionStart', source: 'compact' }, main))).hookSpecificOutput.additionalContext;
  assert.match(ctx, /xend active/);
  assert.match(ctxOf(run('post-tool-use.js', Object.assign({}, main, bashUse('m1')))), /a\.js/);
});

test('record-edit: subagent edits are logged as theirs and stay out of the main checkpoint', () => {
  const { run } = runner();
  const d = mk('xend-cmp-proj-');
  const tp = transcript(d, []);
  const base = { hook_event_name: 'PostToolUse', session_id: 'orch-2', cwd: d, transcript_path: tp, tool_name: 'Edit', tool_use_id: 'e1' };
  run('record-edit.js', Object.assign({}, base, { tool_input: { file_path: path.join(d, 'mine.js') } }));
  run('record-edit.js', Object.assign({}, base, { agent_id: 'w1', tool_input: { file_path: path.join(d, 'worker.js') } }));
  const instr = run('pre-compact.js', { hook_event_name: 'PreCompact', trigger: 'auto', session_id: 'orch-2', cwd: d, transcript_path: tp });
  assert.match(instr, /mine\.js/);
  assert.doesNotMatch(instr, /worker\.js/);
});

test('session-start: /clear still re-injects checkpoint.md in full', () => {
  const { run } = runner();
  const d = mk('xend-cmp-proj-');
  const tp = transcript(d, [user('Port the CLI', Date.now()), edit(path.join(d, 'cli.js'), Date.now())]);
  const base = { session_id: 'clr-1', cwd: d, transcript_path: tp };
  run('pre-compact.js', Object.assign({ hook_event_name: 'PreCompact', trigger: 'manual' }, base));
  const ctx = JSON.parse(run('session-start.js', Object.assign({ hook_event_name: 'SessionStart', source: 'clear' }, base))).hookSpecificOutput.additionalContext;
  assert.match(ctx, /Checkpoint from before the reset:\n# xend checkpoint/);
  assert.match(ctx, /Recent requests:\n- Port the CLI/);
});

test('compaction flow: the second compaction lists only the files edited after the first', () => {
  const { run } = runner();
  const d = mk('xend-cmp-proj-');
  const tp = transcript(d, [edit(path.join(d, 'first.js'), Date.now() - 5000)]);
  const base = { session_id: 'long-3', cwd: d, transcript_path: tp };
  assert.match(run('pre-compact.js', Object.assign({ hook_event_name: 'PreCompact', trigger: 'auto' }, base)), /Files edited this session: first\.js/);
  const t1 = Date.now() + 10;
  fs.appendFileSync(tp, [
    { type: 'system', subtype: 'compact_boundary', timestamp: iso(t1) },
    user('This session is being continued from a previous conversation. first.js was edited.', t1 + 1, { isCompactSummary: true }),
    edit(path.join(d, 'second.js'), t1 + 2),
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const instr = run('pre-compact.js', Object.assign({ hook_event_name: 'PreCompact', trigger: 'auto' }, base));
  assert.match(instr, /Files edited since the last compaction: second\.js/);
  assert.doesNotMatch(instr, /first\.js/);
});
