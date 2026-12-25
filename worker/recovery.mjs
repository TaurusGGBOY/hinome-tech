import { query } from './security.mjs';

export function recoveryPlan(row) {
  if (row.edited) {
    return {
      stage: 'deploy',
      reason: row.last_error === 'publish_timeout' ? '发布任务超过 25 分钟没有回执。' : '发布流程未成功完成。',
      proposal: '建议先核对公网目录。若已上线就确认完成，否则用已编辑的内容执行一次发布和验收。',
    };
  }
  const tieba = /^https:\/\/tieba\.baidu\.(com|cn)\//.test(row.url);
  const reasons = {
    'retry_edit:tieba_unavailable': '未能取得贴吧首楼正文或配图。',
    'retry_edit:source_unavailable': '原链接未能提供可用的正文、图片或视频素材。',
    'retry_edit:empty_brief': '已读到素材，但没有生成有效简介。',
    'retry_edit:brief_invalid': '生成的简介未通过长度校验。',
    'retry_edit:interrupted': '编辑任务中断，未能保存目录内容。',
  };
  const source = tieba ? '按帖子编号读取贴吧首楼的原文和配图，排除评论区图片'
    : '重新读取原链接的公开内容';
  return {
    stage: 'edit',
    reason: reasons[row.last_error] ?? '自动编辑未能完成。',
    proposal: '建议' + source + '，据此生成标题、简介和标签。通过校验后发布一次。',
  };
}

export function planCard(row, plan, choice, repair = null) {
  return {
    id: row.id, title: row.title, url: row.url, section: row.section,
    description: plan.proposal, tags: [], test: Boolean(row.test), key: row.plan_key, rev: plan.rev ?? 0, view: plan.view ?? 'main',
    published: row.state === 'published',
    ...(repair && { repair }),
    plan: { ...plan, choice },
  };
}

export async function decidePlan(db, action, now) {
  const { id, key, messageId, eventId, intent } = action;
  const condition = `id = ? AND test = 0 AND plan_key = ? AND plan_json IS NOT NULL
    AND (plan_message IS NULL OR plan_message = ?)`;
  const lookup = () => query(db, 'SELECT * FROM submissions WHERE ' + condition, id, key, messageId).first();
  const row = await lookup();
  const represent = current => {
    if (!current) return { outcome: 'superseded' };
    return { outcome: current.plan_choice ?? 'stale',
      card: planCard(current, JSON.parse(current.plan_json), current.plan_choice) };
  };
  if (!row || row.plan_choice) return represent(row);
  const plan = JSON.parse(row.plan_json);
  const submit = intent === 'plan_submit';
  if (action.rev !== (plan.rev ?? 0) ||
      (submit || intent === 'plan_back') !== (plan.view === 'opinion')) return represent(row);
  const guard = condition + ` AND state IN ('suggest','waiting') AND plan_choice IS NULL AND plan_json = ?`;
  const params = [id, key, messageId, row.plan_json];
  if (intent === 'plan_open' || intent === 'plan_back') {
    const next = { ...plan, rev: action.rev + 1, view: intent === 'plan_open' ? 'opinion' : 'main' };
    const saved = await query(db, `UPDATE submissions SET state='waiting', plan_message=?, plan_json=?,
      lease=NULL, leased_until=NULL WHERE ${guard} RETURNING *`, messageId, JSON.stringify(next), ...params).first();
    return saved ? { outcome: 'opened', card: planCard(saved, next) } : represent(await lookup());
  }
  if (submit && (typeof action.opinion !== 'string' || !action.opinion.trim() || action.opinion.length > 1000)) {
    return { outcome: 'invalid_opinion' };
  }
  const opinion = submit ? [row.opinion, '最新处理意见：' + action.opinion.trim()].filter(Boolean).join('\n') : row.opinion;
  const state = intent === 'stop_plan' ? 'stopped' : plan.stage;
  const saved = await query(db, `UPDATE submissions SET state = ?, plan_message = ?, plan_choice = ?,
    opinion = ?, plan_event = ?, updated = ?, next_at = ?, lease = NULL, leased_until = NULL,
    last_error = NULL, attempts = 0, publish_dispatch_at = NULL, progress_reported_at = ?
    WHERE ${guard} RETURNING *`,
  state, messageId, submit ? 'accept_plan' : intent, opinion, eventId, now, now, now, ...params).first();
  return represent(saved ?? await lookup());
}
