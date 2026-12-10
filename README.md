# ShipReady — Release Readiness Agent

A Forge app for **Codegeist 2026** (category: **Apps for Software Teams**) that answers
"can we ship this release?" with a computed, explainable readiness score — not a guess.

It surfaces the same capabilities four ways:

- **Rovo agent** (`rovo:agent`) — ask in Rovo chat: *"Is release PROJ-123 ready to ship?"*
  Four read actions plus two optional write-backs (post the verdict as a comment on the
  release issue; draft a Confluence review page), which run only when a user explicitly
  asks for them.
- **MCP tools** (`rovo:mcp`) — the four read actions exposed as tools for Rovo Studio
  custom agents and third-party MCP clients. Deliberately read-only.
- **Jira issue panel** (`jira:issuePanel`) — the readiness score, completion bar, blocker
  table and blocking chain on the release issue itself.
- **Release Radar** (`jira:globalPage`) — every release on the site (epics carrying a
  fixVersion) with its score, worst first, plus the scoring-settings form.

Data sources: Jira REST (scope, links, blockers, due dates), Confluence CQL (linked docs),
and the **Teamwork Graph API** (the work item, its linked pull requests and deployments),
with a Jira-link fallback when graph scopes are not approved on a site. No Forge LLM
calls — the score is deterministic code, so there is no LLM usage cost.

## How the score works

`src/readiness.js` is a pure, unit-tested scoring engine. For a release issue it gathers
the scope (children, subtasks, linked issues, fixVersion siblings, external blockers —
JQL search follows the `/search/jql` cursor pagination, so large releases are not
silently truncated), then:

- starts from the completion percentage of the scope — **excluding the release issue
  itself** (an epic is a container, not a unit of work);
- subtracts for unresolved **blockers, tiered by directness**: blocks the release itself
  (12) > blocks other scoped work (8) > label-flagged only (5). Priority alone never
  makes something a blocker;
- subtracts for the **critical path**: the longest unresolved blocking chain running
  into the release (3 per hop beyond the first, capped);
- subtracts for **overdue** issues (past duedate), **stale** open issues (untouched for
  `staleDays`, default 14) and **unassigned** open work;
- subtracts for **Teamwork Graph dev signals** when the graph answers: linked pull
  requests still open and linked deployments that failed or rolled back (work Jira
  calls "done" that is not proven merged or shipped);
- returns a 0–100 score, a verdict (Ready to ship / Ready with risks / At risk /
  Not ready), the human-readable reasons, and a recommendation.

The stale threshold and every penalty weight are **configurable per site** (Forge KVS)
from the settings form on the Release Radar page — no redeploy needed.

## Teamwork Graph integration (the honest version)

`src/twg.js` implements the published TWG API, verified against Atlassian's docs and
the installed `@forge/api` 8.5.1 types:

- Backend calls use `api.asUser().requestTeamworkGraph(query, variables, operationName)`
  — TWG has **no asApp variant**, and results are permission-filtered for the calling
  user. Every operation name follows the required `[company]_[operation]` shape, and a
  call only counts as successful with data **and** no GraphQL errors (TWG reports
  several failures as HTTP 200 + an errors array).
- The work item is fetched with the **direct object query** `jiraWorkItem(id:)` using
  its ARI (`ari:cloud:jira:<cloudId>:issue/<issueId>`; the cloudId comes from the Forge
  runtime app context). Linked PRs/deployments use the **curated queries**
  `jiraWorkItemLinkedExternalPullRequests` / `jiraWorkItemLinkedExternalDeployments`.
- There is **no curated query for work-item → work-item links**. That traversal needs a
  persisted Cypher query registered against the app; when an installer registers one
  and sets the `TWG_LINKED_ITEMS_QUERY_KEY` Forge variable, ShipReady uses it — until
  then the work-graph action falls back to Jira issue links and says so.
- Graph scopes are per object type and fail **silently** when missing, so the manifest
  declares all four: `read:graph:issue:jira`, `read:graph:user:atlassian`,
  `read:graph:pull-request:external`, `read:graph:deployment:external`. An org admin
  must approve them at install/upgrade time (scope changes are a major version:
  `forge install --upgrade`).

## Prerequisites

- Node.js 22+ and the Forge CLI: `npm install -g @forge/cli@latest`
- An Atlassian account and a free Atlassian Cloud developer site with **Jira** and
  **Confluence**: https://developer.atlassian.com/cloud/
