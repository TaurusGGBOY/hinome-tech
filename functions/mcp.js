import { PUBLIC_SITES, clampInt, filterResources, loadCatalog } from './_lib/catalog.js';

const MCP_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version',
};

const SUPPORTED_PROTOCOLS = ['2025-03-26', '2024-11-05'];
const SUBTITLES_BASE = 'https://hinome-subtitles.pages.dev';
const MONITOR_BASE = 'https://best-hinome.pages.dev';
const CAPTAINS_BASE = 'https://hinome-captains.pages.dev';
const MAX_BODY_BYTES = 65536;

export const MCP_TOOLS = [
  {
    name: 'hinome_list_sites',
    description: '列出 4 个 Hinome 公开站点及其 API、llms.txt、openapi.json 和 MCP 发现入口。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'hinome_search_resources',
    description: '搜索火市・技术科（hinome-tech）公开导航目录中的实用工具、百科资料、影像档案、亲历回顾与二创作品。',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '关键词（多词 AND 匹配标题、简介、分区、标签、别名）' },
        group: { type: 'string', description: '按分区名精确筛选，例如：实用工具、百科资料、影像档案、亲历回顾、动画短片、MC创作、音乐鬼畜、同人绘画' },
        tag: { type: 'string', description: '按标签精确筛选' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: '返回条数（1-50，默认 20）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hinome_search_subtitles',
    description: '跨场检索火羽ひのめ直播回放的中日双语字幕，返回命中句、前后文与 B 站/YouTube 时间戳直达链。',
    inputSchema: {
      type: 'object',
      required: ['q'],
      properties: {
        q: { type: 'string', description: '日文或中文检索词' },
        source: { type: 'string', enum: ['bilibili', 'youtube'], description: '可选来源筛选' },
        from: { type: 'string', description: '可选起始日期 YYYY-MM-DD' },
        to: { type: 'string', description: '可选结束日期 YYYY-MM-DD' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
        context: { type: 'integer', minimum: 0, maximum: 5, default: 1, description: '每条命中前后附带字幕句数' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hinome_get_subtitle_recording',
    description: '按录播 ID 分段读取单场火羽直播回放的双语字幕。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '录播 ID，如 BV 号或 YouTube 视频 ID' },
        start_ms: { type: 'integer', minimum: 0, description: '可选开始毫秒位置' },
        end_ms: { type: 'integer', minimum: 0, description: '可选结束毫秒位置' },
        offset: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hinome_get_monitor_data',
    description: '读取火の眼（best-hinome）匿名直播统计：不传 date 时返回总览，传入 date (YYYY-MM-DD) 时返回该日统计与可选洞察。不含任何 UID 或昵称。',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: '可选北京时间日期 YYYY-MM-DD；留空则返回站点概览' },
        include_insights: { type: 'boolean', default: true, description: '查询具体日期时是否附带当日 insights' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hinome_lookup_captain',
    description: '读取万舰的风景（hinome-captains）里程碑统计；传入精确数字 B 站 UID 时仅查询该单条公开快照记录。不支持昵称搜索或列表遍历。',
    inputSchema: {
      type: 'object',
      properties: {
        uid: { type: 'string', description: '可选精确数字 B 站 UID；留空则返回里程碑汇总统计' },
      },
      additionalProperties: false,
    },
  },
];

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...MCP_CORS,
    },
  });
}

function rpcResult(id, result) {
  return jsonResponse({ jsonrpc: '2.0', id, result });
}

function rpcError(id, code, message, data = undefined, httpStatus = 200) {
  const error = data === undefined ? { code, message } : { code, message, data };
  return jsonResponse({ jsonrpc: '2.0', id, error }, httpStatus);
}

function toolOk(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: false,
  };
}

function toolErr(code, message, hint) {
  const payload = { ok: false, error: { code, message, hint } };
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: true,
  };
}

