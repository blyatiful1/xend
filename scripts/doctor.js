#!/usr/bin/env node
'use strict';
// xend doctor — static, offline audit of what is costing this project tokens.
//
//   node scripts/doctor.js [--cwd <dir>] [--json]
//
// Always exits 0: this is a report, not a gate.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const settingsLib = require('./lib/settings');
const transcript = require('./lib/transcript');
const pricing = require('./lib/pricing');
const ponytailLib = require('./lib/ponytail');
const contextLib = require('./lib/context');
const configLib = require('./lib/config');
const compactwindow = require('./lib/compactwindow');

const CHARS_PER_TOKEN = transcript.CHARS_PER_TOKEN;
const IMPACT_RANK = { large: 0, medium: 1, small: 2 };

function estTokens(bytesOrChars) {
  return Math.round((bytesOrChars || 0) / CHARS_PER_TOKEN);
}

function finding(impact, category, title, found, why, fix, data) {
  return { impact, category, title, found, why, fix, data: data || null };
}

function truncate(s, n) {
  s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  if (s.length <= n) return s;
  return s.slice(0, Math.max(0, n - 1)) + '…';
}

function fmtInt(n) {
  return Math.round(n || 0).toLocaleString('en-US');
}

// --- CLI args ----------------------------------------------------------------

function parseArgs(argv) {
  const args = { cwd: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--cwd') args.cwd = argv[++i];
    else if (a === '--json') args.json = true;
    else if (a.startsWith('--cwd=')) args.cwd = a.slice('--cwd='.length);
  }
  return args;
}

// --- 1. Memory files -----------------------------------------------------------

function normalizeParagraph(p) {
  return p.replace(/\s+/g, ' ').trim().toLowerCase();
}

function splitParagraphs(content) {
  return content
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean);
}

const DATE_LIKE_RE = /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\/\d{1,2}\/\d{2,4}\b|\b\d{2}:\d{2}(:\d{2})?\b|\btoday\b|\byesterday\b/i;
const AUTO_GENERATED_RE = /generated|auto-updated/i;

function checkMemoryFiles(cwd) {
  const findings = [];
  const { files, gitRoot } = settingsLib.collectMemoryFiles(cwd);

  if (!files.length) {
    findings.push(
      finding(
        'small',
        'memory',
        'No memory files found',
        `checked ~/.claude/CLAUDE.md, ./CLAUDE.md, ./.claude/CLAUDE.md, ./CLAUDE.local.md, ./.claude/rules/*.md` +
          (gitRoot ? `, and parent CLAUDE.md up to git root ${gitRoot}` : ' (no git root found, so no parent-directory walk)'),
        'n/a',
        'n/a'
      )
    );
    return findings;
  }

  const perFile = files.map((f) => ({ path: f.path, lines: f.lines, bytes: f.bytes, tokens: estTokens(f.bytes) }));
  const totalTokens = perFile.reduce((s, f) => s + f.tokens, 0);

  findings.push(
    finding(
      'small',
      'memory',
      `${files.length} memory file(s), ~${fmtInt(totalTokens)} est tokens total`,
      perFile.map((f) => `${f.path} (${fmtInt(f.lines)} lines, ${fmtInt(f.bytes)} bytes, ~${fmtInt(f.tokens)} tok)`).join('; '),
      'Every memory file is injected at session start and re-injected on /clear and compaction, so it is paid for on every turn.',
      'n/a (see specific findings below for what to trim)',
      { files: perFile }
    )
  );

  // Single file > 200 lines (Anthropic guidance).
  const oversized = perFile.filter((f) => f.lines > 200);
  if (oversized.length) {
    findings.push(
      finding(
        'medium',
        'memory',
        `${oversized.length} memory file(s) over 200 lines`,
        oversized.map((f) => `${f.path}: ${fmtInt(f.lines)} lines (~${fmtInt(f.tokens)} tok)`).join('; '),
        'Long memory files are read in full on every session start; Anthropic guidance caps CLAUDE.md at ~200 lines so the model can actually hold and use the whole thing.',
        `Split each oversized file: keep the ~200 most load-bearing lines in place, move the rest to a doc the model reads on demand (e.g. via a @path import next to the section that needs it, or a docs/ file linked from a short pointer line).`,
        { files: oversized }
      )
    );
  }

  // Total memory budget > 4000 est tokens.
  if (totalTokens > 4000) {
    findings.push(
      finding(
        'large',
        'memory',
        `Total memory is ~${fmtInt(totalTokens)} est tokens (over the 4,000 budget)`,
        `${files.length} file(s) summing to ${fmtInt(perFile.reduce((s, f) => s + f.bytes, 0))} bytes`,
        'This entire block is loaded before the first turn of every session and again after every /clear and every compaction, so it is a fixed per-session tax, not a one-time cost.',
        'Trim to the essentials Claude actually needs unprompted (conventions, gotchas, where things live); move reference material (API docs, long style guides, historical context) into files loaded on demand, or behind an @import used only where relevant.',
        { totalTokens }
      )
    );
  }

  // Near-duplicate paragraphs across 2+ files.
  const byNorm = new Map(); // normalized -> [{file, snippet, chars}]
  for (const f of files) {
    for (const p of splitParagraphs(f.content)) {
      if (p.length < 200) continue;
      const norm = normalizeParagraph(p);
      if (!byNorm.has(norm)) byNorm.set(norm, []);
      byNorm.get(norm).push({ file: f.path, snippet: truncate(p, 90), chars: p.length });
    }
  }
  const dupGroups = [...byNorm.entries()].filter(([, occ]) => new Set(occ.map((o) => o.file)).size >= 2);
  if (dupGroups.length) {
    let wastedChars = 0;
    const details = dupGroups.map(([, occ]) => {
      wastedChars += occ[0].chars * (occ.length - 1);
      return `"${occ[0].snippet}" in ${occ.map((o) => o.file).join(', ')}`;
    });
    findings.push(
      finding(
        'medium',
        'memory',
        `${dupGroups.length} near-duplicate paragraph(s) repeated across memory files`,
        details.join(' | '),
        'The same guidance loaded from two files is paid for twice on every session start, and duplicated instructions are also a common source of the model following the stale copy.',
        'Keep one canonical copy and reference it with an @path import from the other file(s) instead of repeating the text.',
        { wastedTokens: estTokens(wastedChars) }
      )
    );
  }

  // Cache-breaker smell: dates/timestamps in an auto-generated memory file.
  for (const f of files) {
    if (!AUTO_GENERATED_RE.test(f.content)) continue;
    const lines = f.content.split(/\r\n|\r|\n/);
    const hits = [];
    lines.forEach((line, i) => {
      if (DATE_LIKE_RE.test(line)) hits.push({ line: i + 1, text: truncate(line, 80) });
    });
    if (hits.length) {
      findings.push(
        finding(
          'medium',
          'memory',
          `${f.path} looks auto-generated and contains ${hits.length} date/timestamp line(s)`,
          hits.slice(0, 5).map((h) => `L${h.line}: ${h.text}`).join(' | ') + (hits.length > 5 ? ` (+${hits.length - 5} more)` : ''),
          'A timestamp or "today" in a file that is re-read every session invalidates the prompt cache on every regeneration, turning a normally-free re-read into a full-price cache write for everything after it in the prompt.',
          'Drop the literal date/time from the generated file (store it out-of-band, e.g. in a sibling .json, or only in a git commit message) so the memory file content is stable between regenerations.',
          { file: f.path, hits: hits.length }
        )
      );
    }
  }

  return findings;
}

