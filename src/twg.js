import api, { getAppContext } from '@forge/api';

/**
 * Teamwork Graph (TWG) access for ShipReady - real integration, second
 * iteration. The first version of this file called a non-existent
 * `api.asApp().requestGraph` with an invented schema; everything below follows
 * the published Teamwork Graph API instead:
 *
 * - Backend calls go through `api.asUser().requestTeamworkGraph(query,
 *   variables, operationName)`. There is NO asApp variant: in @forge/api
 *   8.5.1 `TeamworkGraphFetchMethods` exists only on AsUserFetchMethods
 *   (verified in the package types). Results are permission-filtered for the
 *   calling user - in a Rovo action that is the person chatting.
 * - Every operation name must match `[company]_[operation]` (company >= 3
 *   chars, operation >= 4). A missing/invalid name fails as HTTP 200 with a
 *   DataFetchingException in `errors`, so a call only counts as successful
 *   when it returns data AND an empty errors array.
 * - The work item itself is fetched with the direct object query
 *   `jiraWorkItem(id:)` using its ARI, built as
 *   `ari:cloud:jira:<cloudId>:issue/<numeric issue id>`.
 * - Linked pull requests and deployments come from the curated queries
 *   `jiraWorkItemLinkedExternalPullRequests` / `...ExternalDeployments`
 *   (Relay connections, `first` capped at 25 per page).
 * - There is NO curated query for work-item -> work-item links. That
 *   traversal needs a persisted Cypher query registered against this app
 *   (TWG Labs Query Builder, browser session only). When the installer sets
 *   the TWG_LINKED_ITEMS_QUERY_KEY Forge variable we run it via
 *   `customQuery`; otherwise linked work items are reported as unavailable
 *   here and the caller falls back to Jira issue links.
 * - Scopes are per object type and missing scopes fail SILENTLY (rows are
 *   simply omitted): read:graph:issue:jira, read:graph:user:atlassian,
 *   read:graph:pull-request:external, read:graph:deployment:external.
 * - Rate limits (~128 calls / 20 s, then throttled) can return zero rows, so
 *   transient failures retry with backoff and partial results carry notes.
 *   Rovo abandons an action after ~20 s, so an assessment makes at most
 *   four graph calls.
 *
 * Known Rovo quirk to verify after deploy (see DEPLOY-VERIFY.md): actions
 * invoked from the Atlassian home chat can run against a different
 * installation context than actions invoked from the Jira Rovo panel, and
 * asUser() TWG results follow the chatting user's permissions - a judge who
 * cannot see an issue will get an empty graph for it, not an error.
 */

const OP_COMPANY = 'shipready';
const PAGE_SIZE = 25;
const MAX_PAGES = 3;
const TRANSIENT = /RATE_LIMIT|THROTTL|429|502|503|504/i;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** ARI for a Jira work item, per the direct-object-querying reference. */
export function buildWorkItemAri(cloudId, issueId) {
  if (!cloudId || !issueId) return null;
  return `ari:cloud:jira:${cloudId}:issue/${issueId}`;
}

/**
 * Where the site's cloudId comes from, in order: an explicit value passed by
 * a caller that has one (the panel resolver's extension context), the Forge
 * runtime app context (installation contexts carry the cloudId), or the
 * TWG_CLOUD_ID Forge environment variable an installer can set as a belt-and-
 * braces fallback. Returns null when none is available.
 */
export function resolveCloudId(explicit) {
  if (explicit) return explicit;
  try {
    const ctx = getAppContext();
    const contexts = (ctx && ctx.installation && ctx.installation.contexts) || [];
    for (const c of contexts) {
      if (c && c.cloudId) return c.cloudId;
    }
  } catch (err) {
    // Not running inside a Forge invocation (local tooling) - fall through.
  }
  return process.env.TWG_CLOUD_ID || null;
}

/**
 * One Teamwork Graph call. Returns { ok, data } or { ok: false, error }.
 * Treats HTTP 200 + GraphQL errors as failure, because TWG reports several
 * real failures (bad operation name, missing allowlist) exactly that way.
 */
