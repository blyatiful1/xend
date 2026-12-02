'use strict';
// Auto-test after an edit: run the project's quick test command right after an Edit, so the result
// arrives with the edit instead of costing the model a separate "now run the tests" turn. On short
// tasks a model call costs more than anything else (every call re-reads the whole context), and a
// session-block rule asking the model to batch the edit and the test in one message did not change
// what Sonnet does (verified here); a hook does not need the model's cooperation.
//
// Safety: a test command runs the repository's own code (package.json scripts, conftest.py), and a
// hook cannot show a permission prompt. So only commands that pass verify.commandAllowed run (a
// configured command included), and only when Claude Code itself would run them without asking:
// an allow rule matches, the session is in bypassPermissions mode, or the user opted in at user
// level (permissions.check; a deny or ask rule always wins). Never inside subagents, never after
// Write (a file being created is usually half a feature, and its failing tests are noise), and a
// suite slower than maxMs switches the feature off for the session. It runs in the edited file's own
// project (projectRoot), never in the home folder, and a command that finds no tests switches it off
// with one note to the user: field data (issue #10) had 23 runs of `node --test` that found nothing,
// and a home-folder cwd where `node --test` walked every project under home until it timed out.
const fs = require('fs');
const os = require('os');
const path = require('path');
const verify = require('./verify.js');
const state = require('./state.js');
const permissions = require('./permissions.js');
const { AUTOTEST_TIMEOUT_CAP_MS } = require('./config.js');

// --tb=no -rfE: one 'FAILED test - message' line per failure, the most compact form that still names
// what broke; the model runs pytest itself when it needs a traceback.
const PY_CMD = 'python3 -m pytest -q --tb=no -rfE -p no:cacheprovider';
const SKIP_EXT = /\.(md|mdx|txt|rst|adoc|lock|log|csv|svg|png|jpe?g|gif|ico|pdf)$/i;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', '.tox', '.mypy_cache', 'target']);
// Files that make a folder a project; the nearest one above an edited file is where its tests run.
const PROJECT_MARKERS = ['package.json', 'pyproject.toml', 'setup.py', 'setup.cfg', 'pytest.ini', 'tox.ini', 'conftest.py', '.git'];
// What bare `node --test` collects (Node 18-22 defaults): *.test.js, *-test.js, *_test.js, test-*.js,
// test.js, and any .js under a folder named test; .ts too where Node strips types. *.spec.js and
// .jsx/.tsx are never collected, so counting them made `node --test` run and find 0 tests.
const NODE_TEST_NAME = /^(?:test|test-.+|.+[.\-_]test)\.[cm]?js$/;
const NODE_TEST_NAME_TS = /^(?:test|test-.+|.+[.\-_]test)\.[cm]?ts$/;
const NODE_STRIPS_TYPES = !!(process.features && process.features.typescript);

function nodeCollects(name, inTestDir) {
  if (NODE_TEST_NAME.test(name) || (NODE_STRIPS_TYPES && NODE_TEST_NAME_TS.test(name))) return true;
  return inTestDir && (/\.[cm]?js$/.test(name) || (NODE_STRIPS_TYPES && /\.[cm]?ts$/.test(name)));
}

function samePath(a, b) {
  const x = path.resolve(a), y = path.resolve(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

// The folder to run tests in for an edit to `file`, or null when none is safe: the nearest folder
// at or above the file (up to cwd) that holds a project marker, else cwd itself. Null when the file
// is outside cwd, or when that folder is the home folder or a filesystem root, where a test runner
// would walk, and execute, every project below it. A configured command runs in cwd.
function projectRoot(file, cwd, opts) {
  opts = opts || {};
  if (!file || !cwd) return null;
  const top = path.resolve(cwd);
  const abs = path.resolve(top, file);
  const rel = path.relative(top, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  let dir = top;
  if (!opts.configured) {
    dir = path.dirname(abs);
    while (!samePath(dir, top) && !PROJECT_MARKERS.some((m) => fs.existsSync(path.join(dir, m)))) {
      const up = path.dirname(dir);
      if (up === dir) { dir = top; break; }
      dir = up;
    }
  }
  if (path.dirname(dir) === dir) return null;
  const home = opts.home !== undefined ? opts.home : os.homedir();
  if (home && samePath(dir, home)) return null;
  return dir;
}

// Bounded breadth-first scan for test files; returns the first kind found ('py' | 'js') per kind.
// js means a file bare `node --test` would actually collect.
function findTests(root, maxDepth, maxEntries) {
  const found = { py: false, js: false };
  const queue = [{ dir: root, depth: 0, inTest: false }];
  let seen = 0;
  while (queue.length && seen < (maxEntries || 2000)) {
    const { dir, depth, inTest } = queue.shift();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const e of entries) {
      if (++seen > (maxEntries || 2000)) break;
      if (e.isDirectory()) {
        if (depth < maxDepth && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) queue.push({ dir: path.join(dir, e.name), depth: depth + 1, inTest: inTest || e.name === 'test' });
        continue;
      }
      if (/^test_.+\.py$|.+_test\.py$|^conftest\.py$/.test(e.name)) found.py = true;
      if (nodeCollects(e.name, inTest)) found.js = true;
    }
    if (found.py && found.js) break;
  }
  return found;
}

function readPkgTest(root) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const t = pkg && pkg.scripts && pkg.scripts.test;
    if (typeof t === 'string' && t.trim() && !/no test specified/.test(t)) return t;
  } catch (_) {}
  return null;
}

