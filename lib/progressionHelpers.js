'use strict';

/**
 * Returns true if `player` is allowed to access `level` given the room config.
 *
 * XP threshold for level N = 3 × (N-1) × N  (cumulative, per CLAUDE.md §7.2).
 * = sum of (i × 2 × 3) for i = 1 to N-1: each level's cost is level × median-diff(2) × min-dares(3).
 * Level 2→6, 3→18, 4→36, 5→60, 6→90, 7→126, 8→168, 9→216, 10→270.
 *
 * In addition to the XP threshold the player must have cleared the previous
 * level (≥ 3 completed dares there), matching levelUnlock = 'both' (§7.2).
 */
function canAccessLevel(player, level, room) {
  const maxLvl = room?.maxLevel ?? 10;
  if (level > maxLvl) return false;
  if (level <= (room?.minLevel ?? 1)) return true;
  if (room?.levelMode === 'free') return true;
  if (level <= 1) return true;
  const prev = level - 1;
  const xpThreshold = 3 * prev * level;
  return player.xp >= xpThreshold && player.clearedLevels.includes(prev);
}

function maxUnlockedLevel(player, room) {
  const max = room?.maxLevel ?? 10;
  for (let lvl = max; lvl >= 1; lvl--) {
    if (canAccessLevel(player, lvl, room)) return lvl;
  }
  return room?.minLevel ?? 1;
}

module.exports = { canAccessLevel, maxUnlockedLevel };
