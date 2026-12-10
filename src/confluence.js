import api, { route } from '@forge/api';

/**
 * Confluence context for ShipReady: pages that mention an issue key
 * (release notes drafts, runbooks, decision records) via CQL search.
 * Requires the read:confluence-content.summary scope.
 */
export async function searchPagesMentioning(issueKey, limit = 10) {
  try {
    const cql = `type = page AND text ~ "${issueKey}" ORDER BY lastmodified DESC`;
    const res = await api
      .asApp()
      .requestConfluence(route`/wiki/rest/api/content/search?cql=${cql}&limit=${limit}`, {
        headers: { Accept: 'application/json' },
      });
    if (!res.ok) {
      console.warn(`Confluence search failed (${res.status})`);
      return [];
    }
    const data = await res.json();
    const base = data._links && data._links.base ? data._links.base : '';
    return (data.results || []).map((p) => ({
      title: p.title,
      url: p._links && p._links.webui ? `${base}${p._links.webui}` : null,
      source: 'Confluence page mentioning the issue key',
    }));
  } catch (err) {
    console.warn(`Confluence search error: ${err.message}`);
    return [];
  }
}

/**
 * Create a Confluence page from storage-format HTML (backs the optional
 * create-review-page Rovo action). Requires the write:confluence-content
 * scope. Returns the new page's title and URL.
 */
export async function createPage(spaceKey, title, storageHtml) {
  const body = {
    type: 'page',
    title,
    space: { key: spaceKey },
    body: { storage: { value: storageHtml, representation: 'storage' } },
  };
  const res = await api.asApp().requestConfluence(route`/wiki/rest/api/content`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(
      `Could not create Confluence page in space ${spaceKey} (${res.status}): ${detail.slice(0, 300)}`
    );
  }
  const data = await res.json();
  const base = (data._links && data._links.base) || '';
  const webui = (data._links && data._links.webui) || '';
  return { pageId: data.id || null, title: data.title || title, url: webui ? `${base}${webui}` : null };
}
