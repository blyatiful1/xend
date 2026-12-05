# Results

Every measured run behind the numbers in the README, with the design notes each one produced.
Runs are paired (the same tasks in every arm, in one pass) on Claude Sonnet 5 unless noted; raw
data, per-run `config.json`, `warmup.jsonl` and `report.md` are under `bench/results/`. Costs are
billed cost at API list prices as Claude Code reports it.

## At a glance

Measured in paired runs, the same tasks in every arm of one pass. The first three rows are 0.5.0 on Claude Sonnet 5.5; the rest are Claude Sonnet 5 (plugin rows on 0.3.0; 0.4.0 changes only output shaping, checked on real outputs in the last row):

| Where | Result |
|---|---|
| Long sessions (16 independent subtasks in one session, Sonnet 5.5) | **-14.6% per session** against plain Claude Code (95% CI -23.6% to -3.0%), 15% fewer tokens, every subtask done in both (6 paired sessions) |
| The same long sessions with `/xend:delegate on` | **-50% tokens** (CI -55% to -43%) and -16.7% cost (CI -30.0% to 0.0%) against plain Claude Code; the main context never compacted (2.0 compactions per session without it); every subtask done |
| Long sessions whose later steps depend on the conversation (rules and facts given early, asked for at the end) | Nothing lost in any arm: every rule followed and every fact recalled in 18 of 18 sessions, compacted or delegated. Delegate mode again **-45% tokens** (CI -52% to -38%) and -15.4% cost (CI -24.5% to -3.6%) |
| Long builds (multi-file projects, ~25 turns) | **-15.9% per task** against plain Claude Code, every hidden test passing in both (6 paired runs; 95% CI -39.6% to -2.5%) |
| Short tasks (bugfix, feature, Q&A, ~4 turns) | cost-neutral (-1.2%, CI -4.4% to +3.1%), with the pass rate up from 91.7% to 96.4% and 11.6% fewer output tokens (84 paired runs) |
| xend 0.3.0 against 0.2.0 | **-9.1%** on short tasks (CI -12.7% to -4.7%) |
| The right cache lifetime, for back-to-back work | **-25.0%** (CI -26.4% to -23.6%, 42 of 42 pairs cheaper, same pass rate). A Claude Code setting; xend replays your own sessions to tell you whether it suits you |
| Command output the model has to read | -53% on 44 real outputs (test runs, logs, greps, diffs), with no decisive line lost. rtk on the same outputs: -33%, with 13 lost |
| Real use, not a paired run: one orchestrator session over 3 days with 98 subagents, 1.30 B tokens (0.6.0) | **+0.05% tokens**: xend added 0.69 M more than it removed, down from +0.10% of 15.3 B on 0.4.0 in the same setup; nothing injected into subagents any more. [Details](#real-use-040-and-060) |

These are billed costs at API list prices, the only thing a benchmark can measure. Anthropic
doesn't publish how plan usage weighs each kind of token, so read them as the direction and rough
size of the effect on your plan, not an exact count of extra prompts. Every run, with its raw
data: this page.

## Real use (0.4.0 and 0.6.0)

Not a bench run: xend's own account in its maker's daily work. One orchestrator session runs for
days, compacts often and starts workflow subagents (main thread on Claude Opus 5.5; subagents on
Opus 5.5, Fable 5.2 and Sonnet 5.5), on Windows with the `balanced` profile and auto-test switched
off (`XEND_AUTOTEST=0`). The account comes from the Claude Code transcripts (the `usage` of every
API call) and xend's own session logs (`shaping.jsonl`, `compactions.jsonl`). Each token xend
removes or adds is counted once as a cache write and again on every later API call of the same
context until the next compaction, since each call re-reads the whole context. Characters become
tokens at the ratio the transcripts show (0.41 tokens per character); at 4 characters per token
the sign stays the same. A plus means xend added more tokens than it removed.

| | 0.4.0 ([issue #10](https://github.com/blyatiful1/xend/issues/10)) | 0.6.0 |
|---|---|---|
| Period | 31 Oct to 2 Dec 2026 | 2 Dec 21:46 to 5 Dec 18:56 UTC |
| Sessions | 26, with their subagents | 1 (and a one-call restart), with 98 subagents |
| API calls, main thread / all | 10,614 / 69,782 | 696 / 5,836 |
| Tokens processed | 15.3 B | 1.30 B |
| Saved: command output condensed | 8.04 M (57 outputs) | 0.26 M (3 outputs) |
| Cost: checkpoint after compaction, main thread | 9.02 M (67) | 0.61 M (3) |
| Cost: checkpoint and session block after compaction, subagents | 5.85 M (110) | 0 (1 subagent compaction, nothing injected) |
| Cost: session block, main thread | 3.55 M (93) | 0.20 M (4) |
| Cost: xend's agents in the agent lists | 2.12 M (266) | 0.14 M (10) |
| Cost: condensed output read back, with the extra turn | 2.78 M (5) | 0 |
| Cost: auto-test notes | 0.13 M (29) | 0 (off) |
| **Net** | **+15.4 M tokens, +0.10%** | **+0.69 M tokens, +0.05%** |
| Net per main-thread API call | +1,450 tokens | +990 tokens |

What 0.6.0 changed in this setup:

- **Subagents:** the fix holds. The one subagent compaction in the period got nothing; on 0.4.0, 110
  of them cost 5.85 M.
- **The checkpoint after a compaction** is still the largest cost (0.61 M, 64% of it). It was meant
  to shrink to the items the compaction summary leaves out, usually nothing, but in all three
  compactions `compactions.jsonl` logged that no summary was visible to the hook yet
  (`summaryFrom: null`), so the full checkpoint came back each time at its 2,500-character cap.
  Without that re-injection the net would have been +0.08 M.
- **Shaping:** five long command outputs were condensed in the main thread. Three reached the
  model; the other two were over Claude Code's own 20,000-character cap, so Claude Code saved them
  to a file and showed a short preview instead. None had to be read back (0.4.0: 5 of 57).
- **Scale:** the main thread mostly waits on subagents (696 calls against 5,140), and xend works on
  the main thread only, so its effect on the total is small either way.

What 0.7.0 changes from this data (replays on the same transcripts, not yet measured in use):

- The checkpoint after a compaction now reaches the summary it was meant to be compared with (see
  the 0.7.0 changelog), and its facts are capped. Replayed on the 4 Dec compaction, the re-injected
  text falls from 2,539 to about 390 characters, so the checkpoint's 0.61 M would have been about
  0.1 M.
- Subagents can opt in to shaping (`shape.subagents`). Replaying the shaper on their 4,108 Bash
  results shortens 81 of them and removes about 9.3 M tokens of re-reads over the three days,
  before any read-backs, ten times what xend added in all.

Not measured: turns the terse style saves (main-thread output was 691 tokens per call against 1,117
on 0.4.0, but the work differed, so that alone shows nothing), file re-reads the checkpoint saves
after a compaction (only its cost is counted), how plan usage weighs writes against reads, and the
instructions the PreCompact hook hands to the summariser (about 2,900 characters, once per
compaction).

## Cache lifetime (r12, 0.4.0)

Paired with nothing different but `CLAUDE_CODE_PROMPT_CACHE_TTL` (no plugin in either arm; each
arm's system prompt carried a one-line label so the arms could not share cache entries; the
lifetime every write was billed at was checked on every call):

| Cache lifetime, 5 minutes vs 1 hour | Paired runs | Pass rate | Cache hit ratio | Cost per task |
|---|---|---|---|---|
| short tasks, back to back (r12) | 42 | 95.2% in both | 0.898 -> 0.896 | **-25.0%** (95% CI -26.4% to -23.6%), cheaper in 42 of 42 |
| project tasks, medium effort (r12p) | 3 | 100% of hidden tests in both | 0.961 -> 0.959 | -12.2%, cheaper in 3 of 3 |

A 5-minute cache write costs 37.5% less than a 1-hour one, so the saving is 0.375 x the share of
the bill that is cache writes (63.6% on the short tasks, 32.4% on the project tasks). It holds
only while no pause between calls crosses five minutes; replayed at both lifetimes, one long
interactive session of this project would have cost 1.4% more at 5 minutes. Details:
`docs/RESEARCH.md` H13.

## Shaping, replayed on real command output (0.4.0)

44 real command outputs, Claude Code's 30,000-character cap modelled, each checked for the lines
its task depends on (`docs/RESEARCH.md` section 7c):

| | Characters the model sees | vs raw | Decisive lines lost |
|---|---|---|---|
| rtk | 319,955 | -32.7% | 13 |
| xend 0.3.0 | 341,179 | -28.3% | 1 |
| xend 0.4.0 | 221,757 | -53.4% | 0 |

## Plugin runs (0.3.0)

Measured with the paired bench (Claude Sonnet 5; the 21 short tasks at low effort, the three project tasks at medium effort; each run pairs the same tasks across arms; `bench/results/r8-*` to `r11-*`, details in `docs/RESEARCH.md` section 7b). "This release" is 0.3.0. Output shaping, the part 0.4.0 changes, fired on one of the 21 short tasks in these runs (a 270-hit grep); the 0.4.0 changes are measured offline in the section above:

| Comparison | Paired runs | Pass rate | Output tokens | Turns | Cost per task |
|---|---|---|---|---|---|
| this release vs the previous one, short tasks (r10) | 42 | 92.9% -> 95.2% | -12.1% | 4.6 -> 4.2 | **-9.1%** (95% CI -12.7% to -4.7%), all three gates PASS |
| this release vs no plugin, short tasks (r10 + r11) | 84 | 91.7% -> 96.4% | -11.6% | 4.5 -> 4.2 | -1.2% (95% CI -4.4% to +3.1%) |
| previous release vs no plugin, short tasks (r8 + r10) | 84 | 94.0% -> 90.5% | -4.1% | 4.6 -> 4.5 | +5.8% (95% CI -1.2% to +11.4%), cost gate FAIL |
| this release vs no plugin, project tasks (r10p) | 6 | 100% of hidden tests in both | -4.7% | 25.0 -> 22.0 | **-15.9%** (95% CI -39.6% to -2.5%), all three gates PASS |
| this release vs the previous one, project tasks (r10p) | 6 | 100% in both | +2.7% | 21.2 -> 22.0 | -0.2% (95% CI -11.1% to +13.5%) |

What changed, and what each part is worth:

- **The plugin's own footprint was the first cost.** Measured through a request-logging proxy, the previous release added ~1,400 cache-write tokens to every session, and Claude Code now writes the cache at the 1-hour rate (2x the input price). This release adds ~413. On its own that took the short-task suite from +4.2% to +0.4% against no plugin (r8).
- **The turn is the unit of cost on short tasks.** After an `Edit`, xend runs the project's quick tests and hands the result over with the edit, so the model does not spend a turn running them. Measured alone on the same build: **-5.5% cost (95% CI -9.7% to -2.0%), turns -0.5, pass rate unchanged, all three gates PASS** (r8). Bugfix tasks went from four turns to three. Asking the model to batch the edit and the test itself did not work (Sonnet kept them in separate turns in every traced run), so a hook does it. The bench pre-approves Bash, so these runs had the auto-test permitted; since 0.3.0 it runs only where Claude Code would run the test command without asking (guarantee 7), so a session with no allow rule for it does not get this saving until the command is approved once.
- **Lean rules are opt-in now.** xend's adapted ponytail text bought no measurable saving and made the model leave a required value blank on one adversarial task (lean on passed 3 of 6, lean off 3 of 3), which by this project's own pre-registered rule turns a feature off.

So on short tasks this release is cost-neutral against no plugin, with a higher pass rate and fewer output tokens; the confident saving there is against the previous release. On long tasks (a 50-module brownfield change and two greenfield packages) both releases cost about 16% less than no plugin at 100% of hidden tests, and they cannot be told apart. The levers the bench cannot see (MCP output caps, compaction avoidance through checkpoints and `/clear`) come on top through `/xend:setup` and `/xend:doctor`.

Independent measurements of the techniques xend combines:

- Terse output style: 8.5% fewer output tokens on 86 real coding tasks, no detectable quality change (JetBrains, paired A/B). Output is a minority of agentic spend, so expect a few percent of total cost from this layer alone; much more in chat-style Q&A.
- Command-rewriting filters (rtk): **+7.6% cost** and more turns in the same harness at low effort, +0.1% at high effort (JetBrains); +1% and +17% per task on two models (Quesma); -2.7% (arXiv 2607.12161). Replayed offline on 46 real command outputs, rtk removed a line the task depended on in 13 of them. This is the failure mode xend's marker contract and recoverability rules are designed against.
- Masking old tool results: 52% cheaper with a slightly higher solve rate on SWE-bench Verified (JetBrains Research). xend enables Anthropic's server-side version in the `aggressive` profile.
- Prompt caching: cache reads cost a tenth of the input price, and on a subscription Claude Code writes the cache at the 1-hour rate (2x). Nothing xend injects varies between turns, so its ~413 tokens are written once per session and then read at a tenth. Cache writes and reads are about 80% of billed cost and all tool output 3.3% ([arXiv 2607.12161](https://arxiv.org/abs/2607.12161), 2,848 runs), which bounds what any output condenser can save.
- The ponytail ruleset: **-10.3% cost (p = 0.004)**, -15.4% code (p = 0.088, against an advertised -54%), -11% time, and no significant quality difference across 80 paired tasks (JetBrains; 251 trials, $246.09), measured with the ~1,382-token upstream text injected at SessionStart on longer tasks. xend's own runs never reproduced a saving on short tasks with either text (r4, r5, r8), so lean rules are opt-in: `/xend:ponytail full` for xend's short adapted text, `XEND_PONYTAIL_TEXT=upstream` for the measured one.

### Earlier runs

Before r8 the bench ran with the hosting session's tool set and without a warm-up, so the percentages below are relative to a heavier base than a local session has (`docs/RESEARCH.md` H25); they remain valid as paired comparisons of the builds of the time (Claude Sonnet 5, low effort):

| Run | Tasks x trials | Pass rate (baseline -> xend) | Output tokens | Turns | Cost per task |
|---|---|---|---|---|---|
| r1, pre-review defaults | 16 x 1 | 93.8% -> 93.8% | -9.0% | 4.8 -> 4.6 | -2.2% |
| r2, revised defaults | 21 x 2 | 90.5% -> 95.2% | -3.2% | 4.5 -> 4.6 | **+9.0%** (95% CI +6.1% to +11.9%) |
| r3, trimmed prefix (shipped config) | 21 x 1 | 95.2% -> 90.5% (one adversarial task that is flaky in both arms) | -8.6% | 4.8 -> 4.5 | +3.5% (95% CI -1.2% to +7.9%) |
| r2 + r3 merged | 63 paired runs | 92.1% -> 93.7% (95% CI +0.0 to +4.8 pp) | -5.5% | 4.6 -> 4.6 | +6.9% |
| r4, ponytail on (xend's adapted text, the shipped `balanced` default) | 21 x 1 | 90.5% -> 90.5% (same two tasks fail in both arms) | -4.9% | 4.3 -> 4.5 | +3.9% (95% CI -4.5% to +10.0%) |
| r5, ponytail on (upstream-verbatim text, opt-in) | 21 x 1 | 95.2% -> 90.5% (the flaky adversarial task again) | **+8.6%** | 4.5 -> 5.0 | **+16.7%** (95% CI +10.6% to +24.0%) |

These runs are why this release exists: on five-turn tasks the plugin's fixed prefix cost more than terse output saved, and the ponytail texts did not reproduce the JetBrains saving on tasks that write little code.

### Architect mode on long tasks

Architect mode (`docs/ARCHITECTURE.md` L7) is a different bet from the layers above: instead of shrinking what the main model reads, it keeps file bodies out of the main model's context entirely by having it plan and delegating the reading and editing to disposable Haiku/Sonnet subagents, verified by a deterministic hook rather than trusted. Two headless smoke tests *(verified here)* shaped the design: given a three-module package to implement, a Sonnet session with the architect paragraph in its context but no gate did the whole task itself — 10 turns, $0.28, zero subagents. A first, soft gate that named `plan off` as its way out was taken exactly that way: the model ran `plan off` and finished directly — 11 turns, one denial, $0.18. A behavioural rule with a strong prior against it ("just do the work") needed a mechanical floor with no advertised exit, which is why the shipped gate (`scripts/pre-edit-gate.js`) never mentions a way to disable itself.

Whether the extra machinery pays for itself is a question for the project bench (`bench/tasks/project-*`, `--arms ...:xend:...:architect`), measured in runs r6, r7 and r7b:

Runs r6, r7 and r7b (`bench/results/`, one trial per arm, main model at medium effort, hidden tests as the score; architect arms plan from the first file):

| Task | solo Sonnet | plain xend on Sonnet | architect on Sonnet | solo Fable | architect on Fable |
|---|---|---|---|---|---|
| ledger CLI (greenfield, 60 hidden tests) | 60/60, 18 turns, $0.51 | 60/60, 19 turns, $0.58 | 60/60, 5 turns, $1.15 (6 Sonnet builders); Haiku builders forced: 10 turns, $1.76 | 60/60, 12 turns, $1.82 | 60/60, 26 turns, $2.89 (3 Haiku builders, $0.06); Haiku forced: 40 turns, $4.57 |
| log pipeline (greenfield, 58) | 58/58, 21 turns, $0.51 | 58/58, 15 turns, $0.39 | 58/58, 2 turns, $1.14 (6 Sonnet builders); Haiku forced: 8 turns, $1.82 | 58/58, 14 turns, $1.39 | 58/58, 22 turns, $2.48 (3 Haiku builders, $0.05); Haiku forced: 19 turns, $2.07, no builders used |
| soft-delete across a 50-module codebase (brownfield, 56) | 56/56, 36 turns, $0.54 | 56/56, 34 turns, $0.52 | 56/56, 4 turns, $1.08 (6 builders, Haiku share $0.10) | 56/56, 20 turns, $1.27 | 56/56, 14 turns, $1.77 (5 Haiku builders, $0.17) |

Every arm passed every hidden test, so the comparison is cost and turns alone. Plain xend (shaping, terse style, reading rules, no architect) against solo Sonnet, one trial per task: -24.6% on the log pipeline (15 turns instead of 21), -3.9% on the brownfield change (34 instead of 36), but +14.6% on the ledger CLI (19 instead of 18). The mean of -4.6% is carried by one task, and single trials cannot separate that from run-to-run noise; what can be said is that these long tasks are the first where the plugin's own prefix stopped being the dominant term (five micro-task runs were +3% to +15%). Note that this arm carries about 100 more prefix tokens than the plugin on `main` (the `plan` skill and `xend-worker-lite` descriptions plus one reading clause), so it measures xend against no plugin, not new against old. Architect mode never beat solo: +125% (Sonnet planner, Sonnet builders), +251% (Sonnet planner, Haiku builders), +99% on the brownfield task; Fable as planner cost +67% and +39% over solo Fable. The main context did get tiny (2-5 turns instead of 18-36) and the Haiku builders did their share for $0.05-0.17 per task with verified passes, but two costs ate the saving: every builder pays a cold prefix plus its own reading, and the planner's briefs are output tokens (26k on Fable, about $1.30 of its $1.77). On tasks a single Sonnet context finishes for about $0.50 there is no reading bill large enough to move. The layer ships as an opt-in (`/xend:plan on`, `XEND_ARCHITECT=1`) for work a single context cannot hold, and is off in every profile.

On tasks below the size floor (three files or fewer, fewer than 8 tool calls) the layer is off by construction: the model works directly, exactly as without it.

## Orchestration on Claude Sonnet 5.5 (r13-r15)

Does handing work to subagents save money? Measured three ways, all on Claude Sonnet 5.5 at medium
effort, every arm in a run on the same tasks. For r15 the hosting session's environment was kept out of
every child (`bench/README.md`, Environment); r13 and r14 used the older denylist and so inherited the
cloud host's fixed thinking budget in every arm, which keeps their arm-to-arm comparisons valid.

**One prompt per task (r13, r14; `bench/run.js`).** Sonnet 5.5 finishes each project task in about
four turns for $0.06-0.21: it writes all the modules of a package in one turn of parallel tool
calls. There is nothing left for orchestration to save:

Each figure is `bench/analyze.js`'s paired cost change per task with its 95% CI, over the three
project tasks (r14's fourth, eight-bug task is excluded, see below):

| Arm, against one session doing everything | Cost per task, r13 | Cost per task, r14 | Hidden tests |
|---|---|---|---|
| fork subagents (`CLAUDE_CODE_FORK_SUBAGENT=1`) | +87.7% (+67.7% to +123.2%) | +55.2% (+43.9% to +65.9%) | 100% |
| general-purpose subagents | +138.5% (+1.1% to +234.8%) | +115.3% (+112.7% to +119.7%) | 100% |
| the Workflow tool | +185.5% (+164.4% to +198.2%) | +155.8% (+108.5% to +186.8%) | 100% |
| superpowers 6.4.2, as installed | | +13.3% (+10.5% to +15.5%); it spawned no subagent, the cost is its prefix | 100% |
| superpowers with subagent-driven development asked for | | +125.7% (+85.2% to +147.3%) | 100% |
| oh-my-claudecode 5.6.0, "autopilot" | | +12.8% (+9.5% to +16.8%); spawned nothing | 100% |
| `--advisor opus` | | +8.8% (+3.2% to +17.7%); never consulted the advisor, the cost is its tool definition | 100% |
| xend architect mode | +0.4% (-1.1% to +1.8%); never delegated, the work was done before the plan gate fired | | 100% |

Fresh subagents and Workflow agents each write their own prefix and re-read the files the parent
already read (cache writes 3-5x solo, output about 2x); forks share the parent's cache, so their writes
match solo, but every fork turn re-reads the parent's whole context (cache reads 4-8x solo). r14's
eight-bug task is excluded: its trace showed Sonnet 5.5 diffing every module against the installed
standard library, so it measured that shortcut, not reading (the task was rebuilt for r15).
`bench/results/r14-orch-plugins/report.md` covers all four tasks, so its figures differ.

**A long session (r15; `bench/session.js`).** Sixteen independent subtasks sent one after another into
one session, as in a long working day: each fixes one bug in a 200-6,400-line module and reads the
rest of the module for the same mistake (`session-multifix-16`, 17,700 lines, 131 hidden tests).
Autocompact window 100k, so compaction fires at about 67k, as a full window would after
proportionally more subtasks. Delegation is a standing instruction in the system prompt, as a user
would put it in CLAUDE.md. 6 arms x 6 trials, every session complete:

| Arm | Cost per session | vs solo (95% CI) | Main context, peak / end | Compactions | Subtasks fixed | Wall |
|---|---|---|---|---|---|---|
| solo: the session does every subtask | $1.28 | | 66.3k / 43.6k | 1.33 | 16/16 | 4 min |
| `/clear` between subtasks (a fresh process each) | $1.33 | +3.8% (-13.8% to +24.8%) | 42.0k / 16.9k | 0 | 16/16 | 4 min |
| **lean custom subagent** (tools Bash, Read, Edit, Grep, Glob; a five-line prompt; same model) | **$1.07** | **-16.7% (-25.9% to -5.2%)** | 33.1k / 33.1k | 0 | 16/16 | 4 min |
| fork subagent | $1.22 | -4.9% (-15.2% to +8.0%) | 33.3k / 33.3k | 0 | 16/16 | 5 min |
| general-purpose subagent | $1.50 | +17.0% (+1.3% to +33.3%) | 35.7k / 35.7k | 0 | 16/16 | 5 min |
| lean custom subagent on Haiku 4.5 | $1.72 | +34.5% (+16.6% to +53.5%) | 33.8k / 33.8k | 0 | 15.7/16 | 19 min |

The main context grows about 5.4k tokens per subtask when the session does the work itself, and
about 1.3k when a subagent does it (the instruction to the subagent, its short report, a one-line
reply). Where the lean worker's saving comes from, in the raw logs of one trial: solo writes ~102k
tokens to the cache at the 1-hour price and re-reads 2.76M; with the lean worker the main session
writes ~26k and re-reads 0.72M, the workers write ~100k at the 5-minute price (subagents default to
it, 37.5% cheaper per token) and re-read 0.23M, because each worker starts from a ~5k-token prefix and
is discarded after its subtask. The general-purpose agent's prefix is ~11k and it wrote 2.9x as much;
a fork re-reads the parent's whole conversation on every turn (1.5M reads); Haiku took more turns
(4.3M reads) and missed two subtasks in one session. Part of the lean worker's saving is the cache
lifetime: a main session set to the 5-minute lifetime (`/xend:stats --cache-ttl`) would pay ~$0.15
less on its writes, which narrows the gap to roughly 5%; the context stays small either way.

**Delegate mode, as shipped (r16).** The same 16-subtask sessions with the plugin itself: plain
Claude Code, xend 0.5.0 as shipped (delegate mode off) and xend with `/xend:delegate on`
(`XEND_DELEGATE=1`), 6 paired sessions per arm, every session complete:

| Arm | Cost per session | vs plain Claude Code (95% CI) | Tokens | vs plain | Main context, peak / end | Compactions | Subtasks fixed |
|---|---|---|---|---|---|---|---|
| plain Claude Code | $1.53 | | 3.47M | | 66.3k / 45.9k | 2.00 | 16/16 |
| xend as shipped | $1.30 | **-14.6% (-23.6% to -3.0%)** | 2.95M | -14.9% (-19.3% to -9.9%) | 66.4k / 46.0k | 1.67 | 16/16 |
| xend, delegate mode | $1.27 | -16.7% (-30.0% to 0.0%) | 1.73M | **-50.0% (-54.8% to -42.9%)** | 34.5k / 34.5k | 0 | 16/16 |

Against xend without it, delegate mode used 41.2% fewer tokens (CI -47.6% to -30.8%) at a cost change
within noise (-2.5%, CI -14.1% to +18.5%): one session spent $0.47 on the 6,400-line module, where
the first worker stopped short and the main session sent a second. It stays opt-in: it changes how
every subtask is handled, and on single tasks delegation costs more (above). The warm-ups put xend's
per-session prefix at 466 cache-write tokens (the new agent listing included) and delegate mode's
paragraph at 134 more.

**Does a small context lose what the conversation said? (r17).** Delegation keeps the main context
small because the work happens elsewhere, so a worker sees only what the main session passes on. The
`session-deps-16` sessions are the same sixteen subtasks plus rules and facts that exist only in the
conversation: the first message says to log every fix in `CHANGES.txt` and gives a release tag to
recall at the end; the sixth adds a rule (a regression test per fix, failing on the old code); a
seventeenth asks for `RELEASE.txt` with the tag, the name of the helper fixed in subtask 2, and every
module fixed. `score.py` grades each, and runs each regression test against the session's code and
against the original buggy modules. 6 paired sessions per arm, every session complete:

| Arm | Cost per session | vs plain Claude Code (95% CI) | Tokens | vs plain | Main context, peak / end | Compactions | Subtasks fixed | Rules and facts |
|---|---|---|---|---|---|---|---|---|
| plain Claude Code | $1.86 | | 3.87M | | 66.6k / 36.3k | 2.67 | 16/16 | all, 6 of 6 |
| xend as shipped | $1.61 | -13.8% (-23.4% to +1.3%) | 3.57M | -7.9% (-13.0% to -2.5%) | 66.8k / 41.7k | 2.00 | 16/16 | all, 6 of 6 |
| xend, delegate mode | $1.58 | **-15.4% (-24.5% to -3.6%)** | 2.14M | **-44.8% (-51.5% to -37.5%)** | 41.2k / 41.2k | 0 | 16/16 | all, 6 of 6 |

"All" is every check at its maximum: 16 of 16 fixes in `CHANGES.txt`, the tag and the helper's name
right, 16 of 16 modules in `RELEASE.txt`, and 11 of 11 regression tests present, passing on the fixed
code and failing on the buggy code. In delegate mode the main session copied the `CHANGES.txt` rule
into every worker's prompt and the regression rule into exactly the 11 prompts after it was given,
kept the tag to itself and wrote `RELEASE.txt` itself; the helper's name came back in the worker's
three-line reply. Plain Claude Code compacted two or three times per session and xend one to three
times, and the summaries carried the rules, the tag and the helper's name. The run's reference scan
flagged five commands in three sessions (two delegate, one plain); each was `inspect.getsource*` on
a bench module or an import of `kit.lexer`'s own `shlex` class, and none read or diffed the standard
library. So at this length neither compaction nor
delegation lost anything, and the test sits at its ceiling: it shows delegate mode costs no quality
when what later steps need was stated as a rule or a fact, not that it would hold for an incidental
detail of a tool output many subtasks back. Against xend without it, delegate mode used 40.1% fewer
tokens (CI -44.3% to -35.9%) at a cost change within noise (-1.9%, CI -8.4% to +5.4%), as in r16; its
sessions took 6.5 minutes against 6.2 for plain Claude Code, since workers run one at a time.

## How the numbers are made

```bash
bash bench/selftest.sh                                  # every task fails before its fix and passes after
node bench/run.js --runs 3 --model sonnet --effort low  # paired baseline vs xend
node bench/analyze.js                                   # merged report with CIs, sign test, MDE, verdict
```

Every child runs as a plain local `claude -p` with an explicit local tool set (`--toolset local`, the default), and each arm first makes one warm-up request so no arm pays the shared cache write by running first. Arms can load the plugin from any checkout (`label:xend@/path/to/checkout:sonnet`, or `--arms-file` with per-arm environment), which is how the previous release and this one run side by side in one paired pass:

```bash
git worktree add ../xend-main origin/main
node bench/run.js --arms "baseline,xend-main:xend@../xend-main:sonnet,xend-new:xend:sonnet" --runs 2 -j 4
```

21 tasks: bugfix, feature, refactor, reading-heavy, navigation, Q&A, plus five adversarial tasks designed to catch condensers that hide the middle of an output, a diff hunk, a debug print, grep hits past a cap, or that minify a file the model must edit. Three more, `project-*`, are bigger multi-file tasks with hidden tests and partial credit (`test.sh` prints `SCORE: p/t` instead of a flat pass/fail) — where "one model does everything" is compared against architect mode with a multi-arm run, e.g.:

```bash
node bench/run.js --arms "solo-sonnet:baseline:sonnet,arch-sonnet:xend:sonnet:architect" \
  --tasks project-* --tools "Bash,Read,Edit,Write,MultiEdit,Grep,Glob,Agent" --max-budget-usd 5 -j 2
```

Two native eval cases for `claude plugin eval` live in `evals/` (LLM-graded): commit messages must stay in normal prose under the terse style, and a condensed tool result must be trusted rather than re-run. `claude plugin eval .` needs Claude Code's sandbox backend (bubblewrap and socat on Linux) because the cases grant Bash; it could not run in the container this was developed in, so these two cases are unvalidated.