// Pure-ish: which command to run for an edit to `file` under `root`, or null. A configured command
// wins; otherwise Python edits get pytest when Python tests exist, JS/TS edits get `npm test` when
// package.json defines one, else `node --test` when files it collects exist.
function detectCommand(root, file, cfg) {
  const c = detectRaw(root, file, cfg || {});
  return c && verify.commandAllowed(c) ? c : null;
}

function detectRaw(root, file, cfg) {
  if (cfg.command) return verify.commandAllowed(cfg.command) ? cfg.command : null;
  if (!file || SKIP_EXT.test(file)) return null;
  const ext = path.extname(file).toLowerCase();
  const isPy = ext === '.py';
  const isJs = /^\.[cm]?[jt]sx?$/.test(ext);
  const isData = /^\.(json|ya?ml|toml|ini|cfg)$/.test(ext);
  if (!isPy && !isJs && !isData) return null;
  const tests = findTests(root, 3, 2000);
  if ((isPy || isData) && tests.py) return PY_CMD;
  if (isJs || isData) {
    if (readPkgTest(root)) return 'npm test --silent';
    if (tests.js) return 'node --test --test-reporter=spec';
  }
  return null;
}

// Kept for callers of the earlier API: the rule matcher now lives in permissions.js.
const bashRuleMatches = permissions.bashRuleMatches;
function blockedByPermissions(cmd, root) {
  const r = permissions.check(cmd, { cwd: root });
  return r.reason === 'deny' || r.reason === 'ask';
}

// Keeps the decisive part of a test run within maxChars: failure lines and the summary. Passing
// progress rows (dots, "ok" lines) carry nothing once the summary says how many passed.
function condense(text, maxChars) {
  const lines = String(text || '').split('\n').map((l) => l.replace(/\s+$/, ''));
  const keep = lines.filter((l) => {
    const t = l.trim();
    if (!t) return false;
    if (/^[.sxXFE]+(\s+\[\s*\d+%\])?$/.test(t)) return false;             // pytest -q progress
    if (/^(ok|✔)\s/.test(t)) return false;                                   // passing rows
    if (/^at .*\bnode:(internal|diagnostics_channel)/.test(t) || /^at node:internal/.test(t)) return false; // runtime frames
    if (/^ℹ (suites|cancelled|skipped|todo|duration_ms) /.test(t)) return false; // node --test zero rows
    if (/^=+ (short test summary info|FAILURES|ERRORS) =+$/.test(t)) return false; // pytest section rules
    return true;
  });
  let out = keep.join('\n');
  if (out.length > maxChars) {
    const head = out.slice(0, Math.floor(maxChars * 0.6));
    const tail = out.slice(out.length - Math.floor(maxChars * 0.4));
    out = head.slice(0, head.lastIndexOf('\n') > 0 ? head.lastIndexOf('\n') : head.length) + '\n...\n' + tail.slice(tail.indexOf('\n') + 1);
  }
  return out;
}

