import { clampInt, errJson, filterResources, loadCatalog, okJson } from '../../_lib/catalog.js';

export async function onRequest({ request, env }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return errJson(405, 'method_not_allowed', '仅支持 GET/HEAD 请求', '请使用 GET /api/v1/resources?q=... 搜索资源。');
  }
  const url = new URL(request.url);
  const q = url.searchParams.get('q') ?? '';
  if (q.length > 100) {
    return errJson(400, 'query_too_long', '查询词超过 100 字符上限', '请缩短关键词 q 后重试。');
  }
  const limit = clampInt(url.searchParams.get('limit'), 20, 1, 50);
  const offset = clampInt(url.searchParams.get('offset'), 0, 0, 10000);
  if (limit === null || offset === null) {
    return errJson(400, 'invalid_pagination', 'limit 或 offset 必须是整数', 'limit 范围 1-50（默认 20），offset >= 0。');
  }

  try {
    const catalog = await loadCatalog(env, url.origin);
    const result = filterResources(catalog, {
      q,
      group: url.searchParams.get('group') ?? '',
      tag: url.searchParams.get('tag') ?? '',
      limit,
      offset,
    });
    if (result.error) {
      return errJson(result.error.status, result.error.code, result.error.message, result.error.hint);
    }
    const body = okJson(
      { items: result.items },
      {
        as_of: catalog.latestRelease?.date ?? null,
        version: catalog.latestRelease?.version ?? null,
        query: q || null,
        total: result.total,
        limit: result.limit,
        offset: result.offset,
        next_offset: result.next_offset,
      },
    );
    return request.method === 'HEAD' ? new Response(null, { status: body.status, headers: body.headers }) : body;
  } catch (error) {
    return errJson(500, 'catalog_load_failed', '资源搜索失败', `请稍后重试 (${error.message})`);
  }
}
