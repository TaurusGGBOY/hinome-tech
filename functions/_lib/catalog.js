import '../../public/resources.js';

export const SITE_ID = 'hinome-tech';
export const API_VERSION = 'v1';

export const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version',
};

export const PUBLIC_CACHE = 'public, max-age=300, stale-while-revalidate=3600';

export const PUBLIC_SITES = [
  {
    id: 'hinome-tech',
    name: '火市 技術課（火市・技术科）',
    url: 'https://hinome-tech.pages.dev/',
    description: '非官方粉丝导航与 Hinome 公开生态 Hub，汇集工具、百科、影像档案、亲历回顾与二创作品，并提供聚合只读 Remote MCP。',
    llms_txt: 'https://hinome-tech.pages.dev/llms.txt',
    openapi: 'https://hinome-tech.pages.dev/openapi.json',
    api_catalog: 'https://hinome-tech.pages.dev/.well-known/api-catalog',
    api_base: 'https://hinome-tech.pages.dev/api/v1/',
    mcp: 'https://hinome-tech.pages.dev/mcp',
    endpoints: [
      'GET /api/v1/catalog',
      'GET /api/v1/resources?q=&group=&tag=&limit=&offset=',
      'GET /api/v1/sites',
      'POST /mcp',
    ],
    scope_note: '只读目录与聚合 MCP 免鉴权；投稿接口 /submit 仅面向人工审核且严格限流。',
  },
  {
    id: 'hinome-subtitles',
    name: '火羽ひのめ · 直播回放字幕检索',
    url: 'https://hinome-subtitles.pages.dev/',
    description: '火羽直播录播的中日双语字幕检索与分段浏览，支持 B 站与 YouTube 回放时间戳直达。',
    llms_txt: 'https://hinome-subtitles.pages.dev/llms.txt',
    openapi: 'https://hinome-subtitles.pages.dev/openapi.json',
    api_catalog: 'https://hinome-subtitles.pages.dev/.well-known/api-catalog',
    api_base: 'https://hinome-subtitles.pages.dev/api/v1/',
    endpoints: [
      'GET /api/v1/recordings?source=&from=&to=&q=&limit=&offset=',
      'GET /api/v1/recordings/{id}?start_ms=&end_ms=&offset=&limit=',
      'GET /api/v1/search?q=&source=&from=&to=&recording_id=&limit=&context=',
    ],
    scope_note: '收录自 2026-10-31 首场起的指定直播回放系列（及后续接入场次），单次跨场搜索最多核对 24 个候选场次。',
  },
  {
    id: 'best-hinome',
    name: '火の眼（火羽直播间舆情与匿名统计）',
    url: 'https://best-hinome.pages.dev/',
    description: '按北京时间日期汇总火羽直播间的匿名弹幕与 SC 话题构成、情绪分布及长期趋势。',
    llms_txt: 'https://best-hinome.pages.dev/llms.txt',
    openapi: 'https://best-hinome.pages.dev/openapi.json',
    api_catalog: 'https://best-hinome.pages.dev/.well-known/api-catalog',
    api_base: 'https://best-hinome.pages.dev/api/v1/',
    endpoints: [
      'GET /api/v1/summary',
      'GET /api/v1/days?from=&to=&limit=&offset=&order=',
      'GET /api/v1/days/{date}?include_insights=1',
    ],
    scope_note: '严格脱敏，不包含任何原始 UID 或昵称；全部日期以 Asia/Shanghai 为准，反映最近一次发布的静态快照。',
  },
  {
    id: 'hinome-captains',
    name: '万舰的风景（火羽万舰纪念站）',
    url: 'https://hinome-captains.pages.dev/',
    description: '火羽万舰达成里程碑纪念站，仅暴露里程碑汇总统计与按精确数字 UID 查询单条公开快照记录。',
    llms_txt: 'https://hinome-captains.pages.dev/llms.txt',
    openapi: 'https://hinome-captains.pages.dev/openapi.json',
    api_catalog: 'https://hinome-captains.pages.dev/.well-known/api-catalog',
    api_base: 'https://hinome-captains.pages.dev/api/v1/',
    endpoints: [
      'GET /api/v1/meta',
      'GET /api/v1/guards/lookup?uid={numeric_uid}',
    ],
    scope_note: '仅反映该里程碑公开榜单快照，不代表实时在舰状态；不提供昵称搜索、列表遍历或批量导出。',
  },
];

export const SCOPE_NOTE = '非官方粉丝导航，汇总内置资源与已审核通过的公开推荐；只读接口免鉴权。';

export function normalizeText(value) {
  return String(value ?? '').normalize('NFKC').toLocaleLowerCase().trim();
}

