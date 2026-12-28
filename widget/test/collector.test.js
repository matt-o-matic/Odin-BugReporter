import test from 'node:test';
import assert from 'node:assert/strict';
import { Collector, serialize, MAX_BYTES } from '../src/collector.js';

test('disabled collector retains nothing; clear resets the window', () => {
  const c = new Collector(); c.add('log', ['private']); assert.equal(c.snapshot().logs.length, 0);
  c.active = true; c.add('log', ['test']); assert.equal(c.snapshot().logs.length, 1); c.clear(); assert.deepEqual(c.snapshot().completeness, { bytes: 2, droppedEntries: 0, shortenedValues: 0 });
});
test('recent window keeps exactly 5000 entries and discloses loss', () => {
  const c = new Collector(); c.active = true;
  for (let i = 0; i < 5011; i++) c.add('log', [i]);
  const s = c.snapshot(); assert.equal(s.logs.length, 5000); assert.equal(s.logs[0].args[0], 11); assert.equal(s.completeness.droppedEntries, 11);
  assert.equal(Buffer.byteLength(JSON.stringify(s.logs)), s.completeness.bytes);
});
test('UTF8 byte cap uses actual serialized bytes and evicts oldest records', () => {
  const c = new Collector(); c.active = true;
  for (let i = 0; i < 1500; i++) c.add('warn', [i, '🙃漢'.repeat(2000)]);
  const s = c.snapshot(); assert.ok(s.completeness.bytes <= MAX_BYTES); assert.equal(Buffer.byteLength(JSON.stringify(s.logs)), s.completeness.bytes); assert.ok(s.completeness.droppedEntries > 0); assert.equal(s.logs.at(-1).args[0], 1499);
});
test('values snapshot without redacting secrets or invoking getters', () => {
  const c = new Collector(); c.active = true; let getterCalls = 0;
  const value = { password: 'synthetic-secret', email: 'fixture@example.test', token: 'abc' };
  Object.defineProperty(value, 'unsafe', { enumerable: true, get() { getterCalls++; throw Error('side effect'); } }); value.circular = value;
  c.add('log', [value]); value.token = 'changed'; const saved = c.snapshot().logs[0].args[0];
  assert.equal(saved.token, 'abc'); assert.equal(saved.password, 'synthetic-secret'); assert.equal(saved.email, 'fixture@example.test'); assert.equal(saved.circular, '[Circular reference]'); assert.equal(getterCalls, 0);
});
test('oversized and deep data are shortened with disclosure', () => {
  const c = new Collector(); c.active = true; c.add('log', ['a'.repeat(200000)]);
  let value = {}; for (let i = 0; i < 30; i++) value = { child: value }; c.add('log', [value]);
  assert.ok(c.snapshot().completeness.shortenedValues >= 2); assert.ok(c.snapshot().completeness.bytes < 100000);
});
test('console wrapper preserves this, return values, exceptions and later replacements', () => {
  const calls = [], events = new Map(); const console = { log(...args) { calls.push({ receiver: this, args }); return 42; }, error() { throw Error('original exception'); }, assert() {} };
  const win = { console, addEventListener(k, fn) { events.set(k, fn); }, removeEventListener(k) { events.delete(k); } };
  const c = new Collector(); c.active = true; const detach = c.attach(win);
  assert.equal(console.log('hello'), 42); assert.equal(calls[0].receiver, console); assert.throws(() => console.error('bad'), /original exception/);
  console.assert(true, 'not recorded'); console.assert(false, 'assertion'); events.get('error')({ error: Error('page failure') }); events.get('unhandledrejection')({ reason: 'rejected' });
  assert.deepEqual(c.snapshot().logs.map(l => l.level), ['log', 'error', 'assert', 'page-error', 'unhandled-rejection']);
  const replacement = () => 'new'; console.log = replacement; detach(); assert.equal(console.log, replacement); assert.equal(events.size, 0);
});
test('serialization tolerates bigint, errors, symbols and proxies that throw', () => {
  const state = { shortenedValues: 0 }; const values = serialize([4n, Symbol('test'), Error('boom'), new Proxy({}, { ownKeys() { throw Error('no'); } })], state);
  assert.equal(values[0], '4n'); assert.equal(values[2].message, 'boom'); assert.equal(state.shortenedValues, 1);
});
test('timers, counters and groups record session-local diagnostic values', () => {
  const c = new Collector(); c.active = true;
  c.consoleCall('time', ['load']); c.consoleCall('timeLog', ['load']); c.consoleCall('timeEnd', ['load']);
  c.consoleCall('timeEnd', ['missing']); c.consoleCall('count', ['items']); c.consoleCall('count', ['items']);
  c.consoleCall('group', ['nested']); c.consoleCall('log', ['inside']); c.consoleCall('groupEnd', []);
  const logs = c.snapshot().logs;
  assert.ok(logs[1].args[1].reporterElapsedMs >= 0); assert.equal(logs[3].args[1].reporterElapsedMs, null);
  assert.equal(logs[5].args[1].reporterCount, 2); assert.equal(logs[7].groupDepth, 1); assert.equal(logs[8].groupDepth, 0);
  c.clear(); assert.equal(c.timers.size, 0); assert.equal(c.counters.size, 0);
});
test('Map, Set and Date values have useful bounded snapshots', () => {
  assert.deepEqual(serialize(new Map([['token', 'synthetic']])), { type: 'Map', entries: [['token', 'synthetic']] });
  assert.deepEqual(serialize(new Set([1, 2])), { type: 'Set', entries: [1, 2] });
  assert.equal(serialize(new Date('2026-09-17T00:00:00Z')), '2026-09-17T00:00:00.000Z');
});
