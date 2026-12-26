const CORS_GET = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version',
};

const CORS_MCP = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version',
};

const DISCOVERY_TYPES = {
  '/llms.txt': 'text/markdown; charset=utf-8',
  '/openapi.json': 'application/openapi+json; charset=utf-8',
  '/.well-known/api-catalog': 'application/linkset+json; charset=utf-8',
  '/robots.txt': 'text/plain; charset=utf-8',
};

const LINK_HEADER = [
  '</.well-known/api-catalog>; rel="api-catalog"',
  '</llms.txt>; rel="alternate"; type="text/markdown"',
  '</openapi.json>; rel="describedby"; type="application/openapi+json"',
  '</mcp>; rel="service"',
].join(', ');

export async function onRequest(context) {
  const { request, next } = context;
  const pathname = new URL(request.url).pathname;

  // Leave existing recommendation endpoints completely untouched.
  if (pathname === '/config' || pathname === '/submit') {
    return next();
  }

  const isMcp = pathname === '/mcp';
  const isApi = pathname.startsWith('/api/v1/');
  const isDiscovery = Object.hasOwn(DISCOVERY_TYPES, pathname);

  if (request.method === 'OPTIONS' && (isMcp || isApi || isDiscovery)) {
    return new Response(null, {
      status: 204,
      headers: isMcp ? CORS_MCP : CORS_GET,
    });
  }

  const response = await next();
  if (pathname === '/' || pathname === '/index.html') {
    const headers = new Headers(response.headers);
    headers.set('Link', LINK_HEADER);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  if (isDiscovery) {
    const headers = new Headers(response.headers);
    headers.set('Content-Type', DISCOVERY_TYPES[pathname]);
    headers.set('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
    for (const [k, v] of Object.entries(CORS_GET)) headers.set(k, v);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  return response;
}
