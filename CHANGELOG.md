# Changelog

Claude Code updates an installed plugin only when this version changes, so every release that
changes `scripts/`, `hooks/`, `agents/` or `skills/` bumps it.

## 0.7.0 — 2026-12-05

From the real-use account of 0.6.0 (`docs/RESULTS.md`): over three days of one orchestrator session
xend added 0.69 M tokens more than it removed (+0.05%), and 0.61 M of that was the checkpoint after
compaction.

### Compaction

- Fixed: the checkpoint after a compaction never shrank. Claude Code runs `SessionStart(compact)`
  before `PostCompact` and before it writes the summary into the transcript, so 0.6.0 never saw a
  summary and re-injected the full checkpoint every time (3 of 3 compactions in the field).
  `SessionStart` now re-injects only the session block; `PostCompact` works out what the summary
  does not mention, and the next main-thread tool result (Bash, Read, Grep, Glob, MCP, an edit or
  an Agent launch) carries it once. With no summary anywhere, every item still comes back. If a
  summary of this compaction is already there when `SessionStart` runs, the gap goes in at once.
- The checkpoint facts are short: at most 8 files (the most edited first, the rest only counted)
  and at most 4 verification commands, each the single line of a command that runs a check, at most
  120 characters; a multi-line script used to count whole. Replayed on the field compaction of
  4 Dec: re-injected 2,539 -> about 390 characters, the summariser's instructions 2,238 -> 460.
- `checkpoint.md`, re-injected after `/clear`, lists at most 15 files instead of 30.
- A `PostCompact` summary counts for a compaction only when it is newer than that compaction's
  PreCompact and under a minute old. `/clear` and a new session drop a pending checkpoint.
- `compactions.jsonl` rows say where the checkpoint was delivered and how late.

### Subagents (opt-in)

- `shape.subagents` (`XEND_SHAPE_SUBAGENTS=1`): subagents' Bash output is shaped by the same rules,
  with the same marker and saved original, never deduped. Off in every profile until the bench has
  measured it. In the field data subagents were 80% of the tokens; replaying the shaper on their
  4,108 Bash results shortens 81 of them and removes about 9.3 M tokens of re-reads over the three
  days, before any read-backs, against 0.95 M that xend added in all.

### Docs

- The README is a short front page: install, results, what it does, guarantees. The reference it
  held moved word for word to `docs/HABITS.md`, `docs/WHAT-IT-DOES.md` (the layer table, profiles)
  and `docs/LEFT-OUT.md`; the full results table is at the top of `docs/RESULTS.md`.
- The README header is xend's wordmark, with a light and a dark variant (`docs/brand/`), and
  `docs/brand/xend-icon.svg` is the app-icon tile.
- Real-use numbers for 0.6.0 in the README and `docs/RESULTS.md`: over three days of one
  orchestrator session with 98 subagents (1.30 B tokens), xend added 0.69 M tokens more than it
  removed (+0.05%), against +0.10% on 0.4.0 in the same setup. Subagents got nothing injected; the
  checkpoint after a compaction came back in full in all three compactions because no summary was
  visible to the hook yet.

## 0.6.0 — 2026-12-02

Long sessions that compact often, from field data on 26 multi-day sessions (issue #10: xend came
out at -0.10% of 15.3 B tokens, driven by what it injected after each compaction).

### Compaction

- The checkpoint now travels with the compaction. The PreCompact hook prints its files and
  verification commands, and Claude Code passes that to the summariser as instructions. A new
  PostCompact hook saves the summary. Afterwards xend re-injects only the checkpoint items the
  summary does not mention, plus the user's notes and the plan; usually nothing. If no summary is
  visible yet, everything comes back as before. `checkpointAfterCompact` (`delta`, `full`, `off`;
  `XEND_CHECKPOINT_AFTER_COMPACT`) picks the behaviour. Each compaction is logged to
  `compactions.jsonl`. In the field data the full checkpoint after 67 compactions cost 9.0 M tokens.
- The checkpoint lists files edited since the last compaction, relative to the project, instead of
  every file of the session as an absolute path. Claude Code's previous summary no longer appears
  among the "recent requests", and subagent edits stay out of the parent's list.
- `/clear` still re-injects the checkpoint in full.

### Subagents

