import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, sanitiseSettings } from '../src/readiness.js';

test('sanitiseSettings returns defaults for empty or garbage input', () => {
  assert.deepEqual(sanitiseSettings(null), { ...DEFAULT_SETTINGS });
  assert.deepEqual(sanitiseSettings(undefined), { ...DEFAULT_SETTINGS });
  assert.deepEqual(sanitiseSettings('nope'), { ...DEFAULT_SETTINGS });
  assert.deepEqual(sanitiseSettings({ staleDays: 'abc' }), { ...DEFAULT_SETTINGS });
});

test('sanitiseSettings merges partial input over defaults', () => {
  const out = sanitiseSettings({ staleDays: 21 });
  assert.equal(out.staleDays, 21);
  assert.equal(out.blockerPenaltyDirect, DEFAULT_SETTINGS.blockerPenaltyDirect);
});

test('sanitiseSettings clamps out-of-range values and coerces strings', () => {
  const out = sanitiseSettings({ staleDays: 9999, blockerPenaltyDirect: -5, overduePenaltyCap: '30' });
  assert.equal(out.staleDays, 365);
  assert.equal(out.blockerPenaltyDirect, 0);
  assert.equal(out.overduePenaltyCap, 30);
});

test('sanitiseSettings ignores unknown keys', () => {
  const out = sanitiseSettings({ somethingElse: 42 });
  assert.equal('somethingElse' in out, false);
});