async function fetchUpstreamJson(env, url, siteHint) {
  const fetcher = env?.UPSTREAM_FETCH ?? globalThis.fetch;
  try {
    const controller = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(10_000) : undefined;
    const response = await fetcher(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'hinome-mcp/1.0' },
      signal: controller,
    });
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      return toolErr(
        'upstream_non_json',
        `上游站点返回了非 JSON 响应 (HTTP ${response.status})`,
        `请直接访问 ${siteHint} 查看站点状态或稍后重试。`,
      );
    }
    const body = await response.json();
    if (!response.ok) {
      return {
        content: [{ type: 'text', text: JSON.stringify(body, null, 2) }],
        structuredContent: body,
        isError: true,
      };
    }
    return toolOk(body);
  } catch (error) {
    return toolErr(
      'upstream_request_failed',
      `请求上游失败: ${error?.message || 'unknown_error'}`,
      `请确认上游站点 ${siteHint} 可用后重试。`,
    );
  }
}

async function callTool(name, args, { env, origin }) {
  const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};

  if (name === 'hinome_list_sites') {
    return toolOk({ ok: true, site: 'hinome-tech', data: { sites: PUBLIC_SITES } });
  }

  if (name === 'hinome_search_resources') {
    const limit = clampInt(input.limit, 20, 1, 50);
    if (limit === null) return toolErr('invalid_limit', 'limit 必须是 1-50 的整数', '请将 limit 设为 1 到 50。');
    const catalog = await loadCatalog(env, origin);
    const result = filterResources(catalog, {
      q: typeof input.q === 'string' ? input.q.slice(0, 100) : '',
      group: typeof input.group === 'string' ? input.group : '',
      tag: typeof input.tag === 'string' ? input.tag : '',
      limit,
      offset: 0,
    });
    if (result.error) return toolErr(result.error.code, result.error.message, result.error.hint);
    return toolOk({
      ok: true,
      site: 'hinome-tech',
      data: { items: result.items },
      meta: {
        total: result.total,
        limit: result.limit,
        as_of: catalog.latestRelease?.date ?? null,
        version: catalog.latestRelease?.version ?? null,
      },
    });
  }

  if (name === 'hinome_search_subtitles') {
    const q = typeof input.q === 'string' ? input.q.trim() : '';
    if (!q || q.length > 100) return toolErr('invalid_query', '参数 q 必填且不超过 100 字符', '请提供日文或中文关键词 q。');
    const params = new URLSearchParams({ q });
    if (input.source === 'bilibili' || input.source === 'youtube') params.set('source', input.source);
    if (typeof input.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.from)) params.set('from', input.from);
    if (typeof input.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.to)) params.set('to', input.to);
    const limit = clampInt(input.limit, 10, 1, 50);
    const context = clampInt(input.context, 1, 0, 5);
    if (limit !== null) params.set('limit', String(limit));
    if (context !== null) params.set('context', String(context));
    return fetchUpstreamJson(env, `${SUBTITLES_BASE}/api/v1/search?${params}`, `${SUBTITLES_BASE}/llms.txt`);
  }

  if (name === 'hinome_get_subtitle_recording') {
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (!/^[A-Za-z0-9_-]{4,64}$/.test(id)) {
      return toolErr('invalid_recording_id', '录播 ID 格式不正确', '请传入有效的录播 ID（如 BV 号），可先调用 hinome_search_subtitles 获取。');
    }
    const params = new URLSearchParams();
    if (Number.isSafeInteger(input.start_ms) && input.start_ms >= 0) params.set('start_ms', String(input.start_ms));
    if (Number.isSafeInteger(input.end_ms) && input.end_ms >= 0) params.set('end_ms', String(input.end_ms));
    const offset = clampInt(input.offset, 0, 0, 100000);
    const limit = clampInt(input.limit, 50, 1, 200);
    if (offset !== null) params.set('offset', String(offset));
    if (limit !== null) params.set('limit', String(limit));
    const qs = params.toString();
    return fetchUpstreamJson(
      env,
      `${SUBTITLES_BASE}/api/v1/recordings/${encodeURIComponent(id)}${qs ? '?' + qs : ''}`,
      `${SUBTITLES_BASE}/llms.txt`,
    );
  }

  if (name === 'hinome_get_monitor_data') {
    const date = typeof input.date === 'string' ? input.date.trim() : '';
    if (!date) {
      return fetchUpstreamJson(env, `${MONITOR_BASE}/api/v1/summary`, `${MONITOR_BASE}/llms.txt`);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return toolErr('invalid_date', '日期格式必须为 YYYY-MM-DD', '请传北京时间日期（如 2026-12-22）或留空查看总览。');
    }
    const includeInsights = input.include_insights === false ? '0' : '1';
    return fetchUpstreamJson(
      env,
      `${MONITOR_BASE}/api/v1/days/${date}?include_insights=${includeInsights}`,
      `${MONITOR_BASE}/llms.txt`,
    );
  }

  if (name === 'hinome_lookup_captain') {
    const uid = typeof input.uid === 'string' ? input.uid.trim() : '';
    if (!uid) {
      return fetchUpstreamJson(env, `${CAPTAINS_BASE}/api/v1/meta`, `${CAPTAINS_BASE}/llms.txt`);
    }
    if (!/^[1-9]\d{0,19}$/.test(uid)) {
      return toolErr(
        'invalid_uid',
        'uid 必须是精确的正整数 B 站 UID',
        '万舰的风景仅支持里程碑汇总或精确数字 UID 查询，不支持昵称搜索或列表遍历。',
      );
    }
    return fetchUpstreamJson(
      env,
      `${CAPTAINS_BASE}/api/v1/guards/lookup?uid=${encodeURIComponent(uid)}`,
      `${CAPTAINS_BASE}/llms.txt`,
    );
  }

  return toolErr('unknown_tool', `未知工具: ${name}`, `可用工具: ${MCP_TOOLS.map((t) => t.name).join(', ')}`);
}

