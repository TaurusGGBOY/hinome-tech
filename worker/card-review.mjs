import { decidePlan, planCard } from './recovery.mjs';
import { existingTags, receiptPattern } from './fields.mjs';
import { query } from './security.mjs';

const cardTTL = 14 * 24 * 60 * 60 * 1000;
const repairLeaseTTL = 45 * 60 * 1000;
const pending = new Set(['submitted', 'review']);
const planActions = new Set(['plan_open', 'plan_back', 'plan_submit', 'accept_plan', 'stop_plan']);
const operations = {
  approve: { from: 'main', decision: 'approved' },
  open_opinion: { from: 'main', view: 'opinion' },
  open_reject: { from: 'main', view: 'reject' },
  back: { view: 'main' },
  submit_opinion: { from: 'opinion', decision: 'approved' },
  submit_reject: { from: 'reject', decision: 'rejected' },
};
const diagnosticSubmissionColumns = `id, link_key, url, title, section, description, tags, created, state, test,
  approval_id, opinion, edited, decided, published, updated, next_at, attempts, lease, leased_until,
  publish_dispatch_at, last_error, review_channel, card_key, card_issued_at, card_message_id, card_view, card_rev,
  card_decision, card_decider, card_event_id, progress_reported_at, progress_done, plan_key, plan_json, plan_issued,
  plan_message, plan_choice, plan_event`;

export function buildCardForSubmission(row, sourceKind = 'review', repair = null) {
  if (sourceKind === 'plan' && row.plan_json) {
    return planCard(row, JSON.parse(row.plan_json), row.plan_choice, repair);
  }
  return {
    id: row.id, key: row.card_key, rev: row.card_rev, view: row.card_view,
    decision: row.card_decision, published: row.state === 'published',
    test: Boolean(row.test), title: row.title, url: row.url,
    section: row.section, description: row.description, tags: existingTags(JSON.parse(row.tags)),
    ...(repair && { repair }),
  };
}

function represent(row, outcome, repair = null) {
  return { outcome, card: buildCardForSubmission(row, 'review', repair) };
}

async function requestCodexRepair(db, action, now = Date.now()) {
  const { id, key, messageId, eventId, actor } = action;
  const row = await query(db, `SELECT * FROM submissions WHERE id = ? AND (
      (review_channel = 'card' AND card_key = ? AND approval_id IS NULL AND card_issued_at IS NOT NULL
        AND (card_message_id IS NULL OR card_message_id = ?))
      OR
      (test = 0 AND plan_key = ? AND plan_json IS NOT NULL
        AND (plan_message IS NULL OR plan_message = ?))
    )`, id, key, messageId, key, messageId).first();
  if (!row) return { outcome: 'missing' };

  const sourceKind = row.plan_key === key && row.plan_json ? 'plan' : 'review';
  if (sourceKind === 'review' && row.card_issued_at <= now - cardTTL) return { outcome: 'expired' };
  if (row.state === 'published') return { outcome: 'published', card: buildCardForSubmission(row, sourceKind) };
  if (row.state === 'rejected' || row.card_decision === 'rejected') {
    return { outcome: 'rejected', card: buildCardForSubmission(row, sourceKind) };
  }
  if (row.state === 'stopped' || row.plan_choice === 'stop_plan') {
    return { outcome: 'stop_plan', card: buildCardForSubmission(row, sourceKind) };
  }

  if (sourceKind === 'review' && !row.card_message_id) {
    await query(db, 'UPDATE submissions SET card_message_id = ? WHERE id = ? AND card_message_id IS NULL',
      messageId, row.id).run();
    row.card_message_id = messageId;
  } else if (sourceKind === 'plan' && !row.plan_message) {
    await query(db, 'UPDATE submissions SET plan_message = ? WHERE id = ? AND plan_message IS NULL',
      messageId, row.id).run();
    row.plan_message = messageId;
  }

  const active = await query(db, `SELECT * FROM codex_repairs
    WHERE submission_id = ? AND status IN ('queued', 'running') AND (lease_until IS NULL OR lease_until > ?)
    ORDER BY requested_at DESC LIMIT 1`, row.id, now).first();
  if (active) {
    return { outcome: 'repair_running', card: buildCardForSubmission(row, sourceKind, { status: active.status }) };
  }

  const repairId = crypto.randomUUID();
  try {
    await query(db, `INSERT INTO codex_repairs
      (id, submission_id, source_kind, message_id, event_id, actor, status, requested_at)
      VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)`,
    repairId, row.id, sourceKind, messageId, eventId, actor, now).run();
    return { outcome: 'repair_queued', card: buildCardForSubmission(row, sourceKind, { status: 'queued' }) };
  } catch (err) {
    if (!/UNIQUE.*codex_repairs\.event_id/i.test(err.message)) throw err;
    const existing = await query(db, 'SELECT status FROM codex_repairs WHERE event_id = ?', eventId).first();
    const status = existing?.status ?? 'queued';
    return {
      outcome: status === 'running' ? 'repair_running' : 'repair_queued',
      card: buildCardForSubmission(row, sourceKind, { status }),
    };
  }
}

