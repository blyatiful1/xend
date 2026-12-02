'use strict';
// The auto-compact window, replayed from the user's own transcripts: what the same work would have
// cost at another window, and how often it would have compacted. A smaller window keeps every call
// cheaper (each call reads the whole context) but compacts more often, and each compaction is a
// summary in which details can be lost, plus a wait. A larger one forgets less and costs more per
// call. The replay shows the trade for the way this user works; it does not pick a winner.
//
// Per session (the main conversation and each subagent run separately):
//   - every call keeps its own new content (its context minus the previous call's), output, input,
//     cache lifetime and whether it missed the cache (a pause past the lifetime);
//   - the context grows by that content and compacts when it passes the window minus BUFFER
//     (Claude Code compacted at 369k with the 400k default);
//   - a compaction costs one summariser call (it reads the context from cache and writes the
//     summary) and resets the context to what the recorded compactions left (median), whose
//     conversation part is then written to the cache again;
//   - a call that came right after a recorded compaction counts as an ordinary call that adds the
//     session's typical new content.
// The summariser's own call is not in the transcript, so the cost as billed leaves it out; the
// replays include it.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const pricing = require('./pricing.js');

const ENV_KEY = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
const BUFFER = 33000;
const MIN_WINDOW = 100000;
const AUTO_WINDOW = 400000; // 'auto' on 1M-context models, Claude Code 2.1.334+
const WINDOWS = [100000, 200000, 400000, 600000, 1000000];
const FALLBACK = { postAdd: 20000, waitMs: 30000, summaryTokens: 4300 };
const CHARS_PER_TOKEN = 3.8;

function num(v) { return typeof v === 'number' && Number.isFinite(v) ? v : 0; }

// '200k', '1M', '200000', 200000, 'auto' -> 200000 / 'auto'; anything else -> null.
function parseWindow(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.round(v) : null;
  const s = String(v).trim().toLowerCase().replace(/[,_\s]/g, '');
  if (s === 'auto') return 'auto';
  const m = /^(\d+(?:\.\d+)?)([km])?$/.exec(s);
  if (!m) return null;
  const n = parseFloat(m[1]) * (m[2] === 'k' ? 1e3 : m[2] === 'm' ? 1e6 : 1);
  return n > 0 ? Math.round(n) : null;
}

function label(w) {
  if (w >= 1e6 && w % 1e5 === 0) return (w / 1e6) + 'M';
  return Math.round(w / 1000) + 'k';
}

function compactAt(window) {
  return Math.max(window - BUFFER, Math.round(window / 2));
}

// Models without a 1M context compact within their 200k whatever the window says.
function contextLimit(model) {
  return /haiku/i.test(String(model || '')) ? 200000 : 1000000;
}

function modelSettingsEntry(ms, model) {
  if (!ms || typeof ms !== 'object') return null;
  const keys = Object.keys(ms).filter((k) => ms[k] && ms[k].autoCompactWindow !== undefined);
  if (!keys.length) return null;
  const m = String(model || '').toLowerCase().replace(/\[.*\]$/, '');
  const hit = m && keys.find((k) => k.toLowerCase() === m || k.toLowerCase().includes(m) || m.includes(k.toLowerCase()));
  const key = hit || (keys.length === 1 ? keys[0] : null);
  return key ? { key, value: ms[key].autoCompactWindow, all: keys } : { key: null, value: null, all: keys };
}

// The window Claude Code uses, by its precedence: the environment variable (from the shell, or
// from `env` in a settings file), then `modelSettings` (what /autocompact saves), then
// `autoCompactWindow`, then auto. A `--autocompact` flag on the command line is not visible here.
function effectiveWindow(opts) {
  opts = opts || {};
  const env = opts.env || {};
  const merged = opts.merged || {};
  const layers = opts.layers || null;
  const out = { setting: 'auto', window: AUTO_WINDOW, source: 'default (auto)', invalid: null, auto: true };
  const take = (raw, source) => {
    const w = parseWindow(raw);
    if (w === null || (w !== 'auto' && w < MIN_WINDOW)) { out.invalid = { raw, source }; return false; }
    out.setting = w === 'auto' ? 'auto' : label(w);
    out.window = w === 'auto' ? AUTO_WINDOW : w;
    out.auto = w === 'auto';
    out.source = source;
    return true;
  };
  let done = false;
  if (env[ENV_KEY] !== undefined && env[ENV_KEY] !== '') done = take(env[ENV_KEY], ENV_KEY + ' in the environment');
  if (!done && merged.env && merged.env[ENV_KEY] !== undefined) {
    let where = 'settings';
    if (layers) for (const name of ['user', 'project', 'local']) {
      const v = layers[name] && layers[name].value;
      if (v && v.env && v.env[ENV_KEY] !== undefined) where = layers[name].path;
    }
    done = take(merged.env[ENV_KEY], 'env.' + ENV_KEY + ' in ' + where);
  }
  if (!done) {
    const e = modelSettingsEntry(merged.modelSettings, opts.model || merged.model);
    if (e && e.key) done = take(e.value, 'modelSettings["' + e.key + '"] (set by /autocompact)');
    else if (e) out.modelSettingsKeys = e.all;
  }
  if (!done && merged.autoCompactWindow !== undefined) done = take(merged.autoCompactWindow, 'autoCompactWindow in settings');
  out.compactAt = compactAt(Math.min(out.window, 1000000));
  return out;
}

