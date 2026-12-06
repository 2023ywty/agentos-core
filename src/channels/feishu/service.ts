import { timingSafeEqual } from 'node:crypto';
import type { ControlPlane } from '../../core/control-plane.js';
import { CoreError } from '../../domain/errors.js';
import type { ApprovalRow, GoalRow, TaskRow, TaskRunRow, WriteEnforcementMode } from '../../domain/types.js';
import {
  buildApprovalCard,
  buildApprovalDecidedCard,
  buildGoalAlertCard,
  buildGoalAwaitingApprovalCard,
  buildGoalConflictCard,
  buildGoalGreenReviewCard,
  buildNotificationCard,
  buildReviewRequiredCard,
} from './cards.js';
import {
  decryptFeishuEventPayload,
  FeishuApiClient,
  verifyFeishuWebhookSignature,
  type FeishuBotInfo,
  type FeishuReceiveIdType,
} from './client.js';
import { FeishuLongConnClient, type FeishuLongConnState } from './ws-longconn.js';

const TARGET_STATE_KEY = 'feishu.target';

export interface FeishuTargetBinding {
  receiveId: string;
  receiveIdType: FeishuReceiveIdType;
  ownerOpenId?: string;
  boundAt: number;
}

export interface FeishuChannelOptions {
  appId: string;
  appSecret: string;
  baseUrl?: string;
  verificationToken?: string;
  encryptKey?: string;
  allowedOpenIds?: string[];
  defaultReceiveId?: string;
  defaultReceiveIdType?: FeishuReceiveIdType;
  enableLongConn?: boolean;
  pollIntervalMs?: number;
  fetchImpl?: typeof fetch;
  client?: FeishuApiClient;
  longConn?: FeishuLongConnClient;
  now?: () => number;
}

interface OutboxEventRow {
  event_seq: number;
  event_id: string;
  type: string;
  project_id: string | null;
  task_id: string | null;
  run_id: string | null;
  payload_json: string;
  occurred_at: number;
}