// True when a test command ran but collected nothing: pytest's exit 5, `node --test`'s "tests 0"
// (spec and tap reporters, exit 0), jest's and vitest's "no tests found", mocha's "0 passing".
function noTests(exit, text) {
  const t = String(text || '');
  if (exit === 5) return true;                                                // pytest: nothing collected
  if (/^\s*(?:ℹ|#) tests 0\s*$/m.test(t)) return true;
  if (/\bNo tests found\b|\bNo test files found\b/.test(t)) return true;
  if (/^\s*0 passing\b/m.test(t) && !/\d+ failing/.test(t)) return true;
  return exit !== 0 && /\bno tests ran\b/.test(t);
}

// After a Write or Edit of a test file, undo a 'no-tests' switch-off: the next run has something to
// collect. Other switch-offs (slow suite, missing runner) stay.
function rearm(dir, file) {
  const name = path.basename(String(file || ''));
  if (!/^test_.+\.py$|.+_test\.py$/.test(name) && !nodeCollects(name, /[\\/]test[\\/]/.test(String(file))) && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(name)) return false;
  const flagFile = path.join(dir, 'autotest.json');
  const st = state.readJson(flagFile, {});
  if (!st.disabled || st.reason !== 'no-tests') return false;
  delete st.disabled; delete st.reason;
  state.writeJson(flagFile, st);
  return true;
}

// Strips timings so two runs with the same outcome compare equal.
function signature(text) {
  return String(text || '').replace(/\d+\.\d+/g, 'N').replace(/\d+\s*m?s\b/g, 'T');
}

// Runs the command and returns the additionalContext string for the model (or null to stay quiet).
// `dir` is the session state dir: it holds the last result's signature and the disabled flag.
// permissionMode is the hook input's permission_mode; trusted is the user-level opt-in. When the
// command may not run, onBlocked(cmd, result) is called (for a note to the user) and null returned.
function run(opts) {
  const { root, file, cfg, dir, toolUseId } = opts;
  const ac = cfg || {};
  const flagFile = path.join(dir, 'autotest.json');
  const st = state.readJson(flagFile, {});
  if (st.disabled) return null;
  const cmd = detectCommand(root, file, ac);
  if (!cmd) return null;
  // permission rules are looked up from the session's cwd (where Claude Code reads them), even when
  // the command runs in a project below it
  const perm = permissions.check(cmd, { cwd: opts.permissionCwd || root, permissionMode: opts.permissionMode, trusted: opts.trusted === true });
  if (!perm.ok) {
    if (typeof opts.onBlocked === 'function') opts.onBlocked(cmd, perm);
    return null;
  }
  const r = verify.runVerify(cmd, root, Math.min(ac.timeoutMs || 20000, AUTOTEST_TIMEOUT_CAP_MS));
  const combined = (r.stdout || '') + (r.stderr ? '\n' + r.stderr : '');
  const secs = (r.ms / 1000).toFixed(1) + 's';
  if (r.timedOut || r.ms > (ac.maxMs != null ? ac.maxMs : 8000)) {
    state.writeJson(flagFile, Object.assign(st, { disabled: true, reason: 'slow', ms: r.ms }));
    return '[xend] Auto-test switched off for this session: `' + cmd + '` took ' + secs + (r.timedOut ? ' and timed out' : '') + '. Run tests yourself.';
  }
  // A missing runner is not a test result; stay quiet from now on.
  if ((r.exit === 127 || /No module named pytest|command not found|ERR! Missing script/.test(combined)) && r.exit !== 0 && !/(passed|failed|error)/i.test(combined.split('\n').slice(-3).join(' '))) {
    state.writeJson(flagFile, Object.assign(st, { disabled: true, reason: 'no-runner' }));
    return null;
  }
  // The suite could not be collected (a module the tests import does not exist yet, typical while
  // a feature is being built file by file). That says nothing about this edit, and a failure note
  // here only distracts; the model runs the tests itself later.
  if (/error(s)? during collection/.test(combined)) return null;
  // The command found no tests at all. Running it again after the next edit finds none again, so
  // switch off until a test file is written (rearm) and tell the user once; the model never relied on it.
  if (noTests(r.exit, combined)) {
    const first = !st.notified;
    state.writeJson(flagFile, Object.assign(st, { disabled: true, reason: 'no-tests', notified: true }));
    if (first && typeof opts.onDisabled === 'function') opts.onDisabled('xend auto-test is paused: `' + cmd + '` found no tests in ' + root + '. It resumes when a test file is written.');
    return null;
  }
  const sig = state.hash(signature(combined) + '|' + r.exit);
  const prev = st.last;
  st.last = sig; st.runs = (st.runs || 0) + 1;
  state.writeJson(flagFile, st);
  const head = '[xend] Auto-test after this edit: `' + cmd + '` exit ' + r.exit + ' (' + secs + ')';
  if (prev === sig) return head + ', same result as the previous auto-test.';
  const body = condense(combined, ac.maxChars || 1200);
  let full = '';
  if (body.length < combined.trim().length && combined.length > 2000 && toolUseId) full = '\nFull output: ' + state.persistOriginal(dir, 'autotest-' + toolUseId, combined);
  const tail = r.exit === 0 ? '\nThis is the current result; do not re-run it to confirm.' : '';
  return head + ':\n' + body + full + tail;
}

module.exports = { detectCommand, condense, signature, findTests, projectRoot, noTests, rearm, run, bashRuleMatches, blockedByPermissions, PY_CMD };