export async function onRequest({ request, env }) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: MCP_CORS });
  }
  if (request.method !== 'POST') {
    return jsonResponse(
      {
        ok: false,
        site: 'hinome-tech',
        error: {
          code: 'method_not_allowed',
          message: 'MCP 端点仅接受 POST JSON-RPC 2.0 请求',
          hint: 'Use POST /mcp with JSON-RPC 2.0 Streamable HTTP',
        },
      },
      405,
    );
  }

  let raw;
  try {
    raw = await request.text();
  } catch {
    return rpcError(null, -32700, 'Parse error', 'Unable to read request body', 400);
  }
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) {
    return rpcError(null, -32600, 'Request too large', 'Body exceeds 64 KiB limit', 413);
  }

  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return rpcError(null, -32700, 'Parse error', 'Invalid JSON', 400);
  }
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return rpcError(message?.id ?? null, -32600, 'Invalid Request', 'Expected a single JSON-RPC 2.0 request object', 400);
  }

  const { id, method, params } = message;

  if (method === 'notifications/initialized' || (id === undefined && method.startsWith('notifications/'))) {
    return new Response(null, { status: 202, headers: MCP_CORS });
  }

  if (method === 'initialize') {
    const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
    const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
    return rpcResult(id ?? null, {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'hinome-mcp', version: '1.0.0' },
      instructions: '只读 Hinome 生态聚合 MCP。提供站点发现、火市・技术科资源搜索、直播字幕检索、火の眼匿名统计和万舰的风景精确 UID 查询。',
    });
  }

  if (method === 'ping') {
    return rpcResult(id ?? null, {});
  }

  if (method === 'tools/list') {
    return rpcResult(id ?? null, { tools: MCP_TOOLS });
  }

  if (method === 'tools/call') {
    const toolName = typeof params?.name === 'string' ? params.name : '';
    if (!toolName) return rpcError(id ?? null, -32602, 'Invalid params', 'Missing params.name');
    const origin = new URL(request.url).origin;
    const result = await callTool(toolName, params?.arguments, { env, origin });
    return rpcResult(id ?? null, result);
  }

  return rpcError(id ?? null, -32601, 'Method not found', `Unsupported method: ${method}`);
}
