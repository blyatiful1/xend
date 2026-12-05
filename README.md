<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/xend-wordmark-dark.svg">
    <img src="docs/brand/xend-wordmark-light.svg" alt="xend" width="176">
  </picture>
</h1>

**Make your Claude Code usage go further.**

A plugin for people who keep Claude Code working for hours a day. Each task takes fewer turns,
re-reads less and keeps shorter command output, without losing the line that matters. Every number
below comes from paired runs against plain Claude Code or from an account of real use, and the
misses are published next to the wins.

No proxy, no daemon, no database, no account. Node.js 18+ is the only dependency.

## Install

Inside Claude Code:

```
/plugin marketplace add blyatiful1/xend
/plugin install xend@xend
```

Or from a shell:

```bash
curl -fsSL https://raw.githubusercontent.com/blyatiful1/xend/main/install.sh | bash
```

Or try it on a single session without installing: `claude --plugin-dir /path/to/xend`.

## Results

| Where | Against plain Claude Code |
|---|---|
| Long sessions, 16 independent subtasks | **-14.6% per session** (95% CI -23.6% to -3.0%), every subtask done (6 paired sessions) |
| The same with `/xend:delegate on` | **-50% tokens** (CI -55% to -43%), -16.7% cost (CI -30.0% to 0.0%); the main context never compacted |
| Long builds, multi-file, ~25 turns | **-15.9% per task** (CI -39.6% to -2.5%), every hidden test passing (6 paired runs) |
| Short tasks, ~4 turns | cost-neutral (-1.2%, CI -4.4% to +3.1%); pass rate from 91.7% to 96.4% (84 paired runs) |
| The right cache lifetime, back-to-back work | **-25.0%** (CI -26.4% to -23.6%), cheaper in 42 of 42 pairs |
| Command output the model has to read | -53% on 44 real outputs, no decisive line lost (rtk: -33%, with 13 lost) |
| Real use: a 3-day orchestrator session with 98 subagents, 1.30 B tokens | **+0.05% tokens** (xend added 0.69 M more than it removed); 0.4.0 in the same setup: +0.10% of 15.3 B |

The first two rows are xend 0.5.0 on Claude Sonnet 5.5; the next three are Claude Sonnet 5 (plugin
rows on 0.3.0); the next is 0.4.0's output shaping on real outputs. The last row is not a paired
run but xend 0.6.0 in its maker's own daily work, counted from the transcripts: every token xend
removed or added, once when written and again on every later call that re-read it. The turns the
terse style and the checkpoint may save are not in it. Costs are billed at API list prices. Anthropic doesn't publish how plan usage weighs each kind of token, so read them as the
direction and rough size of the effect on your plan. Every run, with raw data and the misses:
[`docs/RESULTS.md`](docs/RESULTS.md).

## Why it works