// --- 2. Settings -----------------------------------------------------------

function envVal(env, key) {
  return env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
}

function collectHookCommands(hooks) {
  const out = []; // {event, matcher, command, timeout, async}
  if (!settingsLib.isPlainObject(hooks)) return out;
  for (const [event, matchers] of Object.entries(hooks)) {
    if (!Array.isArray(matchers)) continue;
    for (const m of matchers) {
      const hookList = m && Array.isArray(m.hooks) ? m.hooks : [];
      for (const h of hookList) {
        if (h && typeof h.command === 'string') {
          out.push({ event, matcher: m.matcher, command: h.command, timeout: h.timeout, async: h.async });
        }
      }
    }
  }
  return out;
}

function checkSettings(cwd) {
  const findings = [];
  const { merged, layers } = settingsLib.effectiveSettings(cwd);
  const anyLayerFound = layers.user.found || layers.project.found || layers.local.found;

  if (!anyLayerFound) {
    findings.push(
      finding(
        'small',
        'settings',
        'No settings.json found',
        `checked ${layers.user.path}, ${layers.project.path}, ${layers.local.path}`,
        'n/a',
        'n/a'
      )
    );
  }

  const effort = settingsLib.effectiveEffortLevel(merged);
  if (effort === null || effort === undefined) {
    findings.push(
      finding(
        'medium',
        'settings',
        'effortLevel is unset',
        'no effortLevel/effort key in any settings layer',
        'The unset default is high (xhigh on some models and hosts), which spends more thinking and tool-call tokens per turn than routine work needs. Effort is a quality lever: changing it mid-session also invalidates the prompt cache.',
        'Prefer per-task `/effort medium` over a global setting for routine sessions; reserve xhigh for problems that actually need the extra deliberation.',
        { effort }
      )
    );
  }

  // Same value /xend:setup --with-recommended writes: above xend's own shaping
  // limit, so xend folds and cuts first (keeping error lines from the middle)
  // and Claude Code's head-only cap is only the backstop.
  const bashCap = merged.bashOutputMaxChars;
  let shapeMax = 12000;
  try {
    const sc = configLib.resolve({ cwd }).shape || {};
    if (sc.maxChars) shapeMax = sc.maxChars;
  } catch (_) { /* default profile */ }
  const xendCuts = shapeMax < 20000; // the minimal profile leaves cutting to Claude Code
  const capFix = 'Set `bashOutputMaxChars` to 20000 (`/xend:setup --with-recommended` does this)' +
    (xendCuts ? ': above xend’s ' + fmtInt(shapeMax) + '-character shaping limit, so xend folds long output and keeps its error lines before Claude Code’s head-only cap is reached.' : '.');
  if (bashCap === undefined) {
    findings.push(
      finding(
        'small',
        'settings',
        'bashOutputMaxChars is unset',
        'no explicit cap (falls back to the Claude Code default, 30000)',
        (xendCuts ? 'Every Bash result up to the cap reaches the model. xend already folds long output at ' + fmtInt(shapeMax) + ' characters; the native cap matters for commands it does not shape.' : 'Every Bash result up to the cap reaches the model, and this profile leaves the cutting to Claude Code.'),
        capFix,
        { bashOutputMaxChars: bashCap, shapeMaxChars: shapeMax }
      )
    );
  } else if (xendCuts && bashCap < shapeMax) {
    findings.push(
      finding(
        'medium',
        'settings',
        `bashOutputMaxChars is ${fmtInt(bashCap)} (below xend’s ${fmtInt(shapeMax)} shaping limit)`,
        `bashOutputMaxChars = ${fmtInt(bashCap)}`,
        'Claude Code keeps only the head of a longer output, so an error in the middle or at the end of a build or test log is gone before xend can keep it.',
        capFix,
        { bashOutputMaxChars: bashCap, shapeMaxChars: shapeMax }
      )
    );
  } else if (bashCap > 20000) {
    findings.push(
      finding(
        'small',
        'settings',
        `bashOutputMaxChars is ${fmtInt(bashCap)} (over 20,000)`,
        `bashOutputMaxChars = ${fmtInt(bashCap)}`,
        'A noisy command that xend does not shape (or any command with shaping off) can put this much into context on one call.',
        capFix,
        { bashOutputMaxChars: bashCap, shapeMaxChars: shapeMax }
      )
    );
  }

  if (merged.promptCacheTtl === undefined && !(merged.env && merged.env.CLAUDE_CODE_PROMPT_CACHE_TTL)) {
    findings.push(
      finding(
        'small',
        'settings',
        'promptCacheTtl is unset (automatic lifetime)',
        'no explicit promptCacheTtl: 1 hour on a Claude subscription, 5 minutes on an API key, Bedrock or Vertex',
        'A 1-hour cache write costs 2x the input price, a 5-minute one 1.25x; a read costs 0.1x either way. Work without pauses over 5 minutes pays less at 5 minutes (xend bench r12: -25% on 42 paired short tasks, same pass rate); a pause of 5-60 minutes makes the 5-minute cache write the whole context again.',
        'Run `/xend:stats --cache-ttl` to replay your own sessions at both lifetimes, then set `promptCacheTtl` (or `CLAUDE_CODE_PROMPT_CACHE_TTL` for `claude -p` and CI runs) to the cheaper one.',
        {}
      )
    );
  }


  const mcp = settingsLib.loadMcpConfig(cwd);
  const maxMcpOutput = envVal(merged.env, 'MAX_MCP_OUTPUT_TOKENS');
  if (mcp.total > 0 && maxMcpOutput === undefined) {
    findings.push(
      finding(
        'medium',
        'settings',
        `MAX_MCP_OUTPUT_TOKENS is unset with ${mcp.total} MCP server(s) configured`,
        `servers: ${[...mcp.byName.keys()].join(', ')}`,
        'MCP tool results have no built-in cap the way Bash/Read do; a chatty MCP server can return enormous payloads (full API responses, whole file trees) straight into context.',
        'Set env.MAX_MCP_OUTPUT_TOKENS to 10000 in settings.json to cap MCP tool results.',
        { servers: [...mcp.byName.keys()] }
      )
    );
  }

  if (merged.toolSearchEnabled === false) {
    findings.push(
      finding(
        'large',
        'settings',
        'toolSearchEnabled is explicitly false',
        'toolSearchEnabled: false',
        'Without tool search, every tool definition (including every MCP tool) is sent in full on every single turn instead of being loaded on demand, which is one of the largest fixed per-turn costs a project can carry once more than a handful of tools/servers are configured.',
        'Remove the override (or set `toolSearchEnabled: true`) unless a specific tool must always be eagerly available.',
        {}
      )
    );
  }

  const hookCommands = collectHookCommands(merged.hooks);
  const userPromptHooks = hookCommands.filter((h) => h.event === 'UserPromptSubmit');
  const likelyInjecting = userPromptHooks.filter((h) => /echo|cat\s|printf|additionalContext|inject/i.test(h.command));
  if (likelyInjecting.length) {
    findings.push(
      finding(
        'medium',
        'settings',
        `${likelyInjecting.length} UserPromptSubmit hook(s) likely inject context every turn`,
        likelyInjecting.map((h) => truncate(h.command, 90)).join(' | '),
        'A UserPromptSubmit hook runs (and its additionalContext output is added) on every single user message, so any non-trivial injected text is paid for on every turn rather than once per session.',
        'Move stable, session-scoped context to a SessionStart hook instead (runs once, cache-friendly); keep UserPromptSubmit hooks for truly per-turn signals only.',
        { commands: likelyInjecting.map((h) => h.command) }
      )
    );
  }

  const dateHooks = hookCommands.filter((h) => /\bdate\b|\$\(date/.test(h.command));
  if (dateHooks.length) {
    findings.push(
      finding(
        'medium',
        'settings',
        `${dateHooks.length} hook command(s) call \`date\` (cache-breaker)`,
        dateHooks.map((h) => `${h.event}: ${truncate(h.command, 80)}`).join(' | '),
        'A hook that embeds the current date/time into its output changes on every invocation, which invalidates the prompt cache from that point in the prompt onward for every subsequent turn.',
        'Drop the timestamp from hook output, or move it somewhere that is not re-injected into the prompt on every turn.',
        { commands: dateHooks.map((h) => h.command) }
      )
    );
  }

  const subagentModelFromSettings = envVal(merged.env, 'CLAUDE_CODE_SUBAGENT_MODEL');
  const subagentModelFromProcess = envVal(process.env, 'CLAUDE_CODE_SUBAGENT_MODEL');
  if (subagentModelFromSettings !== undefined || subagentModelFromProcess !== undefined) {
    const source = subagentModelFromSettings !== undefined ? 'settings.json env' : 'process environment';
    const value = subagentModelFromSettings !== undefined ? subagentModelFromSettings : subagentModelFromProcess;
    findings.push(
      finding(
        'medium',
        'settings',
        "CLAUDE_CODE_SUBAGENT_MODEL overrides every subagent's model",
        `CLAUDE_CODE_SUBAGENT_MODEL = ${truncate(String(value), 80)} (from ${source})`,
        "It defeats xend's tiering (Haiku scout/worker-lite, Sonnet worker/reviewer) so cheap delegation may silently run on an expensive model or vice versa.",
        'Unset it unless you intend one model for all subagents.',
        { value, source }
      )
    );
  }

  if (envVal(merged.env, 'CLAUDE_CODE_EXTRA_BODY') !== undefined) {
    findings.push(
      finding(
        'small',
        'settings',
        'CLAUDE_CODE_EXTRA_BODY is set (informational)',
        `env.CLAUDE_CODE_EXTRA_BODY = ${truncate(JSON.stringify(merged.env.CLAUDE_CODE_EXTRA_BODY), 120)}`,
        'This is how server-side context editing (Anthropic’s `clear_tool_uses`) is enabled; it could be xend’s own L6 layer or a foreign integration.',
        'No action needed if this is xend’s aggressive-profile context editing; otherwise verify what set it before assuming xend controls it.',
        {}
      )
    );
  }

  return { findings, merged, mcp };
}

// --- 3. MCP ------------------------------------------------------------------

function checkMcp(mcp, merged) {
  const findings = [];
  if (mcp.total === 0) return findings;

  const bySourceCount = { user: 0, project: 0, local: 0 };
  for (const names of mcp.byName.values()) {
    for (const s of names) bySourceCount[s] = (bySourceCount[s] || 0) + 1;
  }
  findings.push(
    finding(
      'small',
      'mcp',
      `${mcp.total} MCP server(s) configured`,
      `user: ${bySourceCount.user}, project: ${bySourceCount.project}, local: ${bySourceCount.local} -- ${[...mcp.byName.keys()].join(', ')}`,
      'Each MCP server contributes tool definitions to every turn’s context unless tool search is on.',
      'n/a (see the tool-search finding if this list is long)',
      { servers: [...mcp.byName.keys()] }
    )
  );

  if (mcp.total > 5 && merged.toolSearchEnabled !== true) {
    findings.push(
      finding(
        'medium',
        'mcp',
        `${mcp.total} MCP servers configured but toolSearchEnabled is not confirmed on`,
        `toolSearchEnabled = ${JSON.stringify(merged.toolSearchEnabled)}`,
        'With more than a handful of MCP servers, their combined tool definitions can be a significant fraction of a turn’s fixed overhead when loaded eagerly instead of on demand.',
        'Set `toolSearchEnabled: true` so tool definitions load on demand via search instead of being sent in full every turn.',
        {}
      )
    );
  }

  return findings;
}

// --- 4. Plugins ----------------------------------------------------------------

function hasClaudeBinary() {
  try {
    execFileSync('claude', ['--version'], { timeout: 10000, stdio: ['ignore', 'ignore', 'ignore'] });
    return true;
  } catch (_) {
    return false;
  }
}

function pluginNames(enabledPlugins) {
  if (!enabledPlugins) return [];
  if (Array.isArray(enabledPlugins)) return enabledPlugins.filter((x) => typeof x === 'string');
  if (typeof enabledPlugins === 'object') {
    return Object.keys(enabledPlugins).filter((k) => enabledPlugins[k] !== false);
  }
  return [];
}

function checkPlugins(merged) {
  const findings = [];
  const names = pluginNames(merged.enabledPlugins);
  if (!names.length) return findings;

  const canRunClaude = hasClaudeBinary();
  const details = names.map((name) => {
    let costInfo = null;
    if (canRunClaude) {
      try {
        const out = execFileSync('claude', ['plugin', 'details', name], { timeout: 10000, encoding: 'utf8' });
        const m = /([\d,]+)\s*tokens?/i.exec(out);
        costInfo = m ? `${m[1]} tokens (projected)` : truncate(out, 120);
      } catch (_) {
        costInfo = null; // ignore failures per spec
      }
    }
    return { name, costInfo };
  });

  findings.push(
    finding(
      'small',
      'plugins',
      `${names.length} plugin(s) enabled`,
      details.map((d) => `${d.name}${d.costInfo ? ` (${d.costInfo})` : ''}`).join(', '),
      'Each enabled plugin can add skills, hooks, and tool definitions that are part of the fixed per-turn overhead.',
      canRunClaude ? 'n/a' : 'Install the `claude` CLI on PATH to get projected per-plugin token cost here.',
      { plugins: details }
    )
  );

  return findings;
}

// --- 5. Recent usage -------------------------------------------------------------

// The auto-compact window in effect and how often this project's sessions compacted in the last
// 7 days (main conversation and subagents), with the replay that shows the trade.
async function checkCompaction(cwd, opts) {
  opts = opts || {};
  const env = opts.env || process.env;
  const { merged, layers } = settingsLib.effectiveSettings(cwd);
  const eff = compactwindow.effectiveWindow({ env, merged, layers });
  const cutoff = Date.now() - 7 * 86400000;
  const files = transcript.listProjectTranscripts(cwd, { recursive: true, env })
    .filter((f) => f.mtimeMs >= cutoff)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 50);
  const main = [], sub = [];
  for (const f of files) {
    const isSub = /[\\/]subagents[\\/]/.test(f.file);
    try { (isSub ? sub : main).push(await compactwindow.scanFile(f.file, isSub)); } catch (_) { /* unreadable */ }
  }
  const count = (ss) => ss.reduce((n, x) => n + x.compactions.length, 0);
  const pm = compactwindow.observedParams(main);
  const mainCount = count(main), subCount = count(sub);
  const lbl = compactwindow.label;
  const findings = [];
  const windowText = eff.auto ? 'auto (400k on 1M-context models)' : eff.setting;
  const found = 'window ' + windowText + ' from ' + eff.source + ', compacting near ' + lbl(eff.compactAt) +
    '; last 7 days: ' + mainCount + ' compaction(s) in ' + main.length + ' session(s)' +
    (mainCount ? ' (median at ' + lbl(pm.medianPre || 0) + ', ' + Math.round(pm.waitMs / 1000) + ' s wait each)' : '') +
    ', ' + subCount + ' in ' + sub.length + ' subagent run(s)';
  findings.push(
    finding(
      mainCount >= 3 ? 'medium' : 'small',
      'settings',
      'Auto-compact window: ' + windowText + ', ' + mainCount + ' compaction(s) in the last 7 days',
      found,
      'Each compaction replaces the conversation with a summary: what it leaves out is gone, and the session waits for it. A larger window compacts less often but every call reads (and pays for) more context; a smaller one is cheaper per call and compacts more.',
      'Run `/xend:stats --compact-window` to replay your own sessions at 100k to 1M and see the cost and the number of compactions at each. `/xend:setup --compact-window <size>` sets one (`auto` removes it).',
      { effective: eff, compactions: { main: mainCount, subagents: subCount }, medianPreTokens: pm.medianPre, medianWaitMs: mainCount ? pm.waitMs : null }
    )
  );
  if (eff.invalid) {
    findings.push(
      finding(
        'medium',
        'settings',
        'Auto-compact window setting ignored',
        eff.invalid.source + ' = ' + JSON.stringify(eff.invalid.raw),
        'Claude Code needs a size of at least 100k (such as 200k or 200000); anything else is ignored or rejected, so the window is not what the setting says.',
        'Use a value like `600k` or `auto`, or remove it.',
        { invalid: eff.invalid }
      )
    );
  }
  return findings;
}

