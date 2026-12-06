// Modals for Multi-Agent Goal Team view (v1.1-a2):
// - Strict CSP compliant (zero unsafe HTML assignment, zero inline style attributes)
// - New Goal, Replan, and 6-in-1 node recovery dialogs:
//   1) Confirm Artifact & Continue  2) L1/L2 Resume  3) Fork from Checkpoint
//   4) Fork-Run Comparison Experiment  5) Clean Retry (appends note without overwriting objective)

import { api } from '../api.js';
import {
  closeModal,
  el,
  formatDuration,
  formatTime,
  openModal,
  pricingTierMeta,
  shortSha,
  toast,
} from '../dom.js';
import { hooks, state } from '../state.js';
import { loadOverview } from '../store.js';

export function getSortedHarnesses() {
  const list = [...(state.overview?.harnesses ?? [])];
  list.sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    const rankDiff = pricingTierMeta(a).rank - pricingTierMeta(b).rank;
    if (rankDiff !== 0) return rankDiff;
    return a.harnessId.localeCompare(b.harnessId);
  });
  return list;
}

export function getDefaultHarnessId() {
  const list = getSortedHarnesses();
  return list.find((h) => h.enabled)?.harnessId ?? list[0]?.harnessId ?? '';
}

export function buildSortedHarnessOptions(includeBlankLabel) {
  const list = getSortedHarnesses();
  const opts = [];
  if (includeBlankLabel) {
    opts.push(el('option', { value: '', text: includeBlankLabel }));
  }
  for (const h of list) {
    const tier = pricingTierMeta(h);
    const tierTag = tier.short ? `[${tier.short}] ` : '';
    const suffix = h.enabled ? '' : ' (已停用)';
    opts.push(
      el('option', {
        value: h.harnessId,
        text: `${tierTag}${h.harnessId} (${h.adapterKind})${suffix}`,
      }),
    );
  }
  return opts;
}

export function openReplanModal(detail, onSynced) {
  const goal = detail.goal;
  const harnessSelect = el('select', {}, buildSortedHarnessOptions('自动选择（优先本地 / 免费 Planner）'));
  if (goal.planner_harness_id) harnessSelect.value = goal.planner_harness_id;

  const feedbackArea = el('textarea', {
    rows: '4',
    placeholder: '可选：给出修改意见，例如「把文档和测试拆成两个并行节点」「只读汇总改用本地 Qwen3」...',
  });

  const errEl = el('p', { class: 'inline-error hidden', role: 'alert' });
  const submitBtn = el('button', { type: 'submit', class: 'btn btn-primary', text: '开始拆解蓝图' });

  const form = el('form', { class: 'stack-md' }, [
    el('label', { class: 'field' }, [
      el('span', { class: 'field-label', text: 'Commander Planner Harness' }),
      harnessSelect,
    ]),
    el('label', { class: 'field' }, [
      el('span', { class: 'field-label', text: '拆解反馈 / 约束补充（可选）' }),
      feedbackArea,
    ]),
    errEl,
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      submitBtn,
    ]),
  ]);

  form.addEventListener('submit', async (evt) => {
    evt.preventDefault();
    errEl.classList.add('hidden');
    submitBtn.disabled = true;
    submitBtn.textContent = 'Commander 拆解中...';
    try {
      const body = {};
      if (harnessSelect.value) body.plannerHarnessId = harnessSelect.value;
      const fb = feedbackArea.value.trim();
      if (fb) body.feedback = fb;
      const res = await api(`/api/v1/goals/${encodeURIComponent(goal.id)}/plan`, {
        method: 'POST',
        body,
      });
      closeModal();
      state.goalDetail = res.detail;
      if (onSynced) onSynced(res.detail, true);
      toast(`蓝图已生成（${res.detail.nodes.length} 个子目标）`, 'ok');
      await loadOverview({ quiet: true });
      hooks.renderGoalDetail();
    } catch (err) {
      errEl.textContent = err.message || 'Commander 拆解失败';
      errEl.classList.remove('hidden');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = '开始拆解蓝图';
    }
  });

  openModal(detail.nodes.length > 0 ? '反馈重拆蓝图' : '调用 Commander 生成蓝图', form);
}

