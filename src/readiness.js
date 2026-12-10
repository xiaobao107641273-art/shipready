/**
 * ShipReady readiness engine.
 *
 * Pure functions only - no Forge or network imports - so the scoring logic can
 * be unit-tested locally with `npm test` and stays identical wherever it runs
 * (Rovo action, MCP tool, issue panel resolver, Release Radar).
 *
 * Input issue shape (normalised by src/jira.js):
 * {
 *   key: 'PROJ-101',
 *   summary: '...',
 *   statusCategory: 'done' | 'indeterminate' | 'new',
 *   status: 'In Progress',
 *   priority: 'High',
 *   assignee: 'Alex Chen' | null,
 *   updatedDaysAgo: 3,
 *   overdueDays: 5 | null,      // > 0 when past duedate and not done-agnostic
 *   labels: ['blocker'],
 *   blocksKeys: ['PROJ-123'],   // keys this issue blocks
 *   blockedByKeys: ['PROJ-99']  // keys blocking this issue
 * }
 *
 * Scoring model (all weights come from src/settings.js, defaults shown):
 *   start: completion % of the scope (the release issue itself is excluded -
 *          an epic is a container, not a unit of work)
 *   minus: blockers, tiered by directness - blocks the release itself (12),
 *          blocks another scoped issue (8), only label-flagged (5)
 *   minus: critical path - the longest unresolved blocking chain that runs
 *          into the release, 3 per hop beyond the first, capped at 12
 *   minus: overdue issues (past duedate), 3 each, capped at 12
 *   minus: stale open issues (untouched >= staleDays), 2 each, capped at 10
 *   minus: unassigned open issues, 2 each, capped at 10
 *   minus: Teamwork Graph dev signals - open linked pull requests and failed
 *          linked deployments, 3 each, capped at 12 (only when supplied)
 *
 * Priority alone never makes an issue a blocker: a Highest-priority feature
 * that blocks nothing is scope risk (it shows up in completion), not a
 * blocker. A blocker is defined by the link graph or an explicit label.
 *
 * The default weights and the settings sanitiser live here so this module
 * stays dependency-free; src/settings.js layers Forge KVS storage on top.
 */

export const DEFAULT_SETTINGS = Object.freeze({
  // An open issue untouched for at least this many days counts as stale.
  staleDays: 14,
  // Blocker penalties, tiered by how directly the blocker hits the release.
  blockerPenaltyDirect: 12, // blocks the release issue itself
  blockerPenaltyChain: 8, // blocks another issue inside the release scope
  blockerPenaltyFlagged: 5, // only flagged (label "blocker")
  // Housekeeping penalties (per issue, with caps).
  stalePenaltyPerIssue: 2,
  stalePenaltyCap: 10,
  unassignedPenaltyPerIssue: 2,
  unassignedPenaltyCap: 10,
  // Overdue penalties (past duedate, not done).
  overduePenaltyPerIssue: 3,
  overduePenaltyCap: 12,
  // Critical-path penalty: per blocking-chain depth beyond the first hop.
  criticalPathPenaltyPerDepth: 3,
  criticalPathPenaltyCap: 12,
  // Teamwork Graph dev-signal penalties (open PRs, failed deployments).
  devPenaltyPerSignal: 3,
  devPenaltyCap: 12,
});

const SETTING_RANGES = {
  staleDays: [1, 365],
  blockerPenaltyDirect: [0, 50],
  blockerPenaltyChain: [0, 50],
  blockerPenaltyFlagged: [0, 50],
  stalePenaltyPerIssue: [0, 20],
  stalePenaltyCap: [0, 50],
  unassignedPenaltyPerIssue: [0, 20],
  unassignedPenaltyCap: [0, 50],
  overduePenaltyPerIssue: [0, 20],
  overduePenaltyCap: [0, 50],
  criticalPathPenaltyPerDepth: [0, 20],
  criticalPathPenaltyCap: [0, 50],
  devPenaltyPerSignal: [0, 20],
  devPenaltyCap: [0, 50],
};

/**
 * Merge a partial, untrusted settings object over the defaults, coercing
 * every known key to an integer inside its sane range.
 */
