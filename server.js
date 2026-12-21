/**
 * Truth or Dare 2.0 — Game Server  (v2, Phase 2)
 * Express + Socket.io, web multiplayer
 */

'use strict';

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const QRCode = require('qrcode');
const os = require('os');
const path = require('path');
const fs   = require('fs');

const { cards: ALL_CARDS } = require('./data/dares.json');
const { selectCard } = require('./lib/selectCard');
const {
  coinsByEconomy, calcRewards, applyImmunity, POWERUP_COSTS,
  clothingCategory,
  isClothingRemovalCard, clothingTokenKind, clothingTokenSlot, itemsInSlot, autoPickPool,
  stillOnItems, pickClothingItem, renderTokens, selectTarget,
} = require('./lib/gameHelpers');
const { canAccessLevel, maxUnlockedLevel } = require('./lib/progressionHelpers');

function getRoomCards(room) {
  const base = room.cardPool || ALL_CARDS;
  const cards = (room.customCards && room.customCards.length > 0)
    ? [...base, ...room.customCards]
    : base;
  if (!room.equipmentLimits || room.equipmentLimits.length === 0) return cards;
  return cards.filter(c => !c.tags || !c.tags.some(t => room.equipmentLimits.includes(t)));
}

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL || null;

if (!BASE_URL) {
  console.warn('[warn] BASE_URL not set — QR codes will use local IP (fine for LAN, wrong on Railway)');
}

const EMOJIS = ['🦊','🐱','🐶','🦁','🐯','🦋','🐝','🦄','🐸','🐙','🦀','🌙','⭐','🍓','🌹'];

// ─── Room Store ───────────────────────────────────────────────────────────────
const rooms = {};
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 50;
const roomCreates = {}; // ip -> timestamps of recent create-room calls

function generateCode() {
  let code;
  do { code = Math.random().toString(36).substring(2, 6).toUpperCase(); }
  while (rooms[code]);
  return code;
}

function getLocalIP() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return 'localhost';
}

function createRoom(hostId, hostMode = 'display') {
  const code = generateCode();
  rooms[code] = {
    code,
    host: hostId,
    hostMode,                       // 'display' | 'player'
    displayHostId: hostMode === 'display' ? hostId : null,
    phase: 'lobby',
    players: {},
    turnOrder: [],
    currentTurnIndex: -1,           // -1 so first advanceTurn yields index 0
    currentTurn: null,
    // Host config
    minLevel: 1,                     // lowest level players may choose
    maxLevel: 10,                    // highest level players may choose
    levelMode: 'locked',             // 'locked' = earn access; 'free' = all open from start
    rouletteMode: 'off',             // 'off' | 'plus1' | 'block'
    targetingMode: '50-50',         // 'self' | '50-50' | 'random'
    economyMode: 'schaars',         // 'schaars' | 'gemiddeld' | 'overvloedig'
    enabledPowerups: [],
    cardPool: null,          // null = use ALL_CARDS; set from host's active packages
    equipmentLimits: [],     // equip_* tags for unavailable equipment — filtered from card pool
    customCards: [],         // cards added by host during lobby
    backgroundActivities: [],          // active background dares (continue-dare)
    paused: false,
    lastActivity: Date.now(),
    inactivityWarned: false,
    inactivityShutdownAt: null,
  };
  return rooms[code];
}

function touchRoom(room) {
  room.lastActivity = Date.now();
  room.inactivityWarned = false;
  room.inactivityShutdownAt = null;
}

function getRoom(code) { return rooms[code]; }

// Normalise incoming clothing items: add removed:false + a mapped category to each.
function normalizeClothing(clothing) {
  if (!Array.isArray(clothing)) return [];
  return clothing
    .filter(c => c && typeof c === 'object')
    .map(c => ({
      key: c.key,
      label: c.label,
      value: c.value,
      removed: false,
      category: clothingCategory(c),
    }));
}

// Connected players (excluding `performerId`) eligible to be drawn as a target.
function connectedCandidates(room, performerId) {
  return room.turnOrder
    .filter(id => id !== performerId && room.players[id] && room.players[id].connected !== false)
    .map(id => room.players[id]);
}

// Mark a player's clothing item removed (idempotent — never removes twice).
function markClothingRemoved(player, itemKey) {
  if (!player || !Array.isArray(player.clothingItems)) return false;
  const item = player.clothingItems.find(c => c.key === itemKey && !c.removed);
  if (!item) return false;
  item.removed = true;
  return true;
}

/**
 * Resolve a freshly-selected card onto the current turn: draw the target (PB) for
 * targetRequired cards, auto-pick clothing for {{c}}/{{ct}} cards, and render all
 * tokens into a served copy of the card. Mutates `turn` only (never the shared card
 * object or — for auto-pick — the wardrobe, which is consumed on completion).
 */
function prepareServedCard(room, turn, performer, sel) {
  const card = sel.card;
  // Reset per-turn clothing bookkeeping.
  turn.clothingMode = null;       // 'auto' | 'choice' | null
  turn.clothingOwner = null;      // 'performer' | 'target'
  turn.clothingPick = null;       // { key } for auto cards
  turn.clothingEligibleKeys = []; // keys offered for player-choice cards

  // 1) Target draw (only for targetRequired cards with valid candidates).
  let target = null;
  if (card.targetRequired) {
    target = selectTarget(sel.validTargets || [], card);
    turn.targetId = target ? target.id : null;
    turn.validTargetIds = (sel.validTargets || []).map(t => t.id);
  } else {
    turn.targetId = null;
    turn.validTargetIds = [];
  }

  // 2) Clothing resolution.
  let cLabel = null, ctLabel = null;
  if (isClothingRemovalCard(card)) {
    const kind = clothingTokenKind(card);             // 'c' | 'ct' | null
    const owner = (kind === 'ct') ? target : performer;
    turn.clothingOwner = (kind === 'ct') ? 'target' : 'performer';
    if (owner) {
      if (kind === 'c' || kind === 'ct') {
        // Auto-pick: weighted pick now (no underwear below level 6, slot token honoured),
        // consumed on completion. 'feet' picks one item from EACH foot ("both socks").
        const pool = autoPickPool(owner.clothingItems, card);
        const picks = clothingTokenSlot(card) === 'feet'
          ? [pickClothingItem(itemsInSlot(pool, 'foot_left')), pickClothingItem(itemsInSlot(pool, 'foot_right'))].filter(Boolean)
          : [pickClothingItem(pool)].filter(Boolean);
        if (picks.length > 0) {
          turn.clothingMode = 'auto';
          turn.clothingPick = { keys: picks.map(p => p.key) };
          const label = picks.map(p => p.value).join(' + ');
          if (kind === 'ct') ctLabel = label; else cLabel = label;
        }
      } else {
        // Player-choice: offer every still-on item (player may take off anything).
        turn.clothingMode = 'choice';
        turn.clothingEligibleKeys = stillOnItems(owner.clothingItems).map(it => it.key);
      }
    }
  }

  // 3) Token render into a served copy ({{PB}}/{{ct}} only valid on target cards).
  const subs = { paName: performer.name };
  if (card.targetRequired && target) subs.pbName = target.name;
  if (cLabel != null) subs.cLabel = cLabel;
  if (ctLabel != null) subs.ctLabel = ctLabel;
  return { ...card, text: renderTokens(card.text, subs) };
}

/**
 * On dare completion: consume the clothing pick (auto cards) and advance the strip
 * streak. A completed strip card bumps the stripper's streak (2-in-a-row triggers the
 * "next draw must be non-clothing" guardrail in selectCard); any non-strip completion
 * resets the active performer's streak.
 */
function applyClothingCompletion(room, turn, performer) {
  const card = turn && turn.card;
  if (!card || !isClothingRemovalCard(card)) {
    if (performer) performer.clothingStreak = 0; // non-strip turn resets the streak
    return;
  }
  const owner = turn.clothingOwner === 'target' ? room.players[turn.targetId] : performer;
  if (turn.clothingMode === 'auto' && turn.clothingPick && owner) {
    for (const k of (turn.clothingPick.keys || [turn.clothingPick.key])) {
      markClothingRemoved(owner, k);
    }
  }
  // (player-choice removals already applied via the 'remove-clothing' event)
  if (owner) owner.clothingStreak = (owner.clothingStreak || 0) + 1;
  // If the performer wasn't the one who stripped ({{ct}} card), reset their streak.
  if (owner !== performer && performer) performer.clothingStreak = 0;
}

function generateToken() {
  return Math.random().toString(36).substring(2, 10) + Math.random().toString(36).substring(2, 10);
}

// ─── Game helpers ─────────────────────────────────────────────────────────────

// A blank turn — the single place the turn shape is defined.
function freshTurn(phase, performerId = null) {
  return {
    targetId: null, performerId,
    choice: null, card: null,
    phase,
    recycled: false, softFlagged: false, rouletteUpgrade: false,
    attribution: null,
    doubleXp: false,
    insightRevealed: false,
    insightType: null,
    duelAutoWinnerId: null,
    forfeit: null,
    timer: null,
    immuneProc: false,   // immunity triggered — performer may pass or deal the card
    sharedWithId: null,  // share stone proc — second player also performs
    dealtToId: null,     // force_swap — this player performs instead (coins to them)
  };
}

// Can `p` be handed this card as its performer? Mirrors selectCard's performer-side
// safety checks (hard limits, gender, body parts) — used by force_swap dealing.
function canPerformCard(card, p) {
  if (!card || !p) return false;
  if (card.tags && card.tags.some(t => (p.limits || []).includes(t))) return false;
  if (card.genderRequired && card.genderRequired.length > 0) {
    const ok = p.availableForAllCombos || p.gender === 'prefer_not_to_say' ||
               card.genderRequired.includes(p.gender);
    if (!ok) return false;
  }
  if (card.performerGenitals && card.performerGenitals.length > 0) {
    if (!card.performerGenitals.some(g => (p.genitals || []).includes(g))) return false;
  }
  return true;
}