/** Recovery 1: Clean retry under the SAME persistent task_id (appends note; NEVER overwrites objective). */
export function openRetryNodeModal(goalId, node) {
  const harnessSelect = el('select', {}, buildSortedHarnessOptions(`保持原 Harness (${node.harness_id})`));
  if (node.fallback_harness_id) {
    harnessSelect.value = node.fallback_harness_id;
  }
  const extraInput = el('textarea', {
    rows: '3',
    placeholder: '可选：补充指导（将追加到本次新 Run 指令末尾，不会覆盖节点原目标）...',
  });
  const errEl = el('p', { class: 'inline-error hidden', role: 'alert' });
  const submitBtn = el('button', { type: 'submit', class: 'btn btn-primary', text: '确认干净重跑' });

  const form = el('form', { class: 'stack-md' }, [
    el('p', {
      class: 'muted text-sm',
      text: `将在同一任务下追加新 Run（从基线重新执行「${node.node_key} · ${node.title}」），不会新建重复任务，也不会覆盖原节点目标。`,
    }),
    el('label', { class: 'field' }, [
      el('span', { class: 'field-label', text: '执行 Harness（可选切换）' }),
      harnessSelect,
    ]),
    el('label', { class: 'field' }, [
      el('span', { class: 'field-label', text: '追加指导（可选，不覆盖原目标）' }),
      extraInput,
    ]),
    errEl,
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      submitBtn,
    ]),
  ]);

  form.addEventListener('submit', async (evt) => {
    evt.preventDefault();
    errEl.classList.add('hidden');
    submitBtn.disabled = true;
    try {
      const body = {};
      if (harnessSelect.value) body.harnessId = harnessSelect.value;
      const ins = extraInput.value.trim();
      if (ins) body.instruction = ins;
      const updated = await api(
        `/api/v1/goals/${encodeURIComponent(goalId)}/nodes/${encodeURIComponent(node.id)}/retry`,
        { method: 'POST', body },
      );
      closeModal();
      state.goalDetail = updated;
      toast(`已在同一任务下追加重跑 Run：${node.node_key}`, 'ok');
      await loadOverview({ quiet: true });
      hooks.renderGoalDetail();
    } catch (err) {
      errEl.textContent = err.message || '重跑节点失败';
      errEl.classList.remove('hidden');
    } finally {
      submitBtn.disabled = false;
    }
  });

  openModal(`干净重跑：${node.node_key}`, form);
}

