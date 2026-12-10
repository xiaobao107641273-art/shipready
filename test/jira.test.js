import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normaliseIssue } from '../src/jira.js';

const rawIssue = (overrides = {}) => ({
  id: 10042,
  key: 'PROJ-42',
  fields: {
    summary: 'Fix the thing',
    status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
    priority: { name: 'High' },
    assignee: { displayName: 'Alex Chen', accountId: 'abc123' },
    updated: new Date(Date.now() - 3 * 86400000).toISOString(),
    duedate: null,
    labels: ['backend'],
    issuelinks: [],
    fixVersions: [{ name: '2.4' }],
  },
  ...overrides,
});

test('normaliseIssue maps the core fields and the numeric id', () => {
  const issue = normaliseIssue(rawIssue());
  assert.equal(issue.key, 'PROJ-42');
  assert.equal(issue.id, '10042');
  assert.equal(issue.statusCategory, 'indeterminate');
  assert.equal(issue.assignee, 'Alex Chen');
  assert.equal(issue.assigneeAccountId, 'abc123');
  assert.equal(issue.updatedDaysAgo, 3);
  assert.deepEqual(issue.fixVersions, ['2.4']);
});

test('normaliseIssue extracts blocks and blocked-by keys from issue links', () => {
  const raw = rawIssue();
  raw.fields.issuelinks = [
    {
      type: { name: 'Blocks' },
      outwardIssue: { key: 'PROJ-100' },
    },
    {
      type: { name: 'Blocks' },
      inwardIssue: { key: 'PROJ-7' },
    },
    {
      type: { name: 'Relates' },
      outwardIssue: { key: 'PROJ-9' },
    },
  ];
  const issue = normaliseIssue(raw);
  assert.deepEqual(issue.blocksKeys, ['PROJ-100']);
  assert.deepEqual(issue.blockedByKeys, ['PROJ-7']);
});

test('normaliseIssue computes overdueDays from duedate', () => {
  const past = rawIssue();
  past.fields.duedate = new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10);
  const overdue = normaliseIssue(past);
  assert.equal(overdue.dueDate, past.fields.duedate);
  assert.ok(overdue.overdueDays >= 4, `expected >= 4, got ${overdue.overdueDays}`);

  const future = rawIssue();
  future.fields.duedate = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  assert.ok(normaliseIssue(future).overdueDays < 0);

  const none = normaliseIssue(rawIssue());
  assert.equal(none.dueDate, null);
  assert.equal(none.overdueDays, null);
});

test('normaliseIssue tolerates missing fields', () => {
  const issue = normaliseIssue({ key: 'PROJ-1', fields: {} });
  assert.equal(issue.summary, '');
  assert.equal(issue.status, 'Unknown');
  assert.equal(issue.assignee, null);
  assert.deepEqual(issue.blocksKeys, []);
  assert.equal(issue.id, null);
});