// Count a completed dare toward level clearing (≥3 on a level = cleared).
function trackLevelClear(performer, lvl) {
  performer.daresCompletedPerLevel[lvl] = (performer.daresCompletedPerLevel[lvl] || 0) + 1;
  if (performer.daresCompletedPerLevel[lvl] >= 3 && !performer.clearedLevels.includes(lvl)) {
    performer.clearedLevels.push(lvl);
  }
}

// Insight: pre-draw one card of each type at the performer's current level so they
// can READ all three and pick. Draws are stored server-side on the turn and sent
// privately to the performer only (never broadcast — see roomPublicState strip).
function drawInsightPreviews(room, performer) {
  const candidates = connectedCandidates(room, performer.id);
  const scMode = room.rouletteMode === 'block' ? 'block' : 'off';
  const lvl = performer.currentLevel || 1;
  const draws = {};
  for (const type of ['truth', 'dare', 'duel']) {
    draws[type] = selectCard(getRoomCards(room), type, performer, candidates, lvl,
      performer.usedCardIds, { rouletteMode: scMode });
  }
  return draws;
}

function emitInsightPreview(room, performer) {
  const draws = room.currentTurn?.insightDraws;
  if (!draws) return;
  const pick = sel => sel?.card
    ? { text: sel.card.text, level: sel.card.level, difficulty: sel.card.difficulty }
    : null;
  io.to(performer.id).emit('insight-preview', {
    truth: pick(draws.truth), dare: pick(draws.dare), duel: pick(draws.duel),
  });
}

function advanceTurn(room) {
  room.currentTurnIndex++;
  room.currentTurn = freshTurn('spinning');
  io.to(room.code).emit('room-state', roomPublicState(room));

  // After brief spin delay, resolve performer + target
  setTimeout(() => {
    if (!rooms[room.code] || room.phase !== 'game' || room.paused) return;
    if (room.turnOrder.length === 0) return;
    // Safety: if all players are disconnected, wait — don't spin forever
    const connectedPlayers = room.turnOrder.filter(id => room.players[id] && room.players[id].connected !== false && !room.players[id].occupied);
    if (connectedPlayers.length === 0) {
      // All remaining players are occupied — park and wait for one to finish
      room.currentTurn = { ...room.currentTurn, phase: 'waiting-for-occupied' };
      io.to(room.code).emit('room-state', roomPublicState(room));
      return;
    }
    const performerId = room.turnOrder[room.currentTurnIndex % room.turnOrder.length];
    if (!room.players[performerId] || room.players[performerId].connected === false || room.players[performerId].occupied) {
      // Player gone, disconnected, or occupied — skip ahead
      advanceTurn(room);
      return;
    }
    // Target (PB) is drawn AFTER card selection — not here. Choosing phase has no target.
    room.currentTurn = freshTurn('choosing', performerId);
    // Armed insight: pre-draw all three cards so the performer can read them.
    const perf = room.players[performerId];
    if (perf?.insightPending) {
      room.currentTurn.insightDraws = drawInsightPreviews(room, perf);
      emitInsightPreview(room, perf);
    }
    io.to(room.code).emit('room-state', roomPublicState(room));
  }, 800);
}

// ─── Public state (never expose limits) ──────────────────────────────────────
function roomPublicState(room) {
  const publicPlayers = {};
  const isEnded = room.phase === 'ended';

  for (const [id, p] of Object.entries(room.players)) {
    publicPlayers[id] = {
      id: p.id,
      name: p.name,
      emoji: p.emoji,
      clothingItems: p.clothingItems,
      preferences: p.preferences,
      softLimits: p.softLimits,    // safe to broadcast (no hard-limit info)
      ready: p.ready,
      isHost: id === room.host,
      xp: p.xp,
      coins: p.coins,
      currentLevel: p.currentLevel,
      clearedLevels: p.clearedLevels,
      breakSlots: {
        total: p.breakSlots.total,
        used: p.breakSlots.used,
        // expose parked dare details always (needed for replay UI + end-game penalty display)
        parkedDares: p.breakSlots.parkedDares.map(d => ({
          cardId: d.cardId,
          level: d.level,
          difficulty: d.difficulty,
          text: d.text,
          xpPenalty: d.xpPenalty,
        })),
      },
      immunity: p.immunity,
      immunitySuppressed: p.immunitySuppressed || 0,
      insightPending: p.insightPending || false,
      doubleXpRounds: p.doubleXpRounds || 0,
      shareChance: p.shareChance || 0,
      activePowerups: p.activePowerups || [],
      gender: p.gender,
      genitals: p.genitals || [],
      orientation: p.orientation,
      availableForAllCombos: p.availableForAllCombos,
      connected: p.connected !== false,
      occupied: p.occupied || false,
      backgroundDare: p.backgroundDare ? {
        cardId: p.backgroundDare.card?.id,
        text: p.backgroundDare.card?.text,
        level: p.backgroundDare.card?.level,
        targetId: p.backgroundDare.targetId || null,
        activityId: p.backgroundDare.activityId,
      } : null,
      // limits: NEVER sent
    };
  }
  return {
    code: room.code,
    phase: room.phase,
    paused: room.paused || false,
    hostMode: room.hostMode,
    displayHostId: room.displayHostId,
    players: publicPlayers,
    turnOrder: room.turnOrder,
    currentTurnIndex: room.currentTurnIndex,
    // insightDraws stays server-side — the previews go privately to the performer only
    currentTurn: room.currentTurn ? { ...room.currentTurn, insightDraws: undefined } : null,
    targetingMode: room.targetingMode,
    rouletteMode: room.rouletteMode,
    economyMode: room.economyMode,
    minLevel: room.minLevel ?? 1,
    maxLevel: room.maxLevel ?? 10,
    levelMode: room.levelMode ?? 'locked',
    enabledPowerups: room.enabledPowerups || [],
    // Languages + tags present in the active card pool — drive the setup pickers so
    // players only see what is actually in play (incl. pack tags, minus equipment-filtered).
    // ponytail: recomputed every broadcast (~100 cards, cheap); cache if pools grow huge
    availableLanguages: [...new Set(getRoomCards(room).flatMap(c =>
      (c.text && typeof c.text === 'object') ? Object.keys(c.text) : []))],
    availableTags: [...new Set(getRoomCards(room).flatMap(c => c.tags || []))].sort(),
    customCards: room.customCards || [],
    backgroundActivities: (room.backgroundActivities || []).map(a => ({
      id: a.id,
      performerId: a.performerId,
      targetId: a.targetId || null,
      cardText: a.card?.text,
      cardLevel: a.card?.level,
      cardType: a.card?.type,
    })),
  };
}

// ─── Timer scoring (pure) ─────────────────────────────────────────────────────
function calcTimerPoints(card, elapsedSeconds) {
  if (!card.timerMode || !card.tiers || !card.tiers.length) return card.difficulty;
  if (card.timerMode === 'duration') {
    let achieved = 0;
    for (const tier of card.tiers) {
      if (elapsedSeconds >= tier.seconds) achieved = tier.difficulty;
    }
    return achieved;
  }
  if (card.timerMode === 'speed') {
    const sorted = [...card.tiers].sort((a, b) => a.seconds - b.seconds);
    for (const tier of sorted) {
      if (elapsedSeconds <= tier.seconds) return tier.difficulty;
    }
    return 0;
  }
  return card.difficulty;
}

// ─── Dare completion award (shared by complete-dare + timer resolution) ───────
function awardDareCompletion(room, turn, achievedDifficulty) {
  if (achievedDifficulty === 0) return;
  const performer = room.players[turn.performerId];
  if (!performer) return;

  // calcRewards owns the reward formula — feed it the achieved tier as difficulty.
  const timedDoubleXp = turn.doubleXp || (performer.doubleXpRounds || 0) > 0;
  const { xpEarned, coinRecipients } = calcRewards(
    { ...turn.card, difficulty: achievedDifficulty },
    { type: 'solo', performerId: turn.performerId },
    room.economyMode, timedDoubleXp
  );
  if ((performer.doubleXpRounds || 0) > 0) performer.doubleXpRounds--;
  performer.xp += xpEarned;
  const coinsEarned = coinRecipients[0]?.coins || 0;
  performer.coins += coinsEarned;

  // Duo/target-required timed cards: target also earns coins (full amount each)
  if (turn.card.targetRequired && turn.targetId && turn.targetId !== turn.performerId) {
    const target = room.players[turn.targetId];
    if (target) target.coins += coinsEarned;
  }

  trackLevelClear(performer, turn.card.level);
  console.log(`[xp] ${performer.name} +${xpEarned}xp +${coinsEarned}coins (timed, level ${turn.card.level}, tier ${achievedDifficulty})`);
}