// --- reading transcripts ------------------------------------------------------------------------

// Main transcripts (<project>/<session>.jsonl) and subagent runs (<project>/<session>/subagents/
// *.jsonl) of every project, modified in the last `days` days.
function listTranscripts(root, days, now) {
  const since = (now || Date.now()) - days * 86400000;
  const out = [];
  const add = (file, subagent) => {
    try { if (fs.statSync(file).mtimeMs >= since) out.push({ file, subagent }); } catch (_) { /* gone */ }
  };
  let projects = [];
  try { projects = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch (_) { return out; }
  for (const p of projects) {
    const dir = path.join(root, p.name);
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith('.jsonl')) add(path.join(dir, e.name), false);
      else if (e.isDirectory()) {
        const sub = path.join(dir, e.name, 'subagents');
        let files = [];
        try { files = fs.readdirSync(sub).filter((f) => f.endsWith('.jsonl')); } catch (_) { continue; }
        for (const f of files) add(path.join(sub, f), true);
      }
    }
  }
  return out;
}

function summaryText(o) {
  const c = o.message && o.message.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('');
  return '';
}

// One session from its JSONL lines: calls (one per message id), compactions and summary sizes.
// In a subagent's own file every record is a sidechain; in a main file sidechain records are skipped.
function scanLines(lines, opts) {
  opts = opts || {};
  const sub = !!opts.subagent;
  const s = { file: opts.file || null, subagent: sub, calls: [], compactions: [], summaryTokens: [] };
  const byId = new Map();
  let pendingCompact = false;
  for (const line of lines) {
    let o;
    try { o = typeof line === 'string' ? JSON.parse(line) : line; } catch (_) { continue; }
    if (!o || (!sub && o.isSidechain)) continue;
    if (o.type === 'system' && o.subtype === 'compact_boundary') {
      const md = o.compactMetadata || o.compact_metadata || {};
      s.compactions.push({
        ts: Date.parse(o.timestamp) || null,
        trigger: md.trigger || null,
        pre: num(md.preTokens !== undefined ? md.preTokens : md.pre_tokens) || null,
        post: num(md.postTokens !== undefined ? md.postTokens : md.post_tokens) || null,
        durationMs: num(md.durationMs !== undefined ? md.durationMs : md.duration_ms) || null,
      });
      pendingCompact = true;
      continue;
    }
    if (o.type === 'user' && o.isCompactSummary) {
      const t = summaryText(o);
      if (t) s.summaryTokens.push(Math.round(t.length / CHARS_PER_TOKEN));
      continue;
    }
    if (o.type !== 'assistant') continue;
    const m = o.message || {};
    const u = m.usage;
    if (!u || !m.id || !m.model || m.model === '<synthetic>') continue;
    const prev = byId.get(m.id);
    if (prev) { prev.output = Math.max(prev.output, num(u.output_tokens)); continue; }
    const cc = u.cache_creation || {};
    const w1h = num(cc.ephemeral_1h_input_tokens);
    const w5m = cc.ephemeral_5m_input_tokens != null ? num(cc.ephemeral_5m_input_tokens) : Math.max(0, num(u.cache_creation_input_tokens) - w1h);
    const c = { ts: Date.parse(o.timestamp) || 0, model: m.model, input: num(u.input_tokens), read: num(u.cache_read_input_tokens), w5m, w1h, output: num(u.output_tokens), afterCompact: pendingCompact };
    c.ctx = c.input + c.read + c.w5m + c.w1h;
    pendingCompact = false;
    byId.set(m.id, c);
    s.calls.push(c);
  }
  return s;
}

async function scanFile(file, subagent) {
  const lines = [];
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if ((line.includes('"usage"') && line.includes('"assistant"')) || line.includes('compact_boundary') || line.includes('"isCompactSummary":true')) lines.push(line);
  }
  return scanLines(lines, { subagent, file });
}

