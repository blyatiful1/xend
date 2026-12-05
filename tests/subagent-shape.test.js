'use strict';
// shape.subagents (opt-in): a subagent's Bash output is shaped like the main thread's, without dedupe;
// off by default, and never any other tool inside a subagent.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'post-tool-use.js');
const mk = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function runner(env) {
  const childEnv = Object.assign({}, process.env, {
    XEND_STATE_DIR: mk('xend-ss-state-'), XDG_CONFIG_HOME: mk('xend-ss-xdg-'), CLAUDE_CONFIG_DIR: mk('xend-ss-home-'), HOME: mk('xend-ss-realhome-'),
  }, env || {});
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv.CLAUDE_PROJECT_DIR;
  for (const k of ['XEND_PROFILE', 'XEND_SHAPE', 'XEND_DEDUPE']) delete childEnv[k];
  if (!(env && 'XEND_SHAPE_SUBAGENTS' in env)) delete childEnv.XEND_SHAPE_SUBAGENTS;
  return (input) => {
    const r = spawnSync(process.execPath, [SCRIPT], { input: JSON.stringify(input), encoding: 'utf8', env: childEnv });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim() ? JSON.parse(r.stdout) : null;
  };
}

// a generic log of about 26,000 characters: over balanced's 12,000-character fold
const LOG = Array.from({ length: 400 }, (_, i) => 'worker ' + (i % 7) + ' processed batch ' + i + ' of the nightly import, rows ' + (i * 37) + '-' + (i * 37 + 36)).join('\n') + '\n';
const bash = (id, extra) => Object.assign({ hook_event_name: 'PostToolUse', session_id: 'orch', cwd: os.tmpdir(), tool_name: 'Bash', tool_use_id: id,
  tool_input: { command: 'cat import.log' }, tool_response: { stdout: LOG, stderr: '', interrupted: false } }, extra || {});

test('subagents: Bash output is left alone unless shape.subagents is on', () => {
  const run = runner();
  assert.equal(run(bash('s1', { agent_id: 'w1' })), null);
  assert.match(run(bash('m1')).hookSpecificOutput.updatedToolOutput.stdout, /\[xend\] /); // the main thread as before
});

test('subagents: with XEND_SHAPE_SUBAGENTS=1 a long Bash output is shaped, never deduped, and other tools stay untouched', () => {
  const run = runner({ XEND_SHAPE_SUBAGENTS: '1' });
  const out = run(bash('s1', { agent_id: 'w1' })).hookSpecificOutput.updatedToolOutput.stdout;
  assert.ok(out.length < LOG.length);
  assert.match(out, /\[xend\] .*Full output: /);
  // the same output again: shaped again, not "byte-identical to your earlier call" (that call is not in its context)
  const again = run(bash('s2', { agent_id: 'w1' })).hookSpecificOutput.updatedToolOutput.stdout;
  assert.doesNotMatch(again, /byte-identical/);
  // a Grep inside a subagent is never touched
  assert.equal(run({ hook_event_name: 'PostToolUse', session_id: 'orch', cwd: os.tmpdir(), tool_name: 'Grep', tool_use_id: 'g1', agent_id: 'w1',
    tool_input: { pattern: 'x', output_mode: 'content' }, tool_response: { mode: 'content', content: LOG, numLines: 400 } }), null);
});
