import Resolver from '@forge/resolver';
import { gatherReleaseScope, getReleaseCandidates } from './jira.js';
import { computeReadiness } from './readiness.js';
import { loadSettings, saveSettings } from './settings.js';

const resolver = new Resolver();

const RADAR_LIMIT = 8;

/**
 * Backs the Release Radar global page: every release (epic with a
 * fixVersion) on the site with its readiness score, so a release manager can
 * spot the one that needs attention without opening each epic.
 *
 * Scores here are Jira-only (no Teamwork Graph dev signals): the radar makes
 * one paginated scope pass per release and stays well inside invocation
 * limits. Open a single release in the panel or ask the agent when you need
 * the graph-backed number.
 */
resolver.define('getRadar', async () => {
  try {
    const [candidates, settings] = await Promise.all([getReleaseCandidates(RADAR_LIMIT), loadSettings()]);
    const releases = [];
    for (const candidate of candidates) {
      try {
        const { release, scope } = await gatherReleaseScope(candidate.key);
        const report = computeReadiness(release, scope, { settings });
        releases.push({
          key: report.releaseKey,
          summary: report.releaseSummary,
          fixVersions: release.fixVersions,
          score: report.score,
          verdict: report.verdict,
          counts: report.counts,
          recommendation: report.recommendation,
        });
      } catch (err) {
        releases.push({ key: candidate.key, summary: candidate.summary, error: err.message });
      }
    }
    releases.sort((a, b) => (a.score ?? 101) - (b.score ?? 101));
    return { releases, staleDays: settings.staleDays };
  } catch (err) {
    return { error: `Could not load the release radar: ${err.message}` };
  }
});

resolver.define('getSettings', async () => {
  return loadSettings();
});

resolver.define('saveSettings', async ({ payload }) => {
  try {
    const saved = await saveSettings(payload || {});
    return { saved: true, settings: saved };
  } catch (err) {
    return { saved: false, error: `Could not save settings: ${err.message}` };
  }
});

export const handler = resolver.getDefinitions();