// --- the replay ---------------------------------------------------------------------------------

function median(xs) {
  const a = xs.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2);
}

function rates(model) {
  const p = pricing.findPricing(model);
  if (!p) return null;
  const read = typeof p.cacheReadOverride === 'number' ? p.cacheReadOverride : p.input * pricing.CACHE_READ_MULTIPLIER;
  return { input: p.input / 1e6, output: p.output / 1e6, read: read / 1e6, w5m: (p.input * pricing.CACHE_WRITE_5M_MULTIPLIER) / 1e6, w1h: (p.input * pricing.CACHE_WRITE_1H_MULTIPLIER) / 1e6 };
}

// What a compaction leaves and costs, from the recorded ones (main and subagents apart: a
// subagent's system prompt is smaller).
function observedParams(sessions) {
  const ctxAfter = [], readAfter = [], waits = [], pre = [], post = [], summaries = [], firsts = [];
  let count = 0, auto = 0;
  for (const s of sessions) {
    if (s.calls.length) firsts.push(s.calls[0].ctx);
    for (const c of s.calls) if (c.afterCompact) { ctxAfter.push(c.ctx); readAfter.push(c.read); }
    for (const k of s.compactions) {
      count++;
      if (k.trigger !== 'manual') auto++;
      if (k.durationMs) waits.push(k.durationMs);
      if (k.pre) pre.push(k.pre);
      if (k.post) post.push(k.post);
    }
    summaries.push(...s.summaryTokens);
  }
  const first = median(firsts) || 30000;
  const c0 = median(ctxAfter) || first + (median(post) || FALLBACK.postAdd);
  return {
    compactions: count,
    autoCompactions: auto,
    medianPre: median(pre),
    medianPost: median(post),
    c0,
    postRead: median(readAfter) !== null ? median(readAfter) : Math.round(first * 0.6),
    waitMs: median(waits) || FALLBACK.waitMs,
    summaryTokens: median(summaries) || FALLBACK.summaryTokens,
    measured: { c0: ctxAfter.length > 0, wait: waits.length > 0, summary: summaries.length > 0 },
  };
}

function emptyTotals() {
  return { calls: 0, compactions: 0, tokens: 0, cost: 0, waitMs: 0, unpriced: 0, summaryCost: 0, infeasible: 0 };
}

// One session at one window. `threshold` overrides the compaction point (the calibration replays
// each session at the point where it really compacted).
function replaySession(s, window, p, opts) {
  opts = opts || {};
  const t = emptyTotals();
  const calls = s.calls;
  if (!calls.length) return t;
  const T = opts.threshold || compactAt(Math.min(window, contextLimit(calls[0].model)));
  const deltas = [];
  for (let i = 1; i < calls.length; i++) if (!calls[i].afterCompact) deltas.push(calls[i].ctx - calls[i - 1].ctx);
  const growth = Math.max(0, median(deltas.filter((d) => d > 0)) || 0);
  const c0 = p.c0;
  const floor = Math.min(calls[0].ctx, c0);
  let w1h = 0, w5m = 0;
  for (const c of calls) { w1h += c.w1h; w5m += c.w5m; }
  const ttl = w1h >= w5m ? 'w1h' : 'w5m';
  let ctx = 0;
  for (let i = 0; i < calls.length; i++) {
    const c = calls[i];
    const prev = i ? calls[i - 1] : null;
    let compacted = false;
    if (!prev) ctx = c.ctx; // a resumed session can start past the point: it compacts at once
    else ctx = Math.max(floor, ctx + (c.afterCompact ? growth : c.ctx - prev.ctx));
    if (ctx > T) {
      // what a compaction leaves would already be at the point: it would compact every call
      if (c0 + growth >= T) return Object.assign(emptyTotals(), { infeasible: 1 });
      const r = rates(c.model);
      t.compactions++;
      t.waitMs += p.waitMs;
      t.tokens += ctx + p.summaryTokens;
      if (r) {
        const sc = ctx * r.read + p.summaryTokens * r.output;
        t.cost += sc;
        t.summaryCost += sc;
      }
      ctx = c0;
      compacted = true;
    }
    const input = Math.min(c.input, ctx);
    const written = c.w5m + c.w1h;
    const miss = !prev || c.read < 0.7 * prev.ctx;
    let read, write;
    if (compacted) {
      read = Math.min(p.postRead, ctx - input);
      write = ctx - input - read;
    } else if (c.afterCompact) {
      write = Math.min(growth, ctx - input);
      read = ctx - input - write;
    } else if (miss) {
      read = Math.min(c.read, ctx - input);
      write = ctx - input - read;
    } else {
      write = Math.min(written, ctx - input);
      read = ctx - input - write;
    }
    t.calls++;
    t.tokens += ctx + c.output;
    const r = rates(c.model);
    if (!r) { t.unpriced++; continue; }
    const wRate = c.w1h > 0 ? r.w1h : c.w5m > 0 ? r.w5m : r[ttl];
    t.cost += input * r.input + read * r.read + write * wRate + c.output * r.output;
  }
  return t;
}