Every turn sends the whole conversation again. Across 2,848 billed Claude Code runs, cache writes
and reads were about **80%** of the bill, and all command and tool output together **3.3%**
([arXiv 2607.12161](https://arxiv.org/abs/2607.12161)). So xend saves turns first, keeps what it
loads every session tiny, and shortens output only where that costs no extra turn.

## Your first session

```
/xend:doctor                              find what wastes tokens on this machine (offline, changes nothing)
/xend:stats                               what the last session spent, where, and what xend removed
/xend:stats --cache-ttl                   replay your last 30 days at both cache lifetimes: which is cheaper for you
/xend:stats --compact-window              replay them at 100k to 1M auto-compact windows: cost against compactions
/xend:setup balanced --with-recommended   apply the profile and recommended settings (backup + diff first)
```

Three habits that cost nothing: end a task with `/clear`, not `/compact`; don't switch model or
effort mid-session; approve your test command once with "don't ask again". All of them, with the
evidence: [`docs/HABITS.md`](docs/HABITS.md).

## What it does

- **Measure:** `/xend:stats` and `/xend:doctor` show what a session spent and what wastes tokens on
  this machine.
- **Say less:** a terse reply style. Code, commands, paths, errors and numbers stay exact.
- **Take fewer turns:** after an edit, your quick tests run and their result comes back with it.
- **Read less:** command output is cleaned up deterministically and recoverably, never by a model.
- **Survive compaction:** a checkpoint of edited files, test commands and decisions carries across
  compaction and `/clear`.
- **Native levers:** the cache lifetime and compaction window that suit you, replayed from your own
  sessions.
- **Keep long sessions small (opt-in):** `/xend:delegate on` hands each subtask to a lean worker,
  so the main context stops compacting.

Three profiles: `lite`, `balanced` (default) and `aggressive`. Every transform has a kill switch.
The full mechanism of each layer: [`docs/WHAT-IT-DOES.md`](docs/WHAT-IT-DOES.md).

**What xend never does:** rewrite your prompts or memory files, alter a `Read` result, summarize
tool output with a model, run a command that is off its allowlist or that Claude Code would ask you
about, install another plugin you
didn't name, switch the main session's model, or lower effort globally.

## Tested and left out

Many token savers cost more than they save once the extra turns are counted: rewriting commands to
filter their output, heavy compression, rules in CLAUDE.md, generated overview files, orchestrating a
single task, cheap Haiku workers. Each one with its measured cost:
[`docs/LEFT-OUT.md`](docs/LEFT-OUT.md).

## Guarantees

1. No model ever summarizes a tool result.
2. Errors, failures, diffs, stack traces and summaries are never dropped; diffs and test runs are
   never cut.
3. Anything condensed says so and names the full original.
4. `Read` results are never altered, and nothing is shaped inside subagents unless you opt in.
5. A test command runs only when Claude Code itself would run it without asking.
6. A subagent's claim that its work passed is re-checked, or recorded as unverified.
7. A profile becomes a default only after the bench shows a confidently lower cost, no extra turns
   and a pass rate no more than 3 points lower.

The exact rules: [`docs/GUARANTEES.md`](docs/GUARANTEES.md) and [`SECURITY.md`](SECURITY.md).

## Measure it yourself

```bash
bash bench/selftest.sh                                  # every task fails before its fix and passes after
node bench/run.js --runs 3 --model sonnet --effort low  # paired runs: plain Claude Code vs xend (paid)
node bench/analyze.js                                   # report with confidence intervals and the three gates
```

`node bench/run.js --help` lists the options and never starts a run. How the bench is built:
[`bench/README.md`](bench/README.md).

## More

- [`docs/RESULTS.md`](docs/RESULTS.md): every measured run, including the ones that failed
- [`docs/HABITS.md`](docs/HABITS.md): habits that make a session last longer
- [`docs/WHAT-IT-DOES.md`](docs/WHAT-IT-DOES.md): each layer, its mechanism and the profiles
- [`docs/LEFT-OUT.md`](docs/LEFT-OUT.md): ideas measured and not shipped
- [`docs/RESEARCH.md`](docs/RESEARCH.md): the evidence base and each idea, graded
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): how each mechanism maps to a Claude Code extension point
- [`docs/PROFILES.md`](docs/PROFILES.md): every setting and kill switch
- [`CHANGELOG.md`](CHANGELOG.md)

Also from the same maker: [xcue](https://github.com/blyatiful1/xcue), which tells a session where in
your own notes the answer is written, without pasting it into the context.

## Credits

The terse style descends from [caveman](https://github.com/JuliusBrussee/caveman) (MIT), whose maintainers also published the honest-numbers accounting that shaped this project's measurement rules. [rtk](https://github.com/rtk-ai/rtk) and JetBrains' benchmark of it defined the failure mode to avoid. [claude-mem](https://github.com/thedotmack/claude-mem) showed hook-based session lifecycle handling; [ccusage](https://github.com/ccusage/ccusage) showed transcript-based accounting. Anthropic's Claude Code documentation and cost guidance are the source for every native lever. The lean build rules are adapted from [ponytail](https://github.com/DietrichGebert/ponytail) (MIT, Dietrich Gebert), whose only measured configuration — injection at SessionStart — is the one xend reproduces; the verbatim ruleset is vendored under `vendor/ponytail/`. See `THIRD_PARTY_NOTICES.md`.

## License

MIT.
