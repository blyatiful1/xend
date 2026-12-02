'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const cw = require('../scripts/lib/compactwindow.js');
const setup = require('../scripts/setup.js');

const MODEL = 'claude-opus-5-5';
let seq = 0;

function call(ctx, opts) {
  opts = opts || {};
  seq++;
  const write = opts.write !== undefined ? opts.write : 3000;
  return {
    type: 'assistant',
    isSidechain: !!opts.sidechain,
    timestamp: new Date(Date.UTC(2026, 10, 1) + seq * 1000).toISOString(),
    message: { id: 'msg_' + seq, model: MODEL, usage: { input_tokens: 1, cache_read_input_tokens: ctx - write - 1, cache_creation_input_tokens: write, cache_creation: { ephemeral_1h_input_tokens: write, ephemeral_5m_input_tokens: 0 }, output_tokens: 400 } },
  };
}

function boundary(pre, post, durationMs) {
  return { type: 'system', subtype: 'compact_boundary', timestamp: new Date(Date.UTC(2026, 10, 1) + (++seq) * 1000).toISOString(), compactMetadata: { trigger: 'auto', preTokens: pre, postTokens: post, durationMs } };
}

function summary(chars) {
  return { type: 'user', isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation. ' + 'x'.repeat(chars) } };
}

// A session that starts at `start` and grows by `step` per call, compacting (as recorded) when it
// passes `at` and going back to `back`.
function growingSession(n, start, step, at, back) {
  const lines = [];
  let ctx = start;
  for (let i = 0; i < n; i++) {
    if (at && ctx > at) {
      lines.push(boundary(ctx, back - 70000, 60000), summary(15000));
      ctx = back;
      lines.push(call(ctx, { write: back - 70000 }));
    } else lines.push(call(ctx, { write: i ? step : start }));
    ctx += step;
  }
  return lines;
}

test('parseWindow: sizes with k/M, plain numbers, auto; anything else is null', () => {
  assert.equal(cw.parseWindow('200k'), 200000);
  assert.equal(cw.parseWindow('1M'), 1000000);
  assert.equal(cw.parseWindow('600000'), 600000);
  assert.equal(cw.parseWindow(400000), 400000);
  assert.equal(cw.parseWindow(' Auto '), 'auto');
  assert.equal(cw.parseWindow('1.5m'), 1500000);
  assert.equal(cw.parseWindow('lots'), null);
  assert.equal(cw.parseWindow(''), null);
  assert.equal(cw.label(600000), '600k');
  assert.equal(cw.label(1000000), '1M');
  assert.equal(cw.compactAt(400000), 367000);
});

test('effectiveWindow: environment, then env in settings, then /autocompact modelSettings, then autoCompactWindow, then auto', () => {
  const merged = { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '600k' }, modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 300000 } }, autoCompactWindow: 250000 };
  assert.equal(cw.effectiveWindow({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1M' }, merged }).window, 1000000);
  const fromSettings = cw.effectiveWindow({ env: {}, merged });
  assert.equal(fromSettings.window, 600000);
  assert.match(fromSettings.source, /env\.CLAUDE_CODE_AUTO_COMPACT_WINDOW/);
  const fromModel = cw.effectiveWindow({ env: {}, merged: { modelSettings: merged.modelSettings, autoCompactWindow: 250000 }, model: 'claude-opus-5-5[1m]' });
  assert.equal(fromModel.window, 300000);
  assert.match(fromModel.source, /modelSettings/);
  assert.equal(cw.effectiveWindow({ env: {}, merged: { autoCompactWindow: 250000 } }).window, 250000);
  const auto = cw.effectiveWindow({ env: {}, merged: {} });
  assert.equal(auto.auto, true);
  assert.equal(auto.window, 400000);
  assert.equal(auto.compactAt, 367000);
});

test('effectiveWindow: a value under 100k or not a size is reported and skipped', () => {
  const e = cw.effectiveWindow({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '50k' }, merged: { autoCompactWindow: 500000 } });
  assert.equal(e.window, 500000);
  assert.deepEqual(e.invalid, { raw: '50k', source: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW in the environment' });
});

test('scanLines: one call per message id, the call after a boundary is marked, metadata and summary size kept', () => {
  const a = call(100000);
  const dup = JSON.parse(JSON.stringify(a));
  dup.message.usage.output_tokens = 900;
  const lines = [a, dup, call(110000), boundary(369187, 20574, 88129), summary(3800), call(101000, { write: 31000 }), call(105000), call(999999, { sidechain: true })];
  const s = cw.scanLines(lines.map((l) => JSON.stringify(l)));
  assert.equal(s.calls.length, 4, 'duplicate id merged, sidechain skipped in a main transcript');
  assert.equal(s.calls[0].output, 900, 'the largest output of a split call');
  assert.deepEqual(s.calls.map((c) => c.afterCompact), [false, false, true, false]);
  assert.equal(s.calls[2].ctx, 101000);
  assert.deepEqual(s.compactions.map((k) => [k.pre, k.post, k.durationMs]), [[369187, 20574, 88129]]);
  assert.equal(s.summaryTokens.length, 1);
  const sub = cw.scanLines([call(50000, { sidechain: true }), call(60000, { sidechain: true })], { subagent: true });
  assert.equal(sub.calls.length, 2, "a subagent's own file is all sidechain records");
});

test('replay: smaller windows compact more and cost less per call; the recorded points reproduce the recorded compactions', () => {
  const s = cw.scanLines(growingSession(300, 90000, 4000, 567000, 110000));
  assert.ok(s.compactions.length >= 2, 'the fixture compacts as a 600k window would');
  const r = cw.replay([s], { yours: 600000 });
  const at = (w) => r.windows.find((x) => x.window === w).total;
  assert.ok(at(200000).compactions > at(400000).compactions);
  assert.ok(at(400000).compactions > at(600000).compactions);
  assert.equal(at(1000000).compactions, 1);
  assert.ok(at(400000).cost < at(600000).cost, 'reading less context per call outweighs a few more compactions here');
  assert.ok(at(1000000).cost > at(600000).cost);
  assert.equal(at(600000).compactions, s.compactions.length, 'the 600k replay compacts where the 600k session did');
  assert.equal(r.calibration.main.compactions, s.compactions.length);
  const cal = r.calibration.main.cost - r.calibration.main.summaryCost;
  assert.ok(Math.abs(cal - r.billed.main.cost) / r.billed.main.cost < 0.02, 'replayed at the recorded points within 2% of the billed cost');
});

test('replay: a window below what a compaction leaves is too small, and is never the cheapest', () => {
  const s = cw.scanLines(growingSession(200, 90000, 4000, 367000, 110000));
  const r = cw.replay([s], { yours: 400000 });
  const small = r.windows.find((x) => x.window === 100000);
  assert.equal(small.total.infeasible, 1);
  const text = cw.formatReport(r, { days: 30, effective: cw.effectiveWindow({ env: {}, merged: {} }) });
  assert.match(text, /100k\s+too small/);
  assert.doesNotMatch(text, /cheapest here: 100k/);
  assert.match(text, /400k \(yours\)/);
});

test('replay: a session that never reaches a window is the same at every larger one', () => {
  const s = cw.scanLines(growingSession(20, 60000, 2000, 0, 0));
  const r = cw.replay([s], { yours: 400000 });
  const costs = r.windows.filter((w) => w.window >= 200000).map((w) => w.total.cost.toFixed(6));
  assert.equal(new Set(costs).size, 1);
  assert.ok(Math.abs(r.windows.find((w) => w.window === 400000).total.cost - r.billed.main.cost) < 1e-9);
});

test('listTranscripts: main transcripts and subagent runs of every project, by modification time', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xend-cw-'));
  const proj = path.join(root, '-home-me-app');
  fs.mkdirSync(path.join(proj, 'sess1', 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'sess1.jsonl'), '');
  fs.writeFileSync(path.join(proj, 'sess1', 'subagents', 'agent-a.jsonl'), '');
  fs.writeFileSync(path.join(proj, 'old.jsonl'), '');
  const old = (Date.now() - 40 * 86400000) / 1000;
  fs.utimesSync(path.join(proj, 'old.jsonl'), old, old);
  const found = cw.listTranscripts(root, 30).map((t) => [path.basename(t.file), t.subagent]).sort();
  assert.deepEqual(found, [['agent-a.jsonl', true], ['sess1.jsonl', false]]);
});

test('stats --compact-window: reads CLAUDE_CONFIG_DIR transcripts and prints the table', () => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'xend-cw-cfg-'));
  const proj = path.join(cfg, 'projects', '-home-me-app');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 's.jsonl'), growingSession(150, 90000, 4000, 367000, 110000).map((l) => JSON.stringify(l)).join('\n') + '\n');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'xend-cw-home-'));
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'stats.js'), '--compact-window', '--cwd', home], {
    encoding: 'utf8', env: Object.assign({}, process.env, { CLAUDE_CONFIG_DIR: cfg, HOME: home, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '' }),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /150 model calls in 1 sessions/);
  assert.match(r.stdout, /400k \(yours\)/);
  assert.match(r.stdout, /check: replayed at the points where each session really compacted/);
  const j = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'stats.js'), '--compact-window', '--json', '--cwd', home], {
    encoding: 'utf8', env: Object.assign({}, process.env, { CLAUDE_CONFIG_DIR: cfg, HOME: home, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '600k' }),
  });
  const out = JSON.parse(j.stdout);
  assert.equal(out.effective.window, 600000);
  assert.ok(out.windows.some((w) => w.window === 600000));
});