function billed(s) {
  const t = emptyTotals();
  for (const c of s.calls) {
    t.calls++;
    t.tokens += c.ctx + c.output;
    const r = rates(c.model);
    if (!r) { t.unpriced++; continue; }
    t.cost += c.input * r.input + c.read * r.read + c.w5m * r.w5m + c.w1h * r.w1h + c.output * r.output;
  }
  t.compactions = s.compactions.length;
  return t;
}

function addTo(a, b) {
  for (const k of Object.keys(a)) a[k] += b[k] || 0;
  return a;
}

// Every session at every window, main conversation and subagents apart.
function replay(sessions, opts) {
  opts = opts || {};
  const yours = opts.yours || AUTO_WINDOW;
  const windows = Array.from(new Set(WINDOWS.concat([yours]))).sort((a, b) => a - b);
  const groups = { main: sessions.filter((s) => !s.subagent && s.calls.length), sub: sessions.filter((s) => s.subagent && s.calls.length) };
  const params = { main: observedParams(groups.main), sub: observedParams(groups.sub) };
  // subagents that never compacted borrow the main conversation's wait and summary size
  if (!params.sub.measured.wait) params.sub.waitMs = params.main.waitMs;
  if (!params.sub.measured.summary) params.sub.summaryTokens = params.main.summaryTokens;
  const out = {
    sessions: groups.main.length,
    subagentRuns: groups.sub.length,
    calls: { main: 0, sub: 0 },
    observed: params,
    billed: { main: emptyTotals(), sub: emptyTotals() },
    calibration: { main: emptyTotals(), sub: emptyTotals() },
    windows: [],
    yours,
  };
  for (const g of ['main', 'sub']) {
    for (const s of groups[g]) {
      out.calls[g] += s.calls.length;
      addTo(out.billed[g], billed(s));
      const pre = median(s.compactions.map((k) => k.pre).filter(Boolean));
      addTo(out.calibration[g], replaySession(s, yours, params[g], { threshold: pre || Infinity }));
    }
  }
  for (const w of windows) {
    const row = { window: w, label: label(w), main: emptyTotals(), sub: emptyTotals(), total: emptyTotals() };
    for (const g of ['main', 'sub']) for (const s of groups[g]) addTo(row[g], replaySession(s, w, params[g]));
    addTo(addTo(row.total, row.main), row.sub);
    out.windows.push(row);
  }
  return out;
}

// --- report ------------------------------------------------------------------------------------

function pct(a, b) { return b ? ((a - b) / b) * 100 : 0; }
function signed(n) { return (n >= 0 ? '+' : '') + n.toFixed(1) + '%'; }
function usd(n) { return '$' + n.toFixed(n < 10 ? 3 : 2); }
function mtok(n) { return n >= 1e9 ? (n / 1e9).toFixed(2) + ' B' : (n / 1e6).toFixed(1) + ' M'; }
function mins(ms) { return ms >= 120000 ? Math.round(ms / 60000) + ' min' : Math.round(ms / 1000) + ' s'; }

function pad(s, n, right) {
  s = String(s);
  if (s.length >= n) return s;
  return right ? ' '.repeat(n - s.length) + s : s + ' '.repeat(n - s.length);
}