/** Recovery 2: Confirm existing artifact / partial output and continue DAG. */
export function openConfirmArtifactModal(goalId, node) {
  const runs = node.runs ?? [];
  const runSelect = el('select', {});
  const usableRuns = runs.filter((r) => r.hasSummary || r.resultTreeSha);
  if (usableRuns.length > 0) {
    for (const r of usableRuns) {
      const tag = `Run #${r.attemptNo} · ${r.harnessId} · ${r.state} · ${r.summaryLen} 字${r.resultTreeSha ? ` · tree ${shortSha(r.resultTreeSha)}` : ''}`;
      runSelect.appendChild(el('option', { value: r.id, text: tag }));
    }
    const preferred = usableRuns.find((r) => r.id === node.latest_run_id) ?? usableRuns[0];
    if (preferred) runSelect.value = preferred.id;
  } else if (node.latest_run_id) {
    runSelect.appendChild(el('option', { value: node.latest_run_id, text: `最新 Run (${node.latest_run_id.slice(0, 8)})` }));
  } else {
    runSelect.appendChild(el('option', { value: '', text: '无关联 Run（使用下方手动填写的产物摘要）' }));
  }

  const markAsSelect = el('select', {}, [
    el('option', { value: 'succeeded', text: '标记为「已完成 (succeeded)」— 产物完整可用' }),
    el('option', { value: 'degraded', text: '标记为「已降级 (degraded)」— 仅部分产物，带琥珀提示继续' }),
  ]);
  if (node.runState && node.runState !== 'succeeded') {
    markAsSelect.value = 'degraded';
  }

  const textArea = el('textarea', {
    rows: '8',
    placeholder: '可留空直接沿用所选 Run 的完整产出，或在此微调/粘贴人工确认后的摘要文本...',
  });
  textArea.value = node.artifact_text ?? '';

  const auditBox = (node.auditDetails ?? []).length > 0
    ? el('div', { class: 'goal-advisory-box stack-xs' }, [
        el('strong', { text: `待人工确认的安全审计记录（共 ${node.auditDetails.length} 条）：` }),
        ...node.auditDetails.slice(0, 6).map((a) =>
          el('div', {
            class: 'mono text-sm',
            text: `[${a.severity === 'hard' ? '硬拒绝' : 'ask 旁路'}] ${a.toolName ?? a.operation}: ${a.reason}${a.message ? ` — ${a.message.slice(0, 140)}` : ''}`,
          }),
        ),
      ])
    : null;

  const errEl = el('p', { class: 'inline-error hidden', role: 'alert' });
  const submitBtn = el('button', { type: 'submit', class: 'btn btn-primary', text: '确认产物并继续团队推进' });

  const form = el('form', { class: 'stack-md' }, [
    el('p', {
      class: 'muted text-sm',
      text: '确认后将立即同步放行下游依赖节点；若所选 Run 已 succeeded 且工作台处于待验收状态，将自动同步完成工作台验收。',
    }),
    auditBox,
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '采用哪个 Run 的产物' }), runSelect]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '确认后节点状态' }), markAsSelect]),
    ]),
    el('label', { class: 'field' }, [
      el('span', { class: 'field-label', text: `产物摘要（留空则沿用所选 Run 原文，当前 ${textArea.value.length} 字）` }),
      textArea,
    ]),
    errEl,
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      submitBtn,
    ]),
  ]);

  form.addEventListener('submit', async (evt) => {
    evt.preventDefault();
    errEl.classList.add('hidden');
    submitBtn.disabled = true;
    try {
      const body = { markAs: markAsSelect.value, decidedBy: 'owner' };
      if (runSelect.value) body.runId = runSelect.value;
      const editedText = textArea.value.trim();
      if (editedText !== (node.artifact_text ?? '').trim() || !runSelect.value) {
        if (editedText) body.artifactText = editedText;
      }
      const updated = await api(
        `/api/v1/goals/${encodeURIComponent(goalId)}/nodes/${encodeURIComponent(node.id)}/confirm`,
        { method: 'POST', body },
      );
      closeModal();
      state.goalDetail = updated;
      toast(`已确认节点 ${node.node_key} 产物并继续推进团队`, 'ok');
      await loadOverview({ quiet: true });
      hooks.renderGoalDetail();
    } catch (err) {
      errEl.textContent = err.message || '确认产物失败';
      errEl.classList.remove('hidden');
    } finally {
      submitBtn.disabled = false;
    }
  });

  openModal(`确认产物继续：${node.node_key}`, form);
}

/** Recovery 3: L1 (`session/load`) / L2 (latest checkpoint) continuation. */
export function openResumeNodeModal(goalId, node) {
  const resumable = (node.runs ?? []).filter((r) => r.canResumeL1 || r.canResumeL2);
  const runSelect = el('select', {});
  for (const r of resumable) {
    const mode = r.canResumeL1 ? 'L1 原位会话接续' : 'L2 最新 Checkpoint 回放';
    runSelect.appendChild(
      el('option', {
        value: r.id,
        text: `Run #${r.attemptNo} · ${r.harnessId} · ${r.state} (${mode}) · ${formatDuration(r.durationMs)}`,
      }),
    );
  }
  const extraInput = el('textarea', {
    rows: '3',
    placeholder: '可选：告诉 Agent 从中断处继续完成哪些剩余部分（避免重复已完成步骤）...',
  });
  extraInput.value = '请基于已完成的进度与检查点继续完成剩余分析/改动，不要重复已做过的工作。';

  const errEl = el('p', { class: 'inline-error hidden', role: 'alert' });
  const submitBtn = el('button', { type: 'submit', class: 'btn btn-primary', text: '启动 L1/L2 续跑' });

  const form = el('form', { class: 'stack-md' }, [
    el('p', {
      class: 'muted text-sm',
      text: '若 Harness 实测支持 session_load 且工作树存在，将走 L1 原位续跑；否则自动走 L2 回放最新 Checkpoint 快照 + 确定性摘要续跑。',
    }),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '选择可续跑的 Run' }), runSelect]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '续跑指令' }), extraInput]),
    errEl,
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      submitBtn,
    ]),
  ]);

  form.addEventListener('submit', async (evt) => {
    evt.preventDefault();
    errEl.classList.add('hidden');
    submitBtn.disabled = true;
    try {
      const res = await api(
        `/api/v1/goals/${encodeURIComponent(goalId)}/nodes/${encodeURIComponent(node.id)}/resume`,
        {
          method: 'POST',
          body: {
            runId: runSelect.value || undefined,
            instruction: extraInput.value.trim() || undefined,
          },
        },
      );
      closeModal();
      state.goalDetail = res.detail;
      toast(`已发起 ${res.level} 续跑：${node.node_key}`, 'ok');
      await loadOverview({ quiet: true });
      hooks.renderGoalDetail();
    } catch (err) {
      errEl.textContent = err.message || '续跑失败';
      errEl.classList.remove('hidden');
    } finally {
      submitBtn.disabled = false;
    }
  });

  openModal(`L1/L2 续跑：${node.node_key}`, form);
}

