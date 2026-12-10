import { kvs } from '@forge/kvs';
import { DEFAULT_SETTINGS, sanitiseSettings } from './readiness.js';

/**
 * ShipReady scoring settings storage.
 *
 * The stale threshold and penalty weights used by src/readiness.js live in
 * Forge KVS (per-installation app storage) so a team can tune the score to
 * its own release culture without redeploying code. The Release Radar global
 * page hosts the settings form. Every read falls back to DEFAULT_SETTINGS
 * when nothing has been saved - or when storage is unavailable in an
 * invocation context whose installation has separate, empty storage (a known
 * Teamwork Graph / Rovo quirk: actions should stay stateless, so settings are
 * an optimisation, never a dependency).
 */

export const SETTINGS_KEY = 'shipready:settings:v1';

export { DEFAULT_SETTINGS, sanitiseSettings };

export async function loadSettings() {
  try {
    const stored = await kvs.get(SETTINGS_KEY);
    return sanitiseSettings(stored);
  } catch (err) {
    console.warn(`Could not load ShipReady settings, using defaults: ${err.message}`);
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(patch) {
  const current = await loadSettings();
  const next = sanitiseSettings({ ...current, ...(patch || {}) });
  await kvs.set(SETTINGS_KEY, next);
  return next;
}