export function sanitiseSettings(input) {
  const out = { ...DEFAULT_SETTINGS };
  if (!input || typeof input !== 'object') return out;
  for (const [key, [min, max]] of Object.entries(SETTING_RANGES)) {
    const raw = input[key];
    if (raw === undefined || raw === null || raw === '') continue;
    const n = Number(raw);
    if (!Number.isFinite(n)) continue;
    out[key] = Math.min(max, Math.max(min, Math.round(n)));
  }
  return out;
}

export const VERDICTS = {
  READY: 'Ready to ship',
  READY_WITH_RISKS: 'Ready with risks',
  AT_RISK: 'At risk',
  NOT_READY: 'Not ready',
};

export const BLOCKER_TIERS = { DIRECT: 'direct', CHAIN: 'chain', FLAGGED: 'flagged' };

function isDone(issue) {
  return issue.statusCategory === 'done';
}

/**
 * Classify an issue as a blocker of the release, or null.
 * Tiers: 'direct' blocks the release issue itself; 'chain' blocks another
 * in-scope issue; 'flagged' carries the "blocker" label but blocks nothing.
 */
export function classifyBlocker(issue, scopeKeys, releaseKey) {
  if (!issue || isDone(issue)) return null;
  const blocks = issue.blocksKeys || [];
  if (releaseKey && blocks.includes(releaseKey)) return BLOCKER_TIERS.DIRECT;
  if (blocks.some((k) => scopeKeys.has(k) && k !== issue.key)) return BLOCKER_TIERS.CHAIN;
  if ((issue.labels || []).includes('blocker')) return BLOCKER_TIERS.FLAGGED;
  return null;
}

function blockerPenalty(tier, settings) {
  if (tier === BLOCKER_TIERS.DIRECT) return settings.blockerPenaltyDirect;
  if (tier === BLOCKER_TIERS.CHAIN) return settings.blockerPenaltyChain;
  return settings.blockerPenaltyFlagged;
}

/**
 * Longest chain of unresolved blockers leading into the release issue.
 * depth 1 = something blocks the release directly; depth 3 = A blocks B
 * blocks C blocks the release. Returns { depth, chain } with chain ordered
 * outermost-first, ending at the release key.
 */
export function criticalPath(releaseKey, issues) {
  if (!releaseKey) return { depth: 0, chain: [] };
  const byKey = new Map(issues.map((i) => [i.key, i]));
  const memo = new Map();
  const depthOf = (key, seen) => {
    if (memo.has(key)) return memo.get(key);
    const issue = byKey.get(key);
    if (!issue || isDone(issue)) return { depth: 0, chain: [] };
    let best = { depth: 0, chain: [] };
    for (const blockerKey of issue.blockedByKeys || []) {
      if (seen.has(blockerKey)) continue; // link cycles exist in real Jira data
      const sub = depthOf(blockerKey, new Set([...seen, blockerKey]));
      if (sub.depth + 1 > best.depth) {
        best = { depth: sub.depth + 1, chain: [...sub.chain, blockerKey] };
      }
    }
    memo.set(key, best);
    return best;
  };
  const release = byKey.get(releaseKey);
  if (!release) return { depth: 0, chain: [] };
  let best = { depth: 0, chain: [] };
  for (const blockerKey of release.blockedByKeys || []) {
    const sub = depthOf(blockerKey, new Set([releaseKey, blockerKey]));
    if (sub.depth + 1 > best.depth) {
      best = { depth: sub.depth + 1, chain: [...sub.chain, blockerKey] };
    }
  }
  return { depth: best.depth, chain: [...best.chain, releaseKey] };
}

/**
 * Score a release.
 *
 * @param {object} release  normalised release issue
 * @param {object[]} scope  normalised issues gathered for the release
 * @param {object} [options] { settings, devSignals }
 *        devSignals: { openPullRequests, failedDeployments, items } as
 *        normalised by src/twg.js summariseDevSignals(); omit when the
 *        Teamwork Graph is unavailable so the score stays Jira-only.
 * @returns readiness report object (JSON-serialisable)
 */
