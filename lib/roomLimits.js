'use strict';

/**
 * Abuse guard for create-room on the public host.
 * Returns an error string, or null when allowed (and records the attempt).
 * `creates` maps ip -> recent timestamps; idle IPs are pruned so it cannot grow forever.
 */
function checkRoomCreate({ roomCount, maxRooms, creates, ip, now = Date.now(), perMinute = 5 }) {
  if (roomCount >= maxRooms) return 'Server is full, try again later';
  const hits = (creates[ip] || []).filter(t => now - t < 60000);
  if (hits.length >= perMinute) { creates[ip] = hits; return 'Too many rooms, wait a minute'; }
  hits.push(now);
  creates[ip] = hits;
  for (const k of Object.keys(creates)) if (!creates[k].some(t => now - t < 60000)) delete creates[k];
  return null;
}

/** A paused room is exempt from the inactivity watchdog, but only for maxMs (hosted only). */
function pauseExempt(room, now = Date.now(), maxMs = 2 * 60 * 60 * 1000) {
  return !!room.paused && now - (room.pausedAt || 0) < maxMs;
}

module.exports = { checkRoomCreate, pauseExempt };
