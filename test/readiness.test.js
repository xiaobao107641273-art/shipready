import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeReadiness,
  extractBlockers,
  classifyBlocker,
  criticalPath,
  VERDICTS,
} from '../src/readiness.js';

const issue = (overrides) => ({
  key: 'PROJ-0',
  summary: 'Sample',
  status: 'To Do',
  statusCategory: 'new',
  priority: 'Medium',
  assignee: 'Alex',
  updatedDaysAgo: 1,
  labels: [],
  blocksKeys: [],
  blockedByKeys: [],
  ...overrides,
});

const release = issue({ key: 'PROJ-100', summary: 'Release 2.4', statusCategory: 'indeterminate' });

test('all done and no blockers scores 100 and Ready', () => {
  const scope = [
    issue({ key: 'PROJ-101', statusCategory: 'done', status: 'Done' }),
    issue({ key: 'PROJ-102', statusCategory: 'done', status: 'Done' }),
  ];
  const report = computeReadiness(release, scope);
  assert.equal(report.score, 100);
  assert.equal(report.verdict, VERDICTS.READY);
  assert.equal(report.counts.completionPct, 100);
});

test('unresolved blocker reduces score and appears in reasons', () => {
  const scope = [
    issue({ key: 'PROJ-101', statusCategory: 'done', status: 'Done' }),
    issue({
      key: 'PROJ-102',
      priority: 'Highest',
      blocksKeys: ['PROJ-100'],
      summary: 'Payments API down',
    }),
  ];
  const report = computeReadiness(release, scope);
  assert.equal(report.counts.blockers, 1);
  assert.ok(report.score < 50, `expected score < 50, got ${report.score}`);
  assert.equal(report.verdict, VERDICTS.NOT_READY);
  assert.ok(report.reasons.some((r) => r.includes('PROJ-102')));
  const blockers = extractBlockers(release, scope);
  assert.equal(blockers.length, 1);
  assert.deepEqual(blockers[0].blocks, ['PROJ-100']);
});

test('stale and unassigned open issues are penalised and reported', () => {
  const scope = [
    issue({ key: 'PROJ-101', statusCategory: 'done', status: 'Done' }),
    issue({ key: 'PROJ-102', assignee: null, updatedDaysAgo: 30 }),
  ];
  const report = computeReadiness(release, scope);
  assert.equal(report.counts.stale, 1);
  assert.equal(report.counts.unassigned, 1);
  assert.ok(report.reasons.some((r) => r.includes('no assignee')));
});

test('empty scope is Not ready with an explanatory reason', () => {
  const report = computeReadiness(release, []);
  assert.equal(report.verdict, VERDICTS.NOT_READY);
  assert.equal(report.score, 0);
  assert.ok(report.reasons[0].includes('No issues'));
});

test('done blockers do not count as blockers', () => {
  const scope = [
    issue({
      key: 'PROJ-101',
      statusCategory: 'done',
      status: 'Done',
      priority: 'Highest',
      blocksKeys: ['PROJ-100'],
    }),
  ];
  const report = computeReadiness(release, scope);
  assert.equal(report.counts.blockers, 0);
  assert.equal(report.verdict, VERDICTS.READY);
});

test('the release issue itself is excluded from the completion denominator', () => {
  const scope = [
    issue({ key: 'PROJ-100', statusCategory: 'indeterminate', summary: 'Release 2.4' }),
    issue({ key: 'PROJ-101', statusCategory: 'done', status: 'Done' }),
    issue({ key: 'PROJ-102', statusCategory: 'done', status: 'Done' }),
  ];
  const report = computeReadiness(release, scope);
  assert.equal(report.counts.total, 2);
  assert.equal(report.counts.completionPct, 100);
  assert.equal(report.score, 100);
  assert.equal(report.verdict, VERDICTS.READY);
});

test('Highest priority alone does not make an issue a blocker', () => {
  const scope = [
    issue({ key: 'PROJ-101', statusCategory: 'done', status: 'Done' }),
    issue({ key: 'PROJ-102', priority: 'Highest', summary: 'Big feature, blocks nothing' }),
  ];
  const report = computeReadiness(release, scope);
  assert.equal(report.counts.blockers, 0);
  assert.equal(classifyBlocker(scope[1], new Set(['PROJ-101', 'PROJ-102']), 'PROJ-100'), null);
});