/** Recovery 4: Time-Travel Fork from any captured checkpoint (supports switching Harness). */
export function openForkNodeModal(goalId, node) {
  const ckpts = node.checkpoints ?? [];
  const ckptSelect = el('select', {});
  for (const c of ckpts) {
    const trig = c.trigger ? ` · ${c.trigger}` : '';
    ckptSelect.appendChild(
      el('option', {
        value: `${c.runId}::${c.seq}`,
        text: `Run #${c.attemptNo} (${c.harnessId}) · seq #${c.seq}${trig} · tree ${shortSha(c.treeSha)} · ${formatTime(c.occurredAt)}`,
      }),
    );
  }
  const harnessSelect = el('select', {}, buildSortedHarnessOptions(`保持原 Harness (${node.harness_id})`));
  const extraInput = el('textarea', {
    rows: '3',
    placeholder: '可选：补充从该检查点分叉后的执行指令...',
  });

  const errEl = el('p', { class: 'inline-error hidden', role: 'alert' });
  const submitBtn = el('button', { type: 'submit', class: 'btn btn-primary', text: '从该检查点分叉运行' });

  const form = el('form', { class: 'stack-md' }, [
    el('p', {
      class: 'muted text-sm',
      text: '将在独立新 worktree 中精确回放到所选 Checkpoint 快照，并在同一任务下追加分叉 Run（可切换更合适或零费用的 Harness）。',
    }),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '选择 Checkpoint 快照' }), ckptSelect]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '执行 Harness（可选切换）' }), harnessSelect]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '分叉补充指导（可选）' }), extraInput]),
    errEl,
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      submitBtn,
    ]),
  ]);

  form.addEventListener('submit', async (evt) => {
    evt.preventDefault();
    errEl.classList.add('hidden');
    const [runId, seqStr] = ckptSelect.value.split('::');
    submitBtn.disabled = true;
    try {
      const res = await api(
        `/api/v1/goals/${encodeURIComponent(goalId)}/nodes/${encodeURIComponent(node.id)}/fork`,
        {
          method: 'POST',
          body: {
            runId,
            ckptSeq: Number(seqStr),
            ...(harnessSelect.value ? { harnessId: harnessSelect.value } : {}),
            ...(extraInput.value.trim() ? { instruction: extraInput.value.trim() } : {}),
          },
        },
      );
      closeModal();
      state.goalDetail = res.detail;
      toast(`已从检查点 #${seqStr} 分叉运行：${node.node_key}`, 'ok');
      await loadOverview({ quiet: true });
      hooks.renderGoalDetail();
    } catch (err) {
      errEl.textContent = err.message || '检查点分叉失败';
      errEl.classList.remove('hidden');
    } finally {
      submitBtn.disabled = false;
    }
  });

  openModal(`从检查点分叉：${node.node_key}`, form);
}

