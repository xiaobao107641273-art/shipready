import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildWorkItemAri, edgesToNodes, summariseDevSignals } from '../src/twg.js';

test('buildWorkItemAri builds the documented ARI shape', () => {
  assert.equal(
    buildWorkItemAri('a1b2c3d4-cloud', '10042'),
    'ari:cloud:jira:a1b2c3d4-cloud:issue/10042'
  );
  assert.equal(buildWorkItemAri(null, '10042'), null);
  assert.equal(buildWorkItemAri('cloud', null), null);
});

test('edgesToNodes flattens a Relay connection', () => {
  const connection = {
    edges: [{ node: { id: '1' } }, { node: { id: '2' } }, { node: null }, null],
  };
  assert.deepEqual(edgesToNodes(connection), [{ id: '1' }, { id: '2' }]);
  assert.deepEqual(edgesToNodes(null), []);
  assert.deepEqual(edgesToNodes({}), []);
});

test('summariseDevSignals counts open PRs and failed deployments', () => {
  const prs = [
    { title: 'Add payments', status: 'OPEN' },
    { title: 'Merged work', status: 'MERGED' },
    { title: 'Closed unmerged', status: 'DECLINED' },
    { title: 'No status yet', status: null },
  ];
  const deployments = [
    { displayName: 'prod deploy 12', state: 'SUCCESSFUL' },
    { displayName: 'prod deploy 13', state: 'FAILED' },
    { displayName: 'prod deploy 14', state: 'ROLLED_BACK' },
    { displayName: 'staging deploy', state: 'IN_PROGRESS' },
  ];
  const signals = summariseDevSignals(prs, deployments);
  assert.equal(signals.openPullRequests, 2); // OPEN + unknown status counts as not-proven-merged
  assert.equal(signals.failedDeployments, 2);
  assert.equal(signals.pendingDeployments, 1);
  assert.equal(signals.items.length, 4);
  assert.equal(signals.items[0].kind, 'pullRequest');
});

test('summariseDevSignals is quiet when everything is merged and deployed', () => {
  const signals = summariseDevSignals(
    [{ title: 'x', status: 'MERGED' }],
    [{ displayName: 'y', state: 'SUCCESSFUL' }]
  );
  assert.equal(signals.openPullRequests, 0);
  assert.equal(signals.failedDeployments, 0);
  assert.deepEqual(signals.items, []);
});
