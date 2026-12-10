import { gatherReleaseScope, getIssue, getRemoteLinks, addComment } from './jira.js';
import { searchPagesMentioning, createPage } from './confluence.js';
import { getIssueGraph, peopleFromScope } from './twg.js';
import { extractBlockers } from './readiness.js';
import { buildReadinessReport, formatReportComment, formatReportPageHtml } from './report.js';

/**
 * ShipReady action handlers.
 *
 * The four read functions back three surfaces declared in manifest.yml:
 * the Rovo agent (rovo:agent), the MCP tool set (rovo:mcp), and - through
 * src/resolver.js - the Jira issue panel. Two optional write actions
 * (comment-readiness, create-review-page) are agent-only and run solely when
 * a user explicitly asks the agent to post or draft something.
 */

function requireKey(payload, field) {
  const value = payload && payload[field];
  if (!value || typeof value !== 'string') {
    throw new Error(`Missing required input: ${field}`);
  }
  return value.trim().toUpperCase();
}

export async function assessReadiness(payload) {
  const releaseIssueKey = requireKey(payload, 'releaseIssueKey');
  return buildReadinessReport(releaseIssueKey);
}

export async function findBlockers(payload) {
  const releaseIssueKey = requireKey(payload, 'releaseIssueKey');
  const { release, scope } = await gatherReleaseScope(releaseIssueKey);
  const blockers = extractBlockers(release, scope);
  return {
    releaseKey: release.key,
    releaseSummary: release.summary,
    blockerCount: blockers.length,
    blockers,
    note:
      blockers.length === 0
        ? 'No unresolved blockers found in the release scope.'
        : 'Blockers are ordered by tier (direct blockers of the release first), then by age.',
  };
}

export async function getLinkedContext(payload) {
  const issueKey = requireKey(payload, 'issueKey');
  const issue = await getIssue(issueKey);
  const [remoteLinks, confluencePages] = await Promise.all([
    getRemoteLinks(issueKey),
    searchPagesMentioning(issueKey),
  ]);
  const links = [...remoteLinks, ...confluencePages].filter((l) => l.url);
  return {
    issueKey: issue.key,
    issueSummary: issue.summary,
    linkCount: links.length,
    links,
    note:
      links.length === 0
        ? 'No linked Confluence pages or remote links found. Release notes may not exist yet.'
        : 'Check that the release notes page reflects the current scope before shipping.',
  };
}

export async function getWorkGraph(payload) {
  const issueKey = requireKey(payload, 'issueKey');
  const issue = await getIssue(issueKey);
  const graph = await getIssueGraph(issue);
  if (graph.graphAvailable) {
    return {
      issueKey,
      source: 'Teamwork Graph',
      issue: graph.issue,
      linkedWorkItems: graph.linkedWorkItems,
      pullRequests: graph.pullRequests,
      deployments: graph.deployments,
      devSignals: graph.devSignals,
      notes: graph.notes,
    };
  }
  // Fallback: derive the people-and-links view from Jira data so the action
  // still answers in environments where graph scopes are not yet approved.
  const { release, scope } = await gatherReleaseScope(issueKey);
  return {
    issueKey,
    source: 'Jira issue links (Teamwork Graph unavailable on this site)',
    graphNote: graph.reason,
    issue: { key: release.key, summary: release.summary, status: release.status },
    people: peopleFromScope(scope),
    relationships: scope
      .filter((i) => i.key !== release.key)
      .map((i) => ({
        key: i.key,
        summary: i.summary,
        status: i.status,
        assignee: i.assignee,
        blocks: i.blocksKeys,
        blockedBy: i.blockedByKeys,
      })),
  };
}

/**
 * Optional write-back: post the readiness verdict as a comment on the
 * release issue. Only invoked when a user explicitly asks the agent to post
 * it (actionVerb CREATE; automation-triggered agents will not call it).
 */
export async function commentReadiness(payload) {
  const releaseIssueKey = requireKey(payload, 'releaseIssueKey');
  const report = await buildReadinessReport(releaseIssueKey);
  const { commentId } = await addComment(releaseIssueKey, formatReportComment(report));
  return {
    commented: true,
    issueKey: releaseIssueKey,
    commentId,
    score: report.score,
    verdict: report.verdict,
    note: 'The readiness verdict was posted as a comment on the release issue.',
  };
}

/**
 * Optional write-back: draft a Confluence release-review page from the
 * readiness report. The page is a draft for humans to review - the agent
 * prompt tells users it still needs an owner pass before circulating.
 */
export async function createReviewPage(payload) {
  const releaseIssueKey = requireKey(payload, 'releaseIssueKey');
  const spaceKey = payload && payload.spaceKey;
  if (!spaceKey || typeof spaceKey !== 'string') {
    throw new Error('Missing required input: spaceKey (the Confluence space for the draft page)');
  }
  const report = await buildReadinessReport(releaseIssueKey);
  const title = `Release readiness review - ${releaseIssueKey} (${new Date().toISOString().slice(0, 10)})`;
  const page = await createPage(spaceKey.trim(), title, formatReportPageHtml(report));
  return {
    created: true,
    issueKey: releaseIssueKey,
    spaceKey: spaceKey.trim(),
    pageTitle: page.title,
    pageUrl: page.url,
    score: report.score,
    verdict: report.verdict,
    note: 'Draft page created in Confluence. It is a draft - review it before circulating.',
  };
}
