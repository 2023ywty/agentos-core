// Reduce Merge, Conflict Resolution, Total Truth & Delivery UI for Goal Team view (v1.2-a):
// - Strict CSP compliant (zero inline style attributes, zero unsafe HTML assignment)
// - Keeps `goals.js` modular while exposing deterministic merge rounds, ours/theirs non-text choices,
//   optional/critical node exclude/re-include, manual AI resolver/truth-fix modals, diff preview,
//   `.patch` download, atomic `apply-branch`, and cascade `acceptGoal`.

import { api } from '../api.js';
import {
  closeModal,
  el,
  formatDuration,
  formatTime,
  openModal,
  shortSha,
  stateBadge,
  toast,
  truthVerdictBadge,
} from '../dom.js';
import { loadGoalDetail, loadOverview } from '../store.js';
import { buildSortedHarnessOptions } from './goals-modals.js';

const CONFLICT_KIND_LABEL = {
  text: '文本冲突',
  binary: '二进制',
  modify_delete: '删改冲突',
  file_directory: '文件/目录',
  mode_or_symlink: '权限/软链',
  other: '其他冲突',
};

function renderColoredDiffPre(diffText) {
  const pre = el('pre', { class: 'goal-diff-pre mono' });
  const lines = (diffText || '').split('\n');
  const capped = lines.length > 2500 ? lines.slice(0, 2500) : lines;
  for (const line of capped) {
    let cls = 'goal-diff-line-ctx';
    if (line.startsWith('+') && !line.startsWith('+++')) cls = 'goal-diff-line-add';
    else if (line.startsWith('-') && !line.startsWith('---')) cls = 'goal-diff-line-del';
    else if (line.startsWith('@@') || line.startsWith('diff --git ')) cls = 'goal-diff-line-hunk';
    pre.appendChild(el('span', { class: cls, text: line }));
  }
  if (lines.length > capped.length) {
    pre.appendChild(
      el('span', {
        class: 'goal-diff-line-hunk',
        text: `… 已截断显示前 ${capped.length} 行（共 ${lines.length} 行），请下载完整 .patch 查看`,
      }),
    );
  }
  return pre;
}

