'use strict';

// Tests for lib/progressionHelpers — written from spec (CLAUDE.md §7.2) only.
// Threshold for level N = 3 × (N-1) × N (cumulative):
// L2=6, L3=18, L4=36, L5=60, L6=90, L7=126, L8=168, L9=216, L10=270.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { canAccessLevel, maxUnlockedLevel } = require('../lib/progressionHelpers');

const p = (xp, clearedLevels = []) => ({ xp, clearedLevels });

test('level 1 is always accessible, even for a fresh player', () => {
  assert.equal(canAccessLevel(p(0), 1, null), true);
  assert.equal(canAccessLevel(p(0), 1, undefined), true);
  assert.equal(canAccessLevel(p(0), 1, {}), true);
});

test('any level <= room.minLevel is always accessible', () => {
  const room = { minLevel: 3 };
  assert.equal(canAccessLevel(p(0), 2, room), true);
  assert.equal(canAccessLevel(p(0), 3, room), true);
  // just above minLevel still needs xp + cleared
  assert.equal(canAccessLevel(p(0), 4, room), false);
});

test('exact threshold boundary: xp == threshold passes, threshold-1 fails', () => {
  // Level 3 threshold = 18, previous level (2) cleared
  assert.equal(canAccessLevel(p(18, [1, 2]), 3, null), true);
  assert.equal(canAccessLevel(p(17, [1, 2]), 3, null), false);
  // Level 2 threshold = 6
  assert.equal(canAccessLevel(p(6, [1]), 2, null), true);
  assert.equal(canAccessLevel(p(5, [1]), 2, null), false);
  // Level 10 threshold = 270
  assert.equal(canAccessLevel(p(270, [1, 2, 3, 4, 5, 6, 7, 8, 9]), 10, null), true);
  assert.equal(canAccessLevel(p(269, [1, 2, 3, 4, 5, 6, 7, 8, 9]), 10, null), false);
});

test('"both" rule: cleared previous level but not enough xp fails', () => {
  assert.equal(canAccessLevel(p(0, [1, 2]), 3, null), false);
});

test('"both" rule: enough xp but previous level not cleared fails', () => {
  assert.equal(canAccessLevel(p(1000, []), 3, null), false);
  assert.equal(canAccessLevel(p(1000, [1]), 3, null), false); // 2 not cleared
});

test('levels above room.maxLevel are never accessible', () => {
  const rich = p(1000, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(canAccessLevel(rich, 6, { maxLevel: 5 }), false);
  assert.equal(canAccessLevel(rich, 10, { maxLevel: 5 }), false);
  assert.equal(canAccessLevel(rich, 5, { maxLevel: 5 }), true);
});

test('maxLevel cap holds even in free mode', () => {
  const room = { levelMode: 'free', maxLevel: 4 };
  assert.equal(canAccessLevel(p(0), 4, room), true);
  assert.equal(canAccessLevel(p(0), 5, room), false);
});

test('free mode opens every level in minLevel..maxLevel regardless of xp/cleared', () => {
  const room = { levelMode: 'free' };
  for (let lvl = 1; lvl <= 10; lvl++) {
    assert.equal(canAccessLevel(p(0), lvl, room), true, `level ${lvl} should be free`);
  }
  const bounded = { levelMode: 'free', minLevel: 2, maxLevel: 8 };
  for (let lvl = 2; lvl <= 8; lvl++) {
    assert.equal(canAccessLevel(p(0), lvl, bounded), true, `level ${lvl} should be free`);
  }
});

test('maxUnlockedLevel for a mid-game player', () => {
  // xp=60 hits the L5 threshold exactly; levels 1-4 cleared → 5 unlocked, 6 not (needs 90)
  assert.equal(maxUnlockedLevel(p(60, [1, 2, 3, 4]), null), 5);
  // xp gate binds: levels 1-4 cleared but xp=59 < 60 (L5 threshold) → capped at 4
  assert.equal(maxUnlockedLevel(p(59, [1, 2, 3, 4]), null), 4);
  // cleared gate binds: plenty of xp, only 1-2 cleared → capped at 3
  assert.equal(maxUnlockedLevel(p(1000, [1, 2]), null), 3);
});

test('maxUnlockedLevel falls back to room.minLevel ?? 1 for a fresh player', () => {
  assert.equal(maxUnlockedLevel(p(0), null), 1);
  assert.equal(maxUnlockedLevel(p(0), undefined), 1);
  assert.equal(maxUnlockedLevel(p(0), { minLevel: 3 }), 3);
});

test('maxUnlockedLevel never exceeds room.maxLevel', () => {
  const god = p(10000, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(maxUnlockedLevel(god, { maxLevel: 6 }), 6);
  assert.equal(maxUnlockedLevel(god, { levelMode: 'free', maxLevel: 7 }), 7);
});