async function checkRecentUsage(cwd) {
  const findings = [];
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  const cutoff = Date.now() - sevenDaysMs;
  const all = transcript.listProjectTranscripts(cwd, { recursive: true });
  const recent = all
    .filter((f) => f.mtimeMs >= cutoff)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 50);

  if (!recent.length) {
    findings.push(
      finding(
        'small',
        'usage',
        'No transcripts from the last 7 days',
        `checked ${transcript.projectDirFor(cwd)}`,
        'n/a',
        'n/a'
      )
    );
    return findings;
  }

  const totals = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };
  const byModel = new Map(); // model -> {turns, tokens, cost}
  let turnCount = 0;
  let filesProcessed = 0;

  for (const f of recent) {
    let data;
    try {
      data = await transcript.summarizeTranscript(f.file, { trackTools: false });
    } catch (_) {
      continue; // unreadable file: skip, do not crash the audit
    }
    filesProcessed++;
    const report = transcript.buildReport(data);
    turnCount += report.turnCount;
    for (const k of Object.keys(totals)) totals[k] += report.totals[k];
    for (const [model, entry] of Object.entries(report.costByModel)) {
      if (!byModel.has(model)) byModel.set(model, { turns: 0, cost: 0, hasUnknownCost: false });
      const acc = byModel.get(model);
      acc.turns += entry.turns;
      if (entry.cost.totalCost == null) acc.hasUnknownCost = true;
      else acc.cost += entry.cost.totalCost;
    }
  }

  const cacheDenom = totals.input_tokens + totals.cache_creation_input_tokens + totals.cache_read_input_tokens;
  const cacheHitRatio = cacheDenom > 0 ? totals.cache_read_input_tokens / cacheDenom : null;
  const costTotal = [...byModel.values()].reduce((s, v) => s + v.cost, 0);

  findings.push(
    finding(
      'small',
      'usage',
      `Recent usage: ${filesProcessed} transcript(s), ${fmtInt(turnCount)} turns, last 7 days`,
      `input ${fmtInt(totals.input_tokens)}, cache-create ${fmtInt(totals.cache_creation_input_tokens)}, cache-read ${fmtInt(totals.cache_read_input_tokens)}, output ${fmtInt(totals.output_tokens)} -- cache hit ratio ${cacheHitRatio == null ? 'n/a' : (cacheHitRatio * 100).toFixed(1) + '%'} -- est cost $${costTotal.toFixed(2)}`,
      'This is the actual recent token/cost footprint this audit’s other findings are trying to reduce.',
      'n/a',
      { totals, byModel: Object.fromEntries(byModel), cacheHitRatio, costTotal }
    )
  );

  if (cacheHitRatio !== null && cacheHitRatio < 0.7) {
    findings.push(
      finding(
        'large',
        'usage',
        `Cache hit ratio is only ${(cacheHitRatio * 100).toFixed(1)}% over the last 7 days (target >= 70%)`,
        `cache-read ${fmtInt(totals.cache_read_input_tokens)} of ${fmtInt(cacheDenom)} total input tokens across ${filesProcessed} transcript(s)`,
        'A low cache hit ratio means most of the context is being paid for at full (or cache-write) price on every turn instead of the ~10x-cheaper cache-read price, which is usually the single biggest lever on cost.',
        'Likely causes to check: many short sessions instead of a few long ones, frequent /clear, switching model or effort level mid-session (each switch invalidates the cache), or a hook that injects dynamic (e.g. timestamped) text into every prompt.',
        { cacheHitRatio }
      )
    );
  }

  return findings;
}