test('blocker penalties are tiered by directness', () => {
  const doneOne = issue({ key: 'PROJ-101', statusCategory: 'done', status: 'Done' });
  const direct = computeReadiness(release, [
    doneOne,
    issue({ key: 'PROJ-102', blocksKeys: ['PROJ-100'] }),
    issue({ key: 'PROJ-103', statusCategory: 'done', status: 'Done' }),
    issue({ key: 'PROJ-104', statusCategory: 'done', status: 'Done' }),
  ]);
  const flagged = computeReadiness(release, [
    doneOne,
    issue({ key: 'PROJ-102', labels: ['blocker'] }),
    issue({ key: 'PROJ-103', statusCategory: 'done', status: 'Done' }),
    issue({ key: 'PROJ-104', statusCategory: 'done', status: 'Done' }),
  ]);
  // completion 75 in both; direct costs 12, label-flagged costs 5
  assert.equal(direct.score, 63);
  assert.equal(flagged.score, 70);
  assert.equal(direct.blockers[0].tier, 'direct');
  assert.equal(flagged.blockers[0].tier, 'flagged');
});

test('overdue open issues are penalised and counted', () => {
  const scope = [
    issue({ key: 'PROJ-101', statusCategory: 'done', status: 'Done' }),
    issue({ key: 'PROJ-102', overdueDays: 6 }),
    issue({ key: 'PROJ-103', statusCategory: 'done', status: 'Done', overdueDays: 9 }),
    issue({ key: 'PROJ-104', statusCategory: 'done', status: 'Done' }),
  ];
  const report = computeReadiness(release, scope);
  assert.equal(report.counts.overdue, 1); // done issues are never overdue-penalised
  assert.equal(report.score, 75 - 3);
  assert.ok(report.reasons.some((r) => r.includes('due date')));
  assert.equal(report.overdueIssues[0].key, 'PROJ-102');
});

test('blocking chain depth into the release is measured and penalised', () => {
  const rel = issue({ key: 'PROJ-100', blockedByKeys: ['PROJ-2'] });
  const scope = [
    issue({ key: 'PROJ-1', blocksKeys: ['PROJ-2'] }),
    issue({ key: 'PROJ-2', blocksKeys: ['PROJ-100'], blockedByKeys: ['PROJ-1'] }),
    issue({ key: 'PROJ-3', statusCategory: 'done', status: 'Done' }),
  ];
  const path = criticalPath('PROJ-100', [rel, ...scope]);
  assert.equal(path.depth, 2);
  assert.deepEqual(path.chain, ['PROJ-1', 'PROJ-2', 'PROJ-100']);
  const report = computeReadiness(rel, scope);
  assert.equal(report.counts.criticalPathDepth, 2);
  // completion 33 - direct 12 - chain 8 - chain-depth (2-1)*3 = 10
  assert.equal(report.score, 10);
  assert.ok(report.reasons.some((r) => r.includes('blocking chain')));
});

test('Teamwork Graph dev signals reduce the score', () => {
  const scope = [
    issue({ key: 'PROJ-101', statusCategory: 'done', status: 'Done' }),
    issue({ key: 'PROJ-102', statusCategory: 'done', status: 'Done' }),
  ];
  const devSignals = { openPullRequests: 2, failedDeployments: 1, pendingDeployments: 0, items: [] };
  const report = computeReadiness(release, scope, { devSignals });
  assert.equal(report.score, 100 - 3 * 3);
  assert.equal(report.counts.openPullRequests, 2);
  assert.equal(report.counts.failedDeployments, 1);
  assert.ok(report.reasons.some((r) => r.includes('pull request')));
});

test('settings override changes the stale threshold', () => {
  const scope = [
    issue({ key: 'PROJ-101', statusCategory: 'done', status: 'Done' }),
    issue({ key: 'PROJ-102', updatedDaysAgo: 20 }),
  ];
  const strict = computeReadiness(release, scope);
  assert.equal(strict.counts.stale, 1);
  const lenient = computeReadiness(release, scope, { settings: { staleDays: 30 } });
  assert.equal(lenient.counts.stale, 0);
  assert.ok(lenient.score > strict.score);
});

test('extractBlockers orders direct blockers before flagged ones', () => {
  const scope = [
    issue({ key: 'PROJ-101', labels: ['blocker'], updatedDaysAgo: 40 }),
    issue({ key: 'PROJ-102', blocksKeys: ['PROJ-100'], updatedDaysAgo: 1 }),
  ];
  const blockers = extractBlockers(release, scope);
  assert.equal(blockers.length, 2);
  assert.equal(blockers[0].key, 'PROJ-102');
  assert.equal(blockers[0].tier, 'direct');
  assert.equal(blockers[1].tier, 'flagged');
});
