'use strict';
// What xend re-injects after a compaction, and when.
//
// Claude Code runs the hooks of a compaction in this order: PreCompact, then SessionStart(compact),
// then PostCompact, and only then writes the summary into the transcript. So at SessionStart the
// summary does not exist yet, neither in PostCompact's copy nor in the transcript. In 0.6.0 that
// made every compaction fall back to the full checkpoint (field data, 2 to 5 Dec 2026: 3 of 3
// compactions, 0.61 M of the 0.95 M tokens xend added).
//
// So in `delta` mode the checkpoint no longer goes into the SessionStart block. SessionStart leaves
// a pending marker; PostCompact, which receives the summary, works out the items the summary does
// not mention and stores them; the next tool result of the main thread carries them, once, as
// additional context. Usually that is a few short lines or nothing. If PostCompact never runs (an
// older Claude Code), the summary is read from the transcript at that point, where it has been
// written by then; only with no summary anywhere does every item come back. If Claude Code ever
// runs PostCompact first, SessionStart sees a fresh summary and injects the gap at once.
const fs = require('fs');
const path = require('path');
const state = require('./state.js');
const checkpoint = require('./checkpoint.js');

const PENDING = 'pending-checkpoint.json';
// a PostCompact summary younger than this belongs to the compaction SessionStart is handling
const FRESH_MS = 60000;
// caps on what is re-injected; every character is re-read on each later call of the context
const CAP_WITH_SUMMARY = 1000;
const CAP_WITHOUT_SUMMARY = 1800;
const HEADER_DELTA = 'Checkpoint items the compaction summary does not mention:';
const HEADER_FULL = 'Checkpoint from before the compaction:';

function readFacts(dir) {
  return state.readJson(path.join(dir, 'checkpoint.json'), null);
}

function log(dir, row) {
  const cs = state.readJson(path.join(dir, 'compact.json'), {});
  state.appendLine(path.join(dir, 'compactions.jsonl'), JSON.stringify(Object.assign({
    ts: Date.now(), instructionChars: cs.instructionChars || 0,
  }, row)));
}

function gap(f, summary) {
  return checkpoint.delta(f, summary).slice(0, summary == null ? CAP_WITHOUT_SUMMARY : CAP_WITH_SUMMARY);
}

function clearPending(dir) {
  try { fs.unlinkSync(path.join(dir, PENDING)); } catch (_) {}
}

// SessionStart(compact). Returns { text, header } to inject now, or null.
function onSessionStart(cfg, dir) {
  clearPending(dir);
  const mode = cfg.checkpointAfterCompact;
  if (mode === 'off') return null;
  const f = readFacts(dir);
  if (!f) return null;
  if (mode === 'full') {
    const text = gap(f, null);
    log(dir, { mode, summaryFrom: null, summaryChars: null, injectedChars: text.length, at: 'session-start' });
    return text ? { text, header: HEADER_FULL } : null;
  }
  const cs = state.readJson(path.join(dir, 'compact.json'), {});
  // a summary of this compaction: newer than its PreCompact and only seconds old
  if (cs.summaryTs && cs.summaryTs >= (cs.preCompactTs || 0) && Date.now() - cs.summaryTs < FRESH_MS) {
    let summary = null;
    try { summary = fs.readFileSync(path.join(dir, 'summary.md'), 'utf8'); } catch (_) {}
    if (summary != null) {
      const text = gap(f, summary);
      log(dir, { mode, summaryFrom: 'post-compact', summaryChars: summary.length, injectedChars: text.length, at: 'session-start' });
      return text ? { text, header: HEADER_DELTA } : null;
    }
  }
  state.writeJson(path.join(dir, PENDING), { ts: Date.now(), mode });
  return null;
}

// PostCompact, with Claude Code's summary: resolve a pending checkpoint into the gap.
function onSummary(dir, summary) {
  const p = state.readJson(path.join(dir, PENDING), null);
  if (!p || typeof p.text === 'string') return;
  const f = readFacts(dir);
  const text = f ? gap(f, summary) : '';
  state.writeJson(path.join(dir, PENDING), Object.assign(p, { text, summaryFrom: 'post-compact', summaryChars: summary.length }));
}

// Any main-thread hook after the compaction: the pending checkpoint text with its header, once;
// '' when nothing is pending or nothing is missing. Claimed by rename, so two hooks of one batch
// cannot both deliver it.
function take(dir, transcriptPath) {
  const file = path.join(dir, PENDING);
  if (!fs.existsSync(file)) return '';
  const claimed = file + '.' + process.pid + '.taken';
  try { fs.renameSync(file, claimed); } catch (_) { return ''; }
  const p = state.readJson(claimed, null);
  try { fs.unlinkSync(claimed); } catch (_) {}
  if (!p) return '';
  let text = p.text;
  let from = p.summaryFrom || null;
  let chars = p.summaryChars == null ? null : p.summaryChars;
  if (typeof text !== 'string') {
    const f = readFacts(dir);
    if (!f) return '';
    const summary = checkpoint.lastSummary(transcriptPath, p.ts);
    from = summary == null ? null : 'transcript';
    chars = summary == null ? null : summary.length;
    text = gap(f, summary);
  }
  log(dir, { mode: p.mode, summaryFrom: from, summaryChars: chars, injectedChars: text.length, at: 'tool', afterMs: Date.now() - p.ts });
  if (!text) return '';
  return '[xend] ' + (from ? HEADER_DELTA : HEADER_FULL) + '\n' + text;
}

module.exports = { onSessionStart, onSummary, take, clearPending, PENDING, FRESH_MS, CAP_WITH_SUMMARY, CAP_WITHOUT_SUMMARY };
