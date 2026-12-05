#!/usr/bin/env node
'use strict';
// PostToolUse (Edit|Write|MultiEdit|NotebookEdit): record edited file paths for checkpoints and
// for the test-output rule "keep lines naming a test file edited this session"; then, after an
// Edit or MultiEdit in the main session, run the project's quick tests and hand the result to the
// model with the edit (scripts/lib/autotest.js), which saves the separate test turn. A command
// Claude Code would ask about is not run; the user gets a one-time note on how to allow it.
// agent_type alone does not mark a subagent: the main thread of a `claude --agent` session carries
// it too; agent_id is set only inside subagents.
const path = require('path');
const config = require('./lib/config.js');
const io = require('./lib/io.js');
const state = require('./lib/state.js');
const autotest = require('./lib/autotest.js');
const aftercompact = require('./lib/aftercompact.js');
const permissions = require('./lib/permissions.js');

function main() {
  const input = io.readHookInput();
  if (!input || !input.tool_input) return;
  const f = input.tool_input.file_path || input.tool_input.notebook_path;
  if (!f) return;
  const dir = state.sessionDir(input.session_id, process.env, input.scratchpad_dir);
  const sub = io.isSubagent(input);
  // Subagent edits are tagged so the main thread's checkpoint leaves them out: the parent already
  // has the subagent's report, and an orchestrator's workers edit far more files than it does.
  state.appendLine(path.join(dir, 'edits.jsonl'), JSON.stringify({ ts: Date.now(), tool: input.tool_name, file: f, agent: sub ? (input.agent_id || 'subagent') : undefined }));
  if (sub) return;
  autotest.rearm(dir, f);
  // the checkpoint items the last compaction summary left out, once (scripts/lib/aftercompact.js)
  const cp = aftercompact.take(dir, input.transcript_path);
  const emit = (note, hint) => {
    const ctx = [cp, note].filter(Boolean).join('\n\n');
    if (ctx) io.writeHookOutput(Object.assign({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: ctx } }, hint ? { systemMessage: hint } : {}));
    else if (hint) io.writeHookOutput({ systemMessage: hint });
  };

  if (input.tool_name !== 'Edit' && input.tool_name !== 'MultiEdit') return emit();
  // Resolved now rather than read from the session's cached config.json: that file sits in a
  // directory the model may be able to write (Claude Code's scratchpad), and these settings decide
  // whether a command runs without a prompt.
  const cfg = config.resolve({ cwd: input.cwd });
  const overrides = state.sessionOverrides(dir);
  if (overrides.enabled === false) return emit();
  const ac = cfg.autoTest || {};
  if (ac.enabled !== true) return emit();
  const cwd = input.cwd || process.cwd();
  const abs = path.resolve(cwd, f);
  // the edited file's own project, never the home folder (see autotest.projectRoot)
  const root = autotest.projectRoot(abs, cwd, { configured: !!ac.command });
  if (!root) return emit();
  let hint = null;
  const note = autotest.run({
    root, file: abs, cfg: ac, dir, toolUseId: input.tool_use_id,
    permissionCwd: cwd, permissionMode: input.permission_mode, trusted: cfg.trustTestCommands === true,
    onBlocked: (cmd, perm) => { hint = permissions.hintOnce(dir, cmd, perm, 'xend auto-test is waiting for permission'); },
    onDisabled: (msg) => { hint = msg; },
  });
  emit(note, note ? null : hint);
}

try { main(); } catch (e) { io.debug('record-edit error: ' + (e && e.stack || e)); }
process.exit(0);