async function downloadGoalPatch(goalId) {
  try {
    const res = await fetch(`/api/v1/goals/${encodeURIComponent(goalId)}/patch`, {
      credentials: 'same-origin',
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      toast(`下载 .patch 失败 (${res.status}): ${body.slice(0, 120)}`, 'danger');
      return;
    }
    const text = await res.text();
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `agentos-goal-${goalId.slice(0, 8)}.patch`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('已下载目标整合 .patch', 'ok');
  } catch (err) {
    toast(`下载 .patch 失败: ${err.message}`, 'danger');
  }
}

async function openGoalDiffModal(goal) {
  try {
    const data = await api(`/api/v1/goals/${encodeURIComponent(goal.id)}/diff`);
    const body = el('div', { class: 'stack-sm' }, [
      el('div', { class: 'row-inline' }, [
        el('span', { class: 'badge badge-neutral mono', text: `base ${shortSha(data.baseSha)}` }),
        data.mergedTreeSha
          ? el('span', { class: 'badge badge-ok mono', text: `merged ${shortSha(data.mergedTreeSha)}` })
          : null,
        el('span', { class: 'badge badge-neutral mono', text: `${data.changedFiles.length} 个改动文件` }),
      ]),
      data.changedFiles.length > 0
        ? el('div', { class: 'text-sm muted mono harness-policy-line', text: data.changedFiles.join(', ') })
        : null,
      data.diff
        ? renderColoredDiffPre(data.diff)
        : el('p', { class: 'muted', text: '当前整合快照没有文件 Diff。' }),
      el('div', { class: 'modal-footer' }, [
        data.diff
          ? el('button', {
              type: 'button',
              class: 'btn btn-secondary',
              text: '下载 .patch',
              onClick: () => void downloadGoalPatch(goal.id),
            })
          : null,
        el('button', { type: 'button', class: 'btn btn-primary', text: '关闭', onClick: closeModal }),
      ]),
    ]);
    openModal(`总整合 Diff · ${goal.title}`, body, { readOnly: true });
  } catch (err) {
    toast(`获取总 Diff 失败: ${err.message}`, 'danger');
  }
}

function openGoalApplyBranchModal(goal, changedFilesCount) {
  const defaultBranch = `agentos/goal-${goal.id.slice(0, 8)}`;
  const input = el('input', { type: 'text', value: defaultBranch, placeholder: defaultBranch });
  const body = el('div', { class: 'stack-sm' }, [
    el('p', {
      class: 'text-sm muted',
      text: `将整合快照 ${shortSha(goal.merged_tree_sha)}（${changedFilesCount} 个改动文件）原子提交为源仓新分支，绝不触碰 main 或当前工作区。推分支不会自动改变 Goal 状态（验收需单独点击）。`,
    }),
    el('label', { class: 'field' }, [
      el('span', { class: 'field-label', text: '目标隔离分支名' }),
      input,
    ]),
  ]);
  const submitBtn = el('button', {
    type: 'button',
    class: 'btn btn-primary',
    text: '推送隔离分支',
    onClick: async () => {
      const branchName = input.value.trim() || defaultBranch;
      submitBtn.disabled = true;
      try {
        const res = await api(`/api/v1/goals/${encodeURIComponent(goal.id)}/apply-branch`, { method: 'POST', body: { branchName } });
        closeModal();
        toast(`已创建隔离分支 ${res.branchName} (${shortSha(res.commitSha)})`, 'ok');
        await loadGoalDetail(goal.id);
      } catch (err) {
        toast(`推送分支失败: ${err.message}`, 'danger');
      } finally {
        submitBtn.disabled = false;
      }
    },
  });
  body.appendChild(el('div', { class: 'modal-footer' }, [
    el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
    submitBtn,
  ]));
  openModal('推送整合分支（apply-branch）', body);
}

function openGoalRetryReduceModal(goal) {
  const harnessSel = el('select', {}, buildSortedHarnessOptions('自动优选（free + 有围栏 ACP 优先）'));
  harnessSel.value = goal.resolver_harness_id || '';
  const noteInput = el('textarea', {
    rows: '4',
    placeholder: '可选：告诉解冲突 Agent 应优先保留哪侧逻辑或接口约定…',
  });
  const body = el('div', { class: 'stack-sm' }, [
    el('p', {
      class: 'text-sm muted',
      text: '确定性三方合并后，若仍存在纯文本冲突，将派发所选执行器在隔离 worktree 内仅修改冲突文件清单（越界改其他文件会被确定性拦截）。',
    }),
    el('label', { class: 'field' }, [
      el('span', { class: 'field-label', text: '解冲突执行器（resolverHarnessId）' }),
      harnessSel,
    ]),
    el('label', { class: 'field' }, [
      el('span', { class: 'field-label', text: '补充指引（可选）' }),
      noteInput,
    ]),
  ]);
  const goBtn = el('button', {
    type: 'button',
    class: 'btn btn-primary',
    text: '开始重新合并 / 解冲突',
    onClick: async () => {
      goBtn.disabled = true;
      try {
        await api(`/api/v1/goals/${encodeURIComponent(goal.id)}/reduce`, {
          method: 'POST',
          body: {
            ...(harnessSel.value ? { resolverHarnessId: harnessSel.value } : {}),
            ...(noteInput.value.trim() ? { instruction: noteInput.value.trim() } : {}),
          },
        });
        closeModal();
        toast('合并/解冲突执行完成', 'ok');
        await Promise.all([loadGoalDetail(goal.id), loadOverview()]);
      } catch (err) {
        toast(`重新合并失败: ${err.message}`, 'danger');
      } finally {
        goBtn.disabled = false;
      }
    },
  });
  body.appendChild(el('div', { class: 'modal-footer' }, [
    el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
    goBtn,
  ]));
  openModal('重试 Reduce 合并与 AI 解冲突', body);
}

function openGoalFixTruthModal(goal, totalTruth) {
  const harnessSel = el('select', {}, buildSortedHarnessOptions('自动优选（free + 有围栏 ACP 优先）'));
  harnessSel.value = goal.resolver_harness_id || '';
  const noteInput = el('textarea', {
    rows: '4',
    placeholder: '可选：补充修复要求（例如优先沿用 n1 的函数签名）…',
  });
  const failedCount = totalTruth ? totalTruth.results.filter((r) => !r.passed).length : 0;
  const body = el('div', { class: 'stack-sm' }, [
    el('p', {
      class: 'text-sm muted',
      text: `当前合并快照 ${shortSha(goal.merged_tree_sha)} 有 ${failedCount} 项项目总真值未通过。将拉起独立的追踪 Run 在隔离 worktree 内基于当前报错进行最小改动修复，失败时保留原快照且绝不修改子节点原始 tree_sha。`,
    }),
    el('label', { class: 'field' }, [
      el('span', { class: 'field-label', text: '整合修复执行器（需 ACP）' }),
      harnessSel,
    ]),
    el('label', { class: 'field' }, [
      el('span', { class: 'field-label', text: '补充修复指引（可选）' }),
      noteInput,
    ]),
  ]);
  const goBtn = el('button', {
    type: 'button',
    class: 'btn btn-primary',
    text: '派整合 Agent 修复',
    onClick: async () => {
      goBtn.disabled = true;
      try {
        await api(`/api/v1/goals/${encodeURIComponent(goal.id)}/fix-truth`, {
          method: 'POST',
          body: {
            ...(harnessSel.value ? { harnessId: harnessSel.value } : {}),
            ...(noteInput.value.trim() ? { instruction: noteInput.value.trim() } : {}),
          },
        });
        closeModal();
        toast('整合修复完成并已重跑总真值', 'ok');
        await Promise.all([loadGoalDetail(goal.id), loadOverview()]);
      } catch (err) {
        toast(`整合修复失败: ${err.message}`, 'danger');
      } finally {
        goBtn.disabled = false;
      }
    },
  });
  body.appendChild(el('div', { class: 'modal-footer' }, [
    el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
    goBtn,
  ]));
  openModal('派整合 Agent 修复总真值（语义冲突）', body);
}

function openGoalExcludeNodesModal(detail) {
  const goal = detail.goal;
  const wsNodes = detail.nodes.filter((n) => n.output_mode === 'workspace' && n.result_tree_sha);
  const excludedSet = new Set(detail.excludedNodeIds || []);
  const checks = wsNodes.map((n) => {
    const cb = el('input', { type: 'checkbox', checked: !excludedSet.has(n.id) && n.state === 'succeeded' });
    return { node: n, cb };
  });
  const body = el('div', { class: 'stack-sm' }, [
    el('p', {
      class: 'text-sm muted',
      text: '勾选要纳入合并的 workspace 子节点；取消勾选将把支线标为 degraded、主线标为 skipped，原始 tree_sha 永久保留可随时恢复。',
    }),
    ...checks.map(({ node, cb }) =>
      el('label', { class: 'goal-conflict-row' }, [
        el('span', { class: 'row-inline' }, [
          cb,
          el('span', { class: 'mono', text: `[${node.node_key}] ${node.title}` }),
          el('span', { class: 'badge badge-neutral', text: node.criticality === 'optional' ? '支线' : '主线' }),
        ]),
        el('span', { class: 'badge badge-neutral mono', text: shortSha(node.result_tree_sha) }),
      ]),
    ),
  ]);
  const goBtn = el('button', {
    type: 'button',
    class: 'btn btn-primary',
    text: '应用选择并重新合并',
    onClick: async () => {
      const excludeNodeIds = [];
      const includeNodeIds = [];
      for (const { node, cb } of checks) {
        const wasIncluded = node.state === 'succeeded';
        if (wasIncluded && !cb.checked) excludeNodeIds.push(node.id);
        if (!wasIncluded && cb.checked) includeNodeIds.push(node.id);
      }
      goBtn.disabled = true;
      try {
        await api(`/api/v1/goals/${encodeURIComponent(goal.id)}/reduce`, {
          method: 'POST',
          body: {
            ...(excludeNodeIds.length > 0 ? { excludeNodeIds } : {}),
            ...(includeNodeIds.length > 0 ? { includeNodeIds } : {}),
          },
        });
        closeModal();
        toast('已按节点选择重新合并', 'ok');
        await Promise.all([loadGoalDetail(goal.id), loadOverview()]);
      } catch (err) {
        toast(`重新合并失败: ${err.message}`, 'danger');
      } finally {
        goBtn.disabled = false;
      }
    },
  });
  body.appendChild(el('div', { class: 'modal-footer' }, [
    el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
    goBtn,
  ]));
  openModal('选择纳入合并的节点', body);
}

const STOP_CATEGORY_LABEL = {
  budget_wall: '预算触顶（时长上限）',
  budget_cost: '预算触顶（费用上限）',
  node_failure: '主线节点故障',
  safety_blocked: '安全阻断 / 派发暂停',
  merge_conflict: '合并冲突待审',
  reduce_interrupted: 'Reduce 中断待重试',
};

function handoffTruthBadge(status, verdict, passed, total, currentSha, checkedSha) {
  if (status === 'not_checked') {
    return el('span', { class: 'badge badge-neutral mono', text: '尚未检查' });
  }
  if (status === 'stale_snapshot_changed') {
    return el('span', {
      class: 'badge badge-warn mono',
      text: `快照已变更需重查 (${shortSha(checkedSha)} → ${shortSha(currentSha)})`,
    });
  }
  const score = passed !== null && total !== null ? ` ${passed}/${total}` : '';
  if (status === 'failed') {
    return el('span', { class: 'badge badge-danger mono', text: `检查失败 ${verdict || 'red'}${score}` });
  }
  if (status === 'amber') {
    return el('span', { class: 'badge badge-warn mono', text: `琥珀待审${score}` });
  }
  return el('span', { class: 'badge badge-ok mono', text: `已通过${score}` });
}

function renderStopHandoffCard(handoff) {
  if (!handoff) return null;
  const artifacts = handoff.artifacts || [];
  const actions = handoff.nextActions || [];
  const mt = handoff.mergedTruth;

  const artifactRows = artifacts.length === 0
    ? [el('div', { class: 'text-sm muted', text: '（无保留的节点快照或产物文本；不含本停机交接单自身）' })]
    : artifacts.map((a) =>
        el('div', { class: 'goal-handoff-row' }, [
          el('span', { class: 'row-inline' }, [
            el('strong', { class: 'mono', text: `[${a.nodeKey}]` }),
            el('span', { text: a.title }),
            stateBadge(a.state),
            a.treeSha
              ? el('span', {
                  class: 'badge badge-neutral mono',
                  text: `tree ${shortSha(a.treeSha)}${a.checkpointTrigger ? ` (${a.checkpointTrigger})` : ''}`,
                })
              : el('span', { class: 'badge badge-neutral', text: '无文件快照' }),
            a.hasArtifactText
              ? el('span', { class: 'badge badge-info mono', text: `文本 ${a.artifactChars} 字` })
              : null,
          ]),
          handoffTruthBadge(a.truthStatus, a.truthVerdict, a.truthPassedChecks, a.truthTotalChecks, a.treeSha, a.truthTreeSha),
        ]),
      );

  const actionRows = actions.map((act) =>
    el('div', { class: `goal-handoff-action${act.enabled ? '' : ' is-disabled'}` }, [
      el('span', {
        class: act.enabled ? 'badge badge-ok' : 'badge badge-danger',
        text: act.enabled ? '可用' : '已禁用',
      }),
      el('span', { class: 'text-sm', text: act.label }),
      !act.enabled && act.disabledReason
        ? el('span', { class: 'text-sm muted', text: `— ${act.disabledReason}` })
        : null,
    ]),
  );

  return el('div', { class: 'goal-delivery-panel goal-handoff-card', dataset: { panel: 'goal-stop-handoff' } }, [
    el('div', { class: 'row-between' }, [
      el('div', { class: 'row-inline' }, [
        el('strong', { text: '📋 停机交接单（纯确定性 · 零 LLM 生成）' }),
        el('span', { class: 'badge badge-danger', text: STOP_CATEGORY_LABEL[handoff.stopCategory] || handoff.stopCategory }),
        handoff.budgetExhausted
          ? el('span', { class: 'badge badge-warn', text: '禁止直接续跑' })
          : null,
      ]),
      el('div', { class: 'row-inline' }, [
        handoff.unknownUsageCount > 0
          ? el('span', { class: 'badge badge-warn mono', text: `usage unknown: ${handoff.unknownUsageCount}` })
          : null,
        handoff.interruptedRunCount > 0
          ? el('span', { class: 'badge badge-neutral mono', text: `interrupted: ${handoff.interruptedRunCount}` })
          : null,
      ]),
    ]),
    el('div', { class: 'goal-handoff-section' }, [
      el('div', { class: 'text-sm goal-handoff-title', text: '① 停机原因' }),
      el('div', { class: 'text-sm', text: handoff.reason }),
    ]),
    el('div', { class: 'goal-handoff-section' }, [
      el('div', { class: 'text-sm goal-handoff-title', text: `② 实际保留的节点快照与产物（${artifacts.length} · 不含本交接单自身） & ③ treeSha 绑定真值` }),
      mt && (mt.mergedTreeSha || mt.checkedTreeSha)
        ? el('div', { class: 'goal-handoff-row' }, [
            el('span', { class: 'mono text-sm', text: `整合快照 ${mt.mergedTreeSha ? shortSha(mt.mergedTreeSha) : '（已失效）'}` }),
            handoffTruthBadge(mt.status, mt.verdict, mt.passedChecks, mt.totalChecks, mt.mergedTreeSha, mt.checkedTreeSha),
          ])
        : null,
      el('div', { class: 'stack-xs' }, artifactRows),
    ]),
    el('div', { class: 'goal-handoff-section' }, [
      el('div', { class: 'text-sm goal-handoff-title', text: '④ 明确下一步人工动作' }),
      el('div', { class: 'stack-xs' }, actionRows),
    ]),
  ]);
}

function renderMergeRoundsTimeline(attempts) {
  if (!attempts || attempts.length === 0) return null;
  const list = el('div', { class: 'goal-merge-round-list' });
  for (const att of attempts) {
    const pd = att.parsedDetail || {};
    const stratLabel = att.strategy === 'ai_resolve'
      ? (pd.phase === 'semantic_fix' ? 'AI 语义修复' : 'AI 解冲突')
      : (pd.phase === 'total_truth' ? '总真值复检' : pd.phase === 'manual_resolution' ? '人工选侧' : '确定性 3-way');
    const durLabel = att.interrupted === 1
      ? '— (已中断)'
      : (typeof att.duration_ms === 'number' ? formatDuration(att.duration_ms) : '');
    list.appendChild(
      el('div', { class: 'goal-merge-round-item' }, [
        el('div', { class: 'row-between' }, [
          el('span', { class: 'row-inline' }, [
            el('strong', { class: 'mono', text: `R#${att.round}` }),
            el('span', { class: 'badge badge-neutral', text: stratLabel }),
            stateBadge(att.state),
            att.interrupted === 1
              ? el('span', { class: 'badge badge-warn mono', text: 'interrupted' })
              : null,
            att.result_tree_sha
              ? el('span', { class: 'badge badge-neutral mono', text: shortSha(att.result_tree_sha) })
              : null,
            pd.resolverHarnessId
              ? el('span', { class: 'badge badge-neutral mono', text: pd.resolverHarnessId })
              : null,
            att.resolver_run_id
              ? el('span', { class: 'badge badge-neutral mono', text: `run ${shortSha(att.resolver_run_id)}` })
              : null,
          ]),
          el('span', { class: 'muted mono', text: durLabel ? `${durLabel} · ${formatTime(att.created_at)}` : formatTime(att.created_at) }),
        ]),
        pd.message ? el('div', { class: 'muted', text: pd.message }) : null,
      ]),
    );
  }
  return el('details', { class: 'stack-xs' }, [
    el('summary', { class: 'text-sm muted', text: `查看合并与解冲突轮次审计（共 ${attempts.length} 轮）` }),
    list,
  ]);
}

/**
 * Renders the Stop Handoff card (v2.0-a) + Reduce / Conflict / Total Truth / Delivery section (v1.2-a).
 * Returns `null` when Goal has no stop handoff, no workspace changes, no merge attempts, and is still drafting/running.
 */
export function renderGoalDeliverySection(detail) {
  const goal = detail.goal;
  const attempts = detail.mergeAttempts || [];
  const totalTruth = detail.totalTruth || null;
  const activeConflicts = detail.activeConflicts || null;
  const excludedIds = detail.excludedNodeIds || [];
  const handoff = detail.stopHandoff || null;
  const hasWs = Boolean(detail.hasWorkspaceChanges || goal.merged_tree_sha || attempts.length > 0);

  if (!handoff && !hasWs && goal.state !== 'reducing' && goal.state !== 'conflict_escalated') {
    return null;
  }

  const wrapWithHandoff = (panel) => {
    const handoffCard = renderStopHandoffCard(handoff);
    if (!handoffCard) return panel;
    if (!panel) return handoffCard;
    return el('div', { class: 'stack-sm' }, [handoffCard, panel]);
  };

  if (!hasWs && goal.state !== 'reducing' && goal.state !== 'conflict_escalated') {
    return renderStopHandoffCard(handoff);
  }

  // 1. Live `reducing` progress banner
  if (goal.state === 'reducing') {
    return el('div', { class: 'goal-delivery-panel is-reducing', dataset: { panel: 'goal-reducing' } }, [
      el('div', { class: 'row-inline' }, [
        el('strong', { text: '🔄 正在执行 Reduce 三方合并与总真值检查…' }),
        el('span', { class: 'badge badge-neutral mono', text: `已记录 ${attempts.length} 轮` }),
      ]),
      el('p', { class: 'text-sm muted', text: '各子节点原始 tree_sha 不可变保留；如触发 AI 解冲突，仅允许修改冲突文件清单。' }),
      renderMergeRoundsTimeline(attempts),
    ]);
  }

  // 2. `conflict_escalated` recovery panel
  if (goal.state === 'conflict_escalated') {
    const items = activeConflicts?.items || [];
    const resolutionSelectors = new Map();
    const rows = items.map((item) => {
      const sel = el('select', { class: 'goal-conflict-select' }, [
        el('option', { value: '', text: '未指定（交 AI/默认）' }),
        el('option', { value: 'ours', text: item.oursExists ? '保留已有 (ours)' : '采用已有删除 (ours)' }),
        el('option', { value: 'theirs', text: item.theirsExists ? '采用新节点 (theirs)' : '采用新节点删除 (theirs)' }),
      ]);
      resolutionSelectors.set(item.path, sel);
      return el('div', { class: 'goal-conflict-row' }, [
        el('span', { class: 'row-inline' }, [
          el('span', { class: 'mono goal-conflict-path', text: item.path }),
          el('span', {
            class: item.kind === 'text' ? 'badge badge-warn' : 'badge badge-danger',
            text: CONFLICT_KIND_LABEL[item.kind] || item.kind,
          }),
        ]),
        sel,
      ]);
    });

    const conflictNode = activeConflicts?.nodeId
      ? detail.nodes.find((n) => n.id === activeConflicts.nodeId)
      : null;

    const actions = el('div', { class: 'row-inline' }, [
      items.length > 0
        ? el('button', {
            type: 'button',
            class: 'btn btn-primary btn-sm',
            dataset: { action: 'goal-apply-resolutions' },
            text: '按选侧重新合并',
            onClick: async () => {
              const resolutions = [];
              for (const [path, sel] of resolutionSelectors.entries()) {
                if (sel.value === 'ours' || sel.value === 'theirs') {
                  resolutions.push({ path, choice: sel.value });
                }
              }
              if (resolutions.length === 0) {
                toast('请先为至少一个冲突文件选择 ours 或 theirs', 'warn');
                return;
              }
              try {
                await api(`/api/v1/goals/${encodeURIComponent(goal.id)}/reduce`, {
                  method: 'POST',
                  body: { resolutions },
                });
                toast('已按选侧重新合并', 'ok');
                await Promise.all([loadGoalDetail(goal.id), loadOverview()]);
              } catch (err) {
                toast(`重新合并失败: ${err.message}`, 'danger');
              }
            },
          })
        : null,
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        dataset: { action: 'goal-retry-reduce' },
        text: '指定执行器重试解冲突',
        onClick: () => openGoalRetryReduceModal(goal),
      }),
      conflictNode
        ? el('button', {
            type: 'button',
            class: 'btn btn-warn btn-sm',
            dataset: { action: 'goal-exclude-conflict-node' },
            text: `排除 [${conflictNode.node_key}]${conflictNode.criticality === 'optional' ? ' (支线)' : ' (主线)'} 并重合`,
            onClick: async () => {
              try {
                await api(`/api/v1/goals/${encodeURIComponent(goal.id)}/reduce`, {
                  method: 'POST',
                  body: { excludeNodeIds: [conflictNode.id] },
                });
                toast(`已排除 [${conflictNode.node_key}]（原始快照已保留）并重新合并`, 'ok');
                await Promise.all([loadGoalDetail(goal.id), loadOverview()]);
              } catch (err) {
                toast(`排除并重合失败: ${err.message}`, 'danger');
              }
            },
          })
        : null,
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        text: '选择纳入节点',
        onClick: () => openGoalExcludeNodesModal(detail),
      }),
    ]);

    return wrapWithHandoff(el('div', { class: 'goal-delivery-panel is-conflict', dataset: { panel: 'goal-conflict' } }, [
      el('div', { class: 'row-between' }, [
        el('div', { class: 'row-inline' }, [
          el('strong', { text: `⚠️ 合并冲突待人工处理（第 #${activeConflicts?.round || attempts.length} 轮）` }),
          activeConflicts?.nodeKey
            ? el('span', { class: 'badge badge-danger mono', text: `冲突节点: ${activeConflicts.nodeKey}` })
            : null,
        ]),
        el('span', { class: 'badge badge-neutral mono', text: `${items.length} 个文件` }),
      ]),
      activeConflicts?.message
        ? el('div', { class: 'text-sm muted', text: activeConflicts.message })
        : null,
      rows.length > 0 ? el('div', { class: 'stack-xs' }, rows) : null,
      actions,
      renderMergeRoundsTimeline(attempts),
    ]));
  }

  // 3. Merged delivery & total truth bar
  const aiRounds = attempts.filter((a) => a.strategy === 'ai_resolve').length;
  const changedCount = (detail.mergedChangedFiles || totalTruth?.changedFiles || []).length;
  const panelTone = goal.verdict === 'green' ? 'is-green' : goal.verdict === 'red' ? 'is-conflict' : goal.verdict === 'amber' ? 'is-amber' : '';

  const ns = totalTruth?.negativeScope ?? null;
  const br = totalTruth?.blindReview ?? null;
  const truthBlock = totalTruth
    ? el('div', { class: 'stack-xs' }, [
        el('div', { class: 'row-inline' }, [
          el('span', { class: 'text-sm', text: '项目级总真值：' }),
          truthVerdictBadge(totalTruth.verdict, totalTruth.passedChecks, totalTruth.totalChecks),
          el('span', { class: 'text-sm muted mono', text: `耗时 ${formatDuration(totalTruth.durationMs)}` }),
          totalTruth.reasons.length > 0
            ? el('span', { class: 'text-sm muted mono', text: totalTruth.reasons.join(' · ') })
            : null,
        ]),
        (totalTruth.contractDigest || totalTruth.evaluatorDigest || ns)
          ? el('div', { class: 'row-inline text-sm' }, [
              totalTruth.contractDigest ? el('span', { class: 'badge badge-neutral mono', title: totalTruth.contractDigest, text: `contract:${shortSha(totalTruth.contractDigest)}` }) : null,
              totalTruth.evaluatorDigest ? el('span', { class: 'badge badge-neutral mono', title: totalTruth.evaluatorDigest, text: `eval:${shortSha(totalTruth.evaluatorDigest)}` }) : null,
              totalTruth.verdictDigest ? el('span', { class: 'badge badge-neutral mono', title: totalTruth.verdictDigest, text: `verdict:${shortSha(totalTruth.verdictDigest)}` }) : null,
              ns ? el('span', { class: 'badge badge-neutral mono', text: `commands:${ns.commandsExecuted ? 'yes' : 'false'}` }) : null,
              ns?.protectedTestsLocked > 0 ? el('span', { class: 'badge badge-info mono', text: `锁定测试:${ns.protectedTestsLocked}` }) : null,
              ns?.modifiedProtectedTestCount > 0 ? el('span', { class: 'badge badge-warn mono', text: `⚠ 改动既有测试:${ns.modifiedProtectedTestCount}` }) : null,
              ns?.quoteCheckPartial ? el('span', { class: 'badge badge-warn mono', text: 'partial:截断风险' }) : null,
            ])
          : null,
        ...totalTruth.results.map((r) =>
          el('div', { class: `goal-truth-check-item ${r.passed ? 'is-pass' : 'is-fail'}` }, [
            el('strong', { class: 'mono', text: `[${r.passed ? 'PASS' : 'FAIL'}] ${r.kind}` }),
            el('span', { class: 'muted', text: ` — ${r.detail}` }),
          ]),
        ),
        br
          ? el('div', { class: 'blind-review-box stack-xs', dataset: { panel: 'goal-blind-review' } }, [
              el('div', { class: 'row-between' }, [
                el('div', { class: 'row-inline' }, [
                  el('strong', { class: 'text-sm', text: '🔍 合后 Tier 2 异构盲审（失败停在 review_required）' }),
                  el('span', { class: `badge mono ${br.status === 'passed' ? 'badge-ok' : br.status === 'failed_p0' ? 'badge-danger' : 'badge-warn'}`, text: br.status }),
                  el('span', { class: 'badge badge-neutral mono', text: `${br.reviewerHarnessId ?? '—'} (${br.reviewerModelFamily ?? '未声明'})` }),
                  el('span', { class: 'badge badge-neutral mono', text: `P0=${br.p0Count} · P1=${br.p1Count}` }),
                  el('span', { class: `badge mono ${br.mechanicalCheckPassed ? 'badge-ok' : 'badge-danger'}`, text: br.mechanicalCheckPassed ? '机械强检通过' : '机械强检拒收' }),
                ]),
                el('span', { class: 'text-sm muted mono', text: formatDuration(br.durationMs) }),
              ]),
              br.summary ? el('div', { class: 'text-sm', text: br.summary }) : null,
              br.mechanicalError ? el('div', { class: 'text-sm mono muted', text: `mechanicalError: ${br.mechanicalError}` }) : null,
              ...((br.findings ?? []).slice(0, 8).map((f) =>
                el('div', { class: 'text-sm mono', text: `[${f.severity}] ${f.location ? `${f.location} ` : ''}${f.title}: ${f.detail}` }),
              )),
            ])
          : null,
      ])
    : null;

  const adjudications = detail.adjudications ?? [];
  const adjudicationBlock = adjudications.length > 0
    ? el('div', { class: 'adjudication-box stack-xs', dataset: { panel: 'goal-adjudications' } }, [
        el('strong', { class: 'text-sm', text: `⚖️ 不可变人工裁决记录 (${adjudications.length}) — 原真值未被篡改` }),
        ...adjudications.map((a) =>
          el('div', { class: 'adjudication-item text-sm' }, [
            el('div', { class: 'row-between' }, [
              el('span', { class: 'row-inline' }, [
                el('span', { class: 'badge badge-info mono', text: a.category }),
                el('span', { class: 'badge badge-neutral mono', text: `${a.action} · 原:${a.targetVerdict}` }),
                el('span', { class: 'badge badge-neutral mono', text: `anchor:${shortSha(a.targetVerdictDigest)}` }),
              ]),
              el('span', { class: 'muted mono', text: `${a.decidedBy} · ${formatTime(a.decidedAt)}` }),
            ]),
            a.knownLimits ? el('div', { class: 'muted', text: `已知局限：${a.knownLimits}` }) : null,
            a.rationale ? el('div', { text: `理由：${a.rationale}` }) : null,
          ]),
        ),
      ])
    : null;

  const deliveryActions = el('div', { class: 'row-inline' }, [
    goal.merged_tree_sha
      ? el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          dataset: { action: 'goal-view-diff' },
          text: `查看总 Diff (${changedCount})`,
          onClick: () => void openGoalDiffModal(goal),
        })
      : null,
    goal.merged_tree_sha && changedCount > 0
      ? el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          dataset: { action: 'goal-download-patch' },
          text: '下载总 .patch',
          onClick: () => void downloadGoalPatch(goal.id),
        })
      : null,
    goal.merged_tree_sha && changedCount > 0
      ? el('button', {
          type: 'button',
          class: 'btn btn-primary btn-sm',
          dataset: { action: 'goal-apply-branch' },
          text: '推送整合分支',
          onClick: () => openGoalApplyBranchModal(goal, changedCount),
        })
      : null,
    (goal.merged_tree_sha || totalTruth)
      ? el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-sm',
          dataset: { action: 'goal-reverify' },
          text: '重新验真',
          onClick: async () => {
            try {
              await api(`/api/v1/goals/${encodeURIComponent(goal.id)}/verify`, { method: 'POST', body: {} });
              toast('已完成项目级总真值复检', 'ok');
              await Promise.all([loadGoalDetail(goal.id), loadOverview({ quiet: true })]);
            } catch (err) {
              toast(`重新验真失败: ${err.message}`, 'danger');
            }
          },
        })
      : null,
    ['review_required', 'completed'].includes(goal.state) && (goal.merged_tree_sha || totalTruth)
      ? el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          dataset: { action: 'goal-blind-review' },
          text: '合后异构盲审',
          onClick: async () => {
            try {
              toast('正在执行合后 Tier 2 异构盲审（blind-diff-only）…', 'ok');
              const updated = await api(`/api/v1/goals/${encodeURIComponent(goal.id)}/blind-review`, { method: 'POST', body: {} });
              const st = updated.totalTruth?.blindReview?.status ?? 'done';
              toast(`合后盲审完成：${st}`, st === 'failed_p0' ? 'danger' : 'ok');
              await Promise.all([loadGoalDetail(goal.id), loadOverview({ quiet: true })]);
            } catch (err) {
              toast(`合后盲审失败: ${err.message}`, 'danger');
            }
          },
        })
      : null,
    goal.state === 'review_required' && goal.merged_tree_sha && goal.verdict === 'red'
      ? el('button', {
          type: 'button',
          class: 'btn btn-warn btn-sm',
          dataset: { action: 'goal-fix-truth' },
          text: '派整合 Agent 按报错修复',
          onClick: () => openGoalFixTruthModal(goal, totalTruth),
        })
      : null,
    ['review_required', 'partial_failed'].includes(goal.state)
      ? el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-sm',
          dataset: { action: 'goal-exclude-nodes' },
          text: excludedIds.length > 0 ? `调整合并节点（已排除 ${excludedIds.length}）` : '排除节点重合',
          onClick: () => openGoalExcludeNodesModal(detail),
        })
      : null,
  ]);

  return wrapWithHandoff(el('div', { class: `goal-delivery-panel ${panelTone}`, dataset: { panel: 'goal-delivery' } }, [
    el('div', { class: 'row-between' }, [
      el('div', { class: 'row-inline' }, [
        el('strong', { text: goal.merged_tree_sha ? '整合代码交付与总真值' : '目标总真值与交付审计' }),
        goal.merged_tree_sha
          ? el('span', { class: 'badge badge-ok mono', text: `tree ${shortSha(goal.merged_tree_sha)}` })
          : el('span', { class: 'badge badge-neutral', text: '无代码改动' }),
        aiRounds > 0
          ? el('span', { class: 'badge badge-warn mono', text: `AI 介入 ${aiRounds} 轮` })
          : attempts.length > 0
            ? el('span', { class: 'badge badge-ok', text: '确定性零冲突' })
            : null,
        excludedIds.length > 0
          ? el('span', { class: 'badge badge-warn', text: `已排除 ${excludedIds.length} 节点` })
          : null,
      ]),
      detail.writeEnforcement
        ? el('span', {
            class: detail.writeEnforcement === 'worktree-only-unverified' ? 'badge badge-warn mono' : 'badge badge-neutral mono',
            text: detail.writeEnforcement,
          })
        : null,
    ]),
    detail.writeEnforcement === 'worktree-only-unverified'
      ? el('div', {
          class: 'banner banner-warn',
          text: '⚠️ 合并或解冲突链路包含绕过写围栏执行器（worktree-only-unverified），请先点击「查看总 Diff」复核后再推分支/验收。',
        })
      : null,
    truthBlock,
    adjudicationBlock,
    deliveryActions,
    renderMergeRoundsTimeline(attempts),
  ]));
}
