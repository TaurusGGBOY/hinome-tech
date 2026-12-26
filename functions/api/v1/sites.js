import { PUBLIC_SITES, errJson, okJson } from '../../_lib/catalog.js';

export async function onRequest({ request }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return errJson(405, 'method_not_allowed', '仅支持 GET/HEAD 请求', '请使用 GET /api/v1/sites 获取公开站点列表。');
  }
  const body = okJson(
    { sites: PUBLIC_SITES },
    {
      as_of: null,
      version: '1.0.0',
      total: PUBLIC_SITES.length,
      scope_note: '仅列出 Hinome 公开生态的 4 个站点及其发现入口。',
    },
  );
  return request.method === 'HEAD' ? new Response(null, { status: body.status, headers: body.headers }) : body;
}
