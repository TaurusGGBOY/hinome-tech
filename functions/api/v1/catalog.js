import { errJson, loadCatalog, okJson } from '../../_lib/catalog.js';

export async function onRequest({ request, env }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return errJson(405, 'method_not_allowed', '仅支持 GET/HEAD 请求', '请使用 GET /api/v1/catalog 获取目录。');
  }
  try {
    const origin = new URL(request.url).origin;
    const catalog = await loadCatalog(env, origin);
    const body = okJson(
      {
        groups: catalog.groups,
        tags: catalog.tags,
        total_resources: catalog.totalResources,
        latest_release: catalog.latestRelease,
      },
      {
        as_of: catalog.latestRelease?.date ?? null,
        version: catalog.latestRelease?.version ?? null,
        total: catalog.totalResources,
      },
    );
    return request.method === 'HEAD' ? new Response(null, { status: body.status, headers: body.headers }) : body;
  } catch (error) {
    return errJson(500, 'catalog_load_failed', '目录读取失败', `请稍后重试或访问 /resources.js (${error.message})`);
  }
}