export async function claimCodexRepair(db, now = Date.now()) {
  await query(db, `UPDATE codex_repairs SET status = 'failed', finished_at = ?, lease_until = NULL,
    error = 'runner_timeout' WHERE status = 'running' AND lease_until IS NOT NULL AND lease_until <= ?`,
  now, now).run();

  const repair = await query(db, `UPDATE codex_repairs SET status = 'running', claimed_at = ?, lease_until = ?
    WHERE id = (SELECT id FROM codex_repairs WHERE status = 'queued' ORDER BY requested_at ASC LIMIT 1)
    RETURNING *`, now, now + repairLeaseTTL).first();
  if (!repair) return null;

  const submission = await query(db, `SELECT ${diagnosticSubmissionColumns} FROM submissions WHERE id = ?`,
    repair.submission_id).first();
  if (!submission) {
    await query(db, `UPDATE codex_repairs SET status = 'failed', finished_at = ?, lease_until = NULL,
      error = 'submission_missing' WHERE id = ?`, now, repair.id).run();
    return null;
  }
  return {
    repair,
    submission,
    card: buildCardForSubmission(submission, repair.source_kind, { status: 'running' }),
  };
}

export async function completeCodexRepair(db, repairId, payload, now = Date.now()) {
  if (!receiptPattern.test(repairId) || typeof payload?.ok !== 'boolean' ||
      typeof payload?.summary !== 'string' || payload.summary.length > 2000 ||
      (payload.error != null && (typeof payload.error !== 'string' || payload.error.length > 500))) {
    throw new Error('invalid_repair_result');
  }
  const status = payload.ok ? 'done' : 'failed';
  const repair = await query(db, `UPDATE codex_repairs SET status = ?, finished_at = ?, lease_until = NULL,
    summary = ?, error = ? WHERE id = ? AND status = 'running' RETURNING *`,
  status, now, payload.summary, payload.error ?? null, repairId).first();
  if (!repair) return null;

  const submission = await query(db, `SELECT ${diagnosticSubmissionColumns} FROM submissions WHERE id = ?`,
    repair.submission_id).first();
  return {
    repair,
    submission,
    card: submission ? buildCardForSubmission(submission, repair.source_kind, { status: repair.status }) : null,
  };
}

export async function getCardRefreshTargets(db, submissionId) {
  if (!receiptPattern.test(submissionId)) return null;
  const submission = await query(db, `SELECT ${diagnosticSubmissionColumns} FROM submissions WHERE id = ?`,
    submissionId).first();
  if (!submission) return null;
  const latestRepair = await query(db, `SELECT status FROM codex_repairs
    WHERE submission_id = ? ORDER BY requested_at DESC LIMIT 1`, submissionId).first();
  const repair = latestRepair ? { status: latestRepair.status } : null;
  const targets = [];
  if (submission.review_channel === 'card' && submission.card_message_id) {
    targets.push({
      messageId: submission.card_message_id,
      card: buildCardForSubmission(submission, 'review', repair),
    });
  }
  if (submission.plan_message && submission.plan_json) {
    targets.push({
      messageId: submission.plan_message,
      card: buildCardForSubmission(submission, 'plan', repair),
    });
  }
  return { submission, targets };
}

