# What xend does

Each layer, its mechanism and where it lives in Claude Code. How each one maps to a Claude Code extension point: [`ARCHITECTURE.md`](ARCHITECTURE.md).

| Layer | Mechanism | Where it lives |
|---|---|---|
| Measure | session stats from Claude Code's transcript (tokens, cache hit ratio, cost by model, largest tool results, re-reads); static audit of memory files, settings, MCP servers and per-turn hooks with ranked fixes | `/xend:stats`, `/xend:doctor` |
| Stay small | the whole per-session footprint is ~470 cache-write tokens (a 709-byte session block and three one-line agent descriptions; measured in bench r16), down from ~1,400; utilities are user-only skills, which Claude Code does not list to the model | session block, `extras/` |
| Say less | caveman-compatible terse style (`lite`, `full`, `ultra`); code, commands, paths, errors and numbers stay exact, and anything written to files, commits or PRs stays in normal prose | session block, `/xend:terse` |
| Take fewer turns | after an `Edit`, run the project's quick tests and hand the result to the model with the edit, so it does not spend a turn running them; only a command Claude Code would run without asking (an allow rule such as `Bash(npm test:*)`, which approving the command once with "don't ask again" writes), bounded, and off when the suite is slow; a work rule against read-backs and searches for files the task already names | PostToolUse hook, session block |
| Read less | deterministic, recoverable shaping of tool results: escape codes, progress bars, repeated lines, passing-test rows and install chatter removed; past the size limit, grep hits that repeat in a file merged onto one line with every line number, log lines that differ only in numbers folded to the first and last with a count, and only then a head and tail cut that keeps the error lines from the middle, with the original saved and named; byte-identical command re-runs shortened; grep/glob lists capped with truthful totals; every marker explains itself and says whether anything was left out | PostToolUse hook (`updatedToolOutput`) |
| Survive compaction | a checkpoint (files edited since the last compaction, verification commands, decisions) handed to Claude Code's summariser before each compaction; afterwards only what the summary does not mention is re-injected, once, with the next tool result (at most 8 files and 4 one-line commands), so a session that compacts often does not re-read it twice; after `/clear` it comes back in full; nothing of it in subagents | PreCompact and PostCompact hooks, `/xend:checkpoint` |
| Native levers | Bash output cap, MCP output cap, a `# Compact instructions` section, and (aggressive) Anthropic's server-side clearing of old tool results; which prompt-cache lifetime is cheaper for you and what each auto-compact window costs, replayed from your own transcripts | `/xend:setup`, `/xend:doctor`, `/xend:stats --cache-ttl`, `/xend:stats --compact-window` |
| Keep long sessions small (opt-in) | delegate mode: one more paragraph in the session block tells the main session to hand each self-contained subtask to `xend-subtask`, a lean agent on the caller's model (Bash, Read, Edit, Write, Grep, Glob; a three-line report), and to answer quick questions itself | `/xend:delegate on`, `XEND_DELEGATE=1` |
| Opt-in | lean build rules adapted from ponytail (`/xend:ponytail full`); architect mode, where the main model plans and verified Haiku/Sonnet builders implement (`/xend:plan on`); Haiku scout/reader and Sonnet reviewer agents (`extras/agents/`, copy to use) | [measured below](LEFT-OUT.md) |

What xend never does: rewrite your prompts, rewrite memory files into telegraphic prose, alter a `Read` result, summarize tool output with a model, run a command that is not on its allowlist or that Claude Code would ask you about, install another plugin unless you ask for it by name, switch the main session's model, or lower effort globally. Each of those has evidence against it (see the rejected list in `RESEARCH.md`).

## Profiles

| Profile | Adds | Use when |
|---|---|---|
| `lite` | terse `lite`, noise-only output cleanup, repeat shortening, audits | you want a conservative start and your own numbers first |
| `balanced` (default) | terse `full`, structured shaping (tests, installs, long generic output), auto-test after edits, checkpoints | everyday work |
| `aggressive` | tighter caps, ranged reads of very large files, server-side context clearing (experimental) | long sessions; validate with the bench first |

Lean build rules and architect mode are opt-in in every profile (`/xend:ponytail full`, `/xend:plan on`): both were measured and neither paid for itself on the bench (see [Tested and left out](LEFT-OUT.md)). Switch profiles with `/xend:profile <name>` or a `.xend.json` in the repo. Every transform has a kill switch (`XEND_AUTOTEST=0`, `XEND_SHAPE_TESTRUNNERS=0`, `XEND_TERSE=off`, ...). Details: [`PROFILES.md`](PROFILES.md).