test('setup --compact-window: sets, keeps and removes the variable; rejects a size under 100k', () => {
  assert.equal(setup.compactWindowChange('600k', {}).change.value, '600000');
  assert.equal(setup.compactWindowChange('600000', { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '600000' } }).change, null);
  assert.equal(setup.compactWindowChange('auto', { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '600000' } }).change.value, undefined);
  assert.match(setup.compactWindowChange('50k', {}).error, /at least 100k/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xend-cw-setup-'));
  const settings = path.join(root, 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({ model: 'opus', env: { OTHER: '1' } }));
  const run = (args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'setup.js'), ...args], {
    cwd: root, encoding: 'utf8', env: Object.assign({}, process.env, { HOME: root, CLAUDE_CONFIG_DIR: root, XDG_CONFIG_HOME: root, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '' }),
  });
  let r = run(['--compact-window', '1M', '--dry-run']);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(fs.readFileSync(settings, 'utf8')).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined, 'a dry run writes nothing');
  r = run(['--compact-window', '1M']);
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')), { model: 'opus', env: { OTHER: '1', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000' } });
  r = run(['--compact-window', 'auto']);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')), { model: 'opus', env: { OTHER: '1' } });
  r = run(['--compact-window', 'tiny']);
  assert.equal(r.status, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')), { model: 'opus', env: { OTHER: '1' } });
});

test('replay: a session that starts past the point (resumed) compacts once instead of making the window too small', () => {
  const s = cw.scanLines(growingSession(10, 300000, 3000, 0, 0));
  const p = cw.observedParams([cw.scanLines(growingSession(200, 90000, 4000, 367000, 110000))]);
  const t = cw.replaySession(s, 200000, p);
  assert.equal(t.infeasible, 0);
  assert.equal(t.compactions, 1);
});