/** Recovery 5: Multi-Harness Fork-Run comparison experiment on the node's persistent Task. */
export function openNodeExperimentModal(goalId, node) {
  const enabled = getSortedHarnesses().filter((h) => h.enabled);
  const selectedIds = new Set(enabled.slice(0, 2).map((h) => h.harnessId));
  const checkBoxWrap = el('div', { class: 'stack-xs' });

  for (const h of enabled) {
    const tier = pricingTierMeta(h);
    const cb = el('input', { type: 'checkbox', checked: selectedIds.has(h.harnessId) });
    cb.addEventListener('change', () => {
      if (cb.checked) selectedIds.add(h.harnessId);
      else selectedIds.delete(h.harnessId);
    });
    checkBoxWrap.appendChild(
      el('label', { class: 'goal-dep-chip' }, [
        cb,
        el('span', { class: `badge ${tier.cls}`, text: tier.short || h.adapterKind }),
        el('span', { class: 'mono', text: `${h.harnessId} (${h.adapterKind})` }),
        el('span', { class: 'muted text-sm', text: h.name }),
      ]),
    );
  }

  const maxSlotsSelect = el('select', {}, [
    el('option', { value: '1', text: '1（串行，最稳、不抢占其他节点槽位）' }),
    el('option', { value: '2', text: '2（最多 2 路并行对比）' }),
  ]);
  const noteInput = el('textarea', {
    rows: '2',
    placeholder: '可选：覆盖/补充给本次对比实验各变体的指令（留空沿用任务原指令）...',
  });

  const errEl = el('p', { class: 'inline-error hidden', role: 'alert' });
  const submitBtn = el('button', { type: 'submit', class: 'btn btn-primary', text: '发起 Fork-Run 对比实验' });

  const form = el('form', { class: 'stack-md' }, [
    el('p', {
      class: 'muted text-sm',
      text: '所有变体共享同一任务基线；跑完后在「工作台」对比 Diff/报告并点击验收胜出 Run，目标团队将自动回流该结果并继续推进下游。',
    }),
    el('div', { class: 'field' }, [
      el('span', { class: 'field-label', text: '选择参与对比的 Harness（至少 2 个）' }),
      checkBoxWrap,
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '实验组最大并发槽' }), maxSlotsSelect]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '实验指令（可选）' }), noteInput]),
    errEl,
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      submitBtn,
    ]),
  ]);

  form.addEventListener('submit', async (evt) => {
    evt.preventDefault();
    errEl.classList.add('hidden');
    if (selectedIds.size < 2) {
      errEl.textContent = '请至少勾选 2 个 Harness 参与对比';
      errEl.classList.remove('hidden');
      return;
    }
    submitBtn.disabled = true;
    try {
      const ins = noteInput.value.trim();
      const variants = [...selectedIds].map((harnessId) => ({
        harnessId,
        ...(ins ? { instruction: ins } : {}),
      }));
      const res = await api(
        `/api/v1/goals/${encodeURIComponent(goalId)}/nodes/${encodeURIComponent(node.id)}/experiment`,
        {
          method: 'POST',
          body: {
            createdBy: 'owner',
            maxSlots: Number(maxSlotsSelect.value) || 1,
            variants,
          },
        },
      );
      closeModal();
      state.goalDetail = res.detail;
      toast(`已发起 ${variants.length} 路对比实验：${node.node_key}`, 'ok');
      await loadOverview({ quiet: true });
      hooks.renderGoalDetail();
    } catch (err) {
      errEl.textContent = err.message || '发起对比实验失败';
      errEl.classList.remove('hidden');
    } finally {
      submitBtn.disabled = false;
    }
  });

  openModal(`Fork-Run 对比实验：${node.node_key}`, form);
}

