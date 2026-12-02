#!/usr/bin/env node
'use strict';
// SessionStart hook: inject the stable xend context block once per session start.
// On compact: reset the dedupe registry and re-inject only the checkpoint items Claude Code's
// summary does not mention (the summary got them through PreCompact; scripts/lib/checkpoint.js).
// On clear: reset the dedupe registry and re-inject the checkpoint, since no summary exists there.
// Never inside a subagent: it gets no block when it starts, its brief holds what it needs, and its
// hooks share the parent's state directory (issue #10: 110 subagent compactions each got both).
const fs = require('fs');
const path = require('path');
const config = require('./lib/config.js');
const io = require('./lib/io.js');
const state = require('./lib/state.js');
const context = require('./lib/context.js');
const ponytail = require('./lib/ponytail.js');
const checkpoint = require('./lib/checkpoint.js');

// After a compaction: the checkpoint items the summary lacks. The summary comes from the PostCompact
// hook when it ran first, else from the transcript; with neither, every item is kept. Each
// compaction appends one row to compactions.jsonl, so the effect can be measured.
function afterCompact(cfg, dir, input) {
  if (cfg.checkpointAfterCompact === 'off') return null;
  const f = state.readJson(path.join(dir, 'checkpoint.json'), null);
  if (!f) return null;
  const cs = state.readJson(path.join(dir, 'compact.json'), {});
  let summary = null;
  let from = null;
  if (cfg.checkpointAfterCompact === 'delta') {
    if (cs.summaryTs && cs.summaryTs >= (cs.preCompactTs || 0)) {
      try { summary = fs.readFileSync(path.join(dir, 'summary.md'), 'utf8'); from = 'post-compact'; } catch (_) {}
    }
    if (summary == null) {
      summary = checkpoint.lastSummary(input.transcript_path, cs.preCompactTs || 0);
      if (summary != null) from = 'transcript';
    }
  }
  const text = checkpoint.delta(f, summary).slice(0, summary == null ? 2500 : 1500);
  state.appendLine(path.join(dir, 'compactions.jsonl'), JSON.stringify({
    ts: Date.now(), mode: cfg.checkpointAfterCompact, summaryFrom: from, summaryChars: summary == null ? null : summary.length,
    instructionChars: cs.instructionChars || 0, injectedChars: text.length,
  }));
  if (!text) return null;
  return { text, header: summary == null ? 'Checkpoint from before the compaction:' : 'Checkpoint items the compaction summary does not mention:' };
}

function main() {
  const input = io.readHookInput() || {};
  io.debug('session-start: source=' + input.source + ' agent_id=' + (input.agent_id || '') + ' keys=' + Object.keys(input).join(','));
  if (io.isSubagent(input)) return;
  const cfg = config.resolve({ cwd: input.cwd });
  const dir = state.sessionDir(input.session_id, process.env, input.scratchpad_dir);
  // pointers so the CLI (run from a skill or a shell, outside this hook's stdin) can find this
  // session's state dir without a --session argument
  state.writeSessionPointers(process.env, input.session_id, dir, input.cwd);
  // detect once per session; the cached config carries it so no later hook re-walks the tree
  const pt = ponytail.detect({ env: process.env, cwd: input.cwd });
  cfg.ponytailDetected = pt;
  // cache the resolved config so per-tool-call hooks do not walk the filesystem again
  state.writeJson(path.join(dir, 'config.json'), cfg);
  const overrides = state.sessionOverrides(dir);
  if (overrides.terse) cfg.terse = overrides.terse;
  if (overrides.ponytail) cfg.ponytail = overrides.ponytail;
  if (overrides.ponytailText) cfg.ponytailText = overrides.ponytailText;
  if (overrides.architect === false) cfg.architect = Object.assign({}, cfg.architect, { enabled: false });
  if (overrides.architect === true) cfg.architect = Object.assign({}, cfg.architect, { enabled: true });
  if (typeof overrides.delegate === 'boolean') cfg.delegate = overrides.delegate;
  if (overrides.enabled === false) return;
  const source = input.source || 'startup';
  const opts = { cliPath: path.join(__dirname, 'xend-cli.js') };
  if (source === 'compact' || source === 'clear') {
    opts.reset = source;
    try { fs.unlinkSync(path.join(dir, 'dedupe.json')); } catch (_) {}
  }
  if (source === 'compact' && cfg.checkpoint !== false) {
    const cp = afterCompact(cfg, dir, input);
    if (cp) { opts.checkpoint = cp.text; opts.checkpointHeader = cp.header; }
  } else if (source === 'clear' && cfg.checkpoint !== false) {
    try {
      const cp = fs.readFileSync(path.join(dir, 'checkpoint.md'), 'utf8');
      if (cp.trim()) opts.checkpoint = cp.slice(0, 2500);
    } catch (_) {}
  }
  if (source === 'startup') state.pruneOld(process.env, 7);
  const o = ponytail.owns(pt, cfg);
  opts.ponytail = {
    owns: o.ownsLean, upstreamOwns: o.upstreamOwns, injecting: o.injecting,
    mode: pt.mode, channel: pt.channel, root: pt.root,
    text: cfg.ponytailText, strict: cfg.ponytailStrict === true,
  };
  // the switcher reads this to choose between a small delta and a cold inject
  state.setSessionOverride(dir, 'ponytailInjected', context.ponytailParts(cfg, opts.ponytail).injected);
  const block = context.build(cfg, opts);
  io.writeHookOutput({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: block } });
}

try { main(); } catch (e) { io.debug('session-start error: ' + (e && e.stack || e)); }
process.exit(0);