// --- 6. Environment -------------------------------------------------------------

function binaryExists(cmd) {
  try {
    execFileSync(cmd, ['--version'], { timeout: 5000, stdio: ['ignore', 'ignore', 'ignore'] });
    return true;
  } catch (_) {
    return false;
  }
}

// Languages with code-intelligence (LSP) plugins: "go to definition" replaces grep-then-read-many.
const LSP_HINTS = [
  ['.ts,.tsx,.js,.jsx', 'typescript'],
  ['.py', 'python'],
  ['.go', 'go'],
  ['.rs', 'rust'],
  ['.java,.kt', 'jvm'],
  ['.rb', 'ruby'],
  ['.cs', 'csharp'],
];

function countSourceFiles(root, maxFiles) {
  const counts = new Map();
  let seen = 0;
  const skip = new Set(['node_modules', '.git', 'dist', 'build', 'target', 'vendor', '.venv', 'venv', '__pycache__']);
  const stack = [root];
  while (stack.length && seen < maxFiles) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const e of entries) {
      if (seen >= maxFiles) break;
      if (e.isDirectory()) { if (!skip.has(e.name) && !e.name.startsWith('.')) stack.push(path.join(dir, e.name)); continue; }
      seen++;
      const ext = path.extname(e.name).toLowerCase();
      if (ext) counts.set(ext, (counts.get(ext) || 0) + 1);
    }
  }
  return counts;
}