// ─── Socket.io Events ─────────────────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log(`[connect] ${socket.id}`);

  // Host creates a room — passes hostMode: 'display' | 'player'
  socket.on('create-room', ({ hostMode = 'display' } = {}, cb) => {
    // Abuse guard for the public host: global room cap + max 5 new rooms/min per IP.
    // shortcut: in-memory per-process counters, fine for one Railway replica.
    if (Object.keys(rooms).length >= MAX_ROOMS) return cb({ ok: false, error: 'Server is full, try again later' });
    const ip = (socket.handshake.headers['x-forwarded-for'] || socket.handshake.address || '').split(',')[0].trim();
    const hits = (roomCreates[ip] = (roomCreates[ip] || []).filter(t => Date.now() - t < 60000));
    if (hits.length >= 5) return cb({ ok: false, error: 'Too many rooms, wait a minute' });
    hits.push(Date.now());
    const room = createRoom(socket.id, hostMode);
    socket.join(room.code);
    socket.data.roomCode = room.code;
    console.log(`[room] Created ${room.code} by ${socket.id} (${hostMode})`);
    cb({ ok: true, code: room.code, hostMode });
  });

  // Player joins a room
  socket.on('join-room', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room) return cb({ ok: false, error: 'Room not found' });
    if (room.phase === 'game') return cb({ ok: false, error: 'Game already in progress' });
    socket.join(code);
    socket.data.roomCode = code;
    console.log(`[room] ${socket.id} joined ${code}`);
    cb({ ok: true, code });
    io.to(code).emit('room-state', roomPublicState(room));
  });

  // Player submits setup (name, clothingItems, prefs, limits, softLimits, gender, genitals, orientation, language)
  socket.on('player-setup', ({ code, name, emoji, clothing, preferences, limits, limits_soft, gender, genitals, orientation, availableForAllCombos, language }, cb) => {
    const room = getRoom(code);
    if (!room) return cb({ ok: false, error: 'Room not found' });
    const trimmedName = (name || '').trim();
    if (!trimmedName) return cb({ ok: false, error: 'Name is required' });
    const nameTaken = Object.values(room.players).some(p => p.id !== socket.id && p.name === trimmedName);
    if (nameTaken) return cb({ ok: false, error: 'Name already taken — choose a different name' });
    const token = generateToken();
    const emojiIdx = Object.keys(room.players).length % EMOJIS.length;
    const chosenEmoji = (emoji && EMOJIS.includes(emoji)) ? emoji : EMOJIS[emojiIdx];
    room.players[socket.id] = {
      id: socket.id,
      token,
      name: trimmedName,
      emoji: chosenEmoji,
      clothingItems: normalizeClothing(clothing),
      clothingStreak: 0,              // consecutive completed strip cards (pacing guardrail)
      preferences: preferences || [],
      limits: limits || [],           // PRIVATE: never broadcast
      softLimits: limits_soft || [],  // safe to broadcast
      ready: false,
      xp: 0,
      coins: 0,
      currentLevel: 1,
      clearedLevels: [],
      daresCompletedPerLevel: {},
      usedCardIds: new Set(),         // per-player, PRIVATE
      breakSlots: { total: 3, used: 0, parkedDares: [] },
      occupied: false,
      backgroundDare: null,
      immunity: 0,
      immunitySuppressed: 0,          // sabotage: turns with immunity forced to 0
      insightPending: false,          // insight armed — choose truth/dare/duel next turn
      doubleXpRounds: 0,              // double_xp: remaining own turns with 2× XP
      shareChance: 0,                 // share stones: chance a second player joins
      activePowerups: [],
      gender: gender || null,
      genitals: Array.isArray(genitals) ? genitals : [],
      orientation: orientation || 'bi',
      availableForAllCombos: availableForAllCombos || false,
      language: language || 'nl',
      connected: true,
    };
    socket.data.roomCode = code;
    cb({ ok: true, token });
    io.to(code).emit('room-state', roomPublicState(room));
  });

  // Player marks themselves ready
  socket.on('player-ready', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room || !room.players[socket.id]) return cb && cb({ ok: false });
    room.players[socket.id].ready = true;
    cb && cb({ ok: true });
    io.to(code).emit('room-state', roomPublicState(room));
  });

  // Host sets available equipment (before QR lobby, lobby phase only)
  socket.on('set-equipment', ({ code, limits }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false, error: 'Room not found' });
    if (room.host !== socket.id) return cb && cb({ ok: false, error: 'Host only' });
    if (room.phase !== 'lobby') return cb && cb({ ok: false, error: 'Lobby only' });
    room.equipmentLimits = Array.isArray(limits) ? limits.filter(t => typeof t === 'string') : [];
    cb && cb({ ok: true });
  });

  // Host updates game config (lobby: all settings; in-game: all except levelMode)
  socket.on('set-game-config', ({ code, targetingMode, rouletteMode, economyMode, enabledPowerups, minLevel, maxLevel, levelMode }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false, error: 'Room not found' });
    if (room.host !== socket.id) return cb && cb({ ok: false, error: 'Only the host can configure' });
    if (!['lobby', 'game'].includes(room.phase)) return cb && cb({ ok: false, error: 'Game is over' });

    const validTargeting  = ['self', '50-50', 'random'];
    const validRoulette   = ['off', 'plus1', 'block'];
    const validEconomy    = ['schaars', 'gemiddeld', 'overvloedig'];
    const validLevelModes = ['locked', 'free'];
    const validPowerups   = Object.keys(POWERUP_COSTS);

    if (targetingMode && validTargeting.includes(targetingMode))   room.targetingMode = targetingMode;
    if (rouletteMode  && validRoulette.includes(rouletteMode))     room.rouletteMode  = rouletteMode;
    if (economyMode   && validEconomy.includes(economyMode))       room.economyMode   = economyMode;
    if (room.phase === 'lobby' && levelMode && validLevelModes.includes(levelMode)) room.levelMode = levelMode;
    if (minLevel !== undefined) {
      const n = parseInt(minLevel, 10);
      if (n >= 1 && n <= 9) room.minLevel = n;
    }
    if (maxLevel !== undefined) {
      const n = parseInt(maxLevel, 10);
      if (n >= 2 && n <= 10 && n > room.minLevel) room.maxLevel = n;
    }
    if (Array.isArray(enabledPowerups)) {
      room.enabledPowerups = enabledPowerups.filter(p => validPowerups.includes(p));
    }

    cb && cb({ ok: true });
    io.to(code).emit('room-state', roomPublicState(room));
  });

  // Host starts the game
  socket.on('start-game', ({ code, cardPool }, cb) => {
    const room = getRoom(code);
    if (!room) return cb({ ok: false, error: 'Room not found' });
    if (room.host !== socket.id) return cb({ ok: false, error: 'Only the host can start' });
    const playerIds = Object.keys(room.players);
    if (playerIds.length < 2) return cb({ ok: false, error: 'Need at least 2 players' });

    // Accept custom card pool from host's active packages (validated client-side)
    if (Array.isArray(cardPool) && cardPool.length > 0) {
      room.cardPool = cardPool;
      console.log(`[cards] Room ${code} using custom pool: ${cardPool.length} cards`);
    }

    room.phase = 'game';
    room.turnOrder = playerIds.sort(() => Math.random() - 0.5);
    room.currentTurnIndex = -1;
    room.currentTurn = null;
    // Apply minLevel: everyone starts at the configured floor
    const startLevel = room.minLevel ?? 1;
    if (startLevel > 1) {
      playerIds.forEach(id => {
        const p = room.players[id];
        p.currentLevel = startLevel;
        // In free mode we don't need progression tracking; in locked mode pre-clear all prior levels
        if (room.levelMode === 'locked') {
          for (let l = 1; l < startLevel; l++) {
            if (!p.clearedLevels.includes(l)) p.clearedLevels.push(l);
          }
        }
      });
    }
    cb({ ok: true });
    advanceTurn(room);              // kicks off the first turn
  });

  // Player chooses their level for this turn
  socket.on('choose-level', ({ code, level }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false, error: 'Room not found' });
    if (room.paused) return cb && cb({ ok: false, error: 'Game is paused' });
    const player = room.players[socket.id];
    if (!player) return cb && cb({ ok: false, error: 'Player not found' });
    if (room.currentTurn?.performerId !== socket.id) return cb && cb({ ok: false, error: 'Not your turn' });
    touchRoom(room);
    if (room.currentTurn?.phase !== 'choosing') return cb && cb({ ok: false, error: 'Wrong phase' });

    const lvl = parseInt(level, 10);
    if (!lvl || lvl < 1 || lvl > 10) return cb && cb({ ok: false, error: 'Invalid level' });
    if (!canAccessLevel(player, lvl, room)) {
      return cb && cb({ ok: false, error: `Level ${lvl} not yet unlocked` });
    }

    player.currentLevel = lvl;
    // Insight previews were drawn at the old level — redraw at the new one.
    if (room.currentTurn.insightDraws) {
      room.currentTurn.insightDraws = drawInsightPreviews(room, player);
      emitInsightPreview(room, player);
    }
    cb && cb({ ok: true });
    io.to(code).emit('room-state', roomPublicState(room));
  });

  // Performer picks Truth or Dare — card selection with roulette + soft-limit + duel roll
  socket.on('pick-truth-dare', ({ code, choice }, cb) => {
    const room = getRoom(code);
    if (!room || !room.currentTurn) return cb && cb({ ok: false });
    if (room.currentTurn.performerId !== socket.id) return cb && cb({ ok: false, error: 'Not your turn' });
    if (room.currentTurn.phase !== 'choosing') return cb && cb({ ok: false, error: 'Wrong phase' });

    const performer = room.players[socket.id];

    // Insight: armed before the turn → performer may deliberately choose 'duel'.
    const usedInsight = performer.insightPending === true;
    if (!['truth', 'dare'].concat(usedInsight ? ['duel'] : []).includes(choice)) {
      return cb && cb({ ok: false, error: 'Invalid choice' });
    }
    if (usedInsight) performer.insightPending = false;

    // Immunity roll — AFTER this the card is still selected and shown, so an immune
    // player can choose to pass, do it anyway, or deal it away with force_swap.
    let immuneProc = false;
    if ((performer.immunitySuppressed || 0) > 0) {
      performer.immunitySuppressed--;            // sabotage: no roll this turn
    } else if (applyImmunity(performer)) {
      immuneProc = true;
      io.to(code).emit('toast', { msg: `🛡️ ${performer.name} is immune this round!` });
    }

    // The pre-drawn insight cards (if armed) — the performer READ these; serve exactly them.
    const insightDraws = usedInsight ? room.currentTurn.insightDraws : null;
    delete room.currentTurn.insightDraws;

    let effectiveLevel = performer.currentLevel || 1;
    let rouletteUpgrade = false;

    // plus1 roulette: 20% chance of bumping level, never to 10.
    // Skipped with insight — you picked a card you already read; no bait-and-switch.
    if (room.rouletteMode === 'plus1' && !usedInsight && Math.random() < 0.2) {
      const bumped = effectiveLevel + 1;
      if (bumped < 10 && canAccessLevel(performer, bumped, room)) {
        effectiveLevel = bumped;
        rouletteUpgrade = true;
      }
    }

    const scMode = room.rouletteMode === 'block' ? 'block' : 'off';

    // targetingMode decides self vs. other; the actual PB is drawn AFTER card selection
    // (only for the 'other' branch). We pass selectCard ALL valid candidates so it only
    // serves a target-required card when at least one candidate passes the target checks.
    const candidates = connectedCandidates(room, socket.id);
    let allowOther;
    if (room.targetingMode === 'self')        allowOther = false;
    else if (room.targetingMode === 'random') allowOther = true;
    else                                       allowOther = Math.random() < 0.5; // 50-50
    // A deliberate (insight) duel always needs opponents, whatever the targeting roll says.
    const candidatePool = ((allowOther || choice === 'duel') && candidates.length > 0) ? candidates : [];

    // Duel: deliberate via insight, or 25% surprise roll on 'dare' (insight suppresses
    // the surprise — you chose dare on purpose). Immune players never land in a duel.
    const wantDuel = choice === 'duel' ||
      (choice === 'dare' && !usedInsight && Math.random() < 0.25);
    if (!immuneProc && wantDuel && candidatePool.length > 0) {
      const duelResult = (insightDraws?.duel?.card) ? insightDraws.duel : selectCard(
        getRoomCards(room), 'duel', performer, candidatePool, effectiveLevel,
        performer.usedCardIds, { rouletteMode: scMode }
      );
      if (duelResult.card) {
        performer.usedCardIds.add(duelResult.card.id);
        const served = prepareServedCard(room, room.currentTurn, performer, duelResult);
        room.currentTurn.choice          = 'dare';
        room.currentTurn.card            = served;
        room.currentTurn.phase           = 'duel';
        room.currentTurn.recycled        = duelResult.recycled;
        room.currentTurn.softFlagged     = false;
        room.currentTurn.rouletteUpgrade = rouletteUpgrade;
        room.currentTurn.attribution     = { type: 'duel', performerId: socket.id, targetId: room.currentTurn.targetId };
        room.currentTurn.duelAutoWinnerId = null;
        cb && cb({ ok: true, isDuel: true });
        io.to(code).emit('room-state', roomPublicState(room));
        return;
      }
    }

    // Insight-forced duel with no duel card available falls back to a normal dare.
    const soloChoice = choice === 'duel' ? 'dare' : choice;

    // With insight, serve the exact card the performer previewed.
    const sel = (insightDraws?.[soloChoice]?.card) ? insightDraws[soloChoice] : selectCard(
      getRoomCards(room), soloChoice, performer, candidatePool, effectiveLevel,
      performer.usedCardIds, { rouletteMode: scMode }
    );

    if (!sel.card) {
      cb && cb({ ok: false, error: 'No valid card found for your level and limits. Try a lower level or adjust your limits in setup.' });
      return;
    }

    performer.usedCardIds.add(sel.card.id);

    const served = prepareServedCard(room, room.currentTurn, performer, sel);

    // Share stone: chance that a second player must perform the card too.
    // Safety: partner must not have a hard limit against the card's tags.
    let sharedWithId = null;
    if (!immuneProc && (performer.shareChance || 0) > 0 && Math.random() < performer.shareChance) {
      const partners = connectedCandidates(room, socket.id).filter(c =>
        c.id !== room.currentTurn.targetId &&
        !(sel.card.tags || []).some(t => (c.limits || []).includes(t)));
      if (partners.length > 0) {
        sharedWithId = partners[Math.floor(Math.random() * partners.length)].id;
      }
    }

    room.currentTurn.choice          = soloChoice;
    room.currentTurn.card            = served;
    room.currentTurn.phase           = 'showing';
    room.currentTurn.recycled        = sel.recycled;
    room.currentTurn.softFlagged     = sel.softFlagged;
    room.currentTurn.rouletteUpgrade = rouletteUpgrade;
    room.currentTurn.immuneProc      = immuneProc;
    room.currentTurn.sharedWithId    = sharedWithId;
    room.currentTurn.attribution     = sharedWithId
      ? { type: 'shared', performerId: socket.id, sharedWithId }
      : { type: 'solo', performerId: socket.id };
    room.currentTurn.timer           = (served && served.timerMode) ? { state: 'idle' } : null;

    if (sharedWithId) {
      const partner = room.players[sharedWithId];
      io.to(code).emit('toast', { msg: `🤝 Shared! ${partner?.name || 'Someone'} joins ${performer.name}'s card!` });
    }

    cb && cb({ ok: true, recycled: sel.recycled, softFlagged: sel.softFlagged, rouletteUpgrade });
    io.to(code).emit('room-state', roomPublicState(room));
  });

  // Immune performer chooses to pass the shown card — no rewards, turn advances.
  socket.on('immune-pass', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room || room.phase !== 'game') return cb && cb({ ok: false });
    const turn = room.currentTurn;
    if (!turn || turn.phase !== 'showing' || !turn.immuneProc) {
      return cb && cb({ ok: false, error: 'Not immune this turn' });
    }
    if (turn.performerId !== socket.id) return cb && cb({ ok: false, error: 'Not your turn' });
    cb && cb({ ok: true });
    advanceTurn(room);
  });

  // Performer (or the player a card was dealt to) marks it complete — award, auto-advance
  socket.on('complete-dare', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false });
    if (room.paused) return cb && cb({ ok: false, error: 'Game is paused' });
    const turn = room.currentTurn;
    if (!turn || turn.phase !== 'showing') return cb && cb({ ok: false, error: 'Wrong phase' });
    // XP always goes to the turn-holder; a dealt card may be confirmed by its executor.
    const performer = room.players[turn.performerId];
    if (!performer) return cb && cb({ ok: false });
    if (socket.id !== turn.performerId && socket.id !== turn.dealtToId) {
      return cb && cb({ ok: false, error: 'Not your turn' });
    }
    touchRoom(room);
    const card = turn.card;
    if (!card) return cb && cb({ ok: false });

    const doubleXp = turn.doubleXp || (performer.doubleXpRounds || 0) > 0;
    const { xpEarned, coinRecipients } = calcRewards(
      card, turn.attribution, room.economyMode, doubleXp
    );
    if ((performer.doubleXpRounds || 0) > 0) performer.doubleXpRounds--;

    performer.xp += xpEarned;

    for (const { id, coins } of coinRecipients) {
      if (room.players[id]) room.players[id].coins += coins;
    }

    const coinsEarned = coinRecipients.find(r => r.id === socket.id)?.coins || 0;

    trackLevelClear(performer, card.level);

    // Clothing removal + strip-streak pacing — consumed on COMPLETION only.
    applyClothingCompletion(room, room.currentTurn, performer);

    console.log(`[xp] ${performer.name} +${xpEarned}xp +${coinsEarned}coins (level ${card.level})`);
    cb && cb({ ok: true, xpEarned, coinsEarned });

    // Auto-advance after brief reward pause
    setTimeout(() => {
      if (!rooms[room.code] || room.phase !== 'game') return;
      advanceTurn(room);
    }, 1500);
  });

  // Player-choice clothing removal: the performer (or, for {{ct}} cards, the target
  // actor) removes a still-on garment. Never removes an already-removed item twice.
  socket.on('remove-clothing', ({ code, itemKey }, cb) => {
    const room = getRoom(code);
    if (!room || room.phase !== 'game') return cb && cb({ ok: false });
    const turn = room.currentTurn;
    if (!turn || turn.phase !== 'showing') return cb && cb({ ok: false, error: 'Wrong phase' });
    if (!isClothingRemovalCard(turn.card)) return cb && cb({ ok: false, error: 'Not a clothing card' });

    // Owner is whose wardrobe loses the item (performer for {{c}}/player-choice, target for {{ct}}).
    const ownerId = turn.clothingOwner === 'target' ? turn.targetId : turn.performerId;
    const owner   = room.players[ownerId];
    // Only the performer or the drawn target (the actor) may trigger the removal.
    if (socket.id !== turn.performerId && socket.id !== turn.targetId) {
      return cb && cb({ ok: false, error: 'Not part of this card' });
    }
    if (!owner) return cb && cb({ ok: false, error: 'No clothing owner' });
    if (!markClothingRemoved(owner, itemKey)) {
      return cb && cb({ ok: false, error: 'Item not available' });
    }
    cb && cb({ ok: true });
    io.to(code).emit('room-state', roomPublicState(room));
  });

  // ─── Timer state machine ──────────────────────────────────────────────────────
  socket.on('start-timer', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false });
    const turn = room.currentTurn;
    if (!turn || !turn.timer || turn.timer.state !== 'idle') return cb && cb({ ok: false, error: 'Not ready' });
    if (socket.id !== turn.performerId && socket.id !== room.host && socket.id !== room.displayHostId)
      return cb && cb({ ok: false, error: 'Not performer' });

    turn.timer = { state: 'countdown', countdownValue: 3 };
    cb && cb({ ok: true });
    io.to(code).emit('room-state', roomPublicState(room));

    setTimeout(() => {
      if (room.currentTurn !== turn) return;
      turn.timer.countdownValue = 2;
      io.to(code).emit('room-state', roomPublicState(room));
    }, 1000);
    setTimeout(() => {
      if (room.currentTurn !== turn) return;
      turn.timer.countdownValue = 1;
      io.to(code).emit('room-state', roomPublicState(room));
    }, 2000);
    setTimeout(() => {
      if (room.currentTurn !== turn) return;
      turn.timer = { state: 'running', startedAt: Date.now() };
      io.to(code).emit('room-state', roomPublicState(room));
    }, 3000);
  });

  socket.on('stop-timer', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false });
    const turn = room.currentTurn;
    if (!turn || !turn.timer || turn.timer.state !== 'running')
      return cb && cb({ ok: false, error: 'Timer not running' });
    if (socket.id !== turn.performerId) return cb && cb({ ok: false, error: 'Not performer' });

    const raw = (Date.now() - turn.timer.startedAt) / 1000;
    const elapsedSeconds = Math.max(0, raw - 2);
    const achievedDifficulty = calcTimerPoints(turn.card, elapsedSeconds);
    turn.timer = { state: 'stopped', elapsedSeconds, achievedDifficulty };
    cb && cb({ ok: true });
    io.to(code).emit('room-state', roomPublicState(room));
  });


  socket.on('accept-timer-result', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false });
    const turn = room.currentTurn;
    if (!turn || !turn.timer || turn.timer.state !== 'stopped')
      return cb && cb({ ok: false, error: 'No result to accept' });
    if (socket.id !== turn.performerId) return cb && cb({ ok: false, error: 'Not performer' });

    awardDareCompletion(room, turn, turn.timer.achievedDifficulty);
    turn.timer.state = 'resolved';
    cb && cb({ ok: true });
    io.to(code).emit('room-state', roomPublicState(room));
    setTimeout(() => advanceTurn(room), 1500);
  });

  socket.on('dispute-timer-result', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false });
    const turn = room.currentTurn;
    if (!turn || !turn.timer || turn.timer.state !== 'stopped')
      return cb && cb({ ok: false, error: 'Nothing to dispute' });
    if (socket.id !== turn.performerId) return cb && cb({ ok: false, error: 'Not performer' });

    turn.timer.state = 'disputed';
    cb && cb({ ok: true });
    io.to(code).emit('room-state', roomPublicState(room));
  });

  socket.on('quit-timer', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false });
    const turn = room.currentTurn;
    if (!turn || !turn.timer) return cb && cb({ ok: false, error: 'No timer active' });
    if (socket.id !== turn.performerId) return cb && cb({ ok: false, error: 'Not performer' });

    turn.timer = { state: 'resolved' };
    cb && cb({ ok: true });
    io.to(code).emit('room-state', roomPublicState(room));
    setTimeout(() => advanceTurn(room), 1500);
  });

  socket.on('host-award-timer-tier', ({ code, difficulty }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false });
    if (socket.id !== room.host && socket.id !== room.displayHostId)
      return cb && cb({ ok: false, error: 'Host only' });
    const turn = room.currentTurn;
    if (!turn || !turn.card || !turn.card.timerMode)
      return cb && cb({ ok: false, error: 'Not a timed card' });
    if (![0, 1, 2, 3].includes(difficulty)) return cb && cb({ ok: false, error: 'Invalid tier' });

    awardDareCompletion(room, turn, difficulty);
    turn.timer = { state: 'resolved', achievedDifficulty: difficulty };
    cb && cb({ ok: true });
    io.to(code).emit('room-state', roomPublicState(room));
    setTimeout(() => advanceTurn(room), 1500);
  });


  // Park a dare — consumes a break slot, no XP awarded
  socket.on('use-break-slot', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false });
    const performer = room.players[socket.id];
    if (!performer) return cb && cb({ ok: false });

    const turn = room.currentTurn;
    if (!turn || turn.phase !== 'showing' || turn.choice !== 'dare') {
      return cb && cb({ ok: false, error: 'Can only park dares' });
    }
    if (turn.performerId !== socket.id) return cb && cb({ ok: false, error: 'Not your turn' });

    const card = turn.card;
    if (!card) return cb && cb({ ok: false });

    if (performer.breakSlots.used >= performer.breakSlots.total) {
      // All slots full — loss condition
      room.currentTurn.phase = 'loss';
      io.to(code).emit('room-state', roomPublicState(room));
      return cb && cb({ ok: false, error: 'No break slots remaining — you lose!' });
    }

    performer.breakSlots.used++;
    performer.breakSlots.parkedDares.push({
      cardId: card.id,
      level: card.level,
      difficulty: card.difficulty || 1,
      text: card.text,
      xpPenalty: card.level * (card.difficulty || 1),
    });

    const slotsRemaining = performer.breakSlots.total - performer.breakSlots.used;
    cb && cb({ ok: true, slotsRemaining });
    io.to(socket.id).emit('toast', { msg: `🅿️ Dare parked — ${slotsRemaining} slot${slotsRemaining !== 1 ? 's' : ''} left` });
    setTimeout(() => advanceTurn(room), 1800);
  });

  // Replay a previously parked dare (on own turn, choosing phase)
  socket.on('replay-parked-dare', ({ code, cardId }, cb) => {
    const room = getRoom(code);
    if (!room || room.phase !== 'game') return cb && cb({ ok: false });
    const performer = room.players[socket.id];
    if (!performer) return cb && cb({ ok: false });

    if (room.currentTurn?.performerId !== socket.id) return cb && cb({ ok: false, error: 'Not your turn' });
    if (room.currentTurn?.phase !== 'choosing') return cb && cb({ ok: false, error: 'Wrong phase' });

    const parkedIdx = performer.breakSlots.parkedDares.findIndex(d => d.cardId === cardId);
    if (parkedIdx === -1) return cb && cb({ ok: false, error: 'Parked dare not found' });

    const parked = performer.breakSlots.parkedDares.splice(parkedIdx, 1)[0];
    performer.breakSlots.used = Math.max(0, performer.breakSlots.used - 1);

    // Reconstruct card from room pool (for full card object)
    const card = getRoomCards(room).find(c => c.id === parked.cardId) || {
      id: parked.cardId, type: 'dare', level: parked.level,
      difficulty: parked.difficulty, text: parked.text, tags: [],
    };

    room.currentTurn.choice          = 'dare';
    room.currentTurn.card            = card;
    room.currentTurn.phase           = 'showing';
    room.currentTurn.recycled        = false;
    room.currentTurn.softFlagged     = false;
    room.currentTurn.rouletteUpgrade = false;
    room.currentTurn.attribution     = { type: 'solo', performerId: socket.id };
    room.currentTurn.timer           = (card && card.timerMode) ? { state: 'idle' } : null;

    cb && cb({ ok: true });
    io.to(code).emit('room-state', roomPublicState(room));
  });

  // Respin for soft-flagged card — draw from level+1 (capped at unlocked max)
  socket.on('respin-card', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room || room.phase !== 'game') return cb && cb({ ok: false });
    if (room.currentTurn?.performerId !== socket.id) return cb && cb({ ok: false, error: 'Not your turn' });
    if (room.currentTurn?.phase !== 'showing') return cb && cb({ ok: false, error: 'Wrong phase' });

    const performer = room.players[socket.id];
    const choice = room.currentTurn.choice;
    const candidatePool = connectedCandidates(room, socket.id);

    const currentLevel = performer.currentLevel || 1;
    const maxLevel = maxUnlockedLevel(performer, room);
    // Try level+1, capped at maxLevel; if already at max, stay at same level
    const respinLevel = Math.min(currentLevel + 1, maxLevel);

    const sel = selectCard(
      getRoomCards(room), choice, performer, candidatePool, respinLevel,
      performer.usedCardIds,
      { rouletteMode: 'off' }
    );

    if (sel.card) performer.usedCardIds.add(sel.card.id);

    const respinServed = sel.card ? prepareServedCard(room, room.currentTurn, performer, sel) : null;
    room.currentTurn.card        = respinServed;
    room.currentTurn.recycled    = sel.recycled;
    room.currentTurn.softFlagged = sel.softFlagged;
    room.currentTurn.rouletteUpgrade = false;
    room.currentTurn.timer       = (respinServed && respinServed.timerMode) ? { state: 'idle' } : null;

    cb && cb({ ok: true });
    io.to(code).emit('room-state', roomPublicState(room));
  });

  // End the game — apply XP penalties for parked dares
  socket.on('end-game', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false });
    if (room.host !== socket.id) return cb && cb({ ok: false, error: 'Only host can end game' });

    // Apply XP penalties for all still-parked dares
    for (const player of Object.values(room.players)) {
      const penalty = player.breakSlots.parkedDares.reduce((sum, d) => sum + d.xpPenalty, 0);
      player.xp = Math.max(0, player.xp - penalty);
      player.breakSlots.parkedDares = [];
    }

    room.phase = 'ended';
    cb && cb({ ok: true });
    io.to(code).emit('room-state', roomPublicState(room));
  });

  // Pause / resume — host only
  socket.on('pause-game', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false });
    if (room.host !== socket.id && room.displayHostId !== socket.id) return cb && cb({ ok: false, error: 'Host only' });
    room.paused = true;
    cb && cb({ ok: true });
    io.to(code).emit('room-state', roomPublicState(room));
  });

  socket.on('resume-game', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false });
    if (room.host !== socket.id && room.displayHostId !== socket.id) return cb && cb({ ok: false, error: 'Host only' });
    room.paused = false;
    touchRoom(room);
    cb && cb({ ok: true });
    io.to(code).emit('room-state', roomPublicState(room));
    // If game was mid-spin when paused, nudge the turn forward
    if (room.phase === 'game' && room.currentTurn?.phase === 'spinning') {
      advanceTurn(room);
    }
  });

  // Activity ping — player confirms they're still there (dismisses inactivity warning)
  socket.on('activity-ping', ({ code }) => {
    const room = getRoom(code);
    if (room) touchRoom(room);
  });

  // Stop server — host only, graceful shutdown
  socket.on('stop-server', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false });
    if (room.host !== socket.id && room.displayHostId !== socket.id) return cb && cb({ ok: false, error: 'Host only' });
    cb && cb({ ok: true });
    io.emit('server-stopping');
    console.log('[server] Host requested shutdown — exiting.');
    setTimeout(() => process.exit(0), 2000);
  });

  // Restart game — keep identity, reset progression
  socket.on('restart-game', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false });
    if (room.host !== socket.id) return cb && cb({ ok: false, error: 'Only host can restart' });

    room.backgroundActivities = [];

    for (const player of Object.values(room.players)) {
      player.xp = 0;
      player.coins = 0;
      player.currentLevel = 1;
      player.clearedLevels = [];
      player.daresCompletedPerLevel = {};
      player.usedCardIds = new Set();
      player.breakSlots = { total: 3, used: 0, parkedDares: [] };
      player.occupied = false;
      player.backgroundDare = null;
      player.immunity = 0;
      player.immunitySuppressed = 0;
      player.insightPending = false;
      player.doubleXpRounds = 0;
      player.shareChance = 0;
      player.activePowerups = [];
      player.ready = false;
      player.clothingStreak = 0;
      // Restore wardrobe (setup is kept, but removed garments come back for a fresh game).
      if (Array.isArray(player.clothingItems)) player.clothingItems.forEach(c => { c.removed = false; });
    }

    room.phase = 'lobby';
    room.turnOrder = [];
    room.currentTurnIndex = -1;
    room.currentTurn = null;

    cb && cb({ ok: true });
    io.to(code).emit('room-state', roomPublicState(room));
  });

  // ─── Custom card management (host-only, lobby phase) ─────────────────────────

  socket.on('add-custom-card', ({ code, card }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false });
    if (socket.id !== room.host && socket.id !== room.displayHostId)
      return cb && cb({ ok: false, error: 'Host only' });
    if (room.phase !== 'lobby')
      return cb && cb({ ok: false, error: 'Can only edit cards in lobby' });

    // Validate required fields
    if (!card || !card.type || !card.text || card.level == null || card.difficulty == null)
      return cb && cb({ ok: false, error: 'Missing required card fields' });
    if (!['truth','dare'].includes(card.type))
      return cb && cb({ ok: false, error: 'Invalid type' });
    if (card.level < 1 || card.level > 10) return cb && cb({ ok: false, error: 'Invalid level' });
    if (![1,2,3].includes(card.difficulty)) return cb && cb({ ok: false, error: 'Invalid difficulty' });

    const newCard = {
      id: 'custom-' + Date.now(),
      type: card.type,
      level: Number(card.level),
      difficulty: Number(card.difficulty),
      text: typeof card.text === 'object' ? card.text : { nl: card.text, en: card.text },
      tags: Array.isArray(card.tags) ? card.tags : [],
      genderRequired: card.genderRequired || null,
      targetGenderRequired: card.targetGenderRequired || null,
      orientationMatters: card.orientationMatters || false,
      targetRequired: card.targetRequired || false,
      performerGenitals: card.performerGenitals || null,
      targetGenitals: card.targetGenitals || null,
      timerMode: card.timerMode || null,
      tiers: Array.isArray(card.tiers) ? card.tiers : undefined,
    };
    if (!newCard.timerMode) delete newCard.tiers;

    room.customCards.push(newCard);
    cb && cb({ ok: true, card: newCard });
    io.to(code).emit('room-state', roomPublicState(room));
  });

  socket.on('edit-custom-card', ({ code, card }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false });
    if (socket.id !== room.host && socket.id !== room.displayHostId)
      return cb && cb({ ok: false, error: 'Host only' });
    if (room.phase !== 'lobby')
      return cb && cb({ ok: false, error: 'Can only edit cards in lobby' });
    if (!card || !card.id) return cb && cb({ ok: false, error: 'Missing card id' });

    const idx = room.customCards.findIndex(c => c.id === card.id);
    if (idx === -1) return cb && cb({ ok: false, error: 'Card not found' });

    room.customCards[idx] = {
      ...room.customCards[idx],
      type: card.type || room.customCards[idx].type,
      level: Number(card.level) || room.customCards[idx].level,
      difficulty: Number(card.difficulty) || room.customCards[idx].difficulty,
      text: card.text || room.customCards[idx].text,
      tags: Array.isArray(card.tags) ? card.tags : room.customCards[idx].tags,
      genderRequired: card.genderRequired !== undefined ? card.genderRequired : room.customCards[idx].genderRequired,
      targetGenderRequired: card.targetGenderRequired !== undefined ? card.targetGenderRequired : room.customCards[idx].targetGenderRequired,
      orientationMatters: card.orientationMatters !== undefined ? card.orientationMatters : room.customCards[idx].orientationMatters,
      targetRequired: card.targetRequired !== undefined ? card.targetRequired : room.customCards[idx].targetRequired,
      timerMode: card.timerMode !== undefined ? card.timerMode : room.customCards[idx].timerMode,
      tiers: Array.isArray(card.tiers) ? card.tiers : room.customCards[idx].tiers,
    };
    if (!room.customCards[idx].timerMode) delete room.customCards[idx].tiers;

    cb && cb({ ok: true, card: room.customCards[idx] });
    io.to(code).emit('room-state', roomPublicState(room));
  });

  socket.on('delete-custom-card', ({ code, cardId }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false });
    if (socket.id !== room.host && socket.id !== room.displayHostId)
      return cb && cb({ ok: false, error: 'Host only' });
    if (room.phase !== 'lobby')
      return cb && cb({ ok: false, error: 'Can only edit cards in lobby' });

    const before = room.customCards.length;
    room.customCards = room.customCards.filter(c => c.id !== cardId);
    if (room.customCards.length === before) return cb && cb({ ok: false, error: 'Card not found' });

    cb && cb({ ok: true });
    io.to(code).emit('room-state', roomPublicState(room));
  });

  socket.on('save-cards-to-file', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false });
    if (socket.id !== room.host && socket.id !== room.displayHostId)
      return cb && cb({ ok: false, error: 'Host only' });
    if (room.phase !== 'lobby')
      return cb && cb({ ok: false, error: 'Can only save cards in lobby' });
    if (!room.customCards || room.customCards.length === 0)
      return cb && cb({ ok: false, error: 'No custom cards to save' });

    const filePath = path.join(__dirname, 'data', 'dares.json');

    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      // dares.json has structure { cards: [...] }
      const existingCards = Array.isArray(parsed) ? parsed : (parsed.cards || []);
      const existingIds = new Set(existingCards.map(c => c.id));
      const toAdd = room.customCards.filter(c => !existingIds.has(c.id));
      if (toAdd.length === 0) return cb && cb({ ok: true, saved: 0 });
      const updatedCards = [...existingCards, ...toAdd];
      // Write back preserving the { cards: [...] } structure
      const output = Array.isArray(parsed) ? updatedCards : { ...parsed, cards: updatedCards };
      fs.writeFileSync(filePath, JSON.stringify(output, null, 2), 'utf8');
      // Mutate ALL_CARDS so new cards are available in the next game without restart
      toAdd.forEach(c => ALL_CARDS.push(c));
      cb && cb({ ok: true, saved: toAdd.length });
    } catch (e) {
      cb && cb({ ok: false, error: 'File write failed: ' + e.message });
    }
  });

  // ─── Duel resolution (host-only) ─────────────────────────────────────────────
  socket.on('resolve-duel', ({ code, winnerId }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false });

    const hostConnected = (room.host && room.players[room.host]?.connected) ||
                          (room.displayHostId && room.players[room.displayHostId]?.connected);
    const callerIsHost  = socket.id === room.host || socket.id === room.displayHostId;

    // Allow any connected player to resolve if the host is absent (disconnected)
    if (!callerIsHost && hostConnected) {
      return cb && cb({ ok: false, error: 'Host only' });
    }

    if (room.phase !== 'game') return cb && cb({ ok: false, error: 'Not in game' });
    if (room.currentTurn?.phase !== 'duel') return cb && cb({ ok: false, error: 'Not in duel phase' });

    const turn = room.currentTurn;
    // Prevent a participant from resolving their own duel (unless they are the host acting as neutral arbiter)
    const isHost = callerIsHost;
    if (!isHost && hostConnected && (socket.id === turn.performerId || socket.id === turn.targetId)) {
      return cb && cb({ ok: false, error: 'Duel participants cannot resolve the duel' });
    }
    const actualWinnerId = turn.duelAutoWinnerId || winnerId;
    const performerId    = turn.attribution?.performerId || turn.performerId;
    const targetId       = turn.attribution?.targetId    || turn.targetId;
    const loserId        = actualWinnerId === performerId ? targetId : performerId;

    const performer = room.players[performerId];
    const winner    = room.players[actualWinnerId];

    // XP always goes to performer (turn-holder), coins to winner
    const duelDoubleXp = turn.doubleXp || (performer?.doubleXpRounds || 0) > 0;
    const { xpEarned, coinRecipients } = calcRewards(
      turn.card,
      { type: 'duel', winnerId: actualWinnerId },
      room.economyMode,
      duelDoubleXp
    );
    if (performer && (performer.doubleXpRounds || 0) > 0) performer.doubleXpRounds--;

    if (performer) performer.xp += xpEarned;
    for (const { id, coins } of coinRecipients) {
      if (room.players[id]) room.players[id].coins += coins;
    }

    if (performer) trackLevelClear(performer, turn.card.level);

    const winnerName = winner?.name || 'Someone';
    io.to(code).emit('toast', { msg: `🏆 ${winnerName} won the duel!` });

    // Pick a small forfeit dare for the loser
    const loser = room.players[loserId];
    let forfeitCard = null;
    if (loser) {
      const forfeitLevel = Math.max(1, Math.min(3, Math.ceil(turn.card.level / 3)));
      const fr = selectCard(getRoomCards(room), 'dare', loser, null, forfeitLevel, loser.usedCardIds, { rouletteMode: 'off' });
      if (fr.card && fr.card.type === 'dare') {
        forfeitCard = fr.card;
        loser.usedCardIds.add(forfeitCard.id);
      }
    }

    if (forfeitCard && loser) {
      turn.phase  = 'duel-forfeit';
      turn.forfeit = { playerId: loserId, card: forfeitCard };
      cb && cb({ ok: true });
      io.to(code).emit('room-state', roomPublicState(room));
    } else {
      turn.phase = 'showing'; // brief resolved state before advance
      cb && cb({ ok: true });
      io.to(code).emit('room-state', roomPublicState(room));
      setTimeout(() => {
        if (!rooms[room.code] || room.phase !== 'game') return;
        advanceTurn(room);
      }, 1500);
    }
  });

  // Loser (or host) confirms forfeit dare is done — advance turn
  socket.on('complete-forfeit', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room || room.phase !== 'game') return cb && cb({ ok: false });
    if (room.currentTurn?.phase !== 'duel-forfeit') return cb && cb({ ok: false, error: 'Not in forfeit phase' });

    const forfeit = room.currentTurn.forfeit;
    if (!forfeit) return cb && cb({ ok: false });

    const isLoser   = socket.id === forfeit.playerId;
    const isHost    = socket.id === room.host || socket.id === room.displayHostId;
    if (!isLoser && !isHost) return cb && cb({ ok: false, error: 'Not authorized' });

    cb && cb({ ok: true });
    setTimeout(() => {
      if (!rooms[room.code] || room.phase !== 'game') return;
      advanceTurn(room);
    }, 1500);
  });

  // ─── Power-up shop ────────────────────────────────────────────────────────────
  socket.on('buy-powerup', ({ code, powerupId }, cb) => {
    const room = getRoom(code);
    if (!room) return cb && cb({ ok: false });
    if (room.phase !== 'game') return cb && cb({ ok: false, error: 'Game not in progress' });

    const player = room.players[socket.id];
    if (!player) return cb && cb({ ok: false });

    const cost = POWERUP_COSTS[powerupId];
    if (!cost) return cb && cb({ ok: false, error: 'Unknown powerup' });
    if (!(room.enabledPowerups || []).includes(powerupId)) {
      return cb && cb({ ok: false, error: 'Powerup not enabled' });
    }
    // Keep the game moving: buying only BETWEEN your turns; on your turn you activate.
    if (room.currentTurn?.performerId === socket.id) {
      return cb && cb({ ok: false, error: "It's your turn — you can activate power-ups, not buy them" });
    }
    if (player.coins < cost) return cb && cb({ ok: false, error: 'Not enough coins' });

    player.coins -= cost;
    player.activePowerups.push(powerupId);
    cb && cb({ ok: true, coins: player.coins });
    io.to(code).emit('room-state', roomPublicState(room));
  });

  socket.on('use-powerup', ({ code, powerupId, targetId: puTargetId }, cb) => {
    const room = getRoom(code);
    if (!room || room.phase !== 'game') return cb && cb({ ok: false });

    const player = room.players[socket.id];
    if (!player) return cb && cb({ ok: false });

    const idx = player.activePowerups.indexOf(powerupId);
    if (idx === -1) return cb && cb({ ok: false, error: 'Powerup not in inventory' });

    const turn = room.currentTurn;

    // Per-powerup validation and effect
    if (powerupId === 'skip') {
      if (turn?.performerId !== socket.id) return cb && cb({ ok: false, error: 'Not your turn' });
      if (turn?.phase !== 'showing') return cb && cb({ ok: false, error: 'Can only skip on card screen' });
      player.activePowerups.splice(idx, 1);
      cb && cb({ ok: true });
      advanceTurn(room);
      return;
    }

    if (powerupId === 'immunity_stone') {
      player.immunity = Math.min(1, player.immunity + 0.02);
      player.activePowerups.splice(idx, 1);
      cb && cb({ ok: true, immunity: player.immunity });
      io.to(code).emit('room-state', roomPublicState(room));
      return;
    }

    if (powerupId === 'force_swap') {
      // Deal your card to another player: they perform it and earn the coins,
      // you keep the XP. Also the escape hatch when your immunity procs.
      if (turn?.performerId !== socket.id) return cb && cb({ ok: false, error: 'Not your turn' });
      if (turn?.phase !== 'showing') return cb && cb({ ok: false, error: 'Only on the card screen' });
      if (turn.dealtToId) return cb && cb({ ok: false, error: 'Card already dealt' });
      if (turn.card?.timerMode) return cb && cb({ ok: false, error: 'Timed cards cannot be dealt' });
      if (isClothingRemovalCard(turn.card)) return cb && cb({ ok: false, error: 'Clothing cards cannot be dealt' });
      const dealTarget = room.players[puTargetId];
      if (!dealTarget || dealTarget.connected === false || dealTarget.occupied) {
        return cb && cb({ ok: false, error: 'Target not available' });
      }
      if (puTargetId === socket.id || puTargetId === turn.targetId) {
        return cb && cb({ ok: false, error: 'Pick a different player' });
      }
      if (!canPerformCard(turn.card, dealTarget)) {
        return cb && cb({ ok: false, error: `Card conflicts with ${dealTarget.name}'s limits` });
      }
      turn.dealtToId   = puTargetId;
      turn.immuneProc  = false;   // dealing resolves the immunity proc
      turn.attribution = { type: 'dealt', performerId: socket.id, executorId: puTargetId };
      player.activePowerups.splice(idx, 1);
      cb && cb({ ok: true });
      io.to(code).emit('toast', { msg: `🔀 ${player.name} dealt the card to ${dealTarget.name}!` });
      io.to(code).emit('room-state', roomPublicState(room));
      return;
    }

    if (powerupId === 'double_xp') {
      // Buff: 2× XP for your next 3 turns (counting the current one if active).
      player.doubleXpRounds = 3;
      player.activePowerups.splice(idx, 1);
      cb && cb({ ok: true, rounds: 3 });
      io.to(code).emit('room-state', roomPublicState(room));
      return;
    }

    if (powerupId === 'insight') {
      // Pre-play only: arms before your turn; on your turn you choose truth/dare/duel.
      if (turn?.performerId === socket.id) {
        return cb && cb({ ok: false, error: 'Play Insight BEFORE your turn — it arms for your next one' });
      }
      if (player.insightPending) return cb && cb({ ok: false, error: 'Insight already armed' });
      player.insightPending = true;
      player.activePowerups.splice(idx, 1);
      cb && cb({ ok: true });
      io.to(code).emit('room-state', roomPublicState(room));
      return;
    }

    if (powerupId === 'sabotage') {
      const target = room.players[puTargetId];
      if (!target) return cb && cb({ ok: false, error: 'Target not found' });
      if (puTargetId === socket.id) return cb && cb({ ok: false, error: 'Cannot sabotage yourself' });
      target.immunitySuppressed = 5;   // immunity forced to 0 for their next 5 turns
      player.activePowerups.splice(idx, 1);
      cb && cb({ ok: true });
      io.to(code).emit('room-state', roomPublicState(room));
      return;
    }

    if (powerupId === 'share') {
      // Stone: +5% chance (stackable) that a second player must join your card.
      player.shareChance = Math.min(1, Math.round(((player.shareChance || 0) + 0.05) * 100) / 100);
      player.activePowerups.splice(idx, 1);
      cb && cb({ ok: true, shareChance: player.shareChance });
      io.to(code).emit('room-state', roomPublicState(room));
      return;
    }

    if (powerupId === 'auto_win_duel') {
      if (turn?.performerId !== socket.id) return cb && cb({ ok: false, error: 'Not your turn' });
      if (turn?.phase !== 'duel') {
        return cb && cb({ ok: false, error: 'Auto-win only usable during a duel' });
      }
      turn.duelAutoWinnerId = socket.id;
      player.activePowerups.splice(idx, 1);
      cb && cb({ ok: true });
      io.to(code).emit('room-state', roomPublicState(room));
      return;
    }

    cb && cb({ ok: false, error: 'Unhandled powerup' });
  });

  // Continue: move dare to background, game advances with remaining players
  socket.on('continue-dare', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room || room.phase !== 'game') return cb && cb({ ok: false });
    const turn = room.currentTurn;
    if (!turn || turn.phase !== 'showing') return cb && cb({ ok: false, error: 'Wrong phase' });

    if (room.host !== socket.id) return cb && cb({ ok: false, error: 'Host only' });

    const performer = room.players[turn.performerId];
    if (!performer) return cb && cb({ ok: false });

    const activityId = `bg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const activity = {
      id: activityId,
      performerId: turn.performerId,
      targetId: turn.targetId || null,
      card: turn.card,
      attribution: turn.attribution,
      doubleXp: turn.doubleXp || (performer.doubleXpRounds || 0) > 0,
    };
    if ((performer.doubleXpRounds || 0) > 0) performer.doubleXpRounds--;
    room.backgroundActivities.push(activity);

    performer.occupied = true;
    performer.backgroundDare = { card: turn.card, targetId: turn.targetId || null, activityId };

    // Mark target occupied too for duo/target-required cards
    if (turn.targetId && room.players[turn.targetId] && turn.card?.targetRequired) {
      const target = room.players[turn.targetId];
      target.occupied = true;
      target.backgroundDare = { card: turn.card, targetId: turn.targetId, activityId };
    }

    cb && cb({ ok: true, activityId });
    advanceTurn(room);
  });

  // Complete a background dare — awards XP/coins and frees the occupied player(s)
  socket.on('complete-background-dare', ({ code, activityId }, cb) => {
    const room = getRoom(code);
    if (!room || room.phase !== 'game') return cb && cb({ ok: false });

    const idx = (room.backgroundActivities || []).findIndex(a => a.id === activityId);
    if (idx === -1) return cb && cb({ ok: false, error: 'Activity not found' });

    const activity = room.backgroundActivities[idx];
    // Only the performer (or display host) can mark it done
    const isPerformer = socket.id === activity.performerId;
    const isHost = socket.id === room.host;
    if (!isPerformer && !isHost) return cb && cb({ ok: false, error: 'Not authorized' });

    const performer = room.players[activity.performerId];
    if (performer) {
      const { xpEarned, coinRecipients } = calcRewards(
        activity.card, activity.attribution, room.economyMode, activity.doubleXp
      );
      performer.xp += xpEarned;
      for (const { id, coins } of coinRecipients) {
        if (room.players[id]) room.players[id].coins += coins;
      }
      trackLevelClear(performer, activity.card.level);
      performer.occupied = false;
      performer.backgroundDare = null;
      cb && cb({ ok: true, xpEarned });
    }

    // Free target if they were co-occupied
    if (activity.targetId && room.players[activity.targetId]) {
      const target = room.players[activity.targetId];
      if (target.backgroundDare?.activityId === activityId) {
        target.occupied = false;
        target.backgroundDare = null;
      }
    }

    room.backgroundActivities.splice(idx, 1);

    // If the game was waiting for an occupied player to free up, resume now
    const wasWaiting = room.currentTurn?.phase === 'waiting-for-occupied';
    io.to(room.code).emit('room-state', roomPublicState(room));
    if (wasWaiting) {
      advanceTurn(room);
    }
  });

  // Emergency host-only turn advance (stuck state recovery)
  socket.on('next-turn', ({ code }, cb) => {
    const room = getRoom(code);
    if (!room) return;
    if (room.host !== socket.id) return cb && cb({ ok: false, error: 'Host only' });
    advanceTurn(room);
    cb && cb({ ok: true });
  });

  // Disconnect cleanup
  socket.on('disconnect', () => {
    const code = socket.data.roomCode;
    if (!code) return;
    const room = getRoom(code);
    if (!room) return;

    const player = room.players[socket.id];
    const wasPerformer = room.phase === 'game' && room.currentTurn?.performerId === socket.id;

    if (player) {
      if (room.phase === 'game') {
        // In-game: keep player state for potential rejoin, just mark disconnected
        player.connected = false;
        console.log(`[disconnect] ${socket.id} (${player.name}) marked disconnected in ${code}`);
      } else {
        // In lobby: remove entirely (no game state to preserve)
        delete room.players[socket.id];
        room.turnOrder = room.turnOrder.filter(id => id !== socket.id);
        console.log(`[disconnect] ${socket.id} removed from lobby ${code}`);
      }
    }

    const activePlayers = Object.values(room.players).filter(p => p.connected !== false);
    if (activePlayers.length === 0 && room.phase !== 'game') {
      delete rooms[code];
      console.log(`[room] ${code} closed (empty)`);
      return;
    }

    // Reassign host if player-host disconnected (not display host)
    if (room.host === socket.id && room.hostMode !== 'display') {
      const nextHost = Object.keys(room.players).find(id => room.players[id].connected !== false);
      if (nextHost) room.host = nextHost;
    }

    if (wasPerformer && room.phase === 'game') {
      advanceTurn(room); // skip disconnected performer's turn
    } else {
      io.to(code).emit('room-state', roomPublicState(room));
    }
  });

  // Rejoin a room using a saved token
  socket.on('rejoin-room', ({ code, token }, cb) => {
    const room = getRoom(code);
    if (!room) return cb({ ok: false, error: 'Room not found' });

    // Find the player by token
    const oldId = Object.keys(room.players).find(id => room.players[id].token === token);
    if (!oldId) return cb({ ok: false, error: 'Session not found — game may have ended' });

    const player = room.players[oldId];

    if (oldId !== socket.id) {
      // Re-key the player entry under the new socket id
      room.players[socket.id] = { ...player, id: socket.id, connected: true };
      delete room.players[oldId];

      // Update turnOrder reference
      const idx = room.turnOrder.indexOf(oldId);
      if (idx !== -1) room.turnOrder[idx] = socket.id;

      // Update currentTurn references
      if (room.currentTurn) {
        if (room.currentTurn.performerId === oldId) room.currentTurn.performerId = socket.id;
        if (room.currentTurn.targetId    === oldId) room.currentTurn.targetId    = socket.id;
      }

      // Update host reference if this was the host
      if (room.host === oldId) room.host = socket.id;
    } else {
      // Same socket reconnecting (unlikely but safe)
      player.connected = true;
    }

    socket.join(code);
    socket.data.roomCode = code;

    console.log(`[rejoin] ${socket.id} rejoined ${code} as ${player.name}`);
    cb({ ok: true, name: room.players[socket.id].name });
    io.to(code).emit('room-state', roomPublicState(room));
  });
});

// ─── HTTP Routes ──────────────────────────────────────────────────────────────
app.get('/health', (req, res) => res.json({ ok: true }));
app.get('/cards',  (req, res) => res.json(ALL_CARDS));

// Serve HTML files with no-cache so deploys are picked up immediately
function sendNoCache(file) {
  return (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.sendFile(path.join(__dirname, 'public', file));
  };
}
app.get('/',        sendNoCache('index.html'));
app.get('/editor',  sendNoCache('editor.html'));
app.get('/host',    sendNoCache('index.html'));

app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/tags', (req, res) => {
  const tags = new Set();
  ALL_CARDS.forEach(c => (c.tags || []).forEach(t => tags.add(t)));
  res.json({ tags: [...tags].sort() });
});

app.get('/qr/:code', async (req, res) => {
  const base = BASE_URL || `http://${getLocalIP()}:${PORT}`;
  const url = `${base}?room=${req.params.code}`;
  try {
    const png = await QRCode.toBuffer(url, { width: 300, margin: 2 });
    res.setHeader('Content-Type', 'image/png');
    res.send(png);
  } catch (e) {
    res.status(500).send('QR error');
  }
});

