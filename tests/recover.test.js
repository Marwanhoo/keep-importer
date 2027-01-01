import { test } from 'node:test';
import assert from 'node:assert/strict';

import { countSurvivors, sameNote } from '../extension/core/recover.js';

const job = (title, text = `${title} body`, extra = {}) => ({ key: title, label: title, source: '', payload: { title, text, ...extra }, images: [], notices: [] });
const card = (title, text = `${title} body`, extra = {}) => ({ title, text, list: false, pinned: false, ...extra });

test('sameNote compares title and text, ignoring whitespace differences', () => {
  assert.equal(sameNote(job('T', 'line one\nline  two\u00a0!'), card('T', 'line one line two !')), true);
  assert.equal(sameNote(job('T', 'a'), card('T', 'b')), false);
  assert.equal(sameNote(job('T', 'a'), card('U', 'a')), false);
  assert.equal(sameNote(job('Two\nlines', ''), card('Two lines', '')), true);
  assert.equal(sameNote(job('', ''), card('', '')), true, 'a note with only an image');
});

test('sameNote accepts the shortened text Keep shows for long notes', () => {
  const long = 'word '.repeat(400);
  assert.equal(sameNote(job('T', long), card('T', long.slice(0, 700))), true);
  assert.equal(sameNote(job('T', long), card('T', long.slice(0, 50))), false, 'too short to be sure');
  assert.equal(sameNote(job('T', long), card('T', `${long.slice(0, 100)}different ending that goes on and on`)), false);
});

test('sameNote tells checklists from text notes', () => {
  const list = job('Shopping', '', { items: [{ text: 'milk', checked: false }] });
  assert.equal(sameNote(list, card('Shopping', '', { list: true })), true);
  assert.equal(sameNote(list, card('Shopping', '')), false);
  assert.equal(sameNote(job('Shopping', ''), card('Shopping', '', { list: true })), false);
});

test('all waiting notes are in Keep', () => {
  const waiting = [job('a'), job('b'), job('c')];
  assert.equal(countSurvivors(waiting, [card('c'), card('b'), card('a'), card('older')]), 3);
});

test('only the oldest ones made it', () => {
  const waiting = [job('a'), job('b'), job('c'), job('d')];
  assert.equal(countSurvivors(waiting, [card('b'), card('a'), card('older'), card('oldest')]), 2);
  assert.equal(countSurvivors(waiting, [card('a'), card('older')]), 1);
});

test('Keep may list notes created moments apart in a different order', () => {
  const waiting = [job('a'), job('b'), job('c'), job('d')];
  assert.equal(countSurvivors(waiting, [card('b'), card('c'), card('a'), card('older')]), 3);
  assert.equal(countSurvivors(waiting, [card('a'), card('b'), card('older'), card('c')]), 2, 'a note below older ones is not part of the group');
});

test('none made it', () => {
  const waiting = [job('a'), job('b')];
  assert.equal(countSurvivors(waiting, [card('older'), card('oldest')]), 0);
  assert.equal(countSurvivors(waiting, []), 0);
  assert.equal(countSurvivors([], [card('x')]), 0);
});

test('a look-alike further down the list is not mistaken for a survivor', () => {
  // "b" exists from an earlier import, but the newest note in Keep is something else.
  const waiting = [job('a'), job('b')];
  assert.equal(countSurvivors(waiting, [card('older'), card('b'), card('a')]), 0);
});

test('identical notes are counted by position, not just by looks', () => {
  const waiting = [job('same'), job('same'), job('same')];
  assert.equal(countSurvivors(waiting, [card('same'), card('same'), card('older')]), 2, 'two of the three look-alikes are in the list, so two are safe');
  assert.equal(countSurvivors(waiting, [card('same'), card('same'), card('same'), card('older')]), 3);
  assert.equal(countSurvivors([job('x'), job('same'), job('same')], [card('same'), card('x'), card('older')]), 2);
});

test('pinned notes in the list are skipped over', () => {
  const waiting = [job('a'), job('b')];
  assert.equal(countSurvivors(waiting, [card('pinned one', 'x', { pinned: true }), card('b'), card('a')]), 2);
});

test('pinned and archived waiting notes are covered by their neighbours', () => {
  const waiting = [job('pinned', 'p', { pinned: true }), job('a'), job('archived', 'x', { archived: true }), job('b'), job('late pin', 'p', { pinned: true })];
  // a and b are at the top of the list: everything up to b is safe; the pinned note after b is not known to be
  assert.equal(countSurvivors(waiting, [card('b'), card('a'), card('older')]), 4);
  // only a made it: the pinned note before it is safe with it
  assert.equal(countSurvivors(waiting, [card('a'), card('older')]), 2);
  // nothing placeable made it
  assert.equal(countSurvivors(waiting, [card('older')]), 0);
});
