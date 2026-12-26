import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { onRequest as middleware } from '../functions/_middleware.js';
import { onRequest as catalogHandler } from '../functions/api/v1/catalog.js';
import { onRequest as resourcesHandler } from '../functions/api/v1/resources.js';
import { onRequest as sitesHandler } from '../functions/api/v1/sites.js';
import { onRequest as mcpHandler } from '../functions/mcp.js';

const root = path.resolve(import.meta.dirname, '..');
const publicDir = path.join(root, 'public');

function makeEnv(extra = {}) {
  return {
    ASSETS: {
      async fetch(url) {
        const pathname = new URL(url).pathname;
        const filePath = path.join(publicDir, pathname.replace(/^\/+/, ''));
        if (!fs.existsSync(filePath)) return new Response('Not found', { status: 404 });
        const ext = path.extname(filePath);
        const type = ext === '.json' ? 'application/json' : ext === '.js' ? 'text/javascript' : 'text/plain';
        return new Response(fs.readFileSync(filePath), { status: 200, headers: { 'Content-Type': type } });
      },
    },
    ...extra,
  };
}

test('static discovery files are valid and exclude hinome-vocab', () => {
  const llms = fs.readFileSync(path.join(publicDir, 'llms.txt'), 'utf8');
  const openapi = JSON.parse(fs.readFileSync(path.join(publicDir, 'openapi.json'), 'utf8'));
  const apiCatalog = JSON.parse(fs.readFileSync(path.join(publicDir, '.well-known/api-catalog'), 'utf8'));
  const robots = fs.readFileSync(path.join(publicDir, 'robots.txt'), 'utf8');

  assert.equal(openapi.openapi, '3.1.0');
  assert.ok(openapi.paths['/api/v1/catalog']);
  assert.ok(openapi.paths['/api/v1/resources']);
  assert.ok(openapi.paths['/api/v1/sites']);
  assert.ok(Array.isArray(apiCatalog.linkset));
  assert.match(robots, /Allow:\s*\/api\/v1\//);

  for (const text of [llms, JSON.stringify(openapi), JSON.stringify(apiCatalog), robots]) {
    assert.ok(!text.includes('hinome-vocab'), 'public discovery must not mention hinome-vocab');
  }
});

test('catalog, resources, and sites endpoints return unified envelope', async () => {
  const env = makeEnv();

  const catRes = await catalogHandler({ request: new Request('https://hinome-tech.pages.dev/api/v1/catalog'), env });
  assert.equal(catRes.status, 200);
  const cat = await catRes.json();
  assert.equal(cat.ok, true);
  assert.equal(cat.site, 'hinome-tech');
  assert.equal(cat.api_version, 'v1');
  assert.ok(cat.data.total_resources > 0);
  assert.ok(cat.data.latest_release?.version);

  const searchRes = await resourcesHandler({
    request: new Request('https://hinome-tech.pages.dev/api/v1/resources?q=字幕&limit=5'),
    env,
  });
  assert.equal(searchRes.status, 200);
  const search = await searchRes.json();
  assert.equal(search.ok, true);
  assert.ok(search.data.items.length > 0 && search.data.items.length <= 5);

  const badGroupRes = await resourcesHandler({
    request: new Request('https://hinome-tech.pages.dev/api/v1/resources?group=不存在的分区'),
    env,
  });
  assert.equal(badGroupRes.status, 400);
  const badGroup = await badGroupRes.json();
  assert.equal(badGroup.ok, false);
  assert.match(badGroup.error.hint, /实用工具/);

  const sitesRes = await sitesHandler({ request: new Request('https://hinome-tech.pages.dev/api/v1/sites'), env });
  const sitesBody = await sitesRes.json();
  assert.equal(sitesBody.data.sites.length, 4);
  assert.ok(!JSON.stringify(sitesBody).includes('hinome-vocab'));
});

test('middleware injects Link on HTML, handles OPTIONS, and leaves /submit untouched', async () => {
  const htmlRes = await middleware({
    request: new Request('https://hinome-tech.pages.dev/'),
    next: async () => new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } }),
  });
  assert.match(htmlRes.headers.get('Link') || '', /api-catalog/);
  assert.match(htmlRes.headers.get('Link') || '', /\/mcp/);

  const optRes = await middleware({
    request: new Request('https://hinome-tech.pages.dev/mcp', { method: 'OPTIONS' }),
    next: async () => new Response('should not run'),
  });
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('Access-Control-Allow-Origin'), '*');

  const submitRes = await middleware({
    request: new Request('https://hinome-tech.pages.dev/submit', { method: 'POST' }),
    next: async () => new Response('ok', { status: 202 }),
  });
  assert.equal(submitRes.status, 202);
  assert.equal(submitRes.headers.get('Access-Control-Allow-Origin'), null);
});

test('mcp handles initialize, tools/list, tools/call, and upstream errors', async () => {
  const calls = [];
  const env = makeEnv({
    async UPSTREAM_FETCH(url) {
      calls.push(String(url));
      if (String(url).includes('/api/v1/search')) {
        return new Response(JSON.stringify({ ok: true, data: { hits: [{ ja: 'こんにちは' }] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('<html>not json</html>', { status: 502, headers: { 'Content-Type': 'text/html' } });
    },
  });

  const post = (body) => mcpHandler({
    request: new Request('https://hinome-tech.pages.dev/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env,
  });

  const getRes = await mcpHandler({ request: new Request('https://hinome-tech.pages.dev/mcp'), env });
  assert.equal(getRes.status, 405);

  const init = await (await post({
    jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' },
  })).json();
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'hinome-mcp');

  const notif = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notif.status, 202);

  const list = await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  assert.equal(list.result.tools.length, 6);
  assert.ok(!JSON.stringify(list).includes('hinome-vocab'));

  const subCall = await (await post({
    jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hinome_search_subtitles', arguments: { q: 'こんにちは' } },
  })).json();
  assert.equal(subCall.result.isError, false);
  assert.match(calls[0], /hinome-subtitles\.pages\.dev\/api\/v1\/search/);

  const badCap = await (await post({
    jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'hinome_lookup_captain', arguments: { uid: 'not-a-uid' } },
  })).json();
  assert.equal(badCap.result.isError, true);

  const monErr = await (await post({
    jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'hinome_get_monitor_data', arguments: {} },
  })).json();
  assert.equal(monErr.result.isError, true);
});
