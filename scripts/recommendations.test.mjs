import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { pollOnce } from './codex-repair-daemon.mjs';
import worker from '../worker/index.mjs';
import { editedTags } from '../worker/fields.mjs';
import { inspectSource } from '../worker/source-content.mjs';
import { formatProgressMessage, generateEntry, runJobs } from '../worker/jobs.mjs';
import { approvalDecision, approvalForm, startApproval, definition } from '../bridge/server.mjs';
import { cardCallback, handleCardAction, reviewCard, sendProgressMessage, sendRepairMessage, sendReviewCard } from '../bridge/feishu-cards.mjs';
import { bilibiliArticle, bilibiliSource } from '../bridge/bilibili.mjs';

const origin = 'https://hinome-tech.pages.dev';
const testTime = 1_800_000_000_000;
const owner = 'ou_test_owner';
const migration = ['0001_recommendations.sql', '0002_published_updates.sql', '0003_review_cards.sql', '0004_progress_reports.sql', '0005_recovery.sql', '0006_codex_repairs.sql']
  .map((name) => fs.readFileSync(new URL('../worker/migrations/' + name, import.meta.url), 'utf8')).join('\n');
const proposed = {
  title: '待审核素材',
  url: 'https://example.org/talk',
  section: '亲历回顾',
  description: '原始投稿介绍',
  tags: ['直播数据', '弹幕'],
};
const modelFields = { title: '站长确认的目录标题', description: '编辑后确认收录的目录介绍内容。', section: '影像档案' };
const edit = { ...modelFields, tags: proposed.tags };
const sourceText = '这份回顾整理了活动的筹备经过、现场流程和三位观众的采访。正文依次介绍了节目单、现场布置和演出结束后的观众交流，并附有活动照片及对应时间。末尾补充了参与者对节目编排的印象。';

test('automatic collection adds a single version and resource, including on retry', (t) => {
  const directory = fs.mkdtempSync(join(tmpdir(), 'hinome-tech-release-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(join(directory, 'public'));
  for (const file of ['recommendations.js', 'resources.js', 'releases.json']) {
    fs.copyFileSync(new URL('../public/' + file, import.meta.url), join(directory, 'public', file));
  }
  const notes = join(directory, 'public/releases.json');
  const originalReleases = JSON.parse(fs.readFileSync(notes, 'utf8'));
  const packet = join(directory, 'packet.json');
  fs.writeFileSync(packet, JSON.stringify({
    id: '223e4567-e89b-42d3-a456-556642440000', state: 'publish', url: proposed.url, ...edit,
  }));
  const updater = fileURLToPath(new URL('./update-recommendation.mjs', import.meta.url));
  const update = () => execFileSync(process.execPath, [updater, packet], { cwd: directory, encoding: 'utf8' }).trim();
  const version = update();
  const [major, minor, patch] = originalReleases[0].version.split('.');
  assert.equal(version, `${major}.${minor}.${Number(patch) + 1}`);
  const added = JSON.parse(fs.readFileSync(notes, 'utf8'));
  assert.equal(added[0].version, version);
  assert.match(added[0].date, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(added[0].resources, [{ url: proposed.url, ...modelFields }]);
  assert.deepEqual(added.slice(1), originalReleases);
  const catalog = join(directory, 'public/recommendations.js');
  const published = fs.readFileSync(catalog, 'utf8');
  assert(published.includes(proposed.url));
  assert.equal(update(), version);
  assert.deepEqual(JSON.parse(fs.readFileSync(notes, 'utf8')), added);
  assert.equal(fs.readFileSync(catalog, 'utf8'), published);
});

function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(migration);
  const env = {
    SITE_ORIGIN: origin, INTAKE_MODE: 'live',
    PRIVATE_KEY: 'unit-test-key', PUBLISH_TOKEN: 'unit-test-publish-token',
    REPAIR_RUNNER_TOKEN: 'unit-test-repair-token',
    FEISHU_BRIDGE_URL: 'https://approval.example.org', FEISHU_BRIDGE_TOKEN: 'unit-test-bridge-token',
    EDGE_LIMIT: { limit: async () => ({ success: true }) },
    DB: {
      prepare: (statement) => ({
        bind: (...args) => ({
          first: async () => sql.prepare(statement).get(...args),
          all: async () => ({ results: sql.prepare(statement).all(...args) }),
          run: async () => sql.prepare(statement).run(...args),
        }),
      }),
    },
  };
  const request = async (path, body, options = {}) => {
    const response = await worker.fetch(new Request('https://api.example.org' + path, {
      method: options.method ?? (body ? 'POST' : 'GET'),
      headers: {
        Origin: options.origin ?? origin,
        'CF-Connecting-IP': options.ip ?? '192.0.2.1',
        'Content-Type': 'application/json',
        ...(options.internal ? { Authorization: 'Bearer ' + env.PUBLISH_TOKEN } : {}),
        ...(options.bridge ? { Authorization: 'Bearer ' + env.FEISHU_BRIDGE_TOKEN } : {}),
        ...(options.repair ? { Authorization: 'Bearer ' + env.REPAIR_RUNNER_TOKEN } : {}),
      },
      body: body && JSON.stringify(body),
    }), env, { waitUntil: options.waitUntil ?? (() => {}) });
    return { status: response.status, body: await response.json() };
  };
  return { sql, env, request };
}

test('hard intake quotas remain atomic for concurrent requests', async (t) => {
  const { sql, env, request } = fixture();
  t.mock.method(Date, 'now', () => testTime);
  env.AI = {};
  assert.equal((await request('/submit', { ...proposed, url: 'http://example.org' })).status, 400);
  assert.equal((await request('/submit', proposed, { origin: 'https://another.example.org' })).status, 403);
  assert.equal((await request('/submit', { ...proposed, url: 'https://best-hinome.pages.dev/?utm_source=mirror' })).status, 409);
  assert.equal((await request('/submit', { ...proposed, tags: ['自造标签'] })).status, 400);
  assert.equal((await request('/submit', { ...proposed, tags: '直播数据' })).status, 400);
  const a = await request('/submit', proposed);
  assert.equal(a.status, 202);
  assert.equal((await request('/submit', { ...proposed, url: proposed.url + '/?utm_content=a' })).status, 409);
  const concurrent = await Promise.all(Array.from({ length: 12 }, (_, index) =>
    request('/submit', { ...proposed, url: proposed.url + index }, { ip: '192.0.2.' + (index + 1) })));
  assert.equal(concurrent.filter(({ status }) => status === 202).length, 4);
  assert.equal(concurrent.filter(({ status }) => status === 429).length, 8);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM submissions').get().n, 5);
  env.EDGE_LIMIT.limit = async () => ({ success: false });
  assert.equal((await request('/submit', proposed)).status, 429);
});

test('day cap, per-network cap and backlog cap are durable', () => {
  const { sql } = fixture();
  const add = sql.prepare(`INSERT INTO submissions (id, link_key, url, title, section,
    description, tags, ip_key, created, updated, next_at) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?)`);
  const insert = (i, now, ip) => add.run(String(i), String(i), proposed.url, proposed.title,
    proposed.section, proposed.description, ip ?? String(i), now, now, now);
  for (let i = 0; i < 30; i++) insert(i, testTime + i * 360_001);
  assert.throws(() => insert(30, testTime + 30 * 360_001), /admission_limit/);
  for (let i = 0; i < 5; i++) insert(100 + i, testTime + 86400000 + i * 360_001, 'same');
  assert.throws(() => insert(105, testTime + 86400000 + 5 * 360_001, 'same'), /network_limit|recipient_limit/);
  for (let i = 0; i < 65; i++) insert(200 + i, testTime + (i + 2) * 86400000);
  assert.throws(() => insert(400, testTime + 70 * 86400000), /backlog_limit/);
});

test('real decision field flows separately into an allowlisted edit and awaits verified publication', async (t) => {
  const { sql, env, request } = fixture();
  t.mock.method(Date, 'now', () => testTime);
  const opinion = '换成影像档案，简介补足实际内容。';
  let entry;
  let prompt;
  let resultFromFeishu = { status: 'pending' };
  env.AI = { run: async (_model, input) => {
    prompt = JSON.parse(input.messages[1].content);
    return { response: modelFields };
  }};
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.href === env.FEISHU_BRIDGE_URL + '/approvals') {
      assert.equal(options.redirect, 'manual');
      assert.equal(JSON.parse(options.body).description, proposed.description);
      assert.equal(Object.hasOwn(JSON.parse(options.body), 'ip_key'), false);
      return Response.json({ instance: '096ba37a-0936-4c6a-8213-5b1d4e9b8001' });
    }
    if (url.host === 'approval.example.org') return Response.json(resultFromFeishu);
    if (url.href === proposed.url) return new Response(sourceText);
    assert.equal(url.origin, origin);
    return new Response('window.HINOME_RECOMMENDATIONS = ' + JSON.stringify(entry ? [entry] : []) + ';\n');
  });
  const submitted = await request('/submit', proposed);
  const id = sql.prepare('SELECT id FROM submissions').get().id;
  assert.equal(submitted.status, 202);
  assert.deepEqual(submitted.body, { accepted: true });
  await runJobs(env);
  assert.equal(sql.prepare('SELECT state FROM submissions').get().state, 'review');
  resultFromFeishu = { status: 'approved', opinion };
  sql.exec('UPDATE submissions SET next_at = 0');
  await runJobs(env);
  assert.equal(prompt.站长编辑意见, opinion);
  assert.equal(prompt.资源内容.text, sourceText);
  assert(!JSON.stringify(prompt).includes(proposed.description));
  assert.deepEqual((await request('/updates')).body, { updates: [], next: null });
  assert.equal((await request('/internal/claim', {}, { internal: false })).status, 401);
  assert.deepEqual((await request('/internal/claim', null, { internal: true, method: 'POST' })).body,
    { id, dispatchAt: testTime });
  const data = (await request('/internal/publication/' + id, null, { internal: true })).body;
  assert.deepEqual(data, { id, state: 'publish', url: proposed.url, ...edit });
  assert.equal((await request('/internal/publication/' + id, {}, { internal: true })).status, 409);
  entry = { id, url: proposed.url, ...edit };
  assert.equal((await request('/internal/publication/' + id, {}, { internal: true })).status, 200);
  const { published } = sql.prepare('SELECT published FROM submissions').get();
  assert.equal(published, testTime);
  assert.deepEqual((await request('/updates')).body, {
    updates: [{ ...modelFields, url: proposed.url, published }], next: null,
  });
});

