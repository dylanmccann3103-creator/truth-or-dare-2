'use strict';

// ─── Body / identity vocabulary ────────────────────────────────────────────────
// Genitals are an independent body-part filter, separate from gender. Vocabulary:
// penis / vagina / breasts / anus (matched by string; oral acts use the `oral` TAG,
// there is deliberately no "mouth").

// Gender is a free string: genderRequired matches by string against whatever the
// player typed or picked — no registered gender list needed (themed packs just use
// their own strings, e.g. 'femboy'). Body-specific gating is done via genitals.

// ── prefer_not_to_say ───────────────────────────────────────────────────────────
// SINGLE SOURCE OF TRUTH for the "don't gate me on gender" identity. A player with
// this gender matches ANY genderRequired card (so they're never excluded from
// gendered content); body-specific gating is left to genitals instead. Change here
// to alter that behaviour everywhere.
const GENDER_WILDCARD = 'prefer_not_to_say';

// ─── Clothing: category table, pacing, weighted removal ─────────────────────────
// Every clothing item maps to ONE category. Categories give the auto-pick weight (the
// system tends to take the least-intimate item first) and tag underwear specially.
// LEVELING NOTE: clothing cards serve at whatever level they're authored at (old
// system). The ONLY level rule is that the SYSTEM may not AUTO-force underwear off
// below UNDERWEAR_AUTO_MIN_LEVEL — a player may always choose to remove it earlier.
const CLOTHING_CATEGORY_META = {
  headwear:  { weight: 3 },
  scarf:     { weight: 3 },
  socks:     { weight: 3 },
  upper:     { weight: 2 },
  pants:     { weight: 2 },
  underwear: { weight: 1 },
};

// Below this level the system cannot auto-pick underwear ({{c}}/{{ct}}); player-choice
// removal of underwear is allowed at any level (it's the player's own decision).
const UNDERWEAR_AUTO_MIN_LEVEL = 6;

/**
 * Map a clothing item ({key,label,value}) to its category, or null if unmappable.
 * Keys come from the client's CLOTHING_SLOTS (head_*, neck_*, jacket_*, body_*,
 * underwear_*, legs_*, foot_left_*, foot_right_*) plus free-form extra_* items.
 */
function clothingCategory(item) {
  if (!item) return null;
  const key = String(item.key || '').toLowerCase();
  if (key.startsWith('foot')) return 'socks';
  const slot = key.split('_')[0];
  switch (slot) {
    case 'head':      return 'headwear';
    case 'neck':      return 'scarf';
    case 'jacket':    return 'upper';
    case 'body':      return 'upper';
    case 'underwear': return 'underwear';
    case 'legs':      return 'pants';
    default: break;
  }
  // Fallback: infer from free-text value/label (covers custom extra_* items).
  const txt = `${item.value || ''} ${item.label || ''}`.toLowerCase();
  if (/\b(bra|panties|panty|boxers?|briefs?|string|thong|lingerie|bodysuit)\b/.test(txt)) return 'underwear';
  if (/\b(socks?|shoes?|sandals?|slippers?)\b/.test(txt)) return 'socks';
  if (/\b(hat|cap|beanie|headband)\b/.test(txt)) return 'headwear';
  if (/\b(scarf|necklace|choker|tie)\b/.test(txt)) return 'scarf';
  if (/\b(pants?|shorts?|skirt|leggings?|jeans|trousers)\b/.test(txt)) return 'pants';
  if (/\b(shirt|t-?shirt|sweater|hoodie|jacket|cardigan|coat|blouse|top|vest|tank)\b/.test(txt)) return 'upper';
  return null;
}

// A card is a clothing-removal card iff it carries the `clothing` tag (editor checkbox).
function isClothingRemovalCard(card) {
  return !!card && Array.isArray(card.tags) && card.tags.includes('clothing');
}

// Collect every language string of a card's text (string or {nl,en,...}).
function cardTextValues(card) {
  const t = card && card.text;
  if (!t) return [];
  if (typeof t === 'string') return [t];
  return Object.values(t).filter(v => typeof v === 'string');
}

// Clothing token grammar: {{c}} / {{ct}} = random auto-pick from the whole wardrobe;
// {{c:SLOT}} / {{ct:SLOT}} = auto-pick constrained to one slot. SLOT is one of the
// setup slots (head/neck/jacket/body/underwear/legs/foot_left/foot_right) or the
// special 'feet' = BOTH feet at once ("remove both socks").
const CLOTHING_TOKEN_RE = /\{\{(ct|c)(?::([a-z_]+))?\}\}/;
const CLOTHING_SLOT_IDS = ['head','neck','jacket','body','underwear','legs','foot_left','foot_right','feet'];