function checkLsp(cwd) {
  const counts = countSourceFiles(cwd, 5000);
  const hits = [];
  for (const [exts, lang] of LSP_HINTS) {
    const n = exts.split(',').reduce((a, x) => a + (counts.get(x) || 0), 0);
    if (n >= 20) hits.push(`${lang} (${n} files)`);
  }
  if (!hits.length) return [];
  return [finding(
    'medium',
    'environment',
    'Code-intelligence (LSP) plugin recommended for this repository',
    `source files by language: ${hits.join(', ')}`,
    'Without a language server, locating a definition or its callers means grep followed by reading several candidate files; Anthropic lists LSP plugins among its token-reduction recommendations because "go to definition" replaces that read fan-out.',
    'Install the matching plugin from the official marketplace (Claude Code: /plugin, search for the language), then prefer its definition/references tools over grep-and-read for navigation.',
    { languages: hits }
  )];
}


// --- ponytail (lean build rules) ----------------------------------------------

function checkPonytail(cwd) {
  const findings = [];
  const cfg = configLib.resolve({ cwd });
  const pt = ponytailLib.detect({ env: process.env, cwd });
  const own = ponytailLib.owns(pt, cfg);
  const label = cfg.ponytailText === 'upstream' ? 'upstream-verbatim (measured)' : 'adapted (untested)';

  if (pt.channel === 'skill-only') {
    findings.push(finding(
      'medium', 'plugins', 'ponytail is installed as a bare skill, so it injects nothing',
      `found ${pt.root} with no .claude-plugin/plugin.json`,
      'JetBrains measured this exact layout: "If you copy the SKILL.md into a skills folder and let the model decide when to use it, it will self-activate zero times." The measured -10.3% cost effect comes from the SessionStart hook, not from the skill file.',
      'claude plugin marketplace add DietrichGebert/ponytail && claude plugin install ponytail@ponytail — or delete the folder and let xend inject its own lean rules.',
      { root: pt.root }
    ));
  }

  if (own.upstreamOwns && pt.mode !== 'off') {
    findings.push(finding(
      'medium', 'plugins', 'The ponytail plugin injects its own ruleset every session',
      `channel ${pt.channel}, mode ${pt.mode}${pt.version ? ', v' + pt.version : ''}`,
      'Upstream injects about 5,252 bytes (~1,382 tokens) of fixed prefix per session. xend defers to it so the ruleset is not duplicated, and adds only ~90 tokens of reconciliation. On short sessions that prefix is not amortized (xend measured ~0.8% cost per 100 tokens of prefix on five-turn tasks).',
      'Keep both (xend defers), or set XEND_UPSTREAM_PONYTAIL=ignore to use xend\'s ~295-token adapted rules instead, or PONYTAIL_DEFAULT_MODE=off to silence upstream.',
      { channel: pt.channel, mode: pt.mode, version: pt.version }
    ));
  }

  if (pt.subagentHook) {
    findings.push(finding(
      'medium', 'plugins', 'The ponytail plugin also injects into every subagent',
      'a SubagentStart hook running ponytail-subagent.js was found',
      'It re-injects ~1,382 tokens into every subagent call, including the Haiku builders of architect mode and any Explore-style subagent whose entire purpose is to be cheap, so the hook works against their contract. xend ships no SubagentStart hook of its own.',
      'There is no xend-side remedy: a plugin cannot disable another plugin\'s hook. Either accept the cost, disable ponytail (claude plugin disable ponytail), or raise it upstream.',
      null
    ));
  }

  if (pt.statuslineNudgePending) {
    findings.push(finding(
      'small', 'plugins', 'The ponytail plugin will append a statusline setup nudge',
      'no ~/.claude/.ponytail-statusline-nudged flag file, and upstream is injecting',
      'On its first run upstream appends a "STATUSLINE SETUP NEEDED ... Proactively offer to set this up" paragraph to the session prefix, which is unrequested work landing in context.',
      'touch ~/.claude/.ponytail-statusline-nudged',
      null
    ));
  }

  const block = contextLib.build(cfg, {
    ponytail: {
      owns: own.ownsLean, upstreamOwns: own.upstreamOwns, injecting: own.injecting,
      mode: pt.mode, channel: pt.channel, root: pt.root,
      text: cfg.ponytailText, strict: cfg.ponytailStrict === true,
    },
  });
  const bytes = Buffer.byteLength(block);
  const checked = pt.evidence.filter((e) => e.startsWith('no ')).map((e) => e.slice(3));
  findings.push(finding(
    'small', 'plugins',
    (cfg.ponytail === 'off' ? 'Lean rules: off (opt-in)' : `Lean rules: level ${cfg.ponytail}, text ${label}`) + `; session block ${fmtInt(bytes)} B (~${fmtInt(estTokens(bytes))} tok)`,
    (pt.installed ? `upstream found via ${pt.channel} (injecting=${pt.injecting}, mode=${pt.mode})` : 'no evidence of an upstream ponytail install found in: ' + checked.join(', ')) +
      `; owner=${own.upstreamOwns ? 'ponytail plugin' : 'xend'}`,
    cfg.ponytail === 'off'
      ? 'Lean rules are opt-in in every profile since bench r8: xend\'s adapted text measured no saving on short tasks and made one adversarial task fail more often. Turn them on with /xend:ponytail full or XEND_PONYTAIL=full; the ~1,382-token upstream-verbatim text JetBrains measured on long tasks is XEND_PONYTAIL_TEXT=upstream.'
      : 'The "adapted" text is xend\'s own short condensation; bench r8 measured no saving from it on short tasks. The JetBrains numbers describe the ~1,382-token upstream-verbatim text (XEND_PONYTAIL_TEXT=upstream, opt-in).',
    'n/a',
    { level: cfg.ponytail, text: cfg.ponytailText, bytes, tokens: estTokens(bytes), owner: own.upstreamOwns ? 'upstream' : 'xend', evidence: pt.evidence }
  ));
  return findings;
}