export async function applyCardAction(db, action, now = Date.now()) {
  const { id, key, rev, intent, messageId, eventId, actor } = action;
  if (!receiptPattern.test(id) || !receiptPattern.test(key) ||
      !Number.isSafeInteger(rev) || rev < 0 ||
      !/^om_[A-Za-z0-9_-]{4,120}$/.test(messageId) ||
      !/^ou_[A-Za-z0-9_-]{4,120}$/.test(actor) || typeof eventId !== 'string' || !/^[\da-z_-]{8,128}$/i.test(eventId) ||
      (intent !== 'codex_repair' && !Object.hasOwn(operations, intent) && !planActions.has(intent))) {
    return { outcome: 'missing' };
  }

  if (intent === 'codex_repair') return requestCodexRepair(db, action, now);
  if (planActions.has(intent)) return decidePlan(db, action, now);

  let opinion = '';
  let invalidOpinion = false;
  if (intent.startsWith('submit_')) {
    if ((action.opinion != null && typeof action.opinion !== 'string') ||
        action.opinion?.length > 1000 || (intent === 'submit_opinion' && !action.opinion?.trim())) {
      invalidOpinion = true;
    } else if (action.opinion?.trim()) {
      opinion = action.opinion;
    }
  }

  const guard = `id = ? AND review_channel = 'card' AND card_key = ? AND approval_id IS NULL
    AND card_issued_at IS NOT NULL AND (card_message_id IS NULL OR card_message_id = ?)`;
  const oldest = now - cardTTL;
  const operation = operations[intent];
  const decision = operation.decision ?? null;
  const state = decision === 'approved' ? 'edit' : decision === 'rejected' ? 'rejected' : 'review';

  if (!invalidOpinion) {
    const viewClause = operation.from ? 'card_view = ?' : intent === 'back' ? "card_view <> 'main'" : '1 = 1';
    const viewParams = operation.from ? [operation.from] : [];
    // Single-query hot path keeps Feishu callback latency comfortably under the 3s limit.
    const saved = await query(db, `UPDATE submissions SET state = ?, updated = ?, next_at = ?,
      card_message_id = ?, card_view = ?, card_rev = card_rev + 1, card_decision = ?,
      card_decider = ?, card_event_id = ?, opinion = ?, decided = ?,
      lease = NULL, leased_until = NULL, attempts = 0, last_error = NULL
      WHERE ${guard} AND state IN ('submitted', 'review') AND card_decision IS NULL
        AND card_rev = ? AND card_issued_at > ? AND ${viewClause} RETURNING *`,
    state, now, now, messageId, operation.view ?? 'main', decision, decision ? actor : null,
    decision ? eventId : null, decision ? opinion : null, decision ? now : null,
    id, key, messageId, rev, oldest, ...viewParams).first();
    if (saved) return represent(saved, decision ?? 'opened');
  }

  const current = await query(db, 'SELECT * FROM submissions WHERE ' + guard, id, key, messageId).first();
  if (!current) return { outcome: 'missing' };
  if (current.card_issued_at <= oldest) return { outcome: 'expired' };
  if (current.state === 'published') return represent(current, 'published');
  if (current.card_decision) return represent(current, current.card_decision);
  if (!pending.has(current.state) || rev !== current.card_rev ||
      (operation.from && current.card_view !== operation.from) ||
      (intent === 'back' && current.card_view === 'main')) return represent(current, 'stale');
  if (invalidOpinion) return { outcome: 'invalid_opinion' };
  return represent(current, 'stale');
}