async function twg(operation, query, variables) {
  const operationName = `${OP_COMPANY}_${operation}`;
  const text = query.replace('query OP', `query ${operationName}`);
  for (let attempt = 0; ; attempt++) {
    let status = 0;
    let json = null;
    try {
      const res = await api.asUser().requestTeamworkGraph(text, variables, operationName);
      status = res.status;
      json = await res.json().catch(() => null);
    } catch (err) {
      json = { errors: [{ message: String((err && err.message) || err) }] };
    }
    const errors = Array.isArray(json && json.errors) ? json.errors : [];
    const firstError = errors.length
      ? `${(errors[0].extensions && errors[0].extensions.classification) || 'error'}: ${String(
          errors[0].message || ''
        ).slice(0, 200)}`
      : status >= 400
        ? `http-${status}`
        : null;
    if (!firstError && json && json.data) return { ok: true, data: json.data };
    if (attempt < 3 && TRANSIENT.test(`${firstError || ''} ${status}`)) {
      await sleep(Math.min(1200, 200 * 2 ** attempt) + Math.floor(Math.random() * 200));
      continue;
    }
    return { ok: false, error: firstError || 'no-data', data: (json && json.data) || null };
  }
}

/** Flatten a Relay-style connection into its node objects. Pure. */
export function edgesToNodes(connection) {
  if (!connection || !Array.isArray(connection.edges)) return [];
  return connection.edges.map((e) => e && e.node).filter(Boolean);
}

/** Follow a curated connection for at most MAX_PAGES pages. */
async function twgConnection(operation, query, variables) {
  const nodes = [];
  let after = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await twg(operation, query, { ...variables, first: PAGE_SIZE, after });
    if (!result.ok) return { ok: false, error: result.error, nodes };
    const field = Object.values(result.data)[0];
    nodes.push(...edgesToNodes(field));
    const pageInfo = field && field.pageInfo;
    if (!pageInfo || !pageInfo.hasNextPage || !pageInfo.endCursor) break;
    after = pageInfo.endCursor;
  }
  return { ok: true, nodes };
}

const WORK_ITEM_QUERY = `
  query OP($id: ID!) {
    jiraWorkItem(id: $id) {
      id
      key
      summary
      status { name }
      issueType { name }
      assignee { name }
      reporter { name }
      createdAt
      webUrl
    }
  }
`;