function checkEnvironment() {
  const findings = [];
  const py = binaryExists('python3');
  const jq = binaryExists('jq');
  findings.push(
    finding(
      'small',
      'environment',
      `Node ${process.version}; python3 ${py ? 'available' : 'not found'}; jq ${jq ? 'available' : 'not found'} (informational)`,
      `node=${process.version} python3=${py} jq=${jq}`,
      'n/a',
      'n/a',
      { node: process.version, python3: py, jq }
    )
  );
  return findings;
}

// --- output ------------------------------------------------------------------

function printText(findings) {
  const sorted = findings.slice().sort((a, b) => IMPACT_RANK[a.impact] - IMPACT_RANK[b.impact]);
  const lines = [];
  lines.push('xend doctor');
  lines.push('');
  let n = 1;
  for (const f of sorted) {
    lines.push(`[${f.impact.toUpperCase()}] #${n} (${f.category}) ${f.title}`);
    lines.push(`  found: ${f.found}`);
    if (f.why && f.why !== 'n/a') lines.push(`  why:   ${f.why}`);
    if (f.fix && f.fix !== 'n/a') lines.push(`  fix:   ${f.fix}`);
    lines.push('');
    n++;
  }
  const counts = { large: 0, medium: 0, small: 0 };
  for (const f of findings) counts[f.impact]++;
  lines.push(`${findings.length} findings: ${counts.large} large, ${counts.medium} medium, ${counts.small} small`);
  console.log(lines.join('\n'));
}

