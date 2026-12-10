import Resolver from '@forge/resolver';
import { buildReadinessReport } from './report.js';

const resolver = new Resolver();

/**
 * Backs the ShipReady Jira issue panel. When a user opens the panel on an
 * issue, we treat that issue as the release root and return the same
 * readiness report the Rovo agent would produce in chat.
 */
resolver.define('getReadiness', async ({ context }) => {
  const issueKey =
    context && context.extension && context.extension.issue
      ? context.extension.issue.key
      : null;
  if (!issueKey) {
    return { error: 'Open this panel from a Jira issue to see its release readiness.' };
  }
  try {
    return await buildReadinessReport(issueKey, {
      cloudId: context && context.cloudId ? context.cloudId : undefined,
    });
  } catch (err) {
    return { error: `Could not compute readiness for ${issueKey}: ${err.message}` };
  }
});

export const handler = resolver.getDefinitions();