const LINKED_PULL_REQUESTS_QUERY = `
  query OP($id: ID!, $first: Int, $after: String) {
    jiraWorkItemLinkedExternalPullRequests(id: $id, first: $first, after: $after) {
      edges {
        node {
          ... on ExternalPullRequest {
            id
            title
            status
            url
            createdAt
          }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

const LINKED_DEPLOYMENTS_QUERY = `
  query OP($id: ID!, $first: Int, $after: String) {
    jiraWorkItemLinkedExternalDeployments(id: $id, first: $first, after: $after) {
      edges {
        node {
          ... on ExternalDeployment {
            id
            displayName
            state
            environment { displayName type }
            createdAt
          }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

// Persisted Cypher for work-item -> work-item links (registered by the
// installer in the TWG Labs Query Builder; see DEPLOY-VERIFY.md):
//   MATCH (item:JiraWorkItem {ari: $id})-[r:jira_work_item_links_jira_work_item]-(other:JiraWorkItem)
//   RETURN collect(distinct other) AS items
const LINKED_WORK_ITEMS_QUERY = `
  query OP($queryKey: String!, $queryParams: CypherRequestParams) {
    customQuery(queryKey: $queryKey, queryParams: $queryParams, first: 25) {
      edges {
        node {
          columns {
            key
            value {
              __typename
              ... on CypherQueryResultListNode {
                nodes {
                  id
                  data {
                    __typename
                    ... on JiraWorkItem {
                      id
                      key
                      summary
                      status { name }
                      webUrl
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

const CLOSED_PR_STATUSES = new Set(['MERGED', 'CLOSED', 'DECLINED', 'ABANDONED']);

/**
 * Reduce raw graph PR/deployment nodes to the dev-signal summary the
 * readiness engine consumes. Pure - unit-tested.
 * An open pull request means the work is not proven merged; a FAILED or
 * ROLLED_BACK deployment means it is not proven shipped.
 */
export function summariseDevSignals(pullRequests = [], deployments = []) {
  const items = [];
  let openPullRequests = 0;
  for (const pr of pullRequests) {
    const status = String((pr && pr.status) || 'OPEN').toUpperCase();
    const open = !CLOSED_PR_STATUSES.has(status);
    if (open) {
      openPullRequests += 1;
      items.push({
        kind: 'pullRequest',
        title: pr.title || pr.displayName || 'Pull request',
        status,
        url: pr.url || null,
      });
    }
  }
  let failedDeployments = 0;
  let pendingDeployments = 0;
  for (const d of deployments) {
    const state = String((d && d.state) || 'UNKNOWN').toUpperCase();
    if (state === 'FAILED' || state === 'ROLLED_BACK') {
      failedDeployments += 1;
      items.push({
        kind: 'deployment',
        title: d.displayName || 'Deployment',
        status: state,
        environment: (d.environment && d.environment.displayName) || null,
        url: null,
      });
    } else if (state === 'IN_PROGRESS' || state === 'PENDING') {
      pendingDeployments += 1;
    }
  }
  return { openPullRequests, failedDeployments, pendingDeployments, items };
}

/**
 * Full Teamwork Graph view of one Jira issue.
 *
 * @param {object} issue  normalised Jira issue (needs `key` and numeric `id`)
 * @param {object} [opts] { cloudId } - explicit cloudId when the caller has one
 */
export async function getIssueGraph(issue, opts = {}) {
  const notes = [];
  if (!issue || !issue.id) {
    return {
      graphAvailable: false,
      reason: 'The Jira issue has no numeric id, so its Teamwork Graph ARI cannot be built.',
      notes,
    };
  }
  const cloudId = resolveCloudId(opts.cloudId);
  if (!cloudId) {
    return {
      graphAvailable: false,
      reason:
        'No cloudId available in this invocation context, so the Teamwork Graph ARI cannot be built.',
      notes,
    };
  }
  const ari = buildWorkItemAri(cloudId, issue.id);

  const itemResult = await twg('workItem', WORK_ITEM_QUERY, { id: ari });
  if (!itemResult.ok || !itemResult.data.jiraWorkItem) {
    return {
      graphAvailable: false,
      reason: `Teamwork Graph returned no work item for ${issue.key} (${itemResult.error || 'not found or not visible to the calling user'}).`,
      notes,
    };
  }
  const item = itemResult.data.jiraWorkItem;

  const [prResult, depResult] = await Promise.all([
    twgConnection('linkedPullRequests', LINKED_PULL_REQUESTS_QUERY, { id: ari }),
    twgConnection('linkedDeployments', LINKED_DEPLOYMENTS_QUERY, { id: ari }),
  ]);
  if (!prResult.ok) notes.push(`Linked pull requests could not be read (${prResult.error}).`);
  if (!depResult.ok) notes.push(`Linked deployments could not be read (${depResult.error}).`);

  const pullRequests = prResult.nodes.map((n) => ({
    id: n.id,
    title: n.title || null,
    status: n.status || null,
    url: n.url || null,
    createdAt: n.createdAt || null,
  }));
  const deployments = depResult.nodes.map((n) => ({
    id: n.id,
    displayName: n.displayName || null,
    state: n.state || null,
    environment: n.environment ? n.environment.displayName || null : null,
    createdAt: n.createdAt || null,
  }));

  // Optional: linked work items via a persisted Cypher query, only when the
  // installer registered one and exposed its key as a Forge variable.
  let linkedWorkItems = null;
  const queryKey = process.env.TWG_LINKED_ITEMS_QUERY_KEY;
  if (queryKey) {
    const linked = await twg('linkedWorkItems', LINKED_WORK_ITEMS_QUERY, {
      queryKey,
      queryParams: { id: ari },
    });
    if (linked.ok) {
      linkedWorkItems = [];
      for (const edge of edgesToNodes(linked.data.customQuery)) {
        for (const column of edge.columns || []) {
          const nodes = (column.value && column.value.nodes) || [];
          for (const node of nodes) {
            if (node.data && node.data.__typename === 'JiraWorkItem') {
              linkedWorkItems.push({
                key: node.data.key,
                summary: node.data.summary,
                status: node.data.status && node.data.status.name,
                webUrl: node.data.webUrl || null,
              });
            }
          }
        }
      }
    } else {
      notes.push(`Linked work items query failed (${linked.error}).`);
    }
  }

  return {
    graphAvailable: true,
    source: 'Teamwork Graph',
    issue: {
      key: item.key,
      summary: item.summary,
      status: item.status && item.status.name,
      issueType: item.issueType && item.issueType.name,
      assignee: item.assignee && item.assignee.name,
      reporter: item.reporter && item.reporter.name,
      webUrl: item.webUrl || null,
    },
    linkedWorkItems,
    pullRequests,
    deployments,
    devSignals: summariseDevSignals(pullRequests, deployments),
    notes,
  };
}

/** People connected to a set of normalised Jira issues (fallback view). */
export function peopleFromScope(scope) {
  const people = new Map();
  for (const issue of scope) {
    if (!issue.assignee) continue;
    const entry = people.get(issue.assignee) || { name: issue.assignee, openIssues: [] };
    if (issue.statusCategory !== 'done') entry.openIssues.push(issue.key);
    people.set(issue.assignee, entry);
  }
  return [...people.values()].sort((a, b) => b.openIssues.length - a.openIssues.length);
}
