---
name: setup
description: Apply an xend profile and recommended native settings, with backup and diff.
argument-hint: "[lite|balanced|aggressive] [--with-recommended] [--compact-instructions] [--install-ponytail] [--compact-window <size|auto>] [--dry-run] [--undo]"
disable-model-invocation: true
allowed-tools: Bash(node *scripts/setup.js*)
---

Arguments: `$ARGUMENTS` (none: a dry run of `balanced`).

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/setup.js" $ARGUMENTS 2>&1`

Show the output above verbatim. If it was a dry run, tell the user the exact command to apply it: the same arguments without `--dry-run` (with no arguments given: `/xend:setup balanced --with-recommended`). If settings were written, remind them that env changes need a restart of Claude Code and that `/xend:setup --undo` restores the backup.