export function computeReadiness(release, scope, options = {}) {
  const settings = sanitiseSettings(options.settings || DEFAULT_SETTINGS);
  const all = Array.isArray(scope) ? scope : [];
  const releaseKey = release ? release.key : null;

  // The release issue itself is the container, not a unit of work: exclude it
  // from the completion denominator (it is typically an epic that closes last,
  // which used to cap every score below 100 until the very end).
  const issues = releaseKey ? all.filter((i) => i.key !== releaseKey) : all;
  const scopeKeys = new Set(all.map((i) => i.key));
  if (releaseKey) scopeKeys.add(releaseKey);

  const total = issues.length;
  const done = issues.filter(isDone);
  const open = issues.filter((i) => !isDone(i));

  const blockers = [];
  for (const issue of issues) {
    const tier = classifyBlocker(issue, scopeKeys, releaseKey);
    if (tier) blockers.push({ issue, tier });
  }
  const stale = open.filter((i) => (i.updatedDaysAgo ?? 0) >= settings.staleDays);
  const unassigned = open.filter((i) => !i.assignee);
  const overdue = open.filter((i) => (i.overdueDays ?? 0) > 0);
  // The blocking-chain graph needs the release node itself (its blockedByKeys
  // are the chain's last hop) even when the caller kept it out of the scope.
  const graphIssues =
    release && releaseKey && !all.some((i) => i.key === releaseKey) ? [release, ...all] : all;
  const path = criticalPath(releaseKey, graphIssues);

  const completionPct = total === 0 ? 0 : Math.round((done.length / total) * 100);

  let score = completionPct;
  const reasons = [];

  if (total === 0) {
    reasons.push('No issues were found in the release scope, so readiness cannot be established.');
  }
  if (completionPct < 100 && total > 0) {
    reasons.push(`${open.length} of ${total} scoped issues are not done (${completionPct}% complete).`);
  }
  for (const { issue: b, tier } of blockers) {
    score -= blockerPenalty(tier, settings);
    const tierText =
      tier === BLOCKER_TIERS.DIRECT
        ? 'blocks the release itself'
        : tier === BLOCKER_TIERS.CHAIN
          ? 'blocks other work in the release scope'
          : 'is flagged as a blocker';
    reasons.push(
      `Blocker ${b.key} (${b.summary}) ${tierText} and is unresolved${b.assignee ? `, owned by ${b.assignee}` : ' and unassigned'}.`
    );
  }
  if (path.depth > 1) {
    const penalty = Math.min(
      settings.criticalPathPenaltyCap,
      (path.depth - 1) * settings.criticalPathPenaltyPerDepth
    );
    score -= penalty;
    reasons.push(
      `A blocking chain ${path.depth} deep runs into the release: ${path.chain.join(' → ')}. Clearing the outermost link unblocks the whole chain.`
    );
  }
  if (overdue.length > 0) {
    score -= Math.min(settings.overduePenaltyCap, overdue.length * settings.overduePenaltyPerIssue);
    reasons.push(
      `${overdue.length} open issue(s) are past their due date: ${overdue
        .slice(0, 5)
        .map((i) => `${i.key} (${i.overdueDays}d overdue)`)
        .join(', ')}.`
    );
  }
  if (stale.length > 0) {
    score -= Math.min(settings.stalePenaltyCap, stale.length * settings.stalePenaltyPerIssue);
    reasons.push(
      `${stale.length} open issue(s) have not been updated in ${settings.staleDays}+ days: ${stale
        .slice(0, 5)
        .map((i) => i.key)
        .join(', ')}.`
    );
  }
  if (unassigned.length > 0) {
    score -= Math.min(
      settings.unassignedPenaltyCap,
      unassigned.length * settings.unassignedPenaltyPerIssue
    );
    reasons.push(
      `${unassigned.length} open issue(s) have no assignee: ${unassigned
        .slice(0, 5)
        .map((i) => i.key)
        .join(', ')}.`
    );
  }

  // Teamwork Graph dev signals: work that Jira thinks is "done" can still be
  // unshipped when its pull request is open or its deployment failed.
  const dev = options.devSignals || null;
  if (dev && (dev.openPullRequests > 0 || dev.failedDeployments > 0)) {
    const signals = dev.openPullRequests + dev.failedDeployments;
    score -= Math.min(settings.devPenaltyCap, signals * settings.devPenaltyPerSignal);
    if (dev.openPullRequests > 0) {
      reasons.push(
        `${dev.openPullRequests} linked pull request(s) are still open (Teamwork Graph), so merged-ness of the release scope is not proven.`
      );
    }
    if (dev.failedDeployments > 0) {
      reasons.push(
        `${dev.failedDeployments} linked deployment(s) did not succeed (Teamwork Graph) - the latest state is failed or rolled back.`
      );
    }
  }

  score = Math.max(0, Math.min(100, Math.round(score)));

  let verdict;
  if (total === 0) verdict = VERDICTS.NOT_READY;
  else if (score >= 85 && blockers.length === 0) verdict = VERDICTS.READY;
  else if (score >= 65) verdict = VERDICTS.READY_WITH_RISKS;
  else if (score >= 40) verdict = VERDICTS.AT_RISK;
  else verdict = VERDICTS.NOT_READY;

  const brief = (i) => ({
    key: i.key,
    summary: i.summary,
    status: i.status,
    priority: i.priority || 'None',
    assignee: i.assignee || null,
    updatedDaysAgo: i.updatedDaysAgo ?? null,
    overdueDays: i.overdueDays ?? null,
  });

  return {
    releaseKey,
    releaseSummary: release ? release.summary : null,
    score,
    verdict,
    counts: {
      total,
      done: done.length,
      open: open.length,
      blockers: blockers.length,
      stale: stale.length,
      unassigned: unassigned.length,
      overdue: overdue.length,
      criticalPathDepth: path.depth,
      completionPct,
      openPullRequests: dev ? dev.openPullRequests : null,
      failedDeployments: dev ? dev.failedDeployments : null,
    },
    reasons,
    blockers: blockers.map(({ issue, tier }) => ({ ...brief(issue), tier })),
    staleIssues: stale.map(brief),
    unassignedIssues: unassigned.map(brief),
    overdueIssues: overdue.map(brief),
    criticalPath: path,
    devSignals: dev,
    settings: {
      staleDays: settings.staleDays,
      blockerPenaltyDirect: settings.blockerPenaltyDirect,
      blockerPenaltyChain: settings.blockerPenaltyChain,
      blockerPenaltyFlagged: settings.blockerPenaltyFlagged,
    },
    recommendation:
      verdict === VERDICTS.READY
        ? 'Ship it. No unresolved blockers and the scope is complete.'
        : verdict === VERDICTS.READY_WITH_RISKS
          ? 'Shippable if the listed risks are accepted by the release owner.'
          : verdict === VERDICTS.AT_RISK
            ? 'Do not commit to the date yet. Clear the top blockers and re-check.'
            : 'Not ready. Resolve blockers and complete the remaining scope first.',
  };
}

/** Extract just the blocker list (used by the find-blockers action). */
export function extractBlockers(release, scope) {
  const all = Array.isArray(scope) ? scope : [];
  const releaseKey = release ? release.key : null;
  const scopeKeys = new Set(all.map((i) => i.key));
  if (releaseKey) scopeKeys.add(releaseKey);
  const tierRank = { direct: 0, chain: 1, flagged: 2 };
  return all
    .filter((i) => i.key !== releaseKey)
    .map((i) => ({ issue: i, tier: classifyBlocker(i, scopeKeys, releaseKey) }))
    .filter(({ tier }) => tier !== null)
    .map(({ issue: i, tier }) => ({
      key: i.key,
      summary: i.summary,
      status: i.status,
      priority: i.priority || 'None',
      assignee: i.assignee || null,
      ageDays: i.updatedDaysAgo ?? null,
      overdueDays: i.overdueDays ?? null,
      tier,
      blocks: (i.blocksKeys || []).filter((k) => scopeKeys.has(k)),
    }))
    .sort(
      (a, b) => tierRank[a.tier] - tierRank[b.tier] || (b.ageDays ?? 0) - (a.ageDays ?? 0)
    );
}