export function parseRecommendations(source) {
  const prefix = 'window.HINOME_RECOMMENDATIONS = ';
  const trimmed = String(source ?? '').trimEnd();
  if (!trimmed.startsWith(prefix) || !trimmed.endsWith(';')) {
    throw new Error('invalid_recommendations_catalog');
  }
  const rows = JSON.parse(trimmed.slice(prefix.length, -1));
  if (!Array.isArray(rows)) {
    throw new Error('invalid_recommendations_catalog');
  }
  return rows;
}

export function buildCatalog(recommendations = []) {
  const builtinGroups = Array.isArray(globalThis.RESOURCE_GROUPS) ? globalThis.RESOURCE_GROUPS : [];
  const groups = builtinGroups.map((group) => {
    const builtinItems = (group.items ?? []).map((item) => ({
      group: group.title,
      title: item.title,
      url: item.url,
      description: item.description,
      tags: Array.isArray(item.tags) ? item.tags : [],
      aliases: Array.isArray(item.aliases) ? item.aliases : [],
      source: 'builtin',
    }));
    const recItems = recommendations
      .filter((entry) => entry && entry.section === group.title)
      .map((entry) => ({
        group: group.title,
        title: entry.title,
        url: entry.url,
        description: entry.description,
        tags: Array.isArray(entry.tags) ? entry.tags : [],
        aliases: [],
        source: 'recommendation',
      }));
    const items = [...builtinItems, ...recItems];
    return {
      title: group.title,
      count: items.length,
      items,
    };
  });

  const tags = Array.isArray(globalThis.RESOURCE_TAGS)
    ? [...globalThis.RESOURCE_TAGS]
    : [...new Set(groups.flatMap((g) => g.items.flatMap((item) => item.tags)))];

  return {
    groups,
    tags,
    sectionNames: groups.map((g) => g.title),
    totalResources: groups.reduce((sum, g) => sum + g.count, 0),
    flatItems: groups.flatMap((g) => g.items),
  };
}

export function filterResources(catalog, { q = '', group = '', tag = '', limit = 20, offset = 0 } = {}) {
  const normalizedGroup = group.trim();
  if (normalizedGroup && !catalog.sectionNames.includes(normalizedGroup)) {
    return {
      error: {
        status: 400,
        code: 'invalid_group',
        message: `未知分区: ${normalizedGroup}`,
        hint: `可选分区: ${catalog.sectionNames.join('、')}`,
      },
    };
  }

  const terms = normalizeText(q).split(/\s+/).filter(Boolean);
  const tagKey = normalizeText(tag);
  const matched = catalog.flatItems.filter((item) => {
    if (normalizedGroup && item.group !== normalizedGroup) return false;
    if (tagKey && !item.tags.some((t) => normalizeText(t) === tagKey)) return false;
    if (!terms.length) return true;
    const haystack = normalizeText([
      item.title,
      item.description,
      item.group,
      ...item.tags,
      ...item.aliases,
    ].join(' '));
    return terms.every((term) => haystack.includes(term));
  });

  const items = matched.slice(offset, offset + limit);
  return {
    items,
    total: matched.length,
    limit,
    offset,
    next_offset: offset + items.length < matched.length ? offset + items.length : null,
  };
}

export function clampInt(raw, fallback, min, max) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (!/^-?\d+$/.test(String(raw).trim())) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) return null;
  return Math.max(min, Math.min(max, value));
}

export async function loadCatalog(env, origin) {
  const fetchAsset = async (pathname) => {
    if (!env?.ASSETS?.fetch) {
      throw new Error('assets_binding_missing');
    }
    return env.ASSETS.fetch(new URL(pathname, origin));
  };

  let recommendations = [];
  const recRes = await fetchAsset('/recommendations.js');
  if (recRes.ok) {
    recommendations = parseRecommendations(await recRes.text());
  }

  let latestRelease = null;
  try {
    const relRes = await fetchAsset('/releases.json');
    if (relRes.ok) {
      const releases = await relRes.json();
      if (Array.isArray(releases) && releases[0]) {
        const first = releases[0];
        latestRelease = {
          version: first.version ?? null,
          date: first.date ?? null,
          title: first.title ?? null,
        };
      }
    }
  } catch {
    latestRelease = null;
  }

  return {
    ...buildCatalog(recommendations),
    latestRelease,
  };
}

export function okJson(data, meta = {}, headers = {}) {
  return new Response(
    JSON.stringify({
      ok: true,
      site: SITE_ID,
      api_version: API_VERSION,
      data,
      meta: {
        scope_note: SCOPE_NOTE,
        ...meta,
      },
    }),
    {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': PUBLIC_CACHE,
        ...CORS_HEADERS,
        ...headers,
      },
    },
  );
}

export function errJson(status, code, message, hint, headers = {}) {
  return new Response(
    JSON.stringify({
      ok: false,
      site: SITE_ID,
      api_version: API_VERSION,
      error: { code, message, hint },
    }),
    {
      status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...CORS_HEADERS,
        ...headers,
      },
    },
  );
}
