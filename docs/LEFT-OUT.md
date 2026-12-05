# Tested and left out

xend's design comes from measuring the alternatives. Among them (full evidence table:
[`RESEARCH.md`](RESEARCH.md)):

| Idea | Measured cost change | Why it's not in xend |
|---|---|---|
| Rewriting shell commands to filter their output ([rtk](https://github.com/rtk-ai/rtk)) | +7.6% at low effort, +0.1% at high (JetBrains); +1% / +17% (Quesma); -2.7% (arXiv) | removed a line the task needed in 13 of 46 real outputs; extra turns eat the saving |
| Prompt compression and context "packets" ([token-reducer](https://github.com/Madhan230205/token-reducer)) | not measured by anyone | its hook fields aren't supported by Claude Code, so it only adds ~800 tokens per session |
| Heavy output compression (Headroom) | +48.4% (arXiv 2607.12161) | the largest cost increase in that study |
| Caveman-style rules written into CLAUDE.md | +12% median ([skill-receipts](https://github.com/sjh9714/skill-receipts)) | cost more on every task tested; xend's terse style is a short session block instead |
| Generated project overview files | +20% on average, no gain in success (ETH Zürich, arXiv 2602.11988) | `/xend:doctor` audits memory files instead of adding to them |
| Lean-code rules (ponytail) | -10.3% on code-heavy tasks (JetBrains), no saving on xend's short tasks | available opt-in: `/xend:ponytail full` |
| Architect mode (a planner model with cheap builder subagents) | +39% to +251% on the project tasks | works, but costs more at this task size; opt-in: `/xend:plan on` |
| Orchestrating a single task: forks, general-purpose subagents, the Workflow tool, superpowers or oh-my-claudecode | +9% to +186% per task on Sonnet 5.5 (bench r13, r14), every hidden test passing in every arm | Sonnet 5.5 finishes these tasks in about four turns; every subagent pays a prefix and the parent pays turns to brief it. Delegation pays only in long sessions (`/xend:delegate on`) |
| Haiku workers for delegated subtasks | +34.5% per long session (bench r15), 4x slower, one subtask missed | more turns per subtask than they save in price; `xend-subtask` runs on the caller's model |