// --- main ------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cwd = args.cwd ? path.resolve(args.cwd) : process.cwd();

  const findings = [];
  const safe = (fn) => {
    try {
      return fn();
    } catch (err) {
      return [finding('small', 'internal', 'A doctor check failed', String((err && err.message) || err), 'n/a', 'n/a')];
    }
  };

  findings.push(...safe(() => checkMemoryFiles(cwd)));
  const settingsResult = safe(() => checkSettings(cwd)) || {};
  const settingsFindings = Array.isArray(settingsResult) ? settingsResult : settingsResult.findings || [];
  const merged = Array.isArray(settingsResult) ? {} : settingsResult.merged || {};
  const mcp = Array.isArray(settingsResult) ? settingsLib.loadMcpConfig(cwd) : settingsResult.mcp || settingsLib.loadMcpConfig(cwd);
  findings.push(...settingsFindings);
  findings.push(...safe(() => checkMcp(mcp, merged)));
  findings.push(...safe(() => checkPlugins(merged)));
  findings.push(...safe(() => checkPonytail(cwd)));

  try {
    findings.push(...(await checkCompaction(cwd)));
  } catch (err) {
    findings.push(finding('small', 'internal', 'Compaction scan failed', String((err && err.message) || err), 'n/a', 'n/a'));
  }

  try {
    findings.push(...(await checkRecentUsage(cwd)));
  } catch (err) {
    findings.push(finding('small', 'internal', 'Recent usage scan failed', String((err && err.message) || err), 'n/a', 'n/a'));
  }

  findings.push(...safe(() => checkEnvironment()));
  findings.push(...safe(() => checkLsp(cwd)));

  if (args.json) {
    const counts = { large: 0, medium: 0, small: 0 };
    for (const f of findings) counts[f.impact]++;
    console.log(JSON.stringify({ cwd, findings, summary: { total: findings.length, ...counts } }, null, 2));
  } else {
    printText(findings);
  }
  process.exitCode = 0;
}

if (require.main === module) {
  main().catch((err) => {
    // Even a fatal error still reports something and exits 0, per spec.
    console.error('xend doctor: internal error: ' + ((err && err.stack) || err));
    process.exitCode = 0;
  });
}

module.exports = {
  checkCompaction,
  finding,
  truncate,
  normalizeParagraph,
  splitParagraphs,
  DATE_LIKE_RE,
  AUTO_GENERATED_RE,
  checkMemoryFiles,
  checkSettings,
  checkMcp,
  checkPlugins,
  checkPonytail,
  checkRecentUsage,
  checkEnvironment,
  collectHookCommands,
  pluginNames,
  parseArgs,
  main,
};