- **Rovo activated** on the site (required for the agent and MCP modules). Rovo is included
  with Standard/Premium/Enterprise plans and their trials.
- An **organisation admin** must approve the Teamwork Graph scopes when installing the
  app. Without them, the graph-backed parts degrade gracefully to Jira data.

## Install (development site)

```bash
cd app
npm install
forge register        # writes your real app id into manifest.yml (replaces the placeholder)
forge lint
forge deploy
forge install --product jira --site <your-site>.atlassian.net
forge install --product confluence --site <your-site>.atlassian.net
```

Then open Rovo chat and look for **ShipReady Agent**, open any issue to find the
**ShipReady – Release Readiness** panel, or open the **Release Radar** global page.
After deploying, work through **DEPLOY-VERIFY.md** (in the parent folder) once — it
lists the behaviours that can only be proven against a live site.

## Test instructions (for judges)

1. Install the app from the installation link provided in the Devpost submission
   (Atlassian Cloud site with Jira + Confluence; Rovo activated; org admin approves the
   four Teamwork Graph scopes).
2. Create a project (or use the sample one on your site) and an epic/release issue, e.g.
   `PROJ-123`, with a fixVersion. Add child issues: mark most **Done**, leave one open
   issue linked to the epic with a **blocks** link, one open issue past its due date,
   and one unassigned. Create a Confluence page whose text mentions `PROJ-123`
   (e.g. "Release notes for PROJ-123").
3. In **Rovo chat**, open **ShipReady Agent** and ask:
   - "Is release PROJ-123 ready to ship?" → expect a low score, verdict *Not ready*, and
     the blocker, the overdue issue and the counts named.
   - "What is blocking PROJ-123?" → tiered blocker table.
   - "Show the linked docs and context for PROJ-123" → the Confluence page from step 2.
   - "Who owns the risk around PROJ-123?" → Teamwork Graph view (or the Jira fallback,
     labelled as such, if graph scopes were not approved).
   - "Post the readiness verdict on PROJ-123" → a comment with the verdict appears on
     the issue (optional write-back).
4. Mark the blocker **Done** and ask again → the score rises and the verdict improves.
5. Open `PROJ-123` in Jira → the **ShipReady** issue panel shows the same score, a
   completion bar and the blocker table.
6. Open the **Release Radar** page → the release appears with its score; change the
   stale threshold in the settings form, save, and re-ask the agent — the stale count
   follows the new threshold.
7. (MCP) In Rovo Studio, create a custom agent and add the **ShipReady MCP** tools; ask
   it for a readiness assessment — it calls the same actions.

## Local development checks (no Atlassian account needed)

```bash
npm run lint:syntax   # node --check on all backend modules
npm test              # unit tests: scoring engine, Jira normalisation, TWG helpers, settings
forge lint            # after `forge register` + `forge login`: validates manifest.yml
forge tunnel          # live-debug against your dev site
```

## Project layout

```
manifest.yml              Forge modules: rovo:agent, rovo:mcp, 6 actions, jira:issuePanel,
                          jira:globalPage, app.rovo discovery metadata
src/index.js              Action handlers (agent + MCP share the read actions)
src/report.js             Shared report assembly (scope + settings + TWG dev signals)
src/jira.js               Jira REST access, cursor-paginated search, scope gathering, comments
src/confluence.js         Confluence CQL search + review-page creation
src/twg.js                Teamwork Graph client (asUser, direct object + curated queries)
src/readiness.js          Pure scoring engine + default settings (unit-tested)
src/settings.js           Forge KVS storage for the configurable scoring weights
src/resolver.js           Issue panel resolver
src/radar-resolver.js     Release Radar + settings resolver
src/frontend/index.jsx    UI Kit issue panel (score, progress bar, blocker table)
src/frontend/radar.jsx    UI Kit Release Radar global page + settings form
test/                     Scoring engine, Jira normalisation, TWG helpers, settings tests
```

## Notes

- `app.id` in `manifest.yml` is a placeholder until `forge register` runs.
- `app.rovo` discovery metadata is included, as required for `rovo:mcp` apps from
  January 5, 2027.
- Optional: to enable Teamwork Graph linked-work-item traversal, register the persisted
  Cypher query documented in `src/twg.js` in the TWG Labs Query Builder and set it with
  `forge variables set TWG_LINKED_ITEMS_QUERY_KEY <queryKey>` (see DEPLOY-VERIFY.md).
- License: MIT.