/** New Goal modal (supports configurable `maxWallMs` including `0` = unlimited & optional cost cap). */
export function openNewGoalModal(onCreated) {
  const projects = state.overview?.projects ?? [];
  if (projects.length === 0) {
    toast('请先在「项目与定时」中注册至少一个 Git 项目', 'danger');
    return;
  }

  const projectSelect = el(
    'select',
    { required: true },
    projects.map((p) => el('option', { value: p.id, text: `${p.name} (${p.workspace_root})` })),
  );
  if (state.projectFilter && projects.some((p) => p.id === state.projectFilter)) {
    projectSelect.value = state.projectFilter;
  }

  const titleInput = el('input', {
    type: 'text',
    required: true,
    maxlength: '160',
    placeholder: '例如：重构认证模块并补齐边界测试',
  });
  const objectiveArea = el('textarea', {
    rows: '4',
    required: true,
    placeholder: '描述高层目标、约束边界与期望交付物；Commander 将优先使用本地 / 免费模型按语义拆解 DAG...',
  });
  const plannerSelect = el('select', {}, buildSortedHarnessOptions('自动选择（优先本地 / 免费 Planner）'));
  const resolverSelect = el('select', {}, buildSortedHarnessOptions('自动优选（free + 有围栏 ACP 优先）'));
  const maxConc = state.overview?.info?.maxConcurrentRuns ?? 3;
  const defaultSlots = Math.min(2, maxConc);
  const slotsInput = el('input', {
    type: 'number',
    min: '1',
    max: String(maxConc),
    value: String(defaultSlots),
  });
  const wallMinInput = el('input', {
    type: 'number',
    min: '0',
    max: '1440',
    value: '120',
    placeholder: '0 = 不限总时长',
  });
  const maxCostUsdInput = el('input', {
    type: 'number',
    min: '0',
    step: '0.01',
    value: '',
    placeholder: '留空 = 仅观测不熔断',
  });
  const autoPlanCheck = el('input', { type: 'checkbox' });

  const errEl = el('p', { class: 'inline-error hidden', role: 'alert' });
  const submitBtn = el('button', { type: 'submit', class: 'btn btn-primary', text: '创建目标' });

  const form = el('form', { class: 'stack-md' }, [
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '所属项目' }), projectSelect]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '目标标题' }), titleInput]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '目标描述与约束' }), objectiveArea]),
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Commander 规划 Harness' }), plannerSelect]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '冲突解决 Harness（可选）' }), resolverSelect]),
    ]),
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [
        el('span', { class: 'field-label', text: `团队最大并发槽（上限 ${maxConc}）` }),
        slotsInput,
      ]),
      el('label', { class: 'field' }, [
        el('span', { class: 'field-label', text: '团队总时长预算（分钟，0 = 不限）' }),
        wallMinInput,
      ]),
    ]),
    el('label', { class: 'field' }, [
      el('span', { class: 'field-label', text: '费用熔断上限（USD，留空 = 仅观测）' }),
      maxCostUsdInput,
    ]),
    el('label', { class: 'goal-dep-chip' }, [
      autoPlanCheck,
      el('span', { text: '创建后立即调用 Commander 自动拆解蓝图（否则先创建草稿）' }),
    ]),
    errEl,
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      submitBtn,
    ]),
  ]);

  form.addEventListener('submit', async (evt) => {
    evt.preventDefault();
    errEl.classList.add('hidden');
    const title = titleInput.value.trim();
    const objective = objectiveArea.value.trim();
    if (!title || !objective) {
      errEl.textContent = '请填写目标标题和描述';
      errEl.classList.remove('hidden');
      return;
    }
    const wallMin = Number(wallMinInput.value);
    const maxWallMs = wallMin === 0 ? 0 : Math.max(60_000, Math.round((wallMin || 120) * 60_000));
    const costRaw = maxCostUsdInput.value.trim();
    const maxCostMicroUsd = costRaw !== '' && Number(costRaw) > 0 ? Math.round(Number(costRaw) * 1_000_000) : null;

    submitBtn.disabled = true;
    submitBtn.textContent = autoPlanCheck.checked ? '创建并拆解中...' : '创建中...';
    try {
      const detail = await api('/api/v1/goals', {
        method: 'POST',
        body: {
          projectId: projectSelect.value,
          title,
          objective,
          ...(plannerSelect.value ? { plannerHarnessId: plannerSelect.value } : {}),
          ...(resolverSelect.value ? { resolverHarnessId: resolverSelect.value } : {}),
          budget: {
            goalMaxSlots: Number(slotsInput.value) || defaultSlots,
            maxWallMs,
            maxCostMicroUsd,
          },
          autoPlan: autoPlanCheck.checked,
        },
      });
      closeModal();
      state.selectedGoalId = detail.goal.id;
      state.goalDetail = detail;
      if (onCreated) onCreated(detail, true);
      toast(autoPlanCheck.checked ? `已创建并拆解 ${detail.nodes.length} 个子目标` : '目标草稿已创建', 'ok');
      await loadOverview({ quiet: true });
      hooks.renderGoalsList();
      hooks.renderGoalDetail();
    } catch (err) {
      errEl.textContent = err.message || '创建目标失败';
      errEl.classList.remove('hidden');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = '创建目标';
    }
  });

  openModal('新建多 Agent 目标团队', form);
}