test('the scheduled retry recovers an already-approved submission without an opinion', async (t) => {
  const { sql, env, request } = fixture();
  let now = testTime;
  t.mock.method(Date, 'now', () => now);
  const approvalId = crypto.randomUUID();
  let response = new Response(null, { status: 503 });
  let editorialInput;
  let attempts = 0;
  env.AI = { run: async (_model, input) => {
    editorialInput = JSON.parse(input.messages[1].content);
    assert.match(input.messages[0].content, /事实须有资源内容支持/);
    return { response: modelFields };
  }};
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    if (String(input) === proposed.url) return new Response(sourceText);
    if (options.method === 'POST') return Response.json({ instance: approvalId });
    assert.equal(new URL(input).pathname, '/approvals/' + approvalId);
    attempts++;
    return response.clone();
  });
  assert.equal((await request('/submit', proposed)).status, 202);
  await runJobs(env);
  const row = () => sql.prepare('SELECT state, next_at, last_error, opinion FROM submissions').get();
  assert.equal(row().state, 'review');
  assert.equal(row().last_error, 'retry_review:feishu_http_503');

  response = Response.json({ status: 'approved' });
  now = row().next_at - 1;
  await runJobs(env);
  assert.equal(attempts, 1);
  assert.equal(row().state, 'review');

  now++;
  await runJobs(env);
  assert.equal(attempts, 2);
  assert.equal(row().state, 'publish');
  assert.equal(row().opinion, '');
  assert.equal(row().last_error, null);
  assert.equal(Object.hasOwn(editorialInput, '站长编辑意见'), false);
  assert.equal(editorialInput.资源内容.text, sourceText);
});

test('rejection, pending and tests are private, and old public routes are gone', async (t) => {
  const { sql, env, request } = fixture();
  env.AI = { run: async () => { assert.fail('Rejected submissions must not reach editing'); } };
  env.INTAKE_MODE = 'test';
  assert.equal((await request('/submit', proposed)).status, 503);
  const internal = await request('/internal/test', proposed, { internal: true });
  assert.equal(internal.status, 202);
  env.INTAKE_MODE = 'live';
  const live = await request('/submit', { ...proposed, url: proposed.url + '2', tags: [] });
  assert.equal(live.status, 202);
  t.mock.method(globalThis, 'fetch', async (input) => Response.json({
    status: 'rejected',
    opinion: new URL(input).pathname.endsWith(internal.body.id) ? '内部审批意见。' : ' \n  ',
  }));
  sql.exec("UPDATE submissions SET state = 'review', approval_id = id");
  await runJobs(env);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM submissions WHERE state='rejected'").get().n, 2);
  assert.equal(sql.prepare('SELECT opinion FROM submissions WHERE test=0').get().opinion, '');
  assert.equal(sql.prepare('SELECT opinion FROM submissions WHERE test=1').get().opinion, '内部审批意见。');
  const id = sql.prepare('SELECT id FROM submissions WHERE test = 0').get().id;
  assert.equal((await request('/results')).status, 404);
  assert.equal((await request('/status/' + id)).status, 404);
  assert.equal((await request('/status/' + internal.body.id)).status, 404);
  assert.deepEqual((await request('/updates')).body, { updates: [], next: null });
});

test('updates contain only live publications and paginate newest first', async (t) => {
  const { sql, env, request } = fixture();
  t.mock.method(Date, 'now', () => testTime);
  env.AI = {};
  const insert = sql.prepare(`INSERT INTO submissions (id, link_key, url, title, section, description,
    tags, ip_key, created, updated, next_at, state, test, edited, published)
    VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?)`);
  const add = (n, status = 'published', internal = 0, published = testTime + n) =>
    insert.run(crypto.randomUUID(), String(n), proposed.url + n, proposed.title,
      proposed.section, proposed.description, String(n), testTime - 4_000_000_000 + 120_000_000 * n,
      testTime, testTime, status, internal, JSON.stringify(edit), published);
  for (let i = 1; i <= 22; i++) add(i);
  add(23, 'published', 1);
  add(24, 'rejected');
  add(25, 'review');
  add(26, 'deploy');
  add(27, 'published', 0, null);
  const first = (await request('/updates')).body;
  assert.equal(first.updates.length, 20);
  assert.equal(first.updates[0].published, testTime + 22);
  assert.equal(first.updates.at(-1).published, testTime + 3);
  const second = (await request('/updates?before=' + encodeURIComponent(first.next))).body;
  assert.deepEqual(second.updates.map((entry) => entry.published), [testTime + 2, testTime + 1]);
  assert.equal(second.next, null);
});

test('edited content preserves selected tags, supports pool and new tags, and validates a short description', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(sourceText));
  const row = { ...proposed, opinion: '请补充用途。', tags: JSON.stringify([...proposed.tags, '旧自由标签']) };
  let seenPrompt;
  const env = { AI: { run: async (_model, input) => {
    seenPrompt = JSON.parse(input.messages[1].content);
    return { response: modelFields };
  } } };
  assert.deepEqual(await generateEntry(env, row), edit);
  assert(Array.isArray(seenPrompt.现有标签池) && seenPrompt.现有标签池.includes('直播数据'));
  env.AI.run = async () => ({ response: { ...modelFields, tags: ['直播数据', '公屏监测'] } });
  assert.deepEqual(await generateEntry(env, row), { ...modelFields, tags: ['直播数据', '公屏监测'] });
  env.AI.run = async () => ({ response: { ...modelFields, extra: 'bad' } });
  await assert.rejects(generateEntry(env, row), /invalid_edit/);
  env.AI.run = async () => ({ response: { ...modelFields, tags: '直播数据' } });
  await assert.rejects(generateEntry(env, row), /invalid_edit/);
  env.AI.run = async () => ({ response: { ...modelFields, tags: ['https://example.org'] } });
  await assert.rejects(generateEntry(env, row), /invalid_public_text/);
  assert.throws(() => editedTags(['1', '2', '3', '4', '5', '6', '7']), /invalid_tags/);
  env.AI.run = async () => ({ response: { ...modelFields, tags: ['二创', '1', '2', '3', '4', '5', '6', '7', ''] } });
  assert.deepEqual((await generateEntry(env, row)).tags, ['1', '2', '3', '4', '5', '6']);
  env.AI.run = async () => ({ response: { ...modelFields, description: '第一句。第二句。第三句。' } });
  assert.equal((await generateEntry(env, row)).description, '第一句。第二句。');
  env.AI.run = async () => ({ response: { ...modelFields, description: '演出记录'.repeat(12) } });
  assert.match((await generateEntry(env, row)).description, /^(?:演出记录){1,8}(?:演出)?…$/);
  env.AI.run = async () => ({ response: { ...modelFields, description: '活动全流程记录与观众访谈整理，'.repeat(18) } });
  assert((await generateEntry(env, row)).description.length <= 34);
  const long = '这份资料介绍演出筹备、现场流程和观众采访。正文附有节目单。最后收录了参与者的感受。';
  env.AI.run = async (_model, input) => {
    const context = JSON.parse(input.messages[1].content);
    if (context.资源内容) return { response: { ...modelFields, description: long } };
    assert.deepEqual(context, { description: long });
    return { response: { description: '介绍演出筹备和现场流程，附观众采访与节目单。' } };
  };
  assert.equal((await generateEntry(env, row)).description, '介绍演出筹备和现场流程，附观众采访与节目单。');
  env.AI.run = async (_model, input) => {
    const context = JSON.parse(input.messages[1].content);
    if (context.资源内容) return { response: { ...modelFields, description: long } };
    return { response: { description: '演出介绍' } };
  };
  assert.equal((await generateEntry(env, row)).description, '这份资料介绍演出筹备、现场流程和观众采访。正文附有节目单。');
});

