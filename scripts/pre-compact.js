#!/usr/bin/env node
'use strict';
// PreCompact hook: write the checkpoint and hand its facts to the summariser. Claude Code uses a
// PreCompact hook's stdout as instructions for the compaction summary, so the edited files and
// verification commands go into the summary it re-injects anyway, instead of into a second block
// that every later call re-reads (scripts/lib/checkpoint.js). Main thread only: a subagent's brief
// holds what it needs, and its hooks share the parent's state directory.
const fs = require('fs');
const path = require('path');
const config = require('./lib/config.js');
const io = require('./lib/io.js');
const state = require('./lib/state.js');
const checkpoint = require('./lib/checkpoint.js');
const plan = require('./lib/plan.js');

async function main() {
  const input = io.readHookInput();
  if (!input) return;
  io.debug('pre-compact: trigger=' + input.trigger + ' agent_id=' + (input.agent_id || '') + ' keys=' + Object.keys(input).join(','));
  if (io.isSubagent(input)) return;
  const cfg = config.resolve({ cwd: input.cwd });
  if (cfg.checkpoint === false) return;
  const dir = state.sessionDir(input.session_id, process.env, input.scratchpad_dir);
  const compactFile = path.join(dir, 'compact.json');
  const cs = state.readJson(compactFile, {});
  // this segment started at the previous PreCompact
  const since = cs.preCompactTs || 0;
  const data = await checkpoint.fromTranscript(input.transcript_path, { since });
  checkpoint.mergeEdits(data, path.join(dir, 'edits.jsonl'), since);
  data.sinceCompaction = since > 0 || data.compactions > 0;
  // keep manual notes written by /xend:checkpoint
  try {
    const prev = fs.readFileSync(path.join(dir, 'checkpoint.md'), 'utf8');
    const m = prev.match(/\nNotes:\n([\s\S]*)$/);
    if (m) data.notes = m[1];
  } catch (_) {}
  const activePlan = plan.load(dir);
  if (activePlan) data.plan = activePlan;
  data.branch = checkpoint.gitBranch(input.cwd);
  fs.writeFileSync(path.join(dir, 'checkpoint.md'), checkpoint.render(data, input.cwd));
  const f = checkpoint.facts(data, input.cwd);
  state.writeJson(path.join(dir, 'checkpoint.json'), f);
  const text = checkpoint.instructions(f);
  state.writeJson(compactFile, Object.assign(cs, { preCompactTs: Date.now(), instructionChars: text.length }));
  if (text) process.stdout.write(text + '\n');
}

main().catch((e) => io.debug('pre-compact error: ' + (e && e.stack || e))).then(() => process.exit(0));
