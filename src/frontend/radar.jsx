import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Heading,
  Inline,
  Label,
  Lozenge,
  ProgressBar,
  Stack,
  Strong,
  Text,
  Textfield,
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

const SETTING_FIELDS = [
  { key: 'staleDays', label: 'Stale threshold (days without an update)' },
  { key: 'blockerPenaltyDirect', label: 'Penalty: blocker of the release itself' },
  { key: 'blockerPenaltyChain', label: 'Penalty: blocker of other scoped work' },
  { key: 'blockerPenaltyFlagged', label: 'Penalty: label-flagged blocker' },
  { key: 'overduePenaltyPerIssue', label: 'Penalty per overdue issue' },
  { key: 'stalePenaltyPerIssue', label: 'Penalty per stale issue' },
  { key: 'unassignedPenaltyPerIssue', label: 'Penalty per unassigned issue' },
];

function SettingsForm({ settings, onSaved }) {
  const [values, setValues] = useState(null);
  const [status, setStatus] = useState('');

  useEffect(() => {
    if (settings) {
      const initial = {};
      for (const f of SETTING_FIELDS) initial[f.key] = String(settings[f.key] ?? '');
      setValues(initial);
    }
  }, [settings]);

  if (!values) return <Text>Loading settings…</Text>;

  const save = () => {
    const patch = {};
    for (const f of SETTING_FIELDS) patch[f.key] = Number(values[f.key]);
    invoke('saveSettings', patch)
      .then((res) => {
        if (res && res.saved) {
          setStatus('Settings saved. New assessments use the updated weights.');
          onSaved(res.settings);
        } else {
          setStatus((res && res.error) || 'Could not save settings.');
        }
      })
      .catch((err) => setStatus(`Could not save settings: ${err.message}`));
  };

  return (
    <Stack space="space.100">
      <Heading as="h3">Scoring settings</Heading>
      <Text>
        Tune the readiness score to your team's release culture. Stored per site; every surface
        (agent, MCP tools, panel, this radar) uses the same weights.
      </Text>
      {SETTING_FIELDS.map((f) => (
        <Box key={f.key}>
          <Label labelFor={f.key}>{f.label}</Label>
          <Textfield
            id={f.key}
            value={values[f.key]}
            onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
          />
        </Box>
      ))}
      <Inline space="space.100" alignBlock="center">
        <Button appearance="primary" onClick={save}>
          Save settings
        </Button>
        {status ? <Text>{status}</Text> : null}
      </Inline>
    </Stack>
  );
}

function Radar() {
  const [data, setData] = useState(null);
  const [settings, setSettings] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    invoke('getRadar')
      .then((res) => {
        if (res && res.error) setError(res.error);
        else setData(res);
      })
      .catch((err) => setError(`Failed to load release radar: ${err.message}`));
    invoke('getSettings')
      .then((s) => setSettings(s))
      .catch(() => setSettings(null));
  }, []);

  if (error) {
    return (
      <Box padding="space.300">
        <Text>{error}</Text>
      </Box>
    );
  }
  if (!data) {
    return (
      <Box padding="space.300">
        <Text>Loading release radar…</Text>
      </Box>
    );
  }

  return (
    <Box padding="space.300">
      <Stack space="space.300">
        <Stack space="space.100">
          <Heading as="h2">Release Radar</Heading>
          <Text>
            Every release on this site (epics carrying a fixVersion), scored by ShipReady and
            ordered worst-first - the one at the top needs you. Scores here are Jira-only; open
            a release or ask the ShipReady Agent for the Teamwork Graph-backed number.
          </Text>
        </Stack>
        {data.releases.length === 0 ? (
          <Text>No releases found. Create an epic with a fixVersion to see it here.</Text>
        ) : (
          data.releases.map((r) => (
            <Box key={r.key} padding="space.150">
              <Stack space="space.100">
                <Inline space="space.100" alignBlock="center">
                  <Heading as="h3">
                    {r.key} - {r.summary}
                  </Heading>
                  {r.error ? (
                    <Lozenge appearance="removed">could not score</Lozenge>
                  ) : (
                    <Lozenge appearance={verdictAppearance(r.verdict)}>
                      {r.score}/100 - {r.verdict}
                    </Lozenge>
                  )}
                </Inline>
                {r.error ? (
                  <Text>{r.error}</Text>
                ) : (
                  <>
                    <ProgressBar value={r.counts.completionPct / 100} />
                    <Text>
                      {(r.fixVersions || []).join(', ')} · <Strong>{r.counts.done}</Strong> of{' '}
                      <Strong>{r.counts.total}</Strong> done · {r.counts.blockers} blockers ·{' '}
                      {r.counts.overdue} overdue · {r.counts.stale} stale ·{' '}
                      {r.counts.unassigned} unassigned
                    </Text>
                    <Text>{r.recommendation}</Text>
                  </>
                )}
              </Stack>
            </Box>
          ))
        )}
        <SettingsForm settings={settings} onSaved={setSettings} />
      </Stack>
    </Box>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <Radar />
  </React.StrictMode>
);
