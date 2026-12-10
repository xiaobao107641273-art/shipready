import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Heading,
  Inline,
  Lozenge,
  ProgressBar,
  Stack,
  Strong,
  Text,
} from '@forge/react';
import { invoke } from '@forge/bridge';

function verdictAppearance(verdict) {
  switch (verdict) {
    case 'Ready to ship':
      return 'success';
    case 'Ready with risks':
      return 'moved';
    case 'At risk':
      return 'inprogress';
    default:
      return 'removed';
  }
}

function tierLabel(tier) {
  if (tier === 'direct') return 'blocks release';
  if (tier === 'chain') return 'blocks scope work';
  return 'flagged';
}

function Panel() {
  const [report, setReport] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    invoke('getReadiness')
      .then((data) => {
        if (data && data.error) setError(data.error);
        else setReport(data);
      })
      .catch((err) => setError(`Failed to load readiness: ${err.message}`));
  }, []);

  if (error) {
    return (
      <Box padding="space.200">
        <Text>{error}</Text>
      </Box>
    );
  }
  if (!report) {
    return (
      <Box padding="space.200">
        <Text>Computing release readiness…</Text>
      </Box>
    );
  }

  const c = report.counts;
  return (
    <Box padding="space.200">
      <Stack space="space.200">
        <Inline space="space.100" alignBlock="center">
          <Heading as="h3">Readiness score: {report.score}/100</Heading>
          <Lozenge appearance={verdictAppearance(report.verdict)}>{report.verdict}</Lozenge>
        </Inline>
        <ProgressBar value={c.completionPct / 100} />
        <Text>
          <Strong>{c.done}</Strong> of <Strong>{c.total}</Strong> scoped issues done (
          {c.completionPct}%) · <Strong>{c.blockers}</Strong> blockers ·{' '}
          <Strong>{c.overdue}</Strong> overdue · <Strong>{c.stale}</Strong> stale ·{' '}
          <Strong>{c.unassigned}</Strong> unassigned
          {c.openPullRequests !== null && c.openPullRequests !== undefined
            ? ` · ${c.openPullRequests} open PRs · ${c.failedDeployments} failed deployments (Teamwork Graph)`
            : ''}
        </Text>
        {report.criticalPath && report.criticalPath.depth > 1 ? (
          <Text>
            <Strong>Blocking chain ({report.criticalPath.depth} deep):</Strong>{' '}
            {report.criticalPath.chain.join(' → ')}
          </Text>
        ) : null}
        {report.blockers.length > 0 ? (
          <Stack space="space.050">
            <Text>
              <Strong>Blockers</Strong>
            </Text>
            {report.blockers.slice(0, 8).map((b) => (
              <Inline key={b.key} space="space.100" alignBlock="center">
                <Text>
                  <Strong>{b.key}</Strong> {b.summary}
                </Text>
                <Lozenge appearance={b.tier === 'direct' ? 'removed' : 'inprogress'}>
                  {tierLabel(b.tier)}
                </Lozenge>
                <Text>{b.assignee || 'Unassigned'}</Text>
              </Inline>
            ))}
          </Stack>
        ) : null}
        {report.reasons.slice(0, 4).map((reason, i) => (
          <Text key={i}>• {reason}</Text>
        ))}
        <Text>
          <Strong>Recommendation:</Strong> {report.recommendation}
        </Text>
        {report.graphNote ? <Text>Teamwork Graph: {report.graphNote}</Text> : null}
        <Text>
          Ask the ShipReady Agent in Rovo chat for the full analysis, linked release notes, or
          to post this verdict back to the issue.
        </Text>
      </Stack>
    </Box>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <Panel />
  </React.StrictMode>
);
