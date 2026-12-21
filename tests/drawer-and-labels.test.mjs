import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DRAWER_BATCH_SIZE,
  MAX_HIGHLIGHTS_PER_ENTRY,
  PREVIEW_MAX_CHARS,
  PREVIEW_MAX_LINES,
  computeEntrySlice,
  countLines,
  filterDrawerEntries,
  highlightEscapedHtml,
  summarizeEntryFirstLine,
} from '../view/drawer-helpers.js';
import { extractRoundNumber, sortContextItemsForTab } from '../view/treemap.js';

test('countLines and summarizeEntryFirstLine handle empty, trailing newlines, whitespace, and long lines', () => {
  assert.equal(countLines(''), 0);
  assert.equal(countLines('single'), 1);
  assert.equal(countLines('a\nb'), 2);
  assert.equal(countLines('a\nb\n'), 2);
  assert.equal(countLines('a\nb\nc\n'), 3);

  assert.equal(summarizeEntryFirstLine(''), '');
  assert.equal(summarizeEntryFirstLine('\n   \n  hello   world\nsecond line'), 'hello world');
  const clipped = summarizeEntryFirstLine('x'.repeat(200), 40);
  assert.equal(clipped.length, 40);
  assert.ok(clipped.endsWith('\u2026'));
});

test('computeEntrySlice handles auto-full single entry, soft folding on long multi-entry, and search-hit windowing', () => {
  assert.equal(DRAWER_BATCH_SIZE, 20);
  assert.equal(PREVIEW_MAX_LINES, 24);

  const shortText = 'line\n'.repeat(10);
  const sShort = computeEntrySlice(shortText, { expandedFull: false, singleEntry: false });
  assert.equal(sShort.isFolded, false);
  assert.equal(sShort.text, shortText);

  const mediumSingle = Array.from({ length: 120 }, (_, i) => `row-${i}`).join('\n');
  const sSingle = computeEntrySlice(mediumSingle, { expandedFull: false, singleEntry: true });
  assert.equal(sSingle.isFolded, false);
  assert.equal(sSingle.totalLines, 120);

  const longMulti = Array.from({ length: 120 }, (_, i) => `row-${i}`).join('\n');
  const sFolded = computeEntrySlice(longMulti, { expandedFull: false, singleEntry: false });
  assert.equal(sFolded.isFolded, true);
  assert.equal(sFolded.shownLines, 24);
  assert.equal(sFolded.totalLines, 120);
  assert.ok(sFolded.text.length <= PREVIEW_MAX_CHARS);

  const sFull = computeEntrySlice(longMulti, { expandedFull: true, singleEntry: false });
  assert.equal(sFull.isFolded, false);
  assert.equal(sFull.text, longMulti);

  const haystack = Array.from({ length: 200 }, (_, i) => (i === 150 ? 'TARGET_NEEDLE_HERE' : `filler line ${i}`)).join('\n');
  const sMatch = computeEntrySlice(haystack, { expandedFull: false, singleEntry: false, query: 'target_needle' });
  assert.equal(sMatch.isFolded, true);
  assert.equal(sMatch.matchCount, 1);
  assert.ok(sMatch.text.includes('TARGET_NEEDLE_HERE'));
  assert.ok(sMatch.startOffset > 0);
});

test('highlightEscapedHtml is XSS-safe, preserves entities, and respects maxMarks cap', () => {
  const xss = '<script>alert("x")</script> & amp <img src=x>';
  const out = highlightEscapedHtml(xss, 'amp');
  assert.ok(!out.includes('<script>'));
  assert.ok(out.includes('&lt;script&gt;'));
  assert.ok(out.includes('&amp; <mark class="hl">amp</mark>'));
  assert.equal((out.match(/<mark class="hl">/g) || []).length, 1);

  const many = 'hit '.repeat(MAX_HIGHLIGHTS_PER_ENTRY + 50);
  const capped = highlightEscapedHtml(many, 'hit', MAX_HIGHLIGHTS_PER_ENTRY);
  assert.equal((capped.match(/<mark class="hl">/g) || []).length, MAX_HIGHLIGHTS_PER_ENTRY);

  // Surrogate safety: lone high/low surrogate queries must not split a valid emoji surrogate pair.
  assert.equal(highlightEscapedHtml('\ud83d\ude00', '\ud83d'), '\ud83d\ude00');
  assert.equal(highlightEscapedHtml('\ud83d\ude00', '\ude00'), '\ud83d\ude00');
  assert.equal(highlightEscapedHtml('\ud83d\ude00x', 'x'), '\ud83d\ude00<mark class="hl">x</mark>');
});

test('filterDrawerEntries matches content, title, roleOrTool, and meta case-insensitively', () => {
  const entries = [
    { index: 1, title: 'Read', roleOrTool: 'read_file', meta: '/src/alpha.js', content: 'console.log(1)' },
    { index: 2, title: 'Shell', roleOrTool: 'run_command', meta: 'exit 0', content: 'build succeeded' },
  ];
  assert.equal(filterDrawerEntries(entries, '').length, 2);
  assert.deepEqual(filterDrawerEntries(entries, 'ALPHA').map((e) => e.index), [1]);
  assert.deepEqual(filterDrawerEntries(entries, 'run_command').map((e) => e.index), [2]);
  assert.deepEqual(filterDrawerEntries(entries, 'SUCCEEDED').map((e) => e.index), [2]);
  assert.equal(filterDrawerEntries(entries, 'missing').length, 0);
});

test('extractRoundNumber and sortContextItemsForTab order conversation rounds newest-first with Round 1 last', () => {
  assert.equal(extractRoundNumber({ itemId: 'round:12' }), 12);
  assert.equal(extractRoundNumber({ itemId: 'toolres:run_command' }), null);

  const items = [
    { itemId: 'toolres:run_command', category: 'tool_results', tokens: 12000 },
    { itemId: 'round:3', category: 'conversation', tokens: 5000 },
    { itemId: 'round:1', category: 'conversation', tokens: 9000 },
    { itemId: 'conv:summary', category: 'conversation', tokens: 2000 },
    { itemId: 'round:5', category: 'conversation', tokens: 1000 },
    { itemId: 'round:2', category: 'conversation', tokens: 4000 },
  ];
  const originalIds = items.map((i) => i.itemId);

  const convSorted = sortContextItemsForTab(items, 'conversation');
  assert.deepEqual(
    convSorted.map((i) => i.itemId),
    ['round:5', 'round:3', 'round:2', 'round:1', 'conv:summary']
  );

  const allItems = sortContextItemsForTab(items, 'all');
  assert.deepEqual(allItems.map((i) => i.itemId), originalIds);
  assert.deepEqual(items.map((i) => i.itemId), originalIds);
});