// ─── Update check ──────────────────────────────────────────────────────────────
const CURRENT_VERSION = require('./package.json').version;
const GITHUB_REPO = 'dylanmccann3103-creator/truth-or-dare-2';
let _updateCache = null;
let _updateCacheAt = 0;
const UPDATE_CACHE_TTL = 60 * 60 * 1000; // 1 hour

async function fetchLatestRelease() {
  const now = Date.now();
  if (_updateCache && now - _updateCacheAt < UPDATE_CACHE_TTL) return _updateCache;
  try {
    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
      headers: { 'User-Agent': 'truth-or-dare-2-server', Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return (_updateCache = null);
    const data = await res.json();
    _updateCache = { tag: data.tag_name, url: data.html_url, name: data.name || data.tag_name };
    _updateCacheAt = now;
    return _updateCache;
  } catch { return (_updateCache = null); }
}

function semverGt(a, b) {
  // returns true if tag `a` is newer than version string `b`
  const clean = v => v.replace(/^v/, '').split('.').map(Number);
  const [av, bv] = [clean(a), clean(b)];
  for (let i = 0; i < 3; i++) {
    const d = (av[i] || 0) - (bv[i] || 0);
    if (d !== 0) return d > 0;
  }
  return false;
}

app.get('/api/update-check', async (req, res) => {
  const release = await fetchLatestRelease();
  if (!release) return res.json({ updateAvailable: false, current: CURRENT_VERSION });
  const updateAvailable = semverGt(release.tag, CURRENT_VERSION);
  res.json({ updateAvailable, current: CURRENT_VERSION, latest: release.tag, url: release.url, name: release.name });
});

// ─── Inactivity watchdog (Railway / cloud only — not local) ──────────────────
// Enabled when RAILWAY_ENVIRONMENT is set (Railway injects this automatically).
const INACTIVITY_WARN_MS  = 30 * 60 * 1000; // 30 min → show warning
const INACTIVITY_CLOSE_MS =  5 * 60 * 1000; // 5 min after warning → close room

if (process.env.RAILWAY_ENVIRONMENT) setInterval(() => {
  const now = Date.now();
  for (const [code, room] of Object.entries(rooms)) {
    if (room.paused) continue; // paused rooms are exempt

    // Already past the shutdown deadline → close room
    if (room.inactivityShutdownAt && now >= room.inactivityShutdownAt) {
      console.log(`[watchdog] Room ${code} closed due to inactivity.`);
      io.to(code).emit('room-closed', { reason: 'inactivity' });
      io.in(code).socketsLeave(code);
      delete rooms[code];
      if (Object.keys(rooms).length === 0) {
        console.log('[watchdog] No rooms left — shutting down server.');
        setTimeout(() => process.exit(0), 1000);
      }
      continue;
    }

    // First inactivity threshold crossed → warn
    if (!room.inactivityWarned && now - room.lastActivity >= INACTIVITY_WARN_MS) {
      room.inactivityWarned = true;
      room.inactivityShutdownAt = now + INACTIVITY_CLOSE_MS;
      io.to(code).emit('inactivity-warning', { closeAt: room.inactivityShutdownAt });
      console.log(`[watchdog] Room ${code} inactive — warning sent.`);
    }
  }
}, 60 * 1000); // check every minute (Railway only)

// ─── Start ────────────────────────────────────────────────────────────────────
server.listen(PORT, '0.0.0.0', () => {
  const base = BASE_URL || `http://${getLocalIP()}:${PORT}`;
  console.log('');
  console.log('╔══════════════════════════════════════╗');
  console.log('║   Truth or Dare 2.0  🔥  Server Up   ║');
  console.log('╠══════════════════════════════════════╣');
  console.log(`║  Local:   http://localhost:${PORT}       ║`);
  console.log(`║  Join:    ${base}  ║`);
  console.log('╚══════════════════════════════════════╝');
  console.log('');
});