/**
 * Which clothing token a card uses: 'ct' (target's clothing), 'c' (performer's
 * clothing / player-choice auto), or null. A card uses {{c}} OR {{ct}}, not both.
 */
function clothingTokenKind(card) {
  const m = cardTextValues(card).map(s => s.match(CLOTHING_TOKEN_RE)).find(Boolean);
  return m ? m[1] : null;
}

/** Slot the clothing token is constrained to ('feet' = both feet), or null = any. */
function clothingTokenSlot(card) {
  const m = cardTextValues(card).map(s => s.match(CLOTHING_TOKEN_RE)).find(Boolean);
  return (m && m[2] && CLOTHING_SLOT_IDS.includes(m[2])) ? m[2] : null;
}

/** Items belonging to a slot ('feet' matches both foot_left and foot_right). */
function itemsInSlot(items, slot) {
  if (!slot) return items || [];
  return (items || []).filter(it => {
    const key = String(it && it.key || '');
    return slot === 'feet' ? key.startsWith('foot') : key.startsWith(slot);
  });
}

/** All still-on (not yet removed) clothing items. Pure. */
function stillOnItems(items) {
  return (items || []).filter(it => it && !it.removed);
}

/**
 * Items the SYSTEM may auto-pick to remove for a card at `level`: every still-on item,
 * minus underwear when level < UNDERWEAR_AUTO_MIN_LEVEL. Pure.
 */
function autoPickableItems(items, level) {
  return stillOnItems(items).filter(it =>
    !(clothingCategory(it) === 'underwear' && level < UNDERWEAR_AUTO_MIN_LEVEL)
  );
}

/**
 * The auto-pickable pool for a clothing card, honouring its slot token. For 'feet'
 * the card needs BOTH feet to still have something on ("remove both socks") —
 * returns [] when one foot is already bare, so the card won't serve half-done.
 */
function autoPickPool(items, card) {
  const slot = clothingTokenSlot(card);
  const pool = itemsInSlot(autoPickableItems(items, card.level), slot);
  if (slot === 'feet') {
    const left  = pool.some(i => String(i.key).startsWith('foot_left'));
    const right = pool.some(i => String(i.key).startsWith('foot_right'));
    return (left && right) ? pool : [];
  }
  return pool;
}

/**
 * Weighted random pick — THE one raffle loop. `weightFor(item)` returns the
 * ticket count for each item. Used for cards (preference 3×), clothing
 * (category weights 3/2/1) and target draws (pref 3 / neutral 2 / soft 1).
 */
function weightedPick(items, weightFor, rng = Math.random) {
  if (!items || items.length === 0) return null;
  const weights = items.map(weightFor);
  let r = rng() * weights.reduce((a, b) => a + b, 0);
  for (let i = 0; i < items.length; i++) {
    r -= weights[i];
    if (r <= 0) return items[i];
  }
  return items[items.length - 1];
}

/** Weighted-random pick from a list of clothing items (category weights 3/2/1). */
function pickClothingItem(eligibleItems, rng = Math.random) {
  return weightedPick(eligibleItems, it => CLOTHING_CATEGORY_META[clothingCategory(it)]?.weight || 1, rng);
}

// A player is strip-streak-blocked once they've completed 2 clothing-removal cards in
// a row — the next draw must be non-clothing (see selectCard), then the streak resets.
function isStripStreakBlocked(player) {
  return (player && player.clothingStreak ? player.clothingStreak : 0) >= 2;
}

/**
 * Substitute resolved tokens into a card's text (string or {nl,en,...}).
 * {{PA}} active player, {{PB}} target, {{c}} performer garment, {{ct}} target garment.
 * Missing subs are left untouched so authoring mistakes are visible, not silently blank.
 */
function renderTokens(text, subs = {}) {
  const apply = (s) => {
    if (typeof s !== 'string') return s;
    let out = s;
    if (subs.paName != null) out = out.replace(/\{\{PA\}\}/g, subs.paName);
    if (subs.pbName != null) out = out.replace(/\{\{PB\}\}/g, subs.pbName);
    if (subs.ctLabel != null) out = out.replace(/\{\{ct(?::[a-z_]+)?\}\}/g, subs.ctLabel);
    if (subs.cLabel != null) out = out.replace(/\{\{c(?::[a-z_]+)?\}\}/g, subs.cLabel);
    return out;
  };
  if (text && typeof text === 'object') {
    const out = {};
    for (const k of Object.keys(text)) out[k] = apply(text[k]);
    return out;
  }
  return apply(text);
}