function safeTokenEquals(a: string | undefined, b: string): boolean {
  if (!a || a.length > 256) return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export class FeishuChannelService {
  readonly client: FeishuApiClient;
  private readonly longConn: FeishuLongConnClient | null;
  private readonly allowedOpenIds: Set<string>;
  private readonly verificationToken?: string;
  private readonly encryptKey?: string;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;

  private botInfo: FeishuBotInfo | null = null;
  private timer: NodeJS.Timeout | null = null;
  private flushing = false;
  private lastFlushError: string | null = null;
  private lastDeliveredAt: number | null = null;
  private started = false;

  constructor(
    private readonly core: ControlPlane,
    private readonly options: FeishuChannelOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.verificationToken = options.verificationToken;
    this.encryptKey = options.encryptKey;
    this.allowedOpenIds = new Set((options.allowedOpenIds ?? []).map((s) => s.trim()).filter(Boolean));
    this.pollIntervalMs = options.pollIntervalMs ?? 2000;
    this.client = options.client ?? new FeishuApiClient({
      appId: options.appId,
      appSecret: options.appSecret,
      baseUrl: options.baseUrl,
      fetchImpl: options.fetchImpl,
    });
    this.longConn = options.longConn ?? (options.enableLongConn !== false
      ? new FeishuLongConnClient(this.client, {
          onDataFrame: (frameType, payload) => this.handleIncomingPayload('websocket', frameType, payload),
        })
      : null);

    // Seed default target from env if nothing persisted in runtime_state yet
    if (options.defaultReceiveId && !this.getTarget()) {
      this.setTarget({
        receiveId: options.defaultReceiveId,
        receiveIdType: options.defaultReceiveIdType ?? (options.defaultReceiveId.startsWith('ou_') ? 'open_id' : 'chat_id'),
        ownerOpenId: [...this.allowedOpenIds][0] ?? (options.defaultReceiveId.startsWith('ou_') ? options.defaultReceiveId : undefined),
      });
    }
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      this.botInfo = await this.client.getBotInfo();
    } catch (err) {
      this.lastFlushError = err instanceof Error ? err.message : String(err);
    }
    if (this.longConn) {
      await this.longConn.start().catch((err) => {
        this.lastFlushError = err instanceof Error ? err.message : String(err);
      });
    }
    this.timer = setInterval(() => {
      void this.flushOutbox();
    }, this.pollIntervalMs);
    this.timer.unref();
    await this.flushOutbox();
  }

  stop(): void {
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.longConn?.stop();
  }

  getTarget(): FeishuTargetBinding | null {
    const row = this.core.storage.db
      .prepare('SELECT value FROM runtime_state WHERE key = ?')
      .get(TARGET_STATE_KEY) as { value: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value) as FeishuTargetBinding;
    } catch {
      return null;
    }
  }

  setTarget(input: { receiveId: string; receiveIdType: FeishuReceiveIdType; ownerOpenId?: string }): FeishuTargetBinding {
    const existing = this.getTarget();
    const binding: FeishuTargetBinding = {
      receiveId: input.receiveId.trim(),
      receiveIdType: input.receiveIdType,
      ownerOpenId: input.ownerOpenId?.trim() || existing?.ownerOpenId,
      boundAt: this.now(),
    };
    this.core.storage.db.prepare(`
      INSERT INTO runtime_state (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(TARGET_STATE_KEY, JSON.stringify(binding), binding.boundAt);
    return binding;
  }

  getStatus() {
    const counts = this.core.storage.db.prepare(`
      SELECT
        SUM(CASE WHEN delivered_at IS NULL THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN delivered_at IS NOT NULL THEN 1 ELSE 0 END) AS delivered
      FROM outbox
    `).get() as { pending: number | null; delivered: number | null } | undefined;

    const ws = this.longConn?.getStatus() ?? {
      state: 'stopped' as FeishuLongConnState,
      lastError: null,
      lastPongAt: null,
      pingIntervalSec: 0,
      reconnectAttempts: 0,
    };

    return {
      configured: true,
      started: this.started,
      bot: this.botInfo,
      target: this.getTarget(),
      allowedOpenIdsCount: this.allowedOpenIds.size,
      longConn: ws,
      webhookEnabled: Boolean(this.encryptKey || this.verificationToken),
      outbox: {
        pending: Number(counts?.pending ?? 0),
        delivered: Number(counts?.delivered ?? 0),
        lastDeliveredAt: this.lastDeliveredAt,
        lastError: this.lastFlushError,
      },
    };
  }

  async listChats() {
    return this.client.listChats();
  }

  async sendTestNotification(): Promise<{ messageId: string }> {
    const target = this.getTarget();
    if (!target) {
      throw new CoreError(409, 'Feishu target is not bound yet; bind a chat_id/open_id first');
    }
    const card = buildNotificationCard({
      template: 'blue',
      title: '✅ AgentOS Core 飞书通道连通测试',
      lines: [
        `**机器人**：${this.botInfo?.appName ?? 'AgentOS Bot'}`,
        `**接收目标**：\`${target.receiveIdType}:${target.receiveId}\``,
        `**长连接状态**：\`${this.longConn?.getStatus().state ?? 'disabled'}\``,
        '收到此卡片即表示 `outbox → 飞书` 推送链路正常，可在飞书中直接处理待审批卡片。',
      ],
    });
    return this.client.sendInteractiveCard(target.receiveId, target.receiveIdType, card);
  }

  /**
   * Fail-closed remote operator authorization:
   * - If `FEISHU_ALLOWED_OPEN_IDS` is configured, operator MUST be in that allowlist.
   * - Else if a bound `ownerOpenId` exists, operator MUST match it.
   * - For `/bind` ONLY when neither allowlist nor owner exists yet, allow first-owner bootstrap.
   * - For approval/delivery actions, NEVER allow an unbound anonymous operator!
   */
  private isOperatorAuthorized(openId: string | undefined, allowFirstBind = false): boolean {
    if (!openId) return false;
    if (this.allowedOpenIds.size > 0) {
      return this.allowedOpenIds.has(openId);
    }
    const target = this.getTarget();
    if (target?.ownerOpenId) {
      return target.ownerOpenId === openId;
    }
    return allowFirstBind;
  }

  async flushOutbox(): Promise<{ delivered: number; skipped: number; pending: number; reason?: string }> {
    if (this.flushing) {
      return { delivered: 0, skipped: 0, pending: 0, reason: 'already_flushing' };
    }
    this.flushing = true;
    try {
      const pendingRows = this.core.storage.db.prepare(`
        SELECT o.event_seq, e.event_id, e.type, e.project_id, e.task_id, e.run_id, e.payload_json, e.occurred_at
        FROM outbox o
        JOIN events e ON e.seq = o.event_seq
        WHERE o.delivered_at IS NULL
        ORDER BY o.event_seq ASC
        LIMIT 20
      `).all() as unknown as OutboxEventRow[];

      if (pendingRows.length === 0) {
        return { delivered: 0, skipped: 0, pending: 0 };
      }

      const target = this.getTarget();
      if (!target) {
        return { delivered: 0, skipped: pendingRows.length, pending: pendingRows.length, reason: 'no_target_bound' };
      }

      let delivered = 0;
      let skipped = 0;
      for (const row of pendingRows) {
        const card = this.renderOutboxCard(row);
        if (!card) {
          // Stale or superseded event (e.g. approval already consumed/expired) -> mark delivered so it doesn't block queue
          this.core.storage.db.prepare('UPDATE outbox SET delivered_at = ? WHERE event_seq = ?').run(this.now(), row.event_seq);
          skipped += 1;
          continue;
        }
        try {
          await this.client.sendInteractiveCard(target.receiveId, target.receiveIdType, card, row.event_id);
          const ts = this.now();
          this.core.storage.db.prepare('UPDATE outbox SET delivered_at = ? WHERE event_seq = ?').run(ts, row.event_seq);
          this.lastDeliveredAt = ts;
          this.lastFlushError = null;
          delivered += 1;
        } catch (err) {
          this.lastFlushError = err instanceof Error ? err.message : String(err);
          break; // Stop batch on transport failure and retry on next poll
        }
      }

      const remaining = this.core.storage.db
        .prepare('SELECT COUNT(*) AS c FROM outbox WHERE delivered_at IS NULL')
        .get() as { c: number };
      return { delivered, skipped, pending: Number(remaining.c) };
    } finally {
      this.flushing = false;
    }
  }

  private renderOutboxCard(row: OutboxEventRow): Record<string, unknown> | null {
    const payload = JSON.parse(row.payload_json || '{}') as Record<string, unknown>;
    const task = row.task_id
      ? (this.core.storage.db.prepare('SELECT * FROM tasks WHERE id = ?').get(row.task_id) as TaskRow | undefined)
      : undefined;
    const run = row.run_id
      ? (this.core.storage.db.prepare('SELECT * FROM task_runs WHERE id = ?').get(row.run_id) as TaskRunRow | undefined)
      : undefined;
    const project = row.project_id
      ? (this.core.storage.db.prepare('SELECT name FROM projects WHERE id = ?').get(row.project_id) as { name: string } | undefined)
      : undefined;
    const projectName = project?.name ?? '未命名项目';

    if (row.type === 'approval.requested') {
      const approvalId = typeof payload.approvalId === 'string' ? payload.approvalId : '';
      if (!approvalId) return null;
      const approval = this.core.storage.db
        .prepare('SELECT * FROM approvals WHERE id = ?')
        .get(approvalId) as ApprovalRow | undefined;
      if (!approval || approval.state !== 'pending' || approval.expires_at <= this.now()) {
        return null; // Already resolved or expired before dispatch
      }
      return buildApprovalCard({
        approvalId: approval.id,
        kind: approval.kind,
        acceptanceKind: task?.acceptance_kind ?? 'evidence-review',
        effectClass: approval.effect_class,
        subjectDigest: approval.subject_digest,
        expiresAt: approval.expires_at,
        projectName,
        taskTitle: task?.title ?? '未知任务',
        runId: approval.run_id,
        proposalJson: approval.proposal_json,
      });
    }

    if (row.type === 'task.review_required' && task && run) {
      if (payload.isEvalReplay === true) {
        return null; // Suppress routine Eval Bench replay completions from pushing IM noise
      }
      const isGoalChild = Boolean(
        this.core.storage.db.prepare('SELECT 1 FROM goal_nodes WHERE task_id = ? LIMIT 1').get(task.id)
        || this.core.storage.db.prepare('SELECT 1 FROM goal_merge_attempts WHERE resolver_run_id = ? LIMIT 1').get(run.id)
        || this.core.storage.db
          .prepare("SELECT 1 FROM events WHERE type = 'goal.node_dispatched' AND task_id = ? LIMIT 1")
          .get(task.id),
      );
      if (isGoalChild) {
        console.info(`[feishu] outbox suppressed goal-child review task=${task.id.slice(0, 8)} run=${run.id.slice(0, 8)}`);
        return null; // Goal-level notifications replace individual child completion spam
      }
      if (payload.notifySuppressed === true) {
        console.info(`[feishu] outbox suppressed green task=${task.id.slice(0, 8)} run=${run.id.slice(0, 8)}`);
        return null;
      }
      const ignored = Array.isArray(payload.ignoredTouched) ? payload.ignoredTouched.map(String) : [];
      const truthVerdict = payload.truthVerdict === 'green' || payload.truthVerdict === 'amber' || payload.truthVerdict === 'red'
        ? payload.truthVerdict
        : null;
      const passedChecks = typeof payload.passedChecks === 'number' ? payload.passedChecks : null;
      const totalChecks = typeof payload.totalChecks === 'number' ? payload.totalChecks : null;
      const truthReasons = Array.isArray(payload.reasons) ? payload.reasons.map(String) : [];
      return buildReviewRequiredCard({
        projectName,
        taskId: task.id,
        taskTitle: task.title,
        runId: run.id,
        harnessId: `${run.harness_id}@v${run.harness_version}`,
        acceptanceKind: task.acceptance_kind,
        treeSha: run.result_tree_sha,
        writeEnforcement: run.write_enforcement,
        ignoredTouched: ignored,
        summary: run.summary,
        truthVerdict,
        passedChecks,
        totalChecks,
        truthReasons,
      });
    }

    if (row.type === 'run.failed' || row.type === 'run.interrupted') {
      if (row.run_id) {
        const isResolver = Boolean(
          this.core.storage.db
            .prepare('SELECT 1 FROM goal_merge_attempts WHERE resolver_run_id = ? LIMIT 1')
            .get(row.run_id),
        );
        if (isResolver) {
          console.info(`[feishu] outbox suppressed goal-resolver ${row.type} run=${row.run_id.slice(0, 8)}`);
          return null;
        }
      }
      if (row.task_id) {
        const goalNode = this.core.storage.db
          .prepare('SELECT state FROM goal_nodes WHERE task_id = ? LIMIT 1')
          .get(row.task_id) as { state: string } | undefined;
        if (goalNode) {
          console.info(`[feishu] outbox suppressed goal-child ${row.type} task=${row.task_id.slice(0, 8)} node_state=${goalNode.state}`);
          return null; // Goal-level alerts (`goal.partial_failed` / `goal.halted_budget` / `goal.review_required`) replace per-child failure spam
        }
        if (!goalNode) {
          const supersededGoalAttempt = this.core.storage.db
            .prepare("SELECT 1 FROM events WHERE type = 'goal.node_dispatched' AND task_id = ? LIMIT 1")
            .get(row.task_id);
          if (supersededGoalAttempt) {
            console.info(`[feishu] outbox suppressed superseded goal-child ${row.type} task=${row.task_id.slice(0, 8)}`);
            return null;
          }
        }
      }
      const isFailed = row.type === 'run.failed';
      return buildNotificationCard({
        template: isFailed ? 'red' : 'orange',
        title: isFailed ? '❌ 任务执行失败' : '⏸️ 任务已中断（可 L1/L2 恢复）',
        lines: [
          `**项目**：${projectName}`,
          `**任务**：${task?.title ?? row.task_id ?? '—'}`,
          run ? `**Harness**：\`${run.harness_id}@v${run.harness_version}\` (${run.harness_bin_version})` : '',
          `**原因**：\`${String(payload.message ?? run?.error ?? 'unknown error').slice(0, 400)}\``,
        ],
      });
    }

    if (row.type === 'task.completed' || row.type === 'experiment.decided') {
      if (row.type === 'task.completed' && (payload.suppressNotify === true || payload.isEvalReplay === true)) {
        return null;
      }
      return buildNotificationCard({
        template: 'green',
        title: row.type === 'experiment.decided' ? '🏆 Fork-Run 实验已决出胜出者' : '✅ 任务交付已验收',
        lines: [
          `**项目**：${projectName}`,
          `**任务**：${task?.title ?? row.task_id ?? '—'}`,
          `**决策人**：\`${String(payload.decidedBy ?? 'owner')}\``,
          payload.feedbackTag ? `**反馈标签**：\`${String(payload.feedbackTag)}\`` : '',
        ],
      });
    }

    if (row.type === 'approval.expired') {
      return buildNotificationCard({
        template: 'grey',
        title: '⌛ 审批已过期取消',
        lines: [
          `**项目**：${projectName}`,
          `**任务**：${task?.title ?? row.task_id ?? '—'}`,
          `**审批类型**：\`${String(payload.kind ?? 'unknown')}\``,
        ],
      });
    }

    if (row.type.startsWith('goal.')) {
      const goalId = typeof payload.goalId === 'string' ? payload.goalId : '';
      const goal = goalId
        ? (this.core.storage.db.prepare('SELECT * FROM goals WHERE id = ?').get(goalId) as GoalRow | undefined)
        : undefined;
      if (!goal) return null;

      const countRow = this.core.storage.db.prepare(`
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN state = 'succeeded' THEN 1 ELSE 0 END) AS succeeded
        FROM goal_nodes WHERE goal_id = ?
      `).get(goal.id) as { total: number; succeeded: number | null };
      const total = typeof payload.total === 'number' ? payload.total : Number(countRow.total);
      const succeeded = typeof payload.succeeded === 'number' ? payload.succeeded : Number(countRow.succeeded ?? 0);

      if (row.type === 'goal.awaiting_approval') {
        if (goal.state !== 'awaiting_approval') return null;
        const version = typeof payload.version === 'number' ? payload.version : goal.version;
        if (version !== goal.version) return null;
        const tiersRaw = payload.tiers as { local?: number; free?: number; paid?: number } | undefined;
        return buildGoalAwaitingApprovalCard({
          goalId: goal.id,
          version,
          projectName,
          title: goal.title,
          objective: goal.objective,
          nodeCount: typeof payload.nodeCount === 'number' ? payload.nodeCount : total,
          criticalCount: typeof payload.criticalCount === 'number' ? payload.criticalCount : total,
          optionalCount: typeof payload.optionalCount === 'number' ? payload.optionalCount : 0,
          workspaceCount: typeof payload.workspaceCount === 'number' ? payload.workspaceCount : 0,
          artifactCount: typeof payload.artifactCount === 'number' ? payload.artifactCount : total,
          tiers: tiersRaw
            ? { local: Number(tiersRaw.local ?? 0), free: Number(tiersRaw.free ?? 0), paid: Number(tiersRaw.paid ?? 0) }
            : null,
          plannerHarnessId: typeof payload.plannerHarnessId === 'string' ? payload.plannerHarnessId : goal.planner_harness_id,
        });
      }

      if (row.type === 'goal.conflict_escalated') {
        const kindsRaw = Array.isArray(payload.conflictKinds)
          ? (payload.conflictKinds as Array<{ path?: string; kind?: string }>)
              .filter((x) => typeof x.path === 'string')
              .map((x) => ({ path: x.path!, kind: x.kind }))
          : Array.isArray(payload.conflictFiles)
            ? (payload.conflictFiles as unknown[]).map((p) => ({ path: String(p) }))
            : [];
        return buildGoalConflictCard({
          goalId: goal.id,
          projectName,
          title: goal.title,
          round: typeof payload.round === 'number' ? payload.round : 1,
          nodeKey: typeof payload.nodeKey === 'string' ? payload.nodeKey : null,
          nodeCriticality: typeof payload.nodeCriticality === 'string' ? payload.nodeCriticality : null,
          conflicts: kindsRaw,
          excludedCount: typeof payload.excludedCount === 'number' ? payload.excludedCount : 0,
          message: typeof payload.message === 'string' ? payload.message : goal.error,
        });
      }

      if (row.type === 'goal.partial_failed') {
        const failedNodes = Array.isArray(payload.failedNodes) ? payload.failedNodes.map(String) : [];
        return buildGoalAlertCard({
          goalId: goal.id,
          projectName,
          title: goal.title,
          kind: 'partial_failed',
          succeeded,
          total,
          detailLines: failedNodes.length > 0
            ? [`**异常节点**：${failedNodes.slice(0, 8).map((s) => `\`${s}\``).join('、')}`]
            : [],
        });
      }

      if (row.type === 'goal.halted_budget') {
        return buildGoalAlertCard({
          goalId: goal.id,
          projectName,
          title: goal.title,
          kind: 'halted_budget',
          succeeded,
          total,
          detailLines: [
            `**止损原因**：\`${String(payload.reason ?? goal.error ?? 'budget exceeded').slice(0, 260)}\``,
          ],
        });
      }

      if (row.type === 'goal.review_required') {
        if (payload.notifySuppressed === true) {
          console.info(`[feishu] outbox suppressed green goal=${goal.id.slice(0, 8)}`);
          return null;
        }
        const verdict = payload.verdict === 'red' || payload.verdict === 'amber' || payload.verdict === 'green'
          ? payload.verdict
          : (goal.verdict ?? 'amber');
        const we = payload.writeEnforcement === 'worktree-only-unverified'
          || payload.writeEnforcement === 'client-fenced'
          || payload.writeEnforcement === 'readonly-proposal'
          ? (payload.writeEnforcement as WriteEnforcementMode)
          : null;
        if (verdict === 'green') {
          return buildGoalGreenReviewCard({
            goalId: goal.id,
            projectName,
            title: goal.title,
            succeeded,
            total,
            changedFilesCount: typeof payload.changedFilesCount === 'number' ? payload.changedFilesCount : 0,
            aiRounds: typeof payload.aiRounds === 'number' ? payload.aiRounds : 0,
            truthPassed: typeof payload.truthPassed === 'number' ? payload.truthPassed : null,
            truthTotal: typeof payload.truthTotal === 'number' ? payload.truthTotal : null,
            mergedTreeSha: typeof payload.mergedTreeSha === 'string' ? payload.mergedTreeSha : goal.merged_tree_sha,
          });
        }
        const reasons = Array.isArray(payload.truthReasons) ? payload.truthReasons.map(String) : [];
        const score = typeof payload.truthPassed === 'number' && typeof payload.truthTotal === 'number' && payload.truthTotal > 0
          ? `**总真值检查**：\`${payload.truthPassed}/${payload.truthTotal}\``
          : '';
        return buildGoalAlertCard({
          goalId: goal.id,
          projectName,
          title: goal.title,
          kind: verdict === 'red' ? 'review_red' : 'review_amber',
          succeeded,
          total,
          writeEnforcement: we,
          detailLines: [
            score,
            reasons.length > 0 ? `**判定说明**：${reasons.slice(0, 5).map((r) => `\`${r}\``).join(', ')}` : '',
          ].filter(Boolean),
        });
      }

      if (row.type === 'goal.completed') {
        if (payload.suppressNotify === true) return null;
        const cascaded = typeof payload.cascadedChildTasks === 'number' ? payload.cascadedChildTasks : 0;
        return buildNotificationCard({
          template: 'green',
          title: '✅ 目标团队已验收完成',
          lines: [
            `**项目**：${projectName}`,
            `**目标**：${goal.title}（\`${goal.id.slice(0, 8)}\`）`,
            `**验收人**：\`${String(payload.decidedBy ?? 'owner')}\``,
            cascaded > 0 ? `**级联收口**：同步验收 \`${cascaded}\` 个已完成子任务` : '',
          ],
        });
      }
    }

    return null;
  }

  /**
   * Handles optional signed HTTP webhook callbacks (`POST /api/v1/channels/feishu/callback`).
   */
  async handleHttpWebhook(
    rawBody: string,
    headers: { timestamp?: string; nonce?: string; signature?: string },
  ): Promise<Record<string, unknown>> {
    if (!this.encryptKey && !this.verificationToken) {
      this.core.audit.denied('http', 'feishu:callback', 'auth_required');
      throw new CoreError(
        503,
        'Feishu HTTP webhook disabled: configure FEISHU_ENCRYPT_KEY or FEISHU_VERIFICATION_TOKEN, or use Long Connection',
        'auth_required',
      );
    }

    let bodyText = rawBody;
    if (this.encryptKey) {
      if (!verifyFeishuWebhookSignature(headers.timestamp, headers.nonce, this.encryptKey, rawBody, headers.signature)) {
        this.core.audit.denied('http', 'feishu:callback', 'auth_required');
        throw new CoreError(401, 'Invalid Feishu webhook signature', 'auth_required');
      }
      const envelope = JSON.parse(rawBody) as { encrypt?: string };
      if (typeof envelope.encrypt === 'string') {
        try {
          bodyText = decryptFeishuEventPayload(envelope.encrypt, this.encryptKey);
        } catch {
          this.core.audit.denied('http', 'feishu:callback', 'auth_required');
          throw new CoreError(401, 'Failed to decrypt Feishu webhook payload', 'auth_required');
        }
      }
    }

    const payload = JSON.parse(bodyText) as Record<string, unknown>;
    if (this.verificationToken) {
      const headerObj = payload.header as { token?: string } | undefined;
      const candidate = typeof headerObj?.token === 'string'
        ? headerObj.token
        : typeof payload.token === 'string'
          ? payload.token
          : undefined;
      if (!safeTokenEquals(candidate, this.verificationToken)) {
        this.core.audit.denied('http', 'feishu:callback', 'auth_required');
        throw new CoreError(401, 'Invalid Feishu verification token', 'auth_required');
      }
    }

    if (payload.type === 'url_verification' && typeof payload.challenge === 'string') {
      return { challenge: payload.challenge };
    }

    const headerObj = payload.header as { event_type?: string } | undefined;
    const isCard = headerObj?.event_type === 'card.action.trigger' || Boolean(payload.action);
    const result = await this.handleIncomingPayload('http', isCard ? 'card' : 'event', payload);
    return (result as Record<string, unknown> | undefined) ?? { ok: true };
  }

  /**
   * Unified inbound dispatcher for both WebSocket Long Connection and signed HTTP webhooks.
   */
  async handleIncomingPayload(
    source: 'http' | 'websocket',
    frameType: 'event' | 'card',
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    const header = (payload.header ?? {}) as { event_type?: string };
    const event = (payload.event ?? {}) as Record<string, unknown>;
    const eventType = header.event_type ?? '';

    if (frameType === 'card' || eventType === 'card.action.trigger' || payload.action) {
      return await this.handleCardAction(source, payload, event);
    }

    if (eventType === 'im.message.receive_v1') {
      await this.handleChatMessage(source, event);
      return {};
    }

    return {};
  }

  private async handleCardAction(
    source: 'http' | 'websocket',
    payload: Record<string, unknown>,
    event: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const operator = (event.operator ?? {}) as { open_id?: string };
    const openId = operator.open_id ?? (typeof payload.open_id === 'string' ? payload.open_id : undefined);
    const actionObj = (event.action ?? payload.action ?? {}) as { value?: Record<string, unknown> };
    const value = actionObj.value ?? {};

    if (!this.isOperatorAuthorized(openId, false)) {
      this.core.audit.denied(source, 'feishu:card_action', 'auth_required');
      console.info(`[feishu] card_action denied (source=${source}, reason=unauthorized_operator)`);
      return {
        toast: { type: 'error', content: '无审批权限：当前飞书账号未在授权所有者名单中' },
      };
    }

    const actionName = String(value.action ?? '');
    if (actionName === 'decide_approval') {
      const approvalId = String(value.approvalId ?? '');
      const digest = String(value.digest ?? '');
      const decision = value.decision === 'approve' ? 'approve' : value.decision === 'reject' ? 'reject' : null;
      if (!approvalId || !digest || !decision) {
        console.info(`[feishu] card_action invalid_params (action=decide_approval, approval=${approvalId.slice(0, 8) || 'missing'})`);
        return { toast: { type: 'error', content: '无效的审批回调参数' } };
      }

      const approvalRow = this.core.storage.db
        .prepare('SELECT a.*, t.title AS task_title FROM approvals a JOIN task_runs r ON r.id = a.run_id JOIN tasks t ON t.id = r.task_id WHERE a.id = ?')
        .get(approvalId) as (ApprovalRow & { task_title: string }) | undefined;

      try {
        const decided = this.core.decideApproval(approvalId, digest, decision, `feishu:${openId}`);
        console.info(`[feishu] card_action ok (action=decide_approval, approval=${approvalId.slice(0, 8)}, decision=${decision}, state=${decided.state})`);
        return {
          toast: {
            type: 'success',
            content: decision === 'approve' ? '已批准该操作并继续执行' : '已拒绝该操作',
          },
          card: {
            type: 'raw',
            data: buildApprovalDecidedCard({
              approvalId: decided.id,
              taskTitle: approvalRow?.task_title ?? '任务',
              kind: decided.kind,
              decision,
              decidedBy: `feishu:${openId}`,
            }),
          },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : '审批处理失败';
        const outcome = approvalRow && approvalRow.state !== 'pending' ? `skipped_already_${approvalRow.state}` : 'error';
        console.info(`[feishu] card_action ${outcome} (action=decide_approval, approval=${approvalId.slice(0, 8)}, detail=${msg.slice(0, 120)})`);
        return {
          toast: { type: 'warning', content: msg.slice(0, 120) },
          ...(approvalRow && approvalRow.state !== 'pending'
            ? {
                card: {
                  type: 'raw',
                  data: buildApprovalDecidedCard({
                    approvalId: approvalRow.id,
                    taskTitle: approvalRow.task_title,
                    kind: approvalRow.kind,
                    decision: approvalRow.state === 'rejected' ? 'reject' : 'approve',
                    decidedBy: approvalRow.decided_by ?? 'system',
                    note: `当前状态已为 ${approvalRow.state}`,
                  }),
                },
              }
            : {}),
        };
      }
    }

    if (actionName === 'accept_delivery') {
      const taskId = String(value.taskId ?? '');
      const runId = String(value.runId ?? '');
      if (!taskId || !runId) {
        return { toast: { type: 'error', content: '无效的验收参数' } };
      }
      try {
        this.core.acceptDelivery(taskId, runId, `feishu:${openId}`);
        const task = this.core.getTask(taskId);
        console.info(`[feishu] card_action ok (action=accept_delivery, task=${taskId.slice(0, 8)}, run=${runId.slice(0, 8)})`);
        return {
          toast: { type: 'success', content: '已验收该交付快照' },
          card: {
            type: 'raw',
            data: buildNotificationCard({
              template: 'green',
              title: '✅ 已通过飞书验收交付',
              lines: [
                `**任务**：${task.title}`,
                `**Run**：\`${runId.slice(0, 8)}\``,
                `**验收人**：\`feishu:${openId}\``,
              ],
            }),
          },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : '验收失败';
        console.info(`[feishu] card_action error (action=accept_delivery, task=${taskId.slice(0, 8)}, run=${runId.slice(0, 8)}, detail=${msg.slice(0, 120)})`);
        return { toast: { type: 'warning', content: msg.slice(0, 120) } };
      }
    }

    if (actionName === 'approve_goal') {
      const goalId = String(value.goalId ?? '');
      const version = Number(value.version ?? 0);
      if (!goalId || !Number.isInteger(version) || version < 1) {
        return { toast: { type: 'error', content: '无效的目标蓝图回调参数' } };
      }
      try {
        const detail = await this.core.goals.approveAndStart(goalId, version, { asyncDispatch: true });
        console.info(`[feishu] card_action ok (action=approve_goal, goal=${goalId.slice(0, 8)}, v=${version})`);
        return {
          toast: { type: 'success', content: '已批准蓝图并启动目标团队' },
          card: {
            type: 'raw',
            data: buildNotificationCard({
              template: 'green',
              title: '🚀 目标团队已通过飞书启动',
              lines: [
                `**目标**：${detail.goal.title}（\`${goalId.slice(0, 8)}\`）`,
                `**子目标数**：\`${detail.nodes.length}\``,
                `**批准人**：\`feishu:${openId}\``,
              ],
            }),
          },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : '启动失败';
        const cur = this.core.storage.db.prepare('SELECT title, state, version FROM goals WHERE id = ?').get(goalId) as
          | { title: string; state: string; version: number }
          | undefined;
        console.info(`[feishu] card_action error (action=approve_goal, goal=${goalId.slice(0, 8)}, detail=${msg.slice(0, 120)})`);
        return {
          toast: { type: 'warning', content: msg.slice(0, 120) },
          ...(cur && (cur.state !== 'awaiting_approval' || cur.version !== version)
            ? {
                card: {
                  type: 'raw',
                  data: buildNotificationCard({
                    template: 'grey',
                    title: 'ℹ️ 目标蓝图状态已变更',
                    lines: [
                      `**目标**：${cur.title}（\`${goalId.slice(0, 8)}\`）`,
                      `**当前状态**：\`${cur.state}\` · 最新版本 \`v${cur.version}\`（卡片为 \`v${version}\`）`,
                      '请以最新卡片或 Web 治理台为准。',
                    ],
                  }),
                },
              }
            : {}),
        };
      }
    }

    if (actionName === 'accept_goal') {
      const goalId = String(value.goalId ?? '');
      if (!goalId) {
        return { toast: { type: 'error', content: '无效的目标验收参数' } };
      }
      try {
        const cur = this.core.goals.getGoal(goalId);
        if (cur.state !== 'review_required') {
          return { toast: { type: 'warning', content: `目标当前状态为 ${cur.state}，无法一键验收` } };
        }
        if (cur.verdict !== 'green') {
          return { toast: { type: 'warning', content: `非绿灯目标 (${cur.verdict ?? 'unknown'}) 禁用手机一键验收，请前往 Web 审阅` } };
        }
        const detail = this.core.goals.acceptGoal(goalId, `feishu:${openId}`);
        console.info(`[feishu] card_action ok (action=accept_goal, goal=${goalId.slice(0, 8)})`);
        return {
          toast: { type: 'success', content: '目标已验收并级联收口子任务' },
          card: {
            type: 'raw',
            data: buildNotificationCard({
              template: 'green',
              title: '✅ 目标团队已通过飞书验收',
              lines: [
                `**目标**：${detail.goal.title}（\`${goalId.slice(0, 8)}\`）`,
                `**验收人**：\`feishu:${openId}\``,
              ],
            }),
          },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : '验收失败';
        console.info(`[feishu] card_action error (action=accept_goal, goal=${goalId.slice(0, 8)}, detail=${msg.slice(0, 120)})`);
        return { toast: { type: 'warning', content: msg.slice(0, 120) } };
      }
    }

    return { toast: { type: 'info', content: '未识别的卡片操作' } };
  }

  private async handleChatMessage(source: 'http' | 'websocket', event: Record<string, unknown>): Promise<void> {
    const sender = (event.sender ?? {}) as { sender_id?: { open_id?: string }; sender_type?: string };
    const message = (event.message ?? {}) as {
      message_id?: string;
      chat_id?: string;
      chat_type?: string;
      message_type?: string;
      content?: string;
    };
    if (sender.sender_type === 'app') return;
    if (message.message_type !== 'text' || !message.message_id) return;

    const openId = sender.sender_id?.open_id;
    let text = '';
    try {
      const parsed = JSON.parse(message.content ?? '{}') as { text?: string };
      text = (parsed.text ?? '').replace(/@_user_\d+/g, '').trim();
    } catch {
      return;
    }
    if (!text) return;

    const lower = text.toLowerCase();
    if (lower === '/bind' || text === '绑定') {
      if (!this.isOperatorAuthorized(openId, true)) {
        this.core.audit.denied(source, 'feishu:bind', 'auth_required');
        await this.client.replyText(message.message_id, '拒绝绑定：当前飞书账号不在授权所有者名单中。').catch(() => {});
        return;
      }
      const isP2p = message.chat_type === 'p2p';
      const receiveId = isP2p && openId ? openId : (message.chat_id ?? openId ?? '');
      const receiveIdType: FeishuReceiveIdType = isP2p && openId ? 'open_id' : 'chat_id';
      const binding = this.setTarget({ receiveId, receiveIdType, ownerOpenId: openId });
      await this.client.replyText(
        message.message_id,
        `✅ 已绑定 AgentOS Core 通知与审批通道！\n接收目标：${binding.receiveIdType}:${binding.receiveId}\n授权审批人：${binding.ownerOpenId}\n可用命令：/status、/todos、/goals、/digest、/approve <ID前缀>、/reject <ID前缀>`,
      ).catch(() => {});
      await this.flushOutbox();
      return;
    }

    if (!this.isOperatorAuthorized(openId, false)) {
      if (
        lower.startsWith('/approve')
        || lower.startsWith('/reject')
        || lower === '/todos'
        || lower === '/goals'
        || text === '目标'
        || lower === '/status'
        || lower === '/digest'
        || text === '简报'
      ) {
        this.core.audit.denied(source, 'feishu:command', 'auth_required');
        await this.client.replyText(message.message_id, '无权限执行此控制面指令（请先由所有者发送 /bind）。').catch(() => {});
      }
      return;
    }

    if (lower === '/digest' || text === '简报') {
      const d = this.core.buildAttentionDigest();
      const lines: string[] = [
        '📋 AgentOS Core 注意力简报',
        `- 待审批：${d.counts.pendingApprovals}`,
        `- 🔴 红灯异常待处理：${d.counts.redReview}`,
        `- 🟡 黄灯待复核：${d.counts.amberReview}`,
        `- 🟢 绿灯静默池（可批量验收）：${d.counts.greenPool}`,
        `- ❌ 失败 / ⏸️ 中断：${d.counts.failedTasks} / ${d.counts.interruptedTasks}`,
        `- ❓ 缺失用量 (unknown)：${d.counts.unknownUsageCount}`,
        `- 🔇 累计静默拦截绿灯推送：${d.counts.suppressedNotifications}`,
      ];
      if (d.redItems.length > 0) {
        lines.push('', '🔴 红灯异常：');
        for (const item of d.redItems.slice(0, 5)) {
          const score = item.totalChecks ? ` (${item.passedChecks ?? 0}/${item.totalChecks})` : '';
          lines.push(`  • [${item.projectName}] ${item.title}${score}${item.reasons.length ? ` · ${item.reasons.slice(0, 2).join(', ')}` : ''}`);
        }
      }
      if (d.amberItems.length > 0) {
        lines.push('', '🟡 待复核：');
        for (const item of d.amberItems.slice(0, 5)) {
          lines.push(`  • [${item.projectName}] ${item.title}${item.reasons.length ? ` · ${item.reasons.slice(0, 2).join(', ')}` : ''}`);
        }
      }
      if (d.greenItems.length > 0) {
        lines.push('', `🟢 绿灯池共 ${d.counts.greenPool} 项，可在 Web 工作台点击「批量验收」或运行 agentos task accept-green。`);
      }
      if (d.goals) {
        const g = d.goals;
        const activeTotal = g.awaitingApproval + g.running + g.conflictEscalated + g.partialFailed + g.reviewRedAmber + g.greenPool;
        lines.push(
          '',
          `🗺️ 目标团队（活跃/待处理：${activeTotal}）：待批 ${g.awaitingApproval} ｜ 运行 ${g.running} ｜ 冲突 ${g.conflictEscalated} ｜ 异常 ${g.partialFailed} ｜ 黄红待审 ${g.reviewRedAmber} ｜ 绿灯待收 ${g.greenPool}`,
        );
        for (const gi of g.items.slice(0, 5)) {
          const cf = gi.conflictCount > 0 ? ` · ${gi.conflictCount}冲突` : '';
          lines.push(`  • [${gi.goalId.slice(0, 8)}] ${gi.title} (${gi.state}${gi.verdict ? '/' + gi.verdict : ''} · ${gi.succeededNodes}/${gi.totalNodes}${cf})`);
        }
      }
      if (d.counts.stalePolicyRules > 0 || d.counts.draftPolicyRules > 0) {
        lines.push(
          '',
          `🛡️ 制度编译器提醒：待审草稿 ${d.counts.draftPolicyRules} ｜ 误报/陈旧待退役 ${d.counts.stalePolicyRules}`,
        );
        for (const sr of (d.stalePolicyRules ?? []).slice(0, 5)) {
          lines.push(`  • [${sr.projectName}] ${sr.priority} ${sr.ruleKey} v${sr.version} (${sr.staleReason}) — 请在 Web「制度编译器」评估退役或回滚`);
        }
      }
      await this.client.replyText(message.message_id, lines.join('\n')).catch(() => {});
      return;
    }

    if (lower === '/goals' || text === '目标') {
      const goals = this.core.goals.listGoals().filter((g) => g.state !== 'completed' && g.state !== 'cancelled');
      if (goals.length === 0) {
        await this.client.replyText(message.message_id, '当前无活跃或待处理的目标团队。').catch(() => {});
        return;
      }
      const lines = ['🗺️ 活跃 / 待处理目标团队：'];
      for (const g of goals.slice(0, 10)) {
        lines.push(
          `- [${g.id.slice(0, 8)}] ${g.title}｜${g.project_name}｜状态：${g.state}${g.verdict ? ` (${g.verdict})` : ''}｜节点：${g.node_counts.succeeded}/${g.node_counts.total}`,
        );
      }
      await this.client.replyText(message.message_id, lines.join('\n')).catch(() => {});
      return;
    }

    if (lower === '/status' || text === '状态') {
      const info = this.core.runtimeInfo();
      const todos = this.core.listPendingTodos();
      const tasks = this.core.listTasks();
      await this.client.replyText(
        message.message_id,
        `AgentOS Core 运行状态 (${info.env})\n并发槽：${info.activeGlobalSlots}/${info.maxConcurrentRuns}\n任务总数：${tasks.length}\n待审批：${todos.length}`,
      ).catch(() => {});
      return;
    }

    if (lower === '/todos' || text === '待办') {
      const todos = this.core.listPendingTodos() as Array<{
        id: string;
        kind: string;
        acceptance_kind: string;
        effect_class: string;
        title: string;
      }>;
      if (todos.length === 0) {
        await this.client.replyText(message.message_id, '当前无待审批决策。').catch(() => {});
        return;
      }
      const lines = todos.slice(0, 10).map(
        (t) => `- [${t.id.slice(0, 8)}] ${t.title} (${t.kind} / ${t.acceptance_kind} / ${t.effect_class})`,
      );
      await this.client.replyText(
        message.message_id,
        `当前待审批 (${todos.length})：\n${lines.join('\n')}\n回复 /approve <前8位ID> 或 /reject <前8位ID>`,
      ).catch(() => {});
      return;
    }

    const decideMatch = /^\/(approve|reject)\s+([a-f0-9-]{4,36})(?:\s+([\w-]{1,40}))?$/i.exec(text);
    if (decideMatch) {
      const decision = decideMatch[1]!.toLowerCase() as 'approve' | 'reject';
      const prefix = decideMatch[2]!.toLowerCase();
      const feedbackTag = decideMatch[3];
      const todos = this.core.listPendingTodos() as Array<{ id: string; subject_digest: string; title: string }>;
      const matches = todos.filter((t) => t.id.toLowerCase().startsWith(prefix));
      if (matches.length !== 1) {
        await this.client.replyText(
          message.message_id,
          matches.length === 0 ? `未找到匹配前缀 ${prefix} 的待审批记录。` : `前缀 ${prefix} 匹配到多条待审批记录，请提供更多字符。`,
        ).catch(() => {});
        return;
      }
      const target = matches[0]!;
      try {
        this.core.decideApproval(target.id, target.subject_digest, decision, `feishu:${openId}`, feedbackTag);
        await this.client.replyText(
          message.message_id,
          `${decision === 'approve' ? '✅ 已批准' : '❌ 已拒绝'} [${target.id.slice(0, 8)}] ${target.title}`,
        ).catch(() => {});
      } catch (err) {
        await this.client.replyText(
          message.message_id,
          `审批失败：${err instanceof Error ? err.message : String(err)}`,
        ).catch(() => {});
      }
    }
  }
}