test('an approved Bilibili submission with a failed brief rewrite reaches the publish queue in one tick', async (t) => {
  const { env, request, sql } = fixture();
  const firstClause = '火羽粉丝服成员展示自己在我的世界搭建的奖杯';
  const long = firstClause + '，并用近景展示每座奖杯的装饰、底座和周围的场地。';
  const calls = [];
  env.AI = { run: async (_model, input) => {
    const context = JSON.parse(input.messages[1].content);
    calls.push(context);
    if (context.资源内容) return { response: { ...modelFields, description: long } };
    assert.equal(context.description, long);
    throw new Error('rewrite unavailable');
  } };
  t.mock.method(globalThis, 'fetch', async (input) => {
    assert.equal(new URL(input).pathname, '/sources/bilibili');
    return Response.json({ title: '奖杯展示', subtitles: long });
  });
  const url = 'https://www.bilibili.com/video/BV1TvyZz6ERq';
  assert.equal((await request('/submit', { ...proposed, url })).status, 202);
  sql.exec("UPDATE submissions SET state = 'edit', next_at = 0");
  await runJobs(env);
  const row = sql.prepare('SELECT state, edited, attempts, last_error FROM submissions').get();
  assert.equal(calls.length, 2);
  assert.equal(row.state, 'publish');
  assert.equal(row.attempts, 0);
  assert.equal(row.last_error, null);
  assert.equal(JSON.parse(row.edited).description, firstClause + '。');
});

test('an unverified source pauses before a model call', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 403 }));
  const { env, request, sql } = fixture();
  env.AI = { run: async () => assert.fail('No generation without source evidence') };
  assert.equal((await request('/submit', proposed)).status, 202);
  sql.exec("UPDATE submissions SET state = 'edit', next_at = 0");
  await runJobs(env);
  const row = sql.prepare('SELECT state, edited, last_error FROM submissions').get();
  assert.equal(row.state, 'suggest');
  assert.equal(row.edited, null);
});

test('Bilibili video editing receives storyboard images alongside author, description, and tags', async (t) => {
  const env = {
    FEISHU_BRIDGE_URL: 'https://approval.example.org',
    FEISHU_BRIDGE_TOKEN: 'fixture',
    AI: { run: async (model, input) => {
      assert.match(model, /llama-4-scout/);
      const [text, frames] = input.messages[1].content;
      const payload = JSON.parse(text.text);
      assert.equal(payload.来源标题, '来源分段');
      assert.equal(payload.资源内容.author, '时风瞬K');
      assert.equal(payload.资源内容.description, 'B站原视频简介内容');
      assert.deepEqual(payload.资源内容.tags, ['同人', '音乐']);
      assert.match(frames.image_url.url, /^data:image\/jpeg;base64,/);
      assert(!text.text.includes(proposed.description));
      return { response: modelFields };
    } },
  };
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.href === env.FEISHU_BRIDGE_URL + '/sources/bilibili') {
      assert.equal(options.headers.Authorization, 'Bearer fixture');
      assert.equal(options.redirect, 'manual');
      return Response.json(await bilibiliSource(JSON.parse(options.body)));
    }
    if (url.pathname === '/x/web-interface/view') return Response.json({
      code: 0,
      data: {
        owner: { name: '时风瞬K' },
        desc: 'B站原视频简介内容',
        pages: [{ page: 1, cid: 98 }, { page: 2, cid: 99, part: '来源分段' }],
      },
    });
    if (url.pathname === '/x/tag/archive/tags') return Response.json({
      code: 0,
      data: [{ tag_name: '同人' }, { tag_name: '音乐' }],
    });
    if (url.pathname === '/x/player/videoshot') {
      assert.equal(url.searchParams.get('cid'), '99');
      return Response.json({ code: 0, data: { image: ['//bimp.hdslb.com/videoshot/99-1.jpg'], index: [0, 10] } });
    }
    if (url.pathname === '/x/player/wbi/v2') return Response.json({ code: 0, data: {} });
    assert.equal(url.href, 'https://bimp.hdslb.com/videoshot/99-1.jpg@1600w.jpg');
    assert.equal(Object.hasOwn(options.headers, 'Authorization'), false);
    return new Response(new Uint8Array([255, 216, 255, 217]), { headers: { 'Content-Type': 'image/jpeg' } });
  });
  const url = 'https://www.bilibili.com/video/BV1TvyZz6ERq?p=2';
  assert.deepEqual(await generateEntry(env, { ...proposed, url, tags: JSON.stringify(proposed.tags) }), edit);
});

test('Feishu maps dynamic fields and recovers a duplicate instance', async () => {
  const fields = ['资源名称', '来源链接', '分区', '资源简介'];
  const spec = { form: JSON.stringify(fields.map((name, i) => ({ type: 'input', name, id: 'new-' + i }))) };
  const candidate = { ...proposed, test: true, tags: ['回顾'], id: crypto.randomUUID() };
  const form = approvalForm(spec, candidate);
  assert.deepEqual(form.map(({ id }) => id), ['new-0', 'new-1', 'new-2', 'new-3']);
  assert.match(form[0].value, /^【联调·不公开】/);
  const instance = crypto.randomUUID();
  const approval = { instance_code: instance, approval_code: definition, open_id: owner };
  const recovered = await startApproval(async (path) => {
    if (path.startsWith('/approvals/')) return spec;
    if (path === '/instances') throw Object.assign(new Error('duplicate'), { code: 60012 });
    assert.equal(path, '/instances/' + candidate.id);
    return approval;
  }, owner, candidate);
  assert.deepEqual(recovered, { instance });
});

test('terminal owner decisions allow absent opinions and preserve supplied text verbatim', () => {
  const instance = crypto.randomUUID();
  for (const [status, event] of [['APPROVED', 'PASS'], ['REJECTED', 'REJECT']]) {
    const decision = {
      instance_code: instance.toUpperCase(), approval_code: definition, open_id: owner, status,
      task_list: [{ open_id: owner, status, id: 'matching-task' }],
    };
    const timeline = { type: event, task_id: 'matching-task', open_id: owner };
    for (const comment of [{}, { comment: null }, { comment: '' }, { comment: ' \n\t ' }]) {
      assert.deepEqual(approvalDecision({ ...decision, timeline: [{ ...timeline, ...comment }] }, owner, instance),
        { status: status.toLowerCase(), opinion: '' });
    }
    const opinion = ' 很有精神 \n';
    assert.deepEqual(approvalDecision({ ...decision, timeline: [{ ...timeline, comment: opinion }] }, owner, instance),
      { status: status.toLowerCase(), opinion });
    assert.throws(() => approvalDecision({ ...decision, timeline: [{ ...timeline, comment: { value: '' } }] }, owner, instance),
      /Invalid approval opinion/);
  }
});

test('an empty opinion cannot stand in for this instance’s genuine owner decision', () => {
  const instance = crypto.randomUUID();
  const timeline = { type: 'PASS', task_id: 'matching-task', open_id: owner };
  const decision = {
    instance_code: instance, approval_code: definition, open_id: owner, status: 'APPROVED',
    task_list: [{ open_id: owner, status: 'APPROVED', id: 'matching-task' }],
    timeline: [timeline],
  };
  for (const mismatch of [
    { instance_code: crypto.randomUUID() },
    { approval_code: crypto.randomUUID() },
    { open_id: 'another-submitter' },
    { reverted: true },
    { status: 'REJECTED' },
    { task_list: [{ ...decision.task_list[0], status: 'PENDING' }] },
    { task_list: [{ ...decision.task_list[0], open_id: 'another-reviewer' }] },
    { timeline: [{ ...timeline, task_id: 'another-node' }] },
    { timeline: [{ ...timeline, open_id: 'another-reviewer' }] },
    { timeline: [{ ...timeline, open_id: undefined }] },
    { timeline: [{ ...timeline, type: 'AUTO_PASS' }] },
    { timeline: [timeline, timeline] },
  ]) {
    assert.throws(() => approvalDecision({ ...decision, ...mismatch }, owner, instance), /approval identity|human decision/);
  }
  assert.deepEqual(approvalDecision({ ...decision, status: 'PENDING', timeline: [] }, owner, instance), { status: 'pending' });
});

function encryptedCallback(payload, config, timestamp = String(Math.floor(testTime / 1000))) {
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', createHash('sha256').update(config.encryptKey).digest(), iv);
  const encrypted = Buffer.concat([iv, cipher.update(JSON.stringify(payload)), cipher.final()]);
  const body = Buffer.from(JSON.stringify({ encrypt: encrypted.toString('base64') }));
  const nonce = 'signed_nonce';
  const headers = {
    'x-lark-request-timestamp': timestamp,
    'x-lark-request-nonce': nonce,
    'x-lark-signature': createHash('sha256').update(timestamp + nonce + config.encryptKey).update(body).digest('hex'),
  };
  return { body, headers };
}

