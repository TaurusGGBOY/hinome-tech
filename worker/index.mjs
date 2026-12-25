import { Buffer } from 'node:buffer';
import { cardCallback, handleCardAction } from '../bridge/feishu-cards.mjs';
import { editedFields, linkKey, receiptPattern, submission } from './fields.mjs';
import { checkPublication, claimPublication, dispatchPublications, refreshReviewCard, retryPublication, runJobs, sendOwnerNotice } from './jobs.mjs';
import { applyCardAction, buildCardForSubmission, claimCodexRepair, completeCodexRepair, getCardRefreshTargets } from './card-review.mjs';
import { digest, equal, query } from './security.mjs';

const minute = 60_000;
const builtInLinks = new Set(globalThis.RESOURCE_GROUPS.flatMap(({ items }) => items.map(({ url }) => linkKey(url))));

function ready(env) {
  return ['live', 'test'].includes(env.INTAKE_MODE) &&
    Boolean(env.PRIVATE_KEY && env.FEISHU_BRIDGE_URL && env.FEISHU_BRIDGE_TOKEN &&
      env.PUBLISH_TOKEN && env.AI);
}

function error(status, message) {
  return [status, { message }];
}

async function readBody(request, limit) {
  if (!request.body) {
    throw new Error('invalid_body');
  }
  const chunks = [];
  let size = 0;
  const reader = request.body.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error('invalid_body');
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return body;
}

async function readJson(request) {
  if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/json') throw new Error('invalid_body');
  const body = await readBody(request, 8192);
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid_body');
  return data;
}

