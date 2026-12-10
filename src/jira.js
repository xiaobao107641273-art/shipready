import api, { route } from '@forge/api';

/**
 * Jira data access for ShipReady.
 * All reads go through the app identity (asApp) so the panel, radar and MCP
 * tools see a consistent, permission-scoped view of the site. (The Teamwork
 * Graph is the exception - it is asUser-only; see src/twg.js.)
 */

const FIELDS =
  'summary,status,priority,assignee,updated,duedate,labels,issuelinks,subtasks,fixVersions,parent';

function daysAgo(isoDate) {
  if (!isoDate) return null;
  const then = new Date(isoDate).getTime();
  if (Number.isNaN(then)) return null;
  return Math.max(0, Math.floor((Date.now() - then) / 86400000));
}

/** Signed days from an ISO date to today: positive when the date has passed. */
function daysSince(isoDate) {
  if (!isoDate) return null;
  const then = new Date(isoDate).getTime();
  if (Number.isNaN(then)) return null;
  return Math.floor((Date.now() - then) / 86400000);
}

export function normaliseIssue(raw) {
  const f = raw.fields || {};
  const links = f.issuelinks || [];
  const blocksKeys = [];
  const blockedByKeys = [];
  for (const link of links) {
    const typeName = (link.type && link.type.name) || '';
    if (/block/i.test(typeName)) {
      if (link.outwardIssue) blocksKeys.push(link.outwardIssue.key);
      if (link.inwardIssue) blockedByKeys.push(link.inwardIssue.key);
    }
  }
  return {
    key: raw.key,
    // Numeric issue id - needed to build the Teamwork Graph ARI
    // (ari:cloud:jira:<cloudId>:issue/<id>). See src/twg.js.
    id: raw.id ? String(raw.id) : null,
    summary: f.summary || '',
    status: (f.status && f.status.name) || 'Unknown',
    statusCategory: (f.status && f.status.statusCategory && f.status.statusCategory.key) || 'new',
    priority: (f.priority && f.priority.name) || null,
    assignee: (f.assignee && f.assignee.displayName) || null,
    assigneeAccountId: (f.assignee && f.assignee.accountId) || null,
    updatedDaysAgo: daysAgo(f.updated),
    dueDate: f.duedate || null,
    // > 0 means the due date has passed. The readiness engine only penalises
    // overdue issues that are not done.
    overdueDays: f.duedate ? daysSince(f.duedate) : null,
    labels: f.labels || [],
    blocksKeys,
    blockedByKeys,
    fixVersions: (f.fixVersions || []).map((v) => v.name),
  };
}

async function jiraGet(path) {
  const res = await api.asApp().requestJira(path);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Jira request failed (${res.status}): ${body.slice(0, 300)}`);
  }
  return res.json();
}

export async function getIssue(issueKey) {
  const data = await jiraGet(route`/rest/api/3/issue/${issueKey}?fields=${FIELDS}`);
  return normaliseIssue(data);
}

const SEARCH_PAGE_SIZE = 100;
const SEARCH_MAX_ISSUES = 1000; // safety cap: never fan out unboundedly

/**
 * JQL search on the current /rest/api/3/search/jql endpoint, following its
 * cursor pagination (nextPageToken / isLast) until the result set is
 * exhausted. The previous implementation read a single page of 100 and
 * silently truncated larger releases - exactly the releases that matter.
 */
async function searchJql(jql, maxIssues = SEARCH_MAX_ISSUES) {
  const issues = [];
  let nextPageToken = null;
  while (issues.length < maxIssues) {
    const pageSize = Math.min(SEARCH_PAGE_SIZE, maxIssues - issues.length);
    const data = nextPageToken
      ? await jiraGet(
          route`/rest/api/3/search/jql?jql=${jql}&maxResults=${pageSize}&fields=${FIELDS}&nextPageToken=${nextPageToken}`
        )
      : await jiraGet(
          route`/rest/api/3/search/jql?jql=${jql}&maxResults=${pageSize}&fields=${FIELDS}`
        );
    const page = data.issues || [];
    issues.push(...page.map(normaliseIssue));
    if (data.isLast || !data.nextPageToken || page.length === 0) break;
    nextPageToken = data.nextPageToken;
  }
  return issues;
}

/**
 * Gather the full scope of a release: the release issue itself, its children
 * and subtasks, everything linked to it, its blockers/blocked issues, and the
 * other issues sharing its fixVersion(s).
 */
export async function gatherReleaseScope(releaseIssueKey) {
  const release = await getIssue(releaseIssueKey);
  const byKey = new Map();
  const add = (issue) => {
    if (issue && issue.key && !byKey.has(issue.key)) byKey.set(issue.key, issue);
  };
  add(release);

  const queries = [
    `parent = "${releaseIssueKey}"`,
    `issue in linkedIssues("${releaseIssueKey}")`,
  ];
  for (const version of release.fixVersions) {
    queries.push(`fixVersion = "${version}"`);
  }

  for (const jql of queries) {
    try {
      const found = await searchJql(jql);
      found.forEach(add);
    } catch (err) {
      // A single failing facet (e.g. no fixVersion permission) must not sink
      // the whole assessment; the report notes the reduced scope via counts.
      console.warn(`Scope query failed (${jql}): ${err.message}`);
    }
  }

  // Second hop: pull in blockers of scoped issues that sit outside the scope,
  // because an external blocker is still a release risk.
  const externalBlockerKeys = new Set();
  for (const issue of byKey.values()) {
    for (const k of issue.blockedByKeys) {
      if (!byKey.has(k)) externalBlockerKeys.add(k);
    }
  }
  for (const key of externalBlockerKeys) {
    try {
      add(await getIssue(key));
    } catch (err) {
      console.warn(`Could not fetch external blocker ${key}: ${err.message}`);
    }
  }

  return { release, scope: [...byKey.values()] };
}

/**
 * Release candidates for the Release Radar global page: epics that carry a
 * fixVersion (ShipReady's working definition of "a release"), most recently
 * updated first.
 */
export async function getReleaseCandidates(limit = 10) {
  try {
    const epics = await searchJql(
      'issuetype = Epic AND fixVersion is not EMPTY ORDER BY updated DESC',
      limit
    );
    return epics.slice(0, limit);
  } catch (err) {
    console.warn(`Release candidate search failed: ${err.message}`);
    return [];
  }
}

/** Remote links (release notes URLs, dashboards, external docs) on an issue. */
export async function getRemoteLinks(issueKey) {
  try {
    const data = await jiraGet(route`/rest/api/3/issue/${issueKey}/remotelink`);
    return (Array.isArray(data) ? data : []).map((l) => ({
      title: (l.object && l.object.title) || 'External link',
      url: (l.object && l.object.url) || null,
      source: 'Jira remote link',
    }));
  } catch (err) {
    console.warn(`Remote link fetch failed for ${issueKey}: ${err.message}`);
    return [];
  }
}

/**
 * Post a plain-text comment on an issue (backs the optional comment-readiness
 * Rovo action). Requires the write:jira-work scope. Text is converted to
 * minimal ADF, one paragraph per line.
 */
export async function addComment(issueKey, text) {
  const paragraphs = String(text)
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => ({
      type: 'paragraph',
      content: [{ type: 'text', text: line }],
    }));
  const body = {
    body: { type: 'doc', version: 1, content: paragraphs },
  };
  const res = await api
    .asApp()
    .requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Could not comment on ${issueKey} (${res.status}): ${detail.slice(0, 300)}`);
  }
  const data = await res.json();
  return { commentId: data.id || null, issueKey };
}