test('Feishu callbacks require a fresh platform signature and the configured reviewer', async () => {
  const config = { encryptKey: 'fixture-encryption-key', verificationToken: 'fixture-token', appId: 'cli_test', owner };
  const id = crypto.randomUUID();
  const key = crypto.randomUUID();
  const payload = {
    schema: '2.0',
    header: { event_id: 'fixture-event-01', event_type: 'card.action.trigger', app_id: config.appId, token: config.verificationToken },
    event: {
      operator: { open_id: owner }, context: { open_message_id: 'om_fixture_message' },
      action: { value: { kind: 'hinome-tech-review', id, key, rev: 1, intent: 'submit_opinion' },
        form_value: { opinion: ' 原样保留\n' } },
    },
  };
  const { body, headers } = encryptedCallback(payload, config);
  assert.deepEqual(cardCallback(body, headers, config, testTime), {
    id, key, actor: owner, intent: 'submit_opinion', messageId: 'om_fixture_message', rev: 1,
    opinion: ' 原样保留\n', eventId: 'fixture-event-01',
  });
  assert.equal(cardCallback(body, {}, config, testTime), null);
  assert.equal(cardCallback(body, headers, { ...config, appId: 'cli_other' }, testTime), null);
  assert.equal(cardCallback(body, headers, { ...config, owner: 'ou_someone_else' }, testTime), null);
  assert.equal(cardCallback(Buffer.concat([body, Buffer.from(' ')]), headers, config, testTime), null);
  assert.equal(cardCallback(body, headers, config, testTime + 301_000), null);
  const created = String(BigInt(testTime) * 1000n);
  for (const timestamp of [created, 'opaque-time-format']) {
    const signed = encryptedCallback({ ...payload, header: { ...payload.header, create_time: created } }, config, timestamp);
    assert.equal(cardCallback(signed.body, signed.headers, config, testTime)?.intent, 'submit_opinion');
    assert.equal(cardCallback(signed.body, signed.headers, config, testTime + 301_000), null);
  }

  const handshake = encryptedCallback({ type: 'url_verification', token: config.verificationToken, challenge: 'verify' }, config);
  const challenge = cardCallback(handshake.body, {}, config, testTime);
  assert.deepEqual(await handleCardAction(challenge, async () => assert.fail('URL challenge must not approve')),
    { challenge: 'verify' });
  assert.equal(cardCallback(handshake.body, {}, { ...config, verificationToken: 'wrong' }, testTime), null);
});

test('public Feishu callback commits once and returns the updated original card', async (t) => {
  t.mock.method(Date, 'now', () => testTime);
  const { env, request, sql } = fixture();
  const config = { owner, appId: 'cli_fixture', encryptKey: 'test-encryption', verificationToken: 'test-verify' };
  Object.assign(env, { AI: {}, APPROVAL_MODE: 'card', FEISHU_CALLBACK_ENCRYPT_KEY: config.encryptKey,
    FEISHU_CALLBACK_VERIFICATION_TOKEN: config.verificationToken, FEISHU_APP_ID: config.appId, FEISHU_OWNER_OPEN_ID: owner });
  assert.equal((await request('/submit', proposed)).status, 202);
  const { id } = sql.prepare('SELECT id FROM submissions').get();
  const key = crypto.randomUUID();
  sql.prepare("UPDATE submissions SET state='review', card_key=?, card_issued_at=? WHERE id=?").run(key, testTime, id);
  const signed = encryptedCallback({ schema: '2.0',
    header: { event_id: 'fixture-event-approve', event_type: 'card.action.trigger', app_id: config.appId, token: config.verificationToken },
    event: { operator: { open_id: owner }, context: { open_message_id: 'om_fixture_card' },
      action: { value: { kind: 'hinome-tech-review', intent: 'approve', rev: 0, key, id } } } }, config);
  const post = headers => worker.fetch(new Request('https://fixture.example/feishu/card-callback',
    { method: 'POST', headers, body: signed.body }), env, {});
  assert.equal((await post({})).status, 403);
  for (let n = 0; n < 2; n++) {
    const result = await (await post(signed.headers)).json();
    assert.equal(result.toast.content, '已同意');
    assert.equal(result.card.type, 'raw');
    assert.match(JSON.stringify(result.card.data), /已同意/);
  }
  assert.equal(sql.prepare('SELECT card_rev FROM submissions').get().card_rev, 1);
});

test('the same review card has exactly three named actions and the opinion form needs confirmation', async () => {
  const row = { ...proposed, id: crypto.randomUUID(), key: crypto.randomUUID(), rev: 0, test: true };
  const main = reviewCard({ ...row, view: 'main' });
  assert.deepEqual(main.body.elements.filter(({ tag }) => tag === 'button').map(({ text }) => text.content),
    ['同意', '同意并输入意见', '拒绝', '又失败了 请修复']);
  assert.equal(main.body.elements.filter(({ tag }) => tag === 'form').length, 0);
  const opinion = reviewCard({ ...row, view: 'opinion', rev: 1 });
  const input = opinion.body.elements.find(({ tag }) => tag === 'form').elements;
  assert.equal(input[0].name, 'opinion');
  assert.equal(input[0].required, true);
  assert.equal(input[1].form_action_type, 'submit');
  assert.equal(input[1].behaviors[0].value.intent, 'submit_opinion');

  let sends = 0;
  assert.deepEqual(await sendReviewCard(async (path, data) => {
    sends++;
    assert.equal(path, '/im/v1/messages?receive_id_type=open_id');
    assert.equal(data.receive_id, owner);
    assert.equal(data.uuid, row.key);
    assert.deepEqual(JSON.parse(data.content), main);
    return { message_id: 'om_fixture_message' };
  }, owner, row), { messageId: 'om_fixture_message' });
  assert.equal(sends, 1);
});

test('production reviews, recovery plans and repair results share the configured group only', async () => {
  const group = 'oc_huoyu';
  const row = { ...proposed, id: crypto.randomUUID(), key: crypto.randomUUID(), test: false };
  const calls = [];
  const api = async (path, body) => {
    calls.push([path, body.receive_id, body.uuid, body.msg_type]);
    return { message_id: 'om_fixture_group' };
  };
  await sendReviewCard(api, owner, row, group);
  await sendReviewCard(api, owner, { ...row, plan: { reason: '原因', proposal: '建议' } }, group);
  const notice = { ...row, text: '修复完成' };
  await sendRepairMessage(api, owner, notice, group);
  await assert.rejects(sendReviewCard(api, owner, row, owner));
  await assert.rejects(sendRepairMessage(api, owner, notice));
  assert.deepEqual(calls, ['interactive', 'interactive', 'text'].map(type =>
    ['/im/v1/messages?receive_id_type=chat_id', group, row.key, type]));
  await sendRepairMessage(api, owner, { ...notice, test: true }, group);
  assert.equal(calls.at(-1)[1], owner);
});

test('card-backed submissions issue no native task, and signed actions are uniquely applied', async (t) => {
  const { sql, env, request } = fixture();
  env.APPROVAL_MODE = 'card';
  env.AI = { run: async () => ({ response: modelFields }) };
  let now = testTime;
  t.mock.method(Date, 'now', () => now);
  let cardsSent = 0;
  const deliveries = new Map();
  const refreshes = [];
  const messageId = (n) => 'om_fixture_' + n;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    if (new URL(input).host === 'example.org') return new Response(sourceText);
    if (new URL(input).pathname === '/card-update') {
      assert.equal(options.headers.Authorization, 'Bearer ' + env.FEISHU_BRIDGE_TOKEN);
      refreshes.push(JSON.parse(options.body));
      return Response.json({ updated: true });
    }
    assert.equal(new URL(input).pathname, '/cards');
    const delivery = JSON.parse(options.body);
    cardsSent++;
    deliveries.set(delivery.id, delivery.key);
    return Response.json({ messageId: messageId(cardsSent) });
  });
  for (const url of ['https://example.org/card-one', 'https://example.org/card-two', 'https://example.org/card-three']) {
    assert.equal((await request('/submit', { ...proposed, url })).status, 202);
  }
  await runJobs(env);
  await runJobs(env);
  assert.equal(cardsSent, 3);
  const rows = sql.prepare('SELECT id, approval_id, card_message_id FROM submissions ORDER BY rowid').all();
  assert(rows.every((row) => row.approval_id === null && row.card_message_id));
  const load = (id) => sql.prepare('SELECT state,card_view,card_rev,opinion,card_decision,card_event_id FROM submissions WHERE id=?').get(id);
  function action(row, intent, rev, extra = {}, options = { bridge: true }) {
    return request('/internal/card-action', {
      id: row.id, key: deliveries.get(row.id), messageId: row.card_message_id, actor: owner,
      eventId: 'fixture-event-' + rev, intent, rev, ...extra,
    }, options);
  }
  const [first, second, third] = rows;
  assert.equal((await action(first, 'approve', 0, {}, { internal: true })).status, 401);
  assert.equal((await action(first, 'approve', 0, { messageId: 'om_unrelated' })).body.outcome, 'missing');
  assert.equal((await action(first, 'approve', 0)).body.outcome, 'approved');
  const saved = load(first.id);
  assert.equal(saved.opinion, '');
  assert.equal(saved.card_event_id, 'fixture-event-0');
  await action(first, 'approve', 0, { eventId: 'another-click-id' });
  assert.deepEqual(load(first.id), saved);

  assert.equal((await action(second, 'submit_opinion', 0, { opinion: '未进入编辑' })).body.outcome, 'stale');
  const background = [];
  const openOpinion = () => action(second, 'open_opinion', 0, { refreshCard: true }, {
    bridge: true, waitUntil: (task) => background.push(task),
  });
  assert.deepEqual((await openOpinion()).body, { outcome: 'opened' });
  assert.deepEqual((await openOpinion()).body, { outcome: 'stale' });
  assert.equal(background.length, 2);
  await Promise.all(background);
  assert.deepEqual(refreshes.map(({ messageId, card }) => [messageId, card.view, card.rev]),
    [[second.card_message_id, 'opinion', 1], [second.card_message_id, 'opinion', 1]]);
  assert.deepEqual(await handleCardAction({}, async () => ({ outcome: 'opened' })),
    { toast: { type: 'info', content: '正在更新审批卡片。' } });
  assert.equal(load(second.id).state, 'review');
  assert.equal(load(second.id).card_view, 'opinion');
  assert.equal(load(second.id).opinion, null);
  assert.equal((await action(second, 'approve', 0)).body.outcome, 'stale');
  assert.equal((await action(second, 'submit_opinion', 1, { opinion: '  ' })).body.outcome, 'invalid_opinion');
  assert.equal((await action(second, 'submit_opinion', 1, { opinion: ' 原文\n' })).body.outcome, 'approved');
  assert.equal(load(second.id).opinion, ' 原文\n');

  assert.equal((await action(third, 'open_reject', 0)).body.outcome, 'opened');
  assert.equal(load(third.id).state, 'review');
  assert.equal((await action(third, 'submit_reject', 1, { opinion: '后台理由。' })).body.outcome, 'rejected');
  assert.equal(load(third.id).state, 'rejected');
  assert.deepEqual((await request('/updates')).body, { updates: [], next: null });
  now += 14 * 24 * 60 * 60 * 1000;
  assert.equal((await action(third, 'submit_reject', 1)).body.outcome, 'expired');
  await runJobs(env);
  assert.deepEqual(rows.map(({ id }) => load(id).state), ['publish', 'publish', 'rejected']);
});

