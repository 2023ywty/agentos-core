// Runtime sub-goal execution cards & 6-in-1 recovery toolbox extracted from `goals.js` (v2.0-b).
// Strict CSP compliant: zero inline style="...", zero innerHTML.

import { api } from '../api.js';
import {
  el,
  formatCostUsd,
  formatDuration,
  pricingTierBadge,
  shortSha,
  stateBadge,
  toast,
  truthVerdictBadge,
} from '../dom.js';
import { hooks, state } from '../state.js';
import { loadGoalDetail, loadOverview, loadTaskDetail } from '../store.js';
import { FAILURE_CATEGORY_LABELS } from './goals-dag.js';
import {
  getSortedHarnesses,
  openConfirmArtifactModal,
  openForkNodeModal,
  openNodeExperimentModal,
  openResumeNodeModal,
  openRetryNodeModal,
} from './goals-modals.js';

function isRetryableGoalState(goalState) {
  return ['running', 'partial_failed', 'conflict_escalated', 'review_required', 'halted_budget'].includes(goalState);
}

function findHarnessObj(harnessId) {
  return (state.overview?.harnesses ?? []).find((h) => h.harnessId === harnessId) ?? null;
}

function formatCountShort(n) {
  const num = Number(n ?? 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

export function renderRuntimeNodes(detail) {
  const goal = detail.goal;
  const canRecover = isRetryableGoalState(goal.state);
  const allowDirectResume = detail.stopHandoff
    ? detail.stopHandoff.allowDirectResume
    : !(goal.state === 'halted_budget' || detail.budgetUsage?.budgetExhausted);
  const enabledHarnessCount = getSortedHarnesses().filter((h) => h.enabled).length;
  const section = el('div', { class: 'stack-sm' }, [
    el('div', { class: 'goal-section-head' }, [
      el('h4', { text: `子目标执行明细与 6 合 1 恢复动作箱（${detail.nodes.length}）` }),
      el('span', { class: 'muted text-sm', text: '1 节点 = 1 持久化任务；workspace 节点仅做轻量路径核查（完整 build/verify 代码检查延后至 Reduce 合并后），artifact 默认启用路径/结构核查' }),
    ]),
  ]);

  for (const node of detail.nodes) {
    const active = node.state === 'running' || node.state === 'retrying';
    const runs = node.runs ?? [];
    const ckpts = node.checkpoints ?? [];
    const hasResumable = runs.some((r) => r.canResumeL1 || r.canResumeL2);
    const hasConfirmableArtifact = Boolean(
      (node.artifact_text && node.artifact_text.trim())
      || node.result_tree_sha
      || runs.some((r) => r.hasSummary || r.resultTreeSha)
      || ckpts.length > 0,
    );
    const verifiableRunId = node.latest_run_id && (
      node.result_tree_sha
      || node.output_mode === 'artifact'
      || runs.some((r) => r.id === node.latest_run_id && (r.resultTreeSha || r.hasSummary))
      || ckpts.some((c) => c.runId === node.latest_run_id)
    )
      ? node.latest_run_id
      : (runs.find((r) => r.resultTreeSha)?.id ?? ckpts[0]?.runId ?? null);
    const harnessObj = findHarnessObj(node.harness_id);

    const actions = el('div', { class: 'goal-actions-bar' });
    if (canRecover && !active && node.state !== 'succeeded' && verifiableRunId) {
      actions.appendChild(
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          dataset: { action: 'node-verify', nodeKey: node.node_key },
          text: '独立验真',
          onClick: async () => {
            try {
              const res = await api(`/api/v1/runs/${encodeURIComponent(verifiableRunId)}/verify`, { method: 'POST', body: {} });
              const v = res.verdict;
              toast(`[${node.node_key}] 验真完成：${v.verdict.toUpperCase()} (${v.passedChecks}/${v.totalChecks})`, v.verdict === 'red' ? 'danger' : 'ok');
              await Promise.all([loadGoalDetail(goal.id), loadOverview({ quiet: true })]);
            } catch (err) {
              toast(err.message || '独立验真失败', 'danger');
            }
          },
        }),
      );
    }
    if (canRecover && !active && node.state !== 'succeeded' && hasConfirmableArtifact) {
      actions.appendChild(
        el('button', {
          type: 'button',
          class: node.advisoryAuditOnly ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm',
          dataset: { action: 'node-confirm', nodeKey: node.node_key },
          text: '确认产物继续',
          onClick: () => openConfirmArtifactModal(goal.id, node),
        }),
      );
    }
    if (canRecover && allowDirectResume && !active && hasResumable) {
      actions.appendChild(
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          dataset: { action: 'node-resume', nodeKey: node.node_key },
          text: 'L1/L2 续跑',
          onClick: () => openResumeNodeModal(goal.id, node),
        }),
      );
    }
    if (canRecover && allowDirectResume && !active && ckpts.length > 0) {
      actions.appendChild(
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          dataset: { action: 'node-fork', nodeKey: node.node_key },
          text: `检查点分叉 (${ckpts.length})`,
          onClick: () => openForkNodeModal(goal.id, node),
        }),
      );
    }
    if (canRecover && allowDirectResume && !active && enabledHarnessCount >= 2) {
      actions.appendChild(
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          dataset: { action: 'node-experiment', nodeKey: node.node_key },
          text: '对比实验',
          onClick: () => openNodeExperimentModal(goal.id, node),
        }),
      );
    }
    if (canRecover && allowDirectResume && !active) {
      actions.appendChild(
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          dataset: { action: 'node-retry', nodeKey: node.node_key },
          text: '干净重跑',
          onClick: () => openRetryNodeModal(goal.id, node),
        }),
      );
    }
    if (canRecover && ['failed', 'blocked', 'blocked_safety', 'pending', 'ready', 'degraded'].includes(node.state)) {
      actions.appendChild(
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-sm',
          dataset: { action: 'node-skip', nodeKey: node.node_key },
          text: '跳过',
          onClick: async () => {
            try {
              const updated = await api(
                `/api/v1/goals/${encodeURIComponent(goal.id)}/nodes/${encodeURIComponent(node.id)}/skip`,
                { method: 'POST', body: {} },
              );
              state.goalDetail = updated;
              toast(
                node.criticality === 'critical'
                  ? `已跳过主线节点 ${node.node_key}（最终结论将降为 amber）`
                  : `已跳过节点 ${node.node_key}`,
                'ok',
              );
              await loadOverview({ quiet: true });
              hooks.renderGoalDetail();
            } catch (err) {
              toast(err.message || '跳过节点失败', 'danger');
            }
          },
        }),
      );
    }
    if (['failed', 'blocked', 'blocked_safety', 'degraded'].includes(node.state)) {
      actions.appendChild(
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          dataset: { action: 'node-compile-policy', nodeKey: node.node_key },
          text: '编译为制度草稿',
          onClick: () => hooks.openDraftPolicyModal({
            projectId: goal.project_id,
            mode: 'ai',
            originKind: 'goal_node_failure',
            originGoalId: goal.id,
            originNodeId: node.id,
            originTaskId: node.task_id || undefined,
            originRunId: node.latest_run_id || undefined,
            titleHint: `${goal.title} · ${node.node_key}`,
          }),
        }),
      );
    }
    if (node.task_id) {
      actions.appendChild(
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-sm',
          dataset: { action: 'node-open-task', nodeKey: node.node_key },
          text: '工作台详情 →',
          onClick: () => {
            hooks.switchView('workbench');
            void loadTaskDetail(node.task_id);
          },
        }),
      );
    }

    const totalTcs = Number(node.totalToolCalls ?? 0);
    const totalIn = Number(node.totalTokenIn ?? 0);
    const totalOut = Number(node.totalTokenOut ?? 0);
    const tcBadge = totalTcs >= 80
      ? el('span', { class: 'badge badge-usage-danger mono', text: `⚠ ${totalTcs} calls` })
      : totalTcs >= 40
        ? el('span', { class: 'badge badge-usage-warn mono', text: `${totalTcs} calls` })
        : totalTcs > 0
          ? el('span', { class: 'badge badge-neutral mono', text: `${totalTcs} calls` })
          : null;
    const tokBadge = totalIn >= 400_000
      ? el('span', { class: 'badge badge-usage-danger mono', text: `⚠ ${formatCountShort(totalIn)} tok` })
      : totalIn >= 200_000
        ? el('span', { class: 'badge badge-usage-warn mono', text: `${formatCountShort(totalIn)} tok` })
        : totalIn > 0
          ? el('span', { class: 'badge badge-neutral mono', text: `${formatCountShort(totalIn)}/${formatCountShort(totalOut)} tok` })
          : null;

    const brStatus = node.truthBlindReviewStatus ?? null;
    const brBadge = brStatus
      ? el('span', {
          class: `badge mono ${brStatus === 'passed' ? 'badge-ok' : brStatus === 'failed_p0' ? 'badge-danger' : 'badge-warn'}`,
          text: `盲审:${brStatus}`,
        })
      : null;

    const badges = el('div', { class: 'row-inline' }, [
      stateBadge(node.state),
      el('span', {
        class: `badge ${node.criticality === 'optional' ? 'badge-neutral' : 'badge-info'}`,
        text: node.criticality === 'optional' ? '支线 optional' : '主线 critical',
      }),
      el('span', { class: 'badge badge-neutral mono', text: node.output_mode }),
      el('span', { class: 'badge badge-neutral mono', text: node.context_mode }),
      el('span', { class: 'badge badge-neutral mono', text: node.harness_id }),
      (runs.some((r) => r.sandbox_tier === 'T1-container') || harnessObj?.policy?.sandboxMode === 'container')
        ? el('span', { class: 'badge badge-info mono', text: 'T1' })
        : null,
      harnessObj?.policy?.modelFamily
        ? el('span', { class: 'badge badge-neutral mono', text: `family:${harnessObj.policy.modelFamily}` })
        : null,
      harnessObj ? pricingTierBadge(harnessObj) : null,
      tcBadge,
      tokBadge,
      truthVerdictBadge(node.truthVerdict, node.truthPassed, node.truthTotal),
      brBadge,
      node.unknownUsageCount > 0
        ? el('span', { class: 'badge badge-warn mono', text: `usage unknown ×${node.unknownUsageCount}` })
        : null,
      node.interruptedRunCount > 0
        ? el('span', { class: 'badge badge-neutral mono', text: `中断 ×${node.interruptedRunCount}` })
        : null,
    ]);

    const metaParts = [
      `尝试 ${node.attempt_count} 次${runs.length > 0 ? `（同一 Task 下 ${runs.length} Run）` : ''}`,
      node.rework_count > 0 ? ` · 返工 ${node.rework_count} 次` : '',
      node.durationMs !== null ? ` · 耗时 ${formatDuration(node.durationMs)}` : '',
      node.totalCostMicroUsd > 0 ? ` · 费用 ${formatCostUsd(node.totalCostMicroUsd, node.hasContextDeltaEstimate)}` : '',
      node.dependsOnKeys.length > 0 ? ` · 依赖: ${node.dependsOnKeys.join(', ')}` : ' · 根层节点',
      node.result_tree_sha ? ` · tree ${shortSha(node.result_tree_sha)}` : '',
    ];

    const auditDetails = node.auditDetails ?? [];
    const issuePanel = node.pendingExperimentGroupId
      ? el('div', { class: 'goal-exp-box' }, [
          el('strong', { text: '🧪 Fork-Run 对比实验待决出胜出者' }),
          el('div', { class: 'text-sm', text: '请点「工作台详情 →」对比各变体并验收胜出 Run，目标团队将自动推进下游；或直接点「确认产物继续」。' }),
        ])
      : node.advisoryAuditOnly
        ? el('div', { class: 'goal-advisory-box stack-xs' }, [
            el('strong', { text: `⚠ 产物已完整生成（${(node.artifact_text ?? '').length} 字），检测到 ${auditDetails.length} 条 ask 旁路审计告警，确认无风险可一键「确认产物继续」：` }),
            ...auditDetails.slice(0, 5).map((a) =>
              el('div', {
                class: 'mono text-sm',
                text: `• ${a.toolName ?? a.operation} (${a.reason})${a.message ? `: ${a.message.slice(0, 140)}` : ''}`,
              }),
            ),
          ])
        : (node.failure_category || node.failure_detail)
          ? el('div', { class: 'goal-failure-box' }, [
              node.failure_category
                ? el('div', {
                    class: 'goal-failure-cat',
                    text: FAILURE_CATEGORY_LABELS[node.failure_category] ?? node.failure_category,
                  })
                : null,
              node.failure_detail ? el('div', { class: 'mono', text: node.failure_detail }) : null,
              ...auditDetails.slice(0, 4).map((a) =>
                el('div', {
                  class: 'mono text-sm',
                  text: `• [${a.severity}] ${a.toolName ?? a.operation}: ${a.reason}`,
                }),
              ),
            ])
          : null;

    const card = el('div', { class: `goal-runtime-card state-${node.state}` }, [
      el('div', { class: 'goal-runtime-head' }, [
        el('div', { class: 'stack-xs' }, [
          el('div', { class: 'row-inline' }, [
            el('span', { class: 'mono muted', text: `#${node.ordinal + 1} · L${node.layer}` }),
            el('strong', { text: `${node.node_key} — ${node.title}` }),
          ]),
          badges,
        ]),
      ]),
      el('div', { class: 'goal-runtime-meta muted mono' }, metaParts),
      actions,
      issuePanel,
      node.artifact_text
        ? el('details', { class: 'goal-artifact-details' }, [
            el('summary', { text: `查看节点产出全文（${node.artifact_text.length.toLocaleString()} 字）` }),
            el('pre', { class: 'goal-artifact-pre', text: node.artifact_text }),
          ])
        : null,
    ]);

    section.appendChild(card);
  }
  return section;
}
