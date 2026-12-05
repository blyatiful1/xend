# Habits that make a session last longer

These cost nothing and are backed by the measurements above or by Claude Code's own
documentation:

- **Pick the cache lifetime that fits how you work.** On a subscription Claude Code keeps its
  cache for an hour, and each write costs twice the input price. `CLAUDE_CODE_PROMPT_CACHE_TTL=5m`
  makes writes 37.5% cheaper, which cut short tasks run back to back by 25%. But after any pause
  longer than five minutes the whole context is written again. `/xend:stats --cache-ttl` tells you
  which way your own sessions lean. Use 5 minutes for `claude -p`, scripts and CI.
- **End a task with `/clear`, not `/compact`.** Compaction re-reads the whole conversation and
  starts the cache cold. Run `/xend:checkpoint` first: xend puts the checkpoint (edited files, test
  commands, decisions) back after `/clear`, so the next task starts small without starting blind.
  In a session that runs for hours and compacts on its own, xend hands the same facts to the
  compaction summary and afterwards re-injects only what the summary left out, with the next tool
  result.
- **Know what your compaction window trades.** A session that compacts loses whatever the summary
  leaves out; a larger window compacts less but every call re-reads more. `/xend:stats
  --compact-window` replays your own sessions at 100k to 1M and shows the cost and the number of
  compactions at each, and `/xend:setup --compact-window <size>` sets one.
- **Don't switch model or effort mid-session.** A model switch, and on most models an effort
  change, invalidates the cache, so the next turn pays for the whole context again.
- **Approve your test command once** with "don't ask again". xend then runs your quick tests
  right after each edit and hands the result back with it, which saves the separate test turn
  (-5.5% cost on its own; bugfixes went from four turns to three).
- **Keep what loads every session short.** Long CLAUDE.md files, unused MCP servers and chatty
  hooks are paid on every turn. `/xend:doctor` lists them, largest first.
- **Delegate in long sessions, not in single tasks.** In a session that works through many
  independent subtasks, `/xend:delegate on` hands each one to a lean worker on your own model, so
  the main context stays small and stops compacting: half the tokens of plain Claude Code in
  bench r16, with every rule and fact from earlier in the conversation kept (r17). For a single task, any orchestration costs more (+9% to +186% on Sonnet 5.5, whether
  forks, general-purpose subagents, the Workflow tool or orchestration plugins), and cheap Haiku
  workers cost more too (+35%, slower, a subtask missed).