test('a lost card delivery acknowledgement can recover from the signed click without resending', async (t) => {
  const { sql, env, request } = fixture();
  env.APPROVAL_MODE = 'card';
  env.AI = { run: async () => ({ response: modelFields }) };
  let delivery;
  let sends = 0;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    if (String(input) === proposed.url) return new Response(sourceText);
    assert.equal(new URL(input).pathname, '/cards');
    sends++;
    delivery = JSON.parse(options.body);
    return Response.json({}, { status: 503 });
  });
  assert.equal((await request('/submit', proposed)).status, 202);
  await runJobs(env);
  const load = () => sql.prepare('SELECT state,card_message_id,approval_id,last_error FROM submissions').get();
  assert.equal(load().state, 'submitted');
  assert.equal(load().last_error, 'retry_submitted:feishu_http_503');
  const answer = await request('/internal/card-action', {
    id: delivery.id, key: delivery.key, rev: 0, intent: 'approve', eventId: 'delivered-event',
    actor: owner, messageId: 'om_delivered_without_ack',
  }, { bridge: true });
  assert.equal(answer.body.outcome, 'approved');
  await runJobs(env);
  assert.deepEqual({ ...load() }, {
    state: 'publish', card_message_id: 'om_delivered_without_ack', approval_id: null, last_error: null,
  });
  assert.equal(sends, 1);
});

test('sendProgressMessage posts text to chat_id and validates inputs', async () => {
  const id = crypto.randomUUID();
  const key = crypto.randomUUID();
  let calls = 0;
  const sent = await sendProgressMessage(async (path, body) => {
    calls++;
    assert.equal(path, '/im/v1/messages?receive_id_type=chat_id');
    assert.equal(body.receive_id, 'oc_test_channel_01');
    assert.equal(body.msg_type, 'text');
    assert.equal(body.uuid, key);
    assert.deepEqual(JSON.parse(body.content), { text: '发布进度测试' });
    return { message_id: 'om_progress_01' };
  }, 'oc_test_channel_01', { id, key, text: '发布进度测试' });
  assert.deepEqual(sent, { messageId: 'om_progress_01' });
  assert.equal(calls, 1);

  await assert.rejects(sendProgressMessage(async () => assert.fail(), 'bad_chat', { id, key, text: 'ok' }), /Invalid progress/);
  await assert.rejects(sendProgressMessage(async () => assert.fail(), 'oc_test_channel_01', { id, key, text: '   ' }), /Invalid progress/);
});

test('a Bilibili profile prompts for the work link before review', async () => {
  const { request, sql, env } = fixture();
  env.AI = {};
  const result = await request('/submit', { ...proposed, url: 'https://space.bilibili.com/361092442?from=video' });
  assert.equal(result.status, 400);
  assert.match(result.body.message, /个人空间/);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM submissions').get().n, 0);
});

test('Tieba artwork uses only the thread ID and first-floor images', async t => {
  const env = { FEISHU_BRIDGE_URL: 'https://bridge.example.org', FEISHU_BRIDGE_TOKEN: 'fixture' };
  const image = 'data:image/jpeg;base64,/9j/';
  const url = 'https://tieba.baidu.com/p/11278289909?fr=personpage';
  const fetch = t.mock.method(globalThis, 'fetch', async (endpoint, options) => {
    assert.equal(endpoint.href, 'https://bridge.example.org/sources/tieba');
    assert.deepEqual(JSON.parse(options.body), { id: '11278289909' });
    assert.equal(options.headers.Authorization, 'Bearer fixture');
    return Response.json({ title: '绘画', text: '作品', images: [image] });
  });
  assert.deepEqual((await inspectSource(url, env)).images, [image]);
  fetch.mock.mockImplementationOnce(async () => Response.json({ title: '绘画', text: '作品', images: [] }));
  await assert.rejects(inspectSource(url, env), /tieba_unavailable/);
});

test('shared, desktop and dynamic Bilibili articles use the authenticated article fetcher', async (t) => {
  const text = 'Minecraft Java 服务器加入方式和参加条件。'.repeat(5);
  const env = { FEISHU_BRIDGE_URL: 'https://bridge.example.org', FEISHU_BRIDGE_TOKEN: 'fixture' };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.host === 'b23.tv') return Response.redirect('https://m.bilibili.com/opus/123456789?share=1');
    assert.equal(url.href, 'https://bridge.example.org/sources/bilibili-article');
    assert.equal(options.headers.Authorization, 'Bearer fixture');
    assert.deepEqual(JSON.parse(options.body), { id: '123456789' });
    return new Response(text, { headers: { 'Content-Type': 'text/plain' } });
  });
  for (const url of ['https://b23.tv/article', 'https://www.bilibili.com/opus/123456789', 'https://t.bilibili.com/123456789']) {
    assert.equal((await inspectSource(url, env)).text, text);
  }
});

test('article fetch accepts only a numeric opus ID and bounded successful HTML', async (t) => {
  const html = '<div class="opus-module-content"><p>图文</p></div>';
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://www.bilibili.com/opus/1280392586371006484');
    assert.equal(options.redirect, 'error');
    return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  });
  const id = '1280392586371006484';
  await assert.rejects(bilibiliArticle({ id: 'https://example.org' }));
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await bilibiliArticle({ id })).toString(), html);
  fetch.mock.mockImplementationOnce(async () => new Response('unavailable', { status: 412 }));
  await assert.rejects(bilibiliArticle({ id }));
  fetch.mock.mockImplementationOnce(async () => new Response('a'.repeat(768 * 1024 + 1), { headers: { 'Content-Type': 'text/html' } }));
  await assert.rejects(bilibiliArticle({ id }));
});

test('large inline assets and an empty video placeholder do not block readable content', async (t) => {
  const html = `<!doctype html><html><head><script>${"A".repeat(1024 * 1024)}</script><title>日の目结界</title></head><body><main>
    <p>日の目结界是一个专注于维护主播直播间互动氛围的公屏监测与守护平台。</p>
    <p>系统支持实时弹幕与醒目留言采集归档，并提供多维筛选与统计分析，帮助房管与热爱主播的观众更及时地发现异常节奏。</p>
    <video id="replayVideoPlayer" controls playsinline preload="metadata"></video>
  </main></body></html>`;
  const prevRewriter = globalThis.HTMLRewriter;
  const registeredSelectors = [];
  t.after(() => { globalThis.HTMLRewriter = prevRewriter; });
  globalThis.HTMLRewriter = class {
    #handlers = [];
    on(selector, handler) {
      registeredSelectors.push(selector);
      this.#handlers.push({ selector, handler });
      return this;
    }
    transform(response) {
      const handlers = this.#handlers;
      return new Response(new ReadableStream({
        async start(controller) {
          const body = await response.text();
          for (const { selector, handler } of handlers) {
            if (selector.includes('video[src]') && handler.element) {
              // Empty placeholder <video> has no src or <source src>, so it must not match.
              assert.equal(/<video\b[^>]*\bsrc=|<source\b[^>]*\bsrc=/i.test(body), false);
            }
            if (selector.includes('article p') && handler.text) {
              for (const match of body.matchAll(/<p[^>]*>(.*?)<\/p>/gs)) {
                handler.text({ text: match[1], lastInTextNode: true });
              }
            }
          }
          controller.enqueue(new TextEncoder().encode(body));
          controller.close();
        },
      }));
    }
  };
  t.mock.method(globalThis, 'fetch', async () => new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
  const env = { AI: { run: async () => ({ response: { ...modelFields, tags: ['直播数据', '公屏监测'] } }) } };
  assert.deepEqual(await generateEntry(env, { ...proposed, tags: '[]' }), { ...modelFields, tags: ['直播数据', '公屏监测'] });
  assert(registeredSelectors.some((selector) => selector.includes('video[src], video source[src]')));
});

test('oversized HTML is cancelled before parsing and plain text retains its original limit', async (t) => {
  let cancelled = 0;
  for (const [type, size] of [['text/html', 48 * 1024 * 1024], ['text/plain', 768 * 1024]]) {
    t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
      cancel() { cancelled++; },
    }), { headers: { 'Content-Type': type, 'Content-Length': String(size + 1) } }));
    await assert.rejects(inspectSource(proposed.url, {}), /source_unavailable/);
  }
  assert.equal(cancelled, 2);
});