/**
 * Weighted target draw from a card's already-validated valid-target list. Pure.
 * Hard limits were excluded upstream (selectCard). Here we bias the draw:
 *   preference matches a card tag -> weight 3 (toward what they like)
 *   neutral                       -> weight 2
 *   soft limit matches a card tag -> weight 1 (away from soft limits)
 * (Spec floor is "soft -> 1, otherwise 1"; neutral is lifted to 2 so soft genuinely
 *  down-weights, honouring the stated intent "away from their soft limits".)
 */
function selectTarget(validTargets, card, rng = Math.random) {
  const tags = (card && card.tags) || [];
  return weightedPick(validTargets, (p) => {
    if ((p.preferences || []).some(t => tags.includes(t))) return 3;
    if ((p.softLimits  || []).some(t => tags.includes(t))) return 1;
    return 2;
  }, rng);
}

const POWERUP_COSTS = {
  skip: 8,
  immunity_stone: 12,
  force_swap: 10,      // deal your card to another player (you XP, they coins)
  double_xp: 6,        // 2× XP for your next 3 turns
  insight: 10,         // pre-play: choose truth/dare/duel on your next turn
  sabotage: 30,        // target's immunity = 0 for their next 5 turns
  auto_win_duel: 20,
  share: 12,           // stone: +5% chance a second player must join your card
};

function coinsByEconomy(base, mode) {
  if (mode === 'gemiddeld')   return base * 2;
  if (mode === 'overvloedig') return base * 4;
  return base;
}

/**
 * Calculate XP and coin rewards for a completed card.
 * XP always belongs to the turn-holder (performerId); coins go to whoever executes:
 *   solo   — performer does it: performer gets coins
 *   duel   — winner gets coins
 *   dealt  — force_swap: executor performs, executor gets coins (XP stays with performer)
 *   shared — share stone: both perform, both get full coins, XP is DOUBLED for performer
 * @param {object} card
 * @param {{ type: 'solo'|'duel'|'dealt'|'shared', performerId?, winnerId?, executorId?, sharedWithId? }} attribution
 * @param {string} economyMode
 * @param {boolean} doubleXp - whether double_xp powerup is active
 * @returns {{ xpEarned: number, coinRecipients: Array<{id, coins}> }}
 */
function calcRewards(card, attribution, economyMode, doubleXp = false) {
  const xpBase    = card.level * (card.difficulty || 1);
  const shareMult = attribution?.type === 'shared' ? 2 : 1;
  const xpEarned  = xpBase * shareMult * (doubleXp ? 2 : 1);
  const coinsEarned = Math.max(3, coinsByEconomy(card.level * (card.difficulty || 1), economyMode));

  let coinRecipients = [];
  if (attribution) {
    if (attribution.type === 'solo') {
      coinRecipients = [{ id: attribution.performerId, coins: coinsEarned }];
    } else if (attribution.type === 'duel' && attribution.winnerId) {
      coinRecipients = [{ id: attribution.winnerId, coins: coinsEarned }];
    } else if (attribution.type === 'dealt' && attribution.executorId) {
      coinRecipients = [{ id: attribution.executorId, coins: coinsEarned }];
    } else if (attribution.type === 'shared') {
      coinRecipients = [{ id: attribution.performerId, coins: coinsEarned }];
      if (attribution.sharedWithId) coinRecipients.push({ id: attribution.sharedWithId, coins: coinsEarned });
    }
  }
  return { xpEarned, coinRecipients };
}

/**
 * Roll immunity: returns true if performer is immune this round.
 * Caller must have already checked performer.immunity > 0.
 */
function applyImmunity(performer) {
  return performer.immunity > 0 && Math.random() < performer.immunity;
}

module.exports = {
  POWERUP_COSTS, coinsByEconomy, calcRewards, applyImmunity,
  GENDER_WILDCARD,
  CLOTHING_CATEGORY_META, UNDERWEAR_AUTO_MIN_LEVEL, CLOTHING_SLOT_IDS, clothingCategory,
  isClothingRemovalCard, clothingTokenKind, clothingTokenSlot, itemsInSlot, autoPickPool,
  stillOnItems, autoPickableItems,
  weightedPick, pickClothingItem, isStripStreakBlocked, renderTokens, selectTarget,
};