async function submit(env, body, ip, test = false) {
  let data;
  try {
    data = submission(body);
  } catch {
    return error(400, '请核对表单内容。链接须使用 HTTPS，已有标签最多可选 6 个。');
  }
  if (new URL(data.url).hostname === 'space.bilibili.com') {
    return error(400, '这是 UP 主的个人空间。请打开具体作品，复制视频或图文的分享链接。');
  }
  const db = env.DB;
  const now = Date.now();
  const id = crypto.randomUUID();
  const key = linkKey(data.url);
  const channel = env.APPROVAL_MODE === 'card' ? 'card' : 'native';
  if (builtInLinks.has(key)) return error(409, '此资源链接已在目录中。');
  const network = await digest(env.PRIVATE_KEY, 'network:' + ip);
  try {
    await query(db, `INSERT INTO submissions
      (id, link_key, url, title, section, description, tags, ip_key, created, updated, next_at, test, review_channel)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, key, data.url, data.title, data.section, data.description, JSON.stringify(data.tags),
    network, now, now, now, Number(test), channel).run();
  } catch (err) {
    if (/admission_limit|recipient_limit|backlog_limit/.test(err.message)) {
      return error(429, '近期投稿较多，请稍后再试。');
    }
    if (/UNIQUE.*submissions.link_key/i.test(err.message)) {
      return error(409, '此资源链接近期已提交或已有记录。');
    }
    throw err;
  }
  return [202, test ? { id } : { accepted: true }];
}

async function publication(request, env, ctx, path) {
  if (!equal(request.headers.get('Authorization'), env.PUBLISH_TOKEN && 'Bearer ' + env.PUBLISH_TOKEN)) {
    return error(401, 'Unauthorized');
  }
  const db = env.DB;
  if (path === '/internal/test' && request.method === 'POST' && env.INTAKE_MODE === 'test' && ready(env)) {
    return submit(env, await readJson(request), 'operator-test', true);
  }
  if (path === '/internal/claim' && request.method === 'POST') {
    return [200, await claimPublication(db) ?? { id: null }];
  }
  const match = /^\/internal\/publication\/([^/]+)(\/retry)?$/.exec(path);
  if (!match || !receiptPattern.test(match[1])) return error(404, 'Not found');
  if (match[2]) {
    if (request.method !== 'POST') return error(405, 'Method not allowed');
    const { dispatchAt } = await readJson(request);
    if (!Number.isSafeInteger(dispatchAt) || dispatchAt <= 0) return error(400, 'Invalid dispatch time');
    await retryPublication(db, match[1], dispatchAt);
    return [200, { accepted: true }];
  }
  const row = await query(db, `SELECT id, state, edited, url FROM submissions
    WHERE id = ? AND test = 0 AND state IN ('publish','deploy','published')`, match[1]).first();
  if (!row) return error(404, 'Not found');
  if (request.method === 'GET') {
    return [200, {
      id: row.id, state: row.state, url: row.url, ...editedFields(JSON.parse(row.edited)),
    }];
  }
  if (request.method === 'POST') {
    if (row.state === 'published') return [200, { accepted: true }];
    if (!await checkPublication(env, row)) {
      return error(409, 'Live catalog has not been verified');
    }
    const now = Date.now();
    const completed = await query(db, `UPDATE submissions SET state = 'published', published = ?,
      next_at = ?, updated = ?, last_error = NULL, attempts = 0, lease = NULL, leased_until = NULL
      WHERE id = ? AND state IN ('publish', 'deploy') RETURNING *`, now, now, now, row.id).first();
    if (completed) {
      ctx.waitUntil(dispatchPublications(env));
      if (completed.review_channel === 'card' && completed.card_message_id) {
        ctx.waitUntil(refreshReviewCard(env, completed.card_message_id, buildCardForSubmission(completed, 'review')));
      }
      if (completed.plan_message && completed.plan_json) {
        ctx.waitUntil(refreshReviewCard(env, completed.plan_message, buildCardForSubmission(completed, 'plan')));
      }
    }
    return [200, { accepted: true }];
  }
  return error(405, 'Method not allowed');
}

async function publishedUpdates(db, request) {
  const cursor = new URL(request.url).searchParams.get('before');
  const match = cursor && /^(\d{13}):([0-9a-f-]{36})$/.exec(cursor);
  if (cursor && (!match || !receiptPattern.test(match[2]))) return error(400, '更新记录位置无效。');
  const pageSize = 20;
  const where = match ? 'AND (published < ? OR (published = ? AND id < ?))' : '';
  const params = match ? [Number(match[1]), Number(match[1]), match[2], pageSize + 1] : [pageSize + 1];
  const { results } = await query(db, `SELECT id, edited, url, published FROM submissions
    WHERE test = 0 AND state = 'published' AND published IS NOT NULL ${where}
    ORDER BY published DESC, id DESC LIMIT ?`, ...params).all();
  const page = results.slice(0, pageSize);
  const last = page.at(-1);
  return [200, {
    updates: page.map(({ edited, url, published }) => {
      const { title, section, description } = editedFields({ ...JSON.parse(edited), tags: [] });
      return { title, section, description, url, published };
    }),
    next: results.length > pageSize ? `${last.published}:${last.id}` : null,
  }];
}

async function repairRoute(request, env, ctx, path) {
  if (!equal(request.headers.get('Authorization'), env.REPAIR_RUNNER_TOKEN && 'Bearer ' + env.REPAIR_RUNNER_TOKEN)) {
    return error(401, 'Unauthorized');
  }
  const db = env.DB;
  if (path === '/internal/repair/claim' && request.method === 'POST') {
    const job = await claimCodexRepair(db);
    if (!job) return [200, { job: null }];
    if (job.card && job.repair.message_id && ctx?.waitUntil) {
      ctx.waitUntil(refreshReviewCard(env, job.repair.message_id, job.card));
    }
    return [200, { job: { repair: job.repair, submission: job.submission } }];
  }
  const completeMatch = /^\/internal\/repair\/([^/]+)\/complete$/.exec(path);
  if (completeMatch) {
    if (request.method !== 'POST') return error(405, 'Method not allowed');
    if (!receiptPattern.test(completeMatch[1])) return error(404, 'Not found');
    let body;
    try {
      body = await readJson(request);
    } catch {
      return error(400, 'Invalid repair result');
    }
    let completed;
    try {
      completed = await completeCodexRepair(db, completeMatch[1], body);
    } catch {
      return error(400, 'Invalid repair result');
    }
    if (!completed) return error(404, 'Not found');
    const title = completed.submission?.title ?? completed.repair.submission_id;
    const url = completed.submission?.url ?? '';
    const summaryText = (completed.repair.summary || completed.repair.error ||
      (completed.repair.status === 'done' ? '修复已完成。' : '修复失败，请检查日志。')).slice(0, 1200);
    const noticeText = [
      `【火市・技术科｜Codex 自动修复${completed.repair.status === 'done' ? '完成' : '失败'}】`,
      `资源：${title}`,
      ...(url ? [`链接：${url}`] : []),
      `结果：${summaryText}`,
    ].join('\n');
    const tasks = [sendOwnerNotice(env, { id: completed.repair.id, key: completed.repair.id, test: Boolean(completed.submission?.test), text: noticeText })];
    if (completed.card && completed.repair.message_id) {
      tasks.unshift(refreshReviewCard(env, completed.repair.message_id, completed.card));
    }
    if (ctx?.waitUntil) ctx.waitUntil(Promise.all(tasks));
    return [200, { ok: true, status: completed.repair.status }];
  }
  const refreshMatch = /^\/internal\/card-refresh\/([^/]+)$/.exec(path);
  if (refreshMatch) {
    if (request.method !== 'POST') return error(405, 'Method not allowed');
    if (!receiptPattern.test(refreshMatch[1])) return error(404, 'Not found');
    const info = await getCardRefreshTargets(db, refreshMatch[1]);
    if (!info) return error(404, 'Not found');
    if (!info.targets.length) return [200, { refreshed: false, reason: 'no_card' }];
    const refreshed = [];
    for (const target of info.targets) {
      if (await refreshReviewCard(env, target.messageId, target.card)) {
        refreshed.push(target.messageId);
      }
    }
    if (!refreshed.length) return error(502, 'Card refresh failed');
    return [200, { refreshed: true, messageIds: refreshed }];
  }
  return error(404, 'Not found');
}

async function handle(request, env, ctx) {
  const path = new URL(request.url).pathname;
  if (path === '/feishu/card-callback' && request.method === 'POST') {
    let raw;
    try {
      raw = Buffer.from(await readBody(request, 32768));
    } catch {
      return error(400, 'Invalid callback body');
    }
    const action = cardCallback(raw, Object.fromEntries(request.headers), {
      encryptKey: env.FEISHU_CALLBACK_ENCRYPT_KEY, verificationToken: env.FEISHU_CALLBACK_VERIFICATION_TOKEN,
      appId: env.FEISHU_APP_ID, owner: env.FEISHU_OWNER_OPEN_ID,
    }, Date.now(), reason => console.warn('Card callback rejected:', reason));
    if (!action) return error(403, 'Invalid callback');
    const startedAt = Date.now();
    let resolved;
    const reply = await handleCardAction(action, async (verified) => {
      resolved = await applyCardAction(env.DB, verified);
      return resolved;
    });
    if (resolved?.card && action.messageId && ctx?.waitUntil && (
      ['approved', 'rejected', 'accept_plan', 'stop_plan', 'published', 'repair_queued', 'repair_running'].includes(resolved.outcome) ||
      Date.now() - startedAt >= 1000
    )) {
      ctx.waitUntil(refreshReviewCard(env, action.messageId, resolved.card));
    }
    return [200, reply];
  }
  if (path === '/internal/card-action' && request.method === 'POST') {
    if (!equal(request.headers.get('Authorization'), env.FEISHU_BRIDGE_TOKEN && 'Bearer ' + env.FEISHU_BRIDGE_TOKEN)) {
      return error(401, 'Unauthorized');
    }
    const action = await readJson(request);
    const result = await applyCardAction(env.DB, action);
    if (!action.refreshCard || !result.card) return [200, result];
    // Acknowledge before Feishu's callback deadline; update the original
    // message through the message API on the Worker's remaining lifetime.
    ctx.waitUntil(refreshReviewCard(env, action.messageId, result.card));
    return [200, { outcome: result.outcome }];
  }
  if (path.startsWith('/internal/repair') || path.startsWith('/internal/card-refresh/')) {
    return repairRoute(request, env, ctx, path);
  }
  if (path.startsWith('/internal/')) return publication(request, env, ctx, path);
  if (path === '/config' && request.method === 'GET') {
    return [200, { accepting: env.INTAKE_MODE === 'live' && ready(env) }];
  }
  const ip = request.headers.get('CF-Connecting-IP');
  if (!ip || !(await env.EDGE_LIMIT.limit({ key: ip })).success) {
    return error(429, '访问过于频繁，请稍后再试。');
  }
  if (request.method === 'GET' && path === '/updates') {
    return publishedUpdates(env.DB, request);
  }
  if (request.method !== 'POST' || path !== '/submit') {
    return error(404, '页面不存在。');
  }
  if (request.headers.get('Origin') !== env.SITE_ORIGIN) return error(403, '请从技术科网站提交。');
  if (env.INTAKE_MODE !== 'live' || !ready(env)) return error(503, '投稿暂未开放。');
  let body;
  try {
    body = await readJson(request);
  } catch {
    return error(400, '表单内容无效。');
  }
  return submit(env, body, ip);
}

export default {
  async fetch(request, env, ctx) {
    const headers = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Type': 'application/json; charset=utf-8',
      Vary: 'Origin',
    };
    if (request.headers.get('Origin') === env.SITE_ORIGIN) {
      headers['Access-Control-Allow-Origin'] = env.SITE_ORIGIN;
      headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
      headers['Access-Control-Allow-Headers'] = 'Content-Type';
    }
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    try {
      const [status, body] = await handle(request, env, ctx);
      return new Response(JSON.stringify(body), { status, headers });
    } catch {
      // External responses and D1 error contexts may contain submitted data.
      return new Response(JSON.stringify({ message: '服务暂不可用，请稍后再试。' }), { status: 503, headers });
    }
  },
  scheduled(_controller, env, ctx) {
    if (env.PRIVATE_KEY) ctx.waitUntil(runJobs(env));
  },
};
