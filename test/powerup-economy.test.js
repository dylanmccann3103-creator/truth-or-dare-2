// Independent spec-derived tests for the reward/power-up economy.
// Expected values computed by hand from CLAUDE.md §7.2/§7.5 + task spec — NOT from the implementation.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { calcRewards, POWERUP_COSTS, coinsByEconomy } = require('../lib/gameHelpers');

// helper: get coins for a given recipient id (order-independent)
function coinsFor(result, id) {
  const r = result.coinRecipients.find((x) => x.id === id);
  return r ? r.coins : undefined;
}

// ---------- solo / happy path ----------

test('solo: XP = level×difficulty, performer gets max(3, base×mult) coins (schaars)', () => {
  const res = calcRewards({ level: 3, difficulty: 2 }, { type: 'solo', performerId: 'A' }, 'schaars');
  assert.equal(res.xpEarned, 6); // 3×2
  assert.equal(res.coinRecipients.length, 1);
  assert.equal(coinsFor(res, 'A'), 6); // max(3, 6×1)
});

test('solo: gemiddeld economy ×2', () => {
  const res = calcRewards({ level: 3, difficulty: 2 }, { type: 'solo', performerId: 'A' }, 'gemiddeld');
  assert.equal(res.xpEarned, 6); // XP is never scaled by economy
  assert.equal(coinsFor(res, 'A'), 12); // 6×2
});

test('solo: overvloedig economy ×4', () => {
  const res = calcRewards({ level: 3, difficulty: 2 }, { type: 'solo', performerId: 'A' }, 'overvloedig');
  assert.equal(res.xpEarned, 6);
  assert.equal(coinsFor(res, 'A'), 24); // 6×4
});

// ---------- coin floor (applies AFTER the multiplier) ----------

test('coin floor: level 1 diff 1 schaars → 1 raised to 3', () => {
  const res = calcRewards({ level: 1, difficulty: 1 }, { type: 'solo', performerId: 'A' }, 'schaars');
  assert.equal(coinsFor(res, 'A'), 3); // max(3, 1×1×1)
});

test('coin floor: level 1 diff 1 gemiddeld → 2 raised to 3', () => {
  const res = calcRewards({ level: 1, difficulty: 1 }, { type: 'solo', performerId: 'A' }, 'gemiddeld');
  assert.equal(coinsFor(res, 'A'), 3); // max(3, 1×1×2)
});

test('coin floor: level 1 diff 1 overvloedig → 4, floor not applied', () => {
  const res = calcRewards({ level: 1, difficulty: 1 }, { type: 'solo', performerId: 'A' }, 'overvloedig');
  assert.equal(coinsFor(res, 'A'), 4); // max(3, 1×1×4)
});

test('coin floor: high value unaffected', () => {
  const res = calcRewards({ level: 10, difficulty: 3 }, { type: 'solo', performerId: 'A' }, 'overvloedig');
  assert.equal(res.xpEarned, 30);
  assert.equal(coinsFor(res, 'A'), 120); // 30×4, floor irrelevant
});

// ---------- missing difficulty ----------

test('missing difficulty defaults to 1 for XP and coins', () => {
  const res = calcRewards({ level: 5 }, { type: 'solo', performerId: 'A' }, 'schaars');
  assert.equal(res.xpEarned, 5); // 5×1
  assert.equal(coinsFor(res, 'A'), 5); // max(3, 5×1×1)
});

test('missing difficulty at level 1: coins floored to 3', () => {
  const res = calcRewards({ level: 1 }, { type: 'solo', performerId: 'A' }, 'gemiddeld');
  assert.equal(res.xpEarned, 1);
  assert.equal(coinsFor(res, 'A'), 3); // max(3, 1×1×2)
});

// ---------- duel ----------

test('duel: winner gets coins, XP stays base (belongs to turn-holder regardless)', () => {
  const res = calcRewards({ level: 4, difficulty: 2 }, { type: 'duel', winnerId: 'W' }, 'gemiddeld');
  assert.equal(res.xpEarned, 8); // 4×2, not doubled, not affected by who wins
  assert.equal(res.coinRecipients.length, 1);
  assert.equal(coinsFor(res, 'W'), 16); // max(3, 8×2)
});

