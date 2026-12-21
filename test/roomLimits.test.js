'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { checkRoomCreate } = require('../lib/roomLimits');

const base = { roomCount: 0, maxRooms: 50, ip: '1.1.1.1' };

test('allows 5 rooms per minute per IP, blocks the 6th', () => {
  const creates = {};
  for (let i = 0; i < 5; i++) assert.strictEqual(checkRoomCreate({ ...base, creates, now: 1000 + i }), null);
  assert.match(checkRoomCreate({ ...base, creates, now: 2000 }), /Too many rooms/);
});

test('window expires after a minute and other IPs are independent', () => {
  const creates = {};
  for (let i = 0; i < 5; i++) checkRoomCreate({ ...base, creates, now: 1000 });
  assert.strictEqual(checkRoomCreate({ ...base, ip: '2.2.2.2', creates, now: 1500 }), null);
  assert.strictEqual(checkRoomCreate({ ...base, creates, now: 62000 }), null);
});

test('global room cap blocks regardless of IP', () => {
  assert.match(checkRoomCreate({ ...base, roomCount: 50, creates: {}, now: 1 }), /full/);
});

test('idle IPs are pruned', () => {
  const creates = {};
  checkRoomCreate({ ...base, creates, now: 1000 });
  checkRoomCreate({ ...base, ip: '3.3.3.3', creates, now: 100000 });
  assert.deepStrictEqual(Object.keys(creates), ['3.3.3.3']);
});

const { pauseExempt } = require('../lib/roomLimits');
test('pause protects a room for 2h, then the watchdog applies again', () => {
  const room = { paused: true, pausedAt: 0 };
  assert.strictEqual(pauseExempt(room, 60 * 60 * 1000), true);
  assert.strictEqual(pauseExempt(room, 2 * 60 * 60 * 1000 + 1), false);
  assert.strictEqual(pauseExempt({ paused: false }, 0), false);
});
