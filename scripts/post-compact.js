#!/usr/bin/env node
'use strict';
// PostCompact hook: keep Claude Code's compaction summary, so that SessionStart(compact) re-injects
// only the checkpoint items the summary does not mention (scripts/lib/checkpoint.js delta()).
// Main thread only, like pre-compact.js.
const fs = require('fs');
const path = require('path');
const config = require('./lib/config.js');
const io = require('./lib/io.js');
const state = require('./lib/state.js');

function main() {
  const input = io.readHookInput();
  if (!input) return;
  io.debug('post-compact: trigger=' + input.trigger + ' agent_id=' + (input.agent_id || '') + ' summary=' + (typeof input.compact_summary === 'string' ? input.compact_summary.length : 'none'));
  if (io.isSubagent(input)) return;
  const summary = typeof input.compact_summary === 'string' ? input.compact_summary : '';
  if (!summary.trim()) return;
  const cfg = config.resolve({ cwd: input.cwd });
  if (cfg.checkpoint === false) return;
  const dir = state.sessionDir(input.session_id, process.env, input.scratchpad_dir);
  fs.writeFileSync(path.join(dir, 'summary.md'), summary, { mode: 0o600 });
  const compactFile = path.join(dir, 'compact.json');
  state.writeJson(compactFile, Object.assign(state.readJson(compactFile, {}), { summaryTs: Date.now(), summaryChars: summary.length }));
}

try { main(); } catch (e) { io.debug('post-compact error: ' + (e && e.stack || e)); }
process.exit(0);