test('duel without winnerId: no coin recipients, XP still computed', () => {
  const res = calcRewards({ level: 4, difficulty: 2 }, { type: 'duel' }, 'gemiddeld');
  assert.equal(res.xpEarned, 8);
  assert.deepEqual(res.coinRecipients, []);
});

// ---------- dealt ----------

test('dealt: executor gets coins, XP unchanged (turn-holder keeps it)', () => {
  const res = calcRewards({ level: 6, difficulty: 3 }, { type: 'dealt', executorId: 'B' }, 'schaars');
  assert.equal(res.xpEarned, 18); // 6×3
  assert.equal(res.coinRecipients.length, 1);
  assert.equal(coinsFor(res, 'B'), 18); // max(3, 18×1)
});

// ---------- shared ----------

test('shared: both players get the FULL coin amount, XP doubled for performer', () => {
  const res = calcRewards(
    { level: 4, difficulty: 3 },
    { type: 'shared', performerId: 'A', sharedWithId: 'B' },
    'gemiddeld'
  );
  assert.equal(res.xpEarned, 24); // (4×3)×2 shared doubling
  assert.equal(res.coinRecipients.length, 2);
  assert.equal(coinsFor(res, 'A'), 24); // max(3, 12×2), full amount, no splitting
  assert.equal(coinsFor(res, 'B'), 24); // full amount too
});

test('shared without sharedWithId: only performer gets coins', () => {
  const res = calcRewards({ level: 2, difficulty: 2 }, { type: 'shared', performerId: 'A' }, 'schaars');
  assert.equal(res.xpEarned, 8); // (2×2)×2 — shared doubling still applies
  assert.equal(res.coinRecipients.length, 1);
  assert.equal(coinsFor(res, 'A'), 4); // max(3, 4×1)
});

// ---------- null / absent attribution ----------

test('null attribution: empty coinRecipients, XP still computed', () => {
  const res = calcRewards({ level: 7, difficulty: 2 }, null, 'overvloedig');
  assert.equal(res.xpEarned, 14);
  assert.deepEqual(res.coinRecipients, []);
});

// ---------- doubleXp flag ----------

test('doubleXp doubles XP, never touches coins (solo)', () => {
  const res = calcRewards({ level: 3, difficulty: 2 }, { type: 'solo', performerId: 'A' }, 'schaars', true);
  assert.equal(res.xpEarned, 12); // 6×2
  assert.equal(coinsFor(res, 'A'), 6); // coins unchanged
});

test('doubleXp stacks with shared doubling → 4× base XP', () => {
  const res = calcRewards(
    { level: 3, difficulty: 2 },
    { type: 'shared', performerId: 'A', sharedWithId: 'B' },
    'schaars',
    true
  );
  assert.equal(res.xpEarned, 24); // 6 × 2 (shared) × 2 (doubleXp)
  assert.equal(coinsFor(res, 'A'), 6); // coins still base
  assert.equal(coinsFor(res, 'B'), 6);
});

test('doubleXp default is false', () => {
  const res = calcRewards({ level: 3, difficulty: 2 }, { type: 'solo', performerId: 'A' }, 'schaars');
  assert.equal(res.xpEarned, 6);
});

// ---------- POWERUP_COSTS ----------

test('POWERUP_COSTS is exactly the canon list (no cooldown_reset, no extras)', () => {
  assert.deepEqual(POWERUP_COSTS, {
    skip: 8,
    immunity_stone: 12,
    force_swap: 10,
    double_xp: 6,
    insight: 10,
    sabotage: 30,
    auto_win_duel: 20,
    share: 12,
  });
});

// ---------- coinsByEconomy ----------

test('coinsByEconomy applies the economy multiplier', () => {
  // base 5 chosen above the coin floor so floor semantics cannot skew the result
  assert.equal(coinsByEconomy(5, 'schaars'), 5);
  assert.equal(coinsByEconomy(5, 'gemiddeld'), 10);
  assert.equal(coinsByEconomy(5, 'overvloedig'), 20);
});