test('pending reports start after ten minutes and omit the source link, with completion sent on the next tick', async (t) => {
  const { sql, env, request } = fixture();
  env.APPROVAL_MODE = 'card';
  env.PROGRESS_REPORTING = 'on';
  let now = testTime;
  t.mock.method(Date, 'now', () => now);
  let livePublished = false;
  const progressReports = [];
  env.AI = { run: async () => ({ response: modelFields }) };
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.href === env.FEISHU_BRIDGE_URL + '/cards') {
      return Response.json({ messageId: 'om_card_' + JSON.parse(options.body).id.slice(0, 8) });
    }
    if (url.href === env.FEISHU_BRIDGE_URL + '/progress') {
      const payload = JSON.parse(options.body);
      progressReports.push(payload);
      return Response.json({ messageId: 'om_prog_' + progressReports.length });
    }
    if (url.href === proposed.url) {
      return new Response(sourceText);
    }
    if (url.href === proposed.url + '/test' || url.href === proposed.url + '/rej') {
      return new Response(sourceText);
    }
    assert.equal(url.origin, origin);
    const live = livePublished ? [{ id: sql.prepare('SELECT id FROM submissions WHERE test=0 AND url=?').get(proposed.url).id, url: proposed.url, ...edit }] : [];
    return new Response('window.HINOME_RECOMMENDATIONS = ' + JSON.stringify(live) + ';\n');
  });

  assert.equal((await request('/submit', proposed)).status, 202);
  assert.equal((await request('/submit', { ...proposed, url: proposed.url + '/rej' })).status, 202);
  env.INTAKE_MODE = 'test';
  assert.equal((await request('/internal/test', { ...proposed, url: proposed.url + '/test' }, { internal: true })).status, 202);
  env.INTAKE_MODE = 'live';

  await runJobs(env);
  assert.equal(progressReports.length, 0);

  const liveId = sql.prepare('SELECT id FROM submissions WHERE test=0 AND url=?').get(proposed.url).id;
  const rejId = sql.prepare('SELECT id FROM submissions WHERE test=0 AND url=?').get(proposed.url + '/rej').id;
  const testId = sql.prepare('SELECT id FROM submissions WHERE test=1').get().id;
  sql.prepare("UPDATE submissions SET state='edit', decided=?, updated=?, next_at=0 WHERE id IN (?, ?)").run(now, now, liveId, testId);
  sql.prepare("UPDATE submissions SET state='rejected', decided=?, updated=? WHERE id=?").run(now, now, rejId);

  await runJobs(env);
  assert.equal(progressReports.length, 0);
  now += 9 * 60_000;
  await runJobs(env);
  assert.equal(progressReports.length, 0);

  now += 60_000;
  await runJobs(env);
  assert.equal(progressReports.length, 1);
  assert.equal(progressReports[0].id, liveId);
  assert.match(progressReports[0].text, /等待 GitHub Actions/);

  now += 9 * 60_000;
  await runJobs(env);
  assert.equal(progressReports.length, 1);

  now += 60_000;
  sql.prepare('UPDATE submissions SET next_at=0 WHERE id=?').run(liveId);
  await runJobs(env);
  assert.equal(progressReports.length, 2);
  assert.match(progressReports[1].text, /等待 GitHub Actions 发布队列认领/);

  now += 10 * 60_000;
  sql.prepare('UPDATE submissions SET publish_dispatch_at=? WHERE id=?').run(now - 60_000, liveId);
  await runJobs(env);
  assert.equal(progressReports.length, 3);
  assert.match(progressReports[2].text, /已进入 GitHub Actions 发布队列/);

  now += 10 * 60_000;
  sql.prepare("UPDATE submissions SET state='deploy', next_at=? WHERE id=?").run(now + 60_000, liveId);
  await runJobs(env);
  assert.equal(progressReports.length, 4);
  assert.match(progressReports[3].text, /等待公网目录回读确认/);

  // Even 1 minute later, once live site is verified and state becomes published, completion report fires immediately
  now += 60_000;
  livePublished = true;
  sql.prepare('UPDATE submissions SET next_at=0 WHERE id=?').run(liveId);
  await runJobs(env);
  assert.equal(progressReports.length, 5);
  assert.match(progressReports[4].text, /发布完成/);
  assert.match(progressReports[4].text, /https:\/\/hinome-tech\.pages\.dev\//);
  assert(progressReports.every(({ text }) => !text.includes(proposed.url)));
  assert.equal(sql.prepare('SELECT progress_done FROM submissions WHERE id=?').get(liveId).progress_done, 1);

  // Subsequent ticks send nothing
  now += 10 * 60_000;
  await runJobs(env);
  assert.equal(progressReports.length, 5);
  assert.equal(formatProgressMessage({ ...sql.prepare('SELECT * FROM submissions WHERE id=?').get(liveId) }, now).includes('发布完成'), true);
});

test('failed publication waits for a unique decision and a lost receipt never redispatches', async t => {
  const { sql, env, request } = fixture();
  env.GITHUB_REPO = 'TaurusGGBOY/hinome-tech';
  env.GITHUB_DISPATCH_TOKEN = 'fixture';
  env.AI = {};
  let now = testTime;
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  let live = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.pathname === '/cards') return Response.json({ messageId: 'om_plan_' + calls.length });
    if (url.origin === origin) return new Response('window.HINOME_RECOMMENDATIONS = ' + JSON.stringify(live) + ';');
    assert.equal(url.host, 'api.github.com');
    calls.push(JSON.parse(options.body).inputs);
    return new Response(null, { status: calls.length === 1 ? 500 : 204 });
  });
  assert.equal((await request('/submit', proposed)).status, 202);
  sql.prepare("UPDATE submissions SET state='publish', edited=?, decided=?, next_at=0").run(JSON.stringify(edit), now);
  const row = () => sql.prepare('SELECT * FROM submissions').get();
  const choose = async () => request('/internal/card-action', {
    id: row().id, key: row().plan_key, rev: 0, messageId: row().plan_message, actor: owner,
    eventId: crypto.randomUUID(), intent: 'accept_plan',
  }, { bridge: true });
  await runJobs(env);
  await runJobs(env);
  assert.equal(row().state, 'waiting');
  now += 30 * 60000;
  await runJobs(env);
  assert.equal(calls.length, 1);
  assert.equal((await choose()).body.outcome, 'accept_plan');
  await runJobs(env);
  assert.equal(calls.length, 2);
  const retry = dispatchAt => request('/internal/publication/' + row().id + '/retry', { dispatchAt }, { internal: true });
  await retry(testTime);
  assert.equal(row().state, 'publish');
  await retry(now);
  await runJobs(env);
  assert.equal(row().state, 'waiting');
  now += 60000;
  await choose();
  await runJobs(env);
  assert.equal(calls.length, 3);
  now += 26 * 60000;
  await runJobs(env);
  assert.equal(row().state, 'waiting');
  live = [{ id: row().id, url: row().url, ...edit }];
  await choose();
  await runJobs(env);
  assert.equal(row().state, 'published');
  assert.equal(calls.length, 3);
});

test('editorial rules enforce MC tag, enrich sparse tags/descriptions, and strip forbidden tags', async (t) => {
  const { env: submitEnv, request } = fixture();
  submitEnv.AI = {};
  assert.equal((await request('/submit', { ...proposed, tags: ['本人投稿'] })).status, 400);
  assert.equal((await request('/submit', { ...proposed, tags: ['二创'] })).status, 400);

  const mcText = '这是在我的世界粉丝服搭建的纪念建筑和地形展示作品，包含夜晚烟花效果、建筑细节与多角度视角巡游记录，适合观众参观浏览，视频同时展示大厅内部结构与周边景观。';
  t.mock.method(globalThis, 'fetch', async () => new Response(mcText));

  const calls = [];
  const env = {
    AI: {
      run: async (_model, input) => {
        const userText = input.messages[1].content;
        calls.push(input.messages[0].content);
        const parsed = JSON.parse(userText);
        if (parsed.现有标签池) {
          return {
            response: {
              title: 'MC粉丝服纪念馆',
              section: 'MC创作',
              description: '粉丝服建筑展示。',
              tags: ['本人投稿', '二创', '二创作品', 'MC创作', '建筑'],
            },
          };
        }
        if (parsed.现有标签) {
          return { response: { tags: ['建筑', '粉丝服', '二创', '纪念'] } };
        }
        return { response: { description: 'MC 粉丝服纪念建筑搭建与夜景烟花巡游展示。' } };
      },
    },
  };

  const entry = await generateEntry(env, { ...proposed, title: 'MC纪念馆', tags: '[]' });
  assert.equal(calls.length, 2);
  assert.equal(entry.description, 'MC 粉丝服纪念建筑搭建与夜景烟花巡游展示。');
  assert(entry.tags.includes('MC'));
  assert(!entry.tags.includes('本人投稿'));
  assert(!entry.tags.includes('二创'));
  assert(!entry.tags.includes('二创作品'));
  assert(!entry.tags.includes('MC创作'));
  assert(entry.tags.includes('建筑'));

  const sparseEnv = {
    AI: {
      run: async (_model, input) => {
        const parsed = JSON.parse(input.messages[1].content);
        if (parsed.资源内容) {
          return {
            response: {
              title: '普通同人短片',
              section: '动画短片',
              description: '火羽日常小短片，画面温馨可爱，描绘夜晚休息前的轻松片段。',
              tags: [],
            },
          };
        }
        return { response: { tags: ['动画短片', '日常', '萌系', '本人投稿'] } };
      },
    },
  };
  const nonMcText = '这是一部描绘火羽在和室准备入睡的温馨可爱同人动画短片，节奏轻松治愈，包含柔和灯光与卧室日常互动细节，适合睡前放松观看并感受角色氛围，片尾还附有轻柔舒缓的晚安画面。';
  t.mock.method(globalThis, 'fetch', async () => new Response(nonMcText));
  const enriched = await generateEntry(sparseEnv, { ...proposed, title: '日常小短片', tags: '[]' });
  assert.deepEqual(enriched.tags, ['日常', '萌系']);
  assert(!enriched.tags.includes('动画短片'));

  const brokenTagEnv = {
    AI: {
      run: async (_model, input) => {
        const parsed = JSON.parse(input.messages[1].content);
        if (parsed.资源内容) {
          return {
            response: {
              title: '普通同人短片',
              section: '动画短片',
              description: '火羽日常小短片，描绘夜晚休息前的轻松片段。',
              tags: ['二创', '本人投稿'],
            },
          };
        }
        throw new Error('tag enrichment unavailable');
      },
    },
  };
  const fallbackEntry = await generateEntry(brokenTagEnv, { ...proposed, title: '日常小短片', tags: '[]' });
  assert.deepEqual(fallbackEntry.tags, ['同人', '剧情']);
});