function formatReport(r, opts) {
  opts = opts || {};
  const eff = opts.effective || null;
  const lines = [];
  lines.push('Compaction window check: ' + r.calls.main + ' model calls in ' + r.sessions + ' sessions and ' + r.calls.sub + ' in ' + r.subagentRuns + ' subagent runs' + (opts.days ? ' (last ' + opts.days + ' days)' : ''));
  if (!r.calls.main && !r.calls.sub) { lines.push('  no model calls found in the transcripts'); return lines.join('\n'); }
  if (eff) {
    lines.push('  your window: ' + (eff.auto ? 'auto (400k on 1M-context models)' : eff.setting) + ', from ' + eff.source + '; compacts near ' + label(eff.compactAt));
    if (eff.invalid) lines.push('  ignored: ' + eff.invalid.source + ' = ' + JSON.stringify(eff.invalid.raw) + ' (not a window of at least 100k)');
  }
  const om = r.observed.main, os = r.observed.sub;
  const obs = (o) => o.compactions + (o.compactions ? ' (median at ' + label(o.medianPre || 0) + ', back to ' + label(o.c0) + ', ' + mins(o.waitMs) + ' wait each)' : '');
  lines.push('  recorded compactions: ' + obs(om) + ' in the main conversation; ' + obs(os) + ' in subagents');
  lines.push('');
  lines.push('  The same work replayed at each window (main conversation + subagents):');
  const yours = r.windows.find((w) => w.window === r.yours);
  const head = ['window', 'compactions', 'tokens', 'cost', 'vs yours', 'waiting'];
  const rows = [head];
  const notes = [];
  for (const w of r.windows) {
    const tag = w.window === r.yours ? ' (yours)' : (w.window === AUTO_WINDOW ? ' (auto)' : '');
    if (w.total.infeasible) {
      rows.push([w.label + tag, 'too small', '', '', '', '']);
      notes.push(w.label);
      continue;
    }
    rows.push([
      w.label + tag,
      w.main.compactions + ' + ' + w.sub.compactions,
      mtok(w.total.tokens),
      usd(w.total.cost),
      w === yours ? '' : signed(pct(w.total.cost, yours.total.cost)),
      mins(w.total.waitMs),
    ]);
  }
  const widths = head.map((_, i) => Math.max(...rows.map((row) => String(row[i]).length)));
  for (const row of rows) lines.push('    ' + row.map((cell, i) => pad(cell, widths[i], i > 0)).join('  ').replace(/\s+$/, ''));
  if (notes.length) lines.push('    too small: what a compaction leaves (about ' + label(om.c0) + ' in your sessions: system prompt, tools, summary) is already at the compaction point, so it would compact on every call.');
  lines.push('');
  const cal = addTo(addTo(emptyTotals(), r.calibration.main), r.calibration.sub);
  const bill = addTo(addTo(emptyTotals(), r.billed.main), r.billed.sub);
  const calRecorded = cal.cost - cal.summaryCost; // the transcript has no summariser calls
  lines.push('  check: replayed at the points where each session really compacted, ' + cal.compactions + ' compactions (recorded ' + bill.compactions + ') and ' + usd(calRecorded) + ' against ' + usd(bill.cost) + ' billed (' + signed(pct(calRecorded, bill.cost)) + ', both without the summariser calls, which the transcript does not record).');
  const auto = r.windows.find((w) => w.window === AUTO_WINDOW);
  const workable = r.windows.filter((w) => !w.total.infeasible);
  const cheapest = workable.length ? workable.reduce((a, b) => (b.total.cost < a.total.cost ? b : a)) : null;
  if (yours && auto && yours !== auto && !yours.total.infeasible && !auto.total.infeasible) {
    const d = pct(yours.total.cost, auto.total.cost);
    const fewer = (auto.main.compactions + auto.sub.compactions) - (yours.main.compactions + yours.sub.compactions);
    lines.push('  -> your ' + yours.label + ' window costs ' + signed(d) + ' against auto (400k) and ' + (fewer >= 0 ? 'saves ' + fewer : 'adds ' + (-fewer)) + ' compactions.');
  }
  if (cheapest && yours && !yours.total.infeasible && cheapest !== yours) {
    const n = cheapest.main.compactions + cheapest.sub.compactions;
    const y = yours.main.compactions + yours.sub.compactions;
    lines.push('  -> cheapest here: ' + cheapest.label + ', ' + signed(pct(cheapest.total.cost, yours.total.cost)) + ' with ' + n + ' compactions instead of ' + y + '.');
  } else if (cheapest && cheapest === yours) {
    lines.push('  -> your window is the cheapest of these for the way you work.');
  }
  lines.push('  Each compaction replaces the conversation with a summary, and what the summary leaves out is gone. A');
  lines.push('  smaller window is cheaper per call; a larger one forgets less. Pick by which one hurts more.');
  if (!om.measured.c0) lines.push('  (no recorded compaction to measure what one leaves: assumed the first call\'s context + 20k)');
  const unpriced = bill.unpriced;
  if (unpriced) lines.push('  (' + unpriced + ' calls with a model missing from the price table count for tokens, not cost)');
  lines.push('  Estimate: replays your recorded calls; it assumes the same work at every window.');
  return lines.join('\n');
}

module.exports = {
  ENV_KEY, BUFFER, MIN_WINDOW, AUTO_WINDOW, WINDOWS,
  parseWindow, label, compactAt, contextLimit, effectiveWindow,
  listTranscripts, scanLines, scanFile, observedParams, replaySession, replay, formatReport, median,
};