- No session block, checkpoint or summary inside a subagent. Its compaction used to get both
  (5.9 M tokens over 110 subagent compactions), overwrite the parent's checkpoint with the
  parent's requests and files, and reset the parent's dedupe registry.
- The subagent check also matches Windows transcript paths; `agent_id` was the only guard that
  worked there.

### Auto-test

- Runs in the edited file's own project (the nearest folder with `package.json`, `pyproject.toml`,
  `.git`, ... up to the cwd), never in the home folder or a filesystem root, and never for a file
  outside the cwd. With the home folder as cwd, `node --test` walked every project under home and
  timed out.
- `node --test` is chosen only when files it actually collects exist; `*.spec.js` and `.jsx/.tsx`
  no longer count. A command that finds no tests pauses auto-test until a test file is written and
  tells the user once. In the field data 23 runs found nothing, and 22 were reported as "same result".

### Shaping

- A cut result's marker suggests grepping the saved original or reading the lines needed, not
  reading all of it.

### Compaction window

- `/xend:stats --compact-window [--days N]` replays your sessions of the last 30 days (all
  projects, main conversation and subagents apart) at 100k, 200k, 400k, 600k, 1M and your own
  auto-compact window, and reports cost, tokens, compactions and waiting time for each. It does
  not pick a size: a smaller window is cheaper per call, a larger one compacts (and forgets) less.
  A window too small for what a compaction leaves is reported as such. A check line replays each
  session at its recorded compaction points against the cost as billed (within 0.1% on this
  repository's own sessions).
- `/xend:doctor` reports the window in effect and where it comes from (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`,
  `/autocompact`'s `modelSettings`, `autoCompactWindow`, or auto), and how often this project's
  sessions compacted in the last 7 days. It replaces the old "autoCompactWindow is unset" note.
- `/xend:setup --compact-window <size|auto>` sets or removes `env.CLAUDE_CODE_AUTO_COMPACT_WINDOW`,
  with backup, diff and `--undo`. No profile sets it.

### Fixes

- Transcripts are found under Claude Code's own project folder name, where every character other
  than a letter or digit becomes `-` (`C:\Users\me\.claude\skills` is `C--Users-me--claude-skills`)
  and a name longer than 200 characters gets a hash. `/xend:doctor` and `/xend:stats` used to miss
  the transcripts on Windows and for any path with a dot, space or underscore.
- `/xend:doctor` gave the opposite advice to `/xend:setup` on `bashOutputMaxChars` (lower it to 8000
  against setup's 20000). It now recommends 20000 and flags a cap below xend's own shaping limit,
  where Claude Code keeps only the head of an output before xend can keep its error lines.
- Prices for Claude Opus 5.5 ($4 / $20, cache reads $0.20 per million tokens; it used to be priced
  as Opus 5), Claude Fable 5.2 ($8 / $40, reads $0.20) and Claude Sonnet 5.5 (reads $0.10).

### Bench

- `session-deps-16`: a long session whose later steps depend on rules and facts given only in the
  conversation, graded by the task's own `score.py` (`task_checks` in `session.js`). Bench r17:
  plain Claude Code, xend and xend in delegate mode kept every rule and fact in 6 of 6 sessions;
  delegate mode used 44.8% fewer tokens than plain Claude Code (CI -51.5% to -37.5%) at -15.4% cost
  (CI -24.5% to -3.6%).

## 0.5.0 — 2026-10-02

### Delegate mode for long sessions (opt-in)

- `/xend:delegate on` (or `XEND_DELEGATE=1`, or `{"delegate": true}` in `.xend.json`) adds one
  paragraph to the session block: hand each self-contained subtask the user gives to the new
  `xend-subtask` agent, answer quick questions directly. `xend-subtask` runs on the caller's model
  with Bash, Read, Edit, Write, Grep and Glob and replies in three lines. The setting survives
  `/clear` and compaction; architect mode takes precedence when both are on.
- Measured on Claude Sonnet 5.5 with 16 independent subtasks sent one after another into one
  session (`bench/session.js`, bench r16, 6 paired sessions per arm, every subtask done in every
  session): against plain Claude Code, xend as shipped cost **-14.6%** (95% CI -23.6% to -3.0%)
  and used 15% fewer tokens; with delegate mode on, **-50.0% tokens** (CI -54.8% to -42.9%) and
  -16.7% cost (CI -30.0% to 0.0%), and the main context never compacted (2.0 compactions per
  session for plain Claude Code, 1.67 for xend). Against xend without it, delegate mode saves 41%
  of tokens, and its cost change is within noise (-2.5%, CI -14.1% to +18.5%), so it stays opt-in.
- The new agent's one-line description adds ~50 tokens to every session; turning the mode on adds
  ~130 more.

### Bench

- `bench/session.js` replays a list of messages as one long session and records the main context
  after each, compactions, cost per message and subtask-level quality; `bench/analyze-session.js`
  reports it paired by trial. `session-multifix-16` is its first task.
- Children run with an allowlisted environment: a cloud host's `MAX_THINKING_TOKENS`,
  background-task and compaction overrides no longer reach any arm.
- Orchestration results on Sonnet 5.5 (r13-r15) are in `docs/RESULTS.md`.

## 0.4.0 — 2026-09-28

### Cache lifetime

- `/xend:stats --cache-ttl [--days N]` replays your own transcripts (all projects, main
  conversation, last 30 days by default) at the 5-minute and the 1-hour prompt-cache lifetime and
  says which would have cost less for the way you work.
- Measured on the bench with nothing but `CLAUDE_CODE_PROMPT_CACHE_TTL` different (no plugin in
  either arm, `bench/results/r12-*`): the 5-minute lifetime cost **-25.0%** per short task (95% CI
  -26.4% to -23.6%, cheaper in 42 of 42 pairs, same pass rate) and -12.2% on the three project
  tasks (3 of 3 cheaper, all hidden tests passing). This holds only without pauses over five
  minutes: one long interactive session of this project would have cost 1.4% more.
- `/xend:doctor` no longer claims the default is the 5-minute cache (on a subscription it is one
  hour) or recommends the 1-hour cache for everyone; it points to the replay.

### Shaping

- Past the size limit, output is folded before it is cut: grep/rg hits with the same text in one
  file go on one line listing every line number (lossless), log lines that differ only in numbers
  keep their first and last occurrence with a count, and a head and tail cut keeps the error
  lines from the middle. A long `grep` of a log no longer loses the one ERROR line in its middle;
  on 44 real command outputs, what the model sees fell from -28.3% to -53.4% against raw with no
  decisive line lost (rtk on the same outputs: -32.7%, 13 lost).
- The `[xend]` marker calls a result complete only when nothing but known noise was removed; a
  folded or cut result says it is not the whole output and always names the full original.
- Whitespace is left alone: trailing spaces and blank lines are content in a diff, a failed
  assertion, or `cat` output copied into an Edit. Diffs are kept byte for byte apart from colour
  codes, and a line of dashes (a YAML separator) is no longer taken for a spinner frame.
- A change that cannot save more than its own marker line is not made (a diff used to grow by
  its marker).
- `node --test` output is recognised as a test run: passing tests and their detail blocks drop,
  failures keep theirs, and its middle is never cut.

### Fixes

- The verifier treats a project script that is missing or committed without its exec bit
  (`./run_tests.sh`) as a real failure; only a runner missing from the machine is unverifiable.
- `/xend:stats` finds transcripts under `CLAUDE_CONFIG_DIR` when it is set.

### Docs

- The README is rewritten around what a long day of Claude Code costs and how to make it cost
  less: headline numbers, first commands, habits that save turns and cache, and what was tested
  and left out. Every run moved to `docs/RESULTS.md` and the full rules to `docs/GUARANTEES.md`,
  unchanged.

### Bench

- `--arms-file` entries set their `env` on baseline arms too and can pass extra `claude`
  arguments (`args`); an ambient cache-lifetime setting is removed from every child; each run
  records which lifetime its cache writes were billed at.
- `--help` prints usage, and an unknown argument stops the run before any paid job starts.

## 0.3.0 — 2026-09-28

### Cheaper per session

- The per-session footprint fell from about 1,400 to about 413 cache-write tokens: a 709-byte
  session block, lean (ponytail) rules opt-in, the scout/reader/reviewer agents moved to
  `extras/`, the `route` skill removed.
- Auto-test: after an `Edit`, the project's quick tests run and the result reaches the model with
  the edit, which saves the separate test turn (bugfix tasks: four turns to three).
- Measured with the paired bench (Sonnet 5, `bench/results/r8-*` to `r11-*`): short tasks
  **-9.1%** cost against 0.2.0 (95% CI -12.7% to -4.7%); against no plugin -1.2% (95% CI -4.4%
  to +3.1%, not a significant difference). Long project tasks: about -16% against no plugin, on
  3 tasks x 2 trials, too few to call. The pass-rate gain against no plugin reported with these
  runs comes from two tasks whose graders reject correct answers; until they are fixed, read it
  as no quality loss, not a gain.

### Safety

- The auto-test and the SubagentStop verifier run a command only when Claude Code itself would
  run it without asking: an allow rule matches it, the session is in `bypassPermissions` mode, or
  the user opted in (`"trustTestCommands": true` in `~/.config/xend/config.json`, or
  `XEND_TRUST_TESTS=1`). A deny or ask rule always wins. Otherwise the user gets one line per
  session naming the allow rule to add (the exact command, or the runner's own words such as
  `Bash(npm test:*)`; never a bare interpreter); the model gets nothing. Allow rules count only
  from managed settings, the user's settings and the project root (a nested repository's
  `.claude/` can add deny rules only), match literally as Claude Code does, and respect
  `allowManagedPermissionRulesOnly`. Trust and the auto-test settings are resolved when the hook
  runs, never from the model-writable session cache.
- Commands run without a shell (globs expanded as bash would), and must pass an allowlist of
  runners and flags with project-relative paths: a verify line like `pytest --basetemp=$HOME` or
  `npm test\ntouch x` is refused, `ruff` may only check, `tsc` needs `--noEmit`, npm/pnpm/yarn may
  run only the `test` script (so `npm run test:unit` is recorded as unverifiable, not re-run), and
  make only its `test` or `check` target. A command that
  xend cannot start on the machine (missing or not executable) is recorded as unverifiable, not
  as a failure; a check that ran and exited 126 or 127 is an ordinary failure.
- A repository's `.xend.json` can no longer turn the auto-test on (by any value, or by choosing
  a profile), choose its command, trust it, or stretch its timeouts. Timeouts are capped below the
  hook timeouts.
- SubagentStop returns at once for subagents that are not xend's and do not belong to the
  session's plan (it used to wait about 0.6 s for each) and never promotes an unrelated
  subagent's `Task:` line.
- `/xend:setup --with-recommended` no longer installs the third-party ponytail plugin (that takes
  `--install-ponytail`) and no longer sets `promptCacheTtl` to `1h`.
- State directories are created `0700` and files `0600`; the temp-dir fallback is per user
  (`<tmpdir>/xend-<uid>`).
- Skills pre-approve only their own script (`Bash(node *scripts/xend-cli.js*)` and so on)
  instead of `Bash(node *)`.
- The aggressive profile's read limiter no longer pre-approves reads outside the project.

### Fixes

- `/xend:terse`, `/xend:ponytail` and `/xend:setup` receive their arguments (they used to ignore
  them and store `full`, show `status`, or run `balanced --dry-run` every time). With no argument
  they show the current value (setup: a dry run of `balanced`).
- Settings made from skills (`/xend:terse`, `/xend:ponytail`, `/xend:plan on|off`,
  `/xend:checkpoint` notes) reach the hooks in a plugin install: the CLI now finds the state
  directory the hooks use, and so do the architect's own `plan set` / `plan next` commands.
  `/xend:plan on` actually turns architect mode on; `/xend:plan` accepts only status, next, on and
  off.
- `/xend:setup` stops without writing when a settings file does not parse, instead of replacing
  it; it backs up every file it changes, accepts a UTF-8 byte-order mark, and `--undo` keeps the
  file it replaces.
- Shaping and the auto-test work on the main thread of `claude --agent` sessions.
- Parallel limited reads each keep their "file has N lines" note; a final newline no longer
  counts as an extra line.
- A missing test runner (exit 127) switches the auto-test off quietly.

### Upgrade notes

- If you relied on the auto-test, approve your test command once with "don't ask again" (or add
  e.g. `Bash(npm test:*)` to `permissions.allow`); until then it does not run.
- Keys ignored from a repository's `.xend.json` are listed as `ignoredProjectKeys` in
  `node scripts/xend-cli.js config`.

## 0.2.0 — 2026-09-15

The last version before this changelog; see the git history up to blyatiful1/xend#4.