test('editorial rules enforce 贴吧 tag for Tieba submissions', async (t) => {
  const tiebaUrl = 'https://tieba.baidu.com/p/11278289909?fr=personpage';
  t.mock.method(globalThis, 'fetch', async (endpoint) => {
    assert.equal(new URL(endpoint).pathname, '/sources/tieba');
    return Response.json({
      title: '标题5个字QAQ',
      forum: '火考子',
      text: '头发没画好QAQ',
      images: ['data:image/png;base64,iVBORw0KGgo='],
    });
  });
  const env = {
    FEISHU_BRIDGE_URL: 'https://bridge.example.org',
    FEISHU_BRIDGE_TOKEN: 'bridge-secret',
    AI: {
      run: async (_model, input) => {
        const parsed = JSON.parse(typeof input.messages[1].content === 'string' ? input.messages[1].content : input.messages[1].content[0].text);
        if (parsed.现有标签池) {
          return {
            response: {
              title: '头发没画好QAQ',
              section: '同人绘画',
              description: '贴吧首楼配图，手绘动态角色插画，人物特征鲜明。',
              tags: ['同人', '绘画'],
            },
          };
        }
        return { response: { tags: ['绘画', '手绘'] } };
      },
    },
  };
  const entry = await generateEntry(env, {
    ...proposed,
    url: tiebaUrl,
    title: '头发没画好QAQ',
    section: '同人绘画',
    tags: JSON.stringify(['同人']),
  });
  assert.equal(entry.section, '同人绘画');
  assert(entry.tags.includes('贴吧'));
  assert(entry.tags.includes('同人'));
  assert(entry.tags.includes('绘画'));
});


test('source failure asks once, approval consumes one attempt, rejection is final', async t => {
  const { sql, env, request } = fixture();
  env.AI = {};
  env.PROGRESS_REPORTING = 'on';
  const plans = [];
  let reads = 0;
  let now = testTime;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url) === proposed.url) {
      reads++;
      return new Response(null, { status: 503 });
    }
    assert.equal(new URL(url).pathname, '/cards');
    plans.push(JSON.parse(options.body));
    return Response.json({ messageId: 'om_plan_' + plans.length });
  });
  await request('/submit', proposed);
  sql.prepare("UPDATE submissions SET state='edit', decided=?, next_at=0").run(now);
  await runJobs(env);
  now += 60 * 60000;
  await runJobs(env);
  assert.equal(plans.length, 1);
  assert.equal(reads, 1);
  const action = (index, intent) => ({
    ...reviewCard(plans[index]).body.elements.find(e => e.behaviors?.[0].value.intent === intent).behaviors[0].value,
    messageId: 'om_plan_' + (index + 1), eventId: crypto.randomUUID(), actor: owner,
  });
  const decide = async a => (await request('/internal/card-action', a, { bridge: true })).body;
  const yes = action(0, 'accept_plan');
  assert.deepEqual(reviewCard(plans[0]).body.elements.filter(e => e.tag === 'button').map(e => e.text.content),
    ['同意', '同意并输入意见', '拒绝', '又失败了 请修复']);
  const open = action(0, 'plan_open');
  const opened = await decide(open);
  assert.equal(opened.outcome, 'opened');
  assert.equal((await decide(yes)).outcome, 'stale');
  assert.equal((await decide({ ...open, intent: 'plan_back', rev: 1 })).outcome, 'opened');
  const again = await decide({ ...open, rev: 2, eventId: crypto.randomUUID() });
  const form = reviewCard(again.card).body.elements.find(e => e.tag === 'form');
  const submit = { ...yes, ...form.elements[1].behaviors[0].value };
  assert.equal((await decide({ ...submit, opinion: ' ' })).outcome, 'invalid_opinion');
  await runJobs(env);
  assert.equal(reads, 1);
  sql.prepare("UPDATE submissions SET opinion='原审批意见'").run();
  assert.equal((await decide({ ...yes, messageId: 'om_other' })).outcome, 'superseded');
  const config = { owner, appId: 'cli_fixture', encryptKey: 'fixture-key', verificationToken: 'fixture-token' };
  Object.assign(env, { FEISHU_CALLBACK_ENCRYPT_KEY: config.encryptKey, FEISHU_APP_ID: config.appId,
    FEISHU_CALLBACK_VERIFICATION_TOKEN: config.verificationToken, FEISHU_OWNER_OPEN_ID: owner });
  const signed = encryptedCallback({ schema: '2.0',
    header: { event_id: yes.eventId, event_type: 'card.action.trigger', app_id: config.appId, token: config.verificationToken },
    event: { operator: { open_id: owner }, context: { open_message_id: yes.messageId },
      action: { value: submit, form_value: { opinion: "只取首楼" } } } }, config, String(Math.floor(now / 1000)));
  const click = async () => {
    const result = await worker.fetch(new Request('https://fixture.example/feishu/card-callback',
      { method: 'POST', headers: signed.headers, body: signed.body }), env, {});
    const response = await result.json();
    assert.equal(response.toast.type, 'success');
    assert.deepEqual(
      response.card.data.body.elements.filter(e => e.tag === 'button').map(e => e.behaviors[0].value.intent),
      ['codex_repair'],
    );
  };
  await Promise.all([click(), click()]);
  assert.equal(sql.prepare('SELECT opinion FROM submissions').get().opinion, '原审批意见\n最新处理意见：只取首楼');
  await runJobs(env);
  assert.equal(reads, 2);
  assert.equal(plans.length, 2);
  assert.equal((await decide(yes)).outcome, 'superseded');
  const result = await decide(action(1, 'stop_plan'));
  assert.equal(result.outcome, 'stop_plan');
  assert.equal(reviewCard(result.card).body.elements.some(e => e.tag === 'button'), false);
  assert.equal((await decide(action(1, 'accept_plan'))).outcome, 'stop_plan');
  now += 86400000;
  await runJobs(env);
  assert.equal(sql.prepare('SELECT state FROM submissions').get().state, 'stopped');
  assert.equal(reads, 2);
  assert.equal(plans.length, 2);
});

test('card callback schedules background refresh and publication completion updates the review card', async (t) => {
  let now = testTime;
  t.mock.method(Date, 'now', () => now);
  const { env, request, sql } = fixture();
  const config = { owner, appId: 'cli_fixture', encryptKey: 'test-encryption', verificationToken: 'test-verify' };
  Object.assign(env, {
    AI: { run: async () => ({ response: modelFields }) },
    APPROVAL_MODE: 'card',
    FEISHU_CALLBACK_ENCRYPT_KEY: config.encryptKey,
    FEISHU_CALLBACK_VERIFICATION_TOKEN: config.verificationToken,
    FEISHU_APP_ID: config.appId,
    FEISHU_OWNER_OPEN_ID: owner,
  });
  const cardUpdates = [];
  let publishedCatalog = '';
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.pathname === '/card-update') {
      cardUpdates.push(JSON.parse(options.body));
      return Response.json({ updated: true });
    }
    if (url.pathname === '/recommendations.js') {
      return new Response(publishedCatalog);
    }
    if (url.href === proposed.url) return new Response(sourceText);
    return Response.json({});
  });

  assert.equal((await request('/submit', proposed)).status, 202);
  const { id } = sql.prepare('SELECT id FROM submissions').get();
  const key = crypto.randomUUID();
  sql.prepare("UPDATE submissions SET state='review', card_key=?, card_issued_at=?, card_message_id='om_async_card' WHERE id=?").run(key, now, id);

  const signed = encryptedCallback({
    schema: '2.0',
    header: { event_id: 'fixture-event-async-approve', event_type: 'card.action.trigger', app_id: config.appId, token: config.verificationToken },
    event: {
      operator: { open_id: owner },
      context: { open_message_id: 'om_async_card' },
      action: { value: { kind: 'hinome-tech-review', intent: 'approve', rev: 0, key, id } },
    },
  }, config, String(Math.floor(now / 1000)));
  const bg = [];
  const res = await worker.fetch(new Request('https://fixture.example/feishu/card-callback', {
    method: 'POST', headers: signed.headers, body: signed.body,
  }), env, { waitUntil: (p) => bg.push(p) });
  assert.equal(res.status, 200);
  await Promise.all(bg);
  assert.equal(cardUpdates.length, 1);
  assert.equal(cardUpdates[0].messageId, 'om_async_card');
  assert.equal(cardUpdates[0].card.decision, 'approved');

  await runJobs(env);
  assert.equal(sql.prepare('SELECT state FROM submissions WHERE id=?').get(id).state, 'publish');
  const claimed = await request('/internal/claim', {}, { internal: true });
  assert.equal(claimed.body.id, id);
  const edited = JSON.parse(sql.prepare('SELECT edited FROM submissions WHERE id=?').get(id).edited);
  publishedCatalog = 'window.HINOME_RECOMMENDATIONS = ' + JSON.stringify([{ id, url: proposed.url, ...edited }]) + ';';

  const pubBg = [];
  const pubRes = await request('/internal/publication/' + id, {}, { internal: true, waitUntil: (p) => pubBg.push(p) });
  assert.equal(pubRes.status, 200);
  await Promise.all(pubBg);
  assert.equal(cardUpdates.length, 2);
  assert.equal(cardUpdates[1].card.published, true);
  assert.equal(reviewCard(cardUpdates[1].card).body.elements.some((e) => e.tag === 'button'), false);
  assert.match(JSON.stringify(reviewCard(cardUpdates[1].card)), /已发布到火市・技术科/);
});

test('codex_repair button queues repairs safely across review and plan cards, deduplicates, and notifies on completion', async (t) => {
  let now = testTime;
  t.mock.method(Date, 'now', () => now);
  const { env, request, sql } = fixture();
  env.APPROVAL_MODE = 'card';
  env.AI = { run: async () => ({ response: modelFields }) };
  const bridgeCalls = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    bridgeCalls.push({ path: url.pathname, body: options?.body ? JSON.parse(options.body) : null });
    if (url.pathname === '/card-update') return Response.json({ updated: true });
    if (url.pathname === '/notify') return Response.json({ messageId: 'om_notify_1' });
    return Response.json({});
  });

  // 1) Review card: works even if clicked with stale rev=0 after approval already committed
  assert.equal((await request('/submit', { ...proposed, url: 'https://example.org/repair-1' })).status, 202);
  const firstId = sql.prepare('SELECT id FROM submissions').get().id;
  const key1 = crypto.randomUUID();
  sql.prepare("UPDATE submissions SET state='edit', card_key=?, card_issued_at=?, card_message_id='om_repair_card_1', card_rev=1, card_decision='approved', decided=? WHERE id=?")
    .run(key1, now, now, firstId);

  const clickRepair = (id, key, messageId, eventId, rev = 0) => request('/internal/card-action', {
    id, key, rev, intent: 'codex_repair', messageId, eventId, actor: owner,
  }, { bridge: true });

  const queued = await clickRepair(firstId, key1, 'om_repair_card_1', 'evt-repair-1', 0);
  assert.equal(queued.body.outcome, 'repair_queued');
  assert.equal(queued.body.card.repair.status, 'queued');
  assert.equal(reviewCard(queued.body.card).body.elements.some((e) => e.tag === 'button'), false);

  const dup = await clickRepair(firstId, key1, 'om_repair_card_1', 'evt-repair-2', 0);
  assert.equal(dup.body.outcome, 'repair_running');
  assert.equal(sql.prepare('SELECT count(*) AS n FROM codex_repairs').get().n, 1);

  // Claim requires REPAIR_RUNNER_TOKEN
  assert.equal((await request('/internal/repair/claim', {}, { bridge: true })).status, 401);
  const claimBg = [];
  const claimed = await request('/internal/repair/claim', {}, { repair: true, waitUntil: (p) => claimBg.push(p) });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.body.job.repair.submission_id, firstId);
  assert.equal(claimed.body.job.submission.id, firstId);
  assert.equal('ip_key' in claimed.body.job.submission, false);
  await Promise.all(claimBg);
  assert.equal(bridgeCalls.at(-1).path, '/card-update');
  assert.equal(bridgeCalls.at(-1).body.card.repair.status, 'running');

  const repairId = claimed.body.job.repair.id;
  const completeBg = [];
  const completed = await request(`/internal/repair/${repairId}/complete`, {
    ok: true, summary: '已修复卡片回调超时并补刷卡片。',
  }, { repair: true, waitUntil: (p) => completeBg.push(p) });
  assert.equal(completed.status, 200);
  assert.equal(completed.body.status, 'done');
  await Promise.all(completeBg);
  assert(bridgeCalls.some((c) => c.path === '/notify' && c.body.text.includes('Codex 自动修复完成')));
  assert(bridgeCalls.some((c) => c.path === '/card-update' && c.body.card.repair?.status === 'done'));

  // Manual card refresh endpoint
  const refresh = await request(`/internal/card-refresh/${firstId}`, {}, { repair: true });
  assert.equal(refresh.status, 200);
  assert.equal(refresh.body.refreshed, true);

  // 2) Plan card and terminal guardrails
  assert.equal((await request('/submit', { ...proposed, url: 'https://example.org/repair-2' })).status, 202);
  const secondId = sql.prepare('SELECT id FROM submissions WHERE id <> ?').get(firstId).id;
  const planKey = crypto.randomUUID();
  const planJson = JSON.stringify({ stage: 'edit', reason: '来源失败', proposal: '建议重试', rev: 0, view: 'main' });
  sql.prepare("UPDATE submissions SET state='waiting', plan_key=?, plan_json=?, plan_issued=?, plan_message='om_plan_card_2', plan_choice='accept_plan' WHERE id=?")
    .run(planKey, planJson, now, secondId);
  const planRepair = await clickRepair(secondId, planKey, 'om_plan_card_2', 'evt-repair-plan', 0);
  assert.equal(planRepair.body.outcome, 'repair_queued');

  // Reaping timed-out running job
  const claim2 = await request('/internal/repair/claim', {}, { repair: true });
  assert.equal(claim2.body.job.repair.submission_id, secondId);
  now += 46 * 60_000;
  const claim3 = await request('/internal/repair/claim', {}, { repair: true });
  assert.equal(claim3.body.job, null);
  assert.equal(sql.prepare('SELECT status, error FROM codex_repairs WHERE id=?').get(claim2.body.job.repair.id).error, 'runner_timeout');

  // Published auto-heals without queuing repair; rejected/stopped refuse repair
  sql.prepare("UPDATE submissions SET state='published', published=? WHERE id=?").run(now, firstId);
  const pubClick = await clickRepair(firstId, key1, 'om_repair_card_1', 'evt-repair-pub', 0);
  assert.equal(pubClick.body.outcome, 'published');
  assert.equal(pubClick.body.card.published, true);
  sql.prepare("UPDATE submissions SET state='stopped', plan_choice='stop_plan' WHERE id=?").run(secondId);
  const stoppedClick = await clickRepair(secondId, planKey, 'om_plan_card_2', 'evt-repair-stop', 0);
  assert.equal(stoppedClick.body.outcome, 'stop_plan');
});

test('codex-repair-daemon pollOnce claims job, writes prompt, runs codex, and posts summary', async (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'hinome-repair-daemon-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenFile = join(dir, 'token');
  fs.writeFileSync(tokenFile, 'secret-runner-token\n');
  const promptFile = fileURLToPath(new URL('./codex-repair-prompt.txt', import.meta.url));
  const requests = [];
  let spawned = null;
  const fakeJob = {
    repair: { id: '11111111-1111-4111-8111-111111111111', submission_id: '22222222-2222-4222-8222-222222222222', source_kind: 'review' },
    submission: { id: '22222222-2222-4222-8222-222222222222', title: '测试投稿', url: 'https://example.org/a', state: 'edit' },
  };
  const res = await pollOnce({
    config: {
      workerApi: 'https://worker.example',
      stateDir: dir,
      tokenFile,
      repoDir: dir,
      codexBin: '/usr/bin/true',
      promptFile,
      pollMs: 1000,
      maxBackoffMs: 5000,
      timeoutMs: 60000,
    },
    fetchFn: async (url, options) => {
      requests.push({ url, auth: options.headers.Authorization, body: options.body ? JSON.parse(options.body) : null });
      if (url.endsWith('/internal/repair/claim')) return Response.json({ job: fakeJob });
      return Response.json({ ok: true, status: 'done' });
    },
    spawnCodex: async (args) => {
      spawned = args;
      fs.writeFileSync(args.summaryPath, '原因：测试；修复：测试完成。');
      return { exitCode: 0, error: null };
    },
    log: { log() {}, error() {} },
  });
  assert.equal(res.claimed, true);
  assert.equal(res.ok, true);
  assert(spawned.prompt.includes('测试投稿'));
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body.ok, true);
  assert.match(requests[1].body.summary, /原因：测试/);
});
