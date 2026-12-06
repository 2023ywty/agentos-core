// Multi-Agent Goal Team view (split in v2.0-b: DAG in `goals-dag.js`, runtime cards in `goals-node-card.js`).
// Strict CSP compliant: zero inline style="...", zero innerHTML.

import { api } from '../api.js';
import {
  $,
  clear,
  el,
  formatCostUsd,
  formatDuration,
  formatTime,
  parseLinesOrComma,
  shortSha,
  stateBadge,
  toast,
  truthVerdictBadge,
} from '../dom.js';
import { state } from '../state.js';
import { getFilteredGoals, loadGoalDetail, loadOverview } from '../store.js';
import { buildDagBoard, computeDraftBlueprintWarnings, computeDraftLayers } from './goals-dag.js';
import { renderGoalDeliverySection } from './goals-delivery.js';
import {
  buildSortedHarnessOptions,
  getDefaultHarnessId,
  openAcceptGoalModal,
  openNewGoalModal as openNewGoalDialog,
  openReplanModal,
} from './goals-modals.js';
import { renderRuntimeNodes } from './goals-node-card.js';

function isEditableGoalState(goalState) {
  return goalState === 'drafting' || goalState === 'awaiting_approval';
}

function formatWallBudget(maxWallMs) {
  if (maxWallMs === 0) return '不限';
  const mins = Math.round((maxWallMs ?? 7_200_000) / 60_000);
  if (mins >= 60 && mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
}

function formatCountShort(n) {
  const num = Number(n ?? 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

function renderBlueprintWarningsBanner(warnings) {
  if (!warnings || warnings.length === 0) return null;
  return el('div', { class: 'banner banner-warn stack-xs blueprint-warn-box', dataset: { panel: 'blueprint-warnings' } }, [
    el('strong', { class: 'text-sm', text: `⚠️ 蓝图反锚定与结构预检告警（${warnings.length} 条）` }),
    ...warnings.map((w) => el('div', { class: 'text-sm', text: `• [${w.code}] ${w.message}` })),
  ]);
}

async function downloadGoalSummaryMarkdown(goalId) {
  try {
    const res = await fetch(`/api/v1/goals/${encodeURIComponent(goalId)}/summary.md`, {
      credentials: 'same-origin',
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `agentos-goal-${goalId.slice(0, 8)}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('已导出完整 .md 汇总报告', 'ok');
  } catch (err) {
    toast(err.message || '导出汇总报告失败', 'danger');
  }
}

export function syncGoalDraftFromDetail(detail, force = false) {
  if (!detail?.goal) {
    state.goalDraftNodes = null;
    state.goalDraftBudgetSlots = null;
    state.goalDraftWallMin = null;
    state.goalDraftMaxCostUsd = '';
    state.goalDraftVersion = null;
    state.goalDraftDirty = false;
    return;
  }
  const sameGoalAndVersion =
    state.goalDraftGoalId === detail.goal.id && state.goalDraftVersion === detail.goal.version;
  if (!force && sameGoalAndVersion && state.goalDraftDirty) {
    return;
  }
  state.goalDraftGoalId = detail.goal.id;
  state.goalDraftVersion = detail.goal.version;
  state.goalDraftBudgetSlots = detail.goal.budget?.goalMaxSlots ?? 2;
  const wallMs = detail.goal.budget?.maxWallMs;
  state.goalDraftWallMin = wallMs === 0 ? 0 : Math.round((wallMs ?? 7_200_000) / 60_000);
  const costMicro = detail.goal.budget?.maxCostMicroUsd;
  state.goalDraftMaxCostUsd = typeof costMicro === 'number' && costMicro > 0 ? String(costMicro / 1_000_000) : '';
  state.goalDraftNodes = (detail.nodes ?? []).map((n) => ({
    nodeKey: n.node_key,
    title: n.title,
    objective: n.objective,
    deliverable: n.deliverable ?? '',
    outputMode: n.output_mode ?? 'workspace',
    criticality: n.criticality ?? 'critical',
    contextMode: n.context_mode ?? 'isolated',
    dependsOn: [...(n.dependsOnKeys ?? [])],
    harnessId: n.harness_id,
    fallbackHarnessId: n.fallback_harness_id ?? '',
    acceptanceKind: n.acceptance_kind ?? 'evidence-review',
    scopeHints: [...(n.scopeHints ?? [])],
  }));
  state.goalDraftDirty = false;
}

function renderBlueprintEditor(detail) {
  const goal = detail.goal;
  const draftNodes = state.goalDraftNodes ?? [];
  const maxAllowed = goal.budget?.maxNodes ?? 12;

  const section = el('div', { class: 'goal-editor-section stack-md' });

  const markDirtyAndRefreshDag = () => {
    state.goalDraftDirty = true;
    const dagHolder = $('goal-dag-holder');
    if (dagHolder) {
      clear(dagHolder);
      const layers = computeDraftLayers(state.goalDraftNodes ?? []);
      const previewNodes = (state.goalDraftNodes ?? []).map((n) => ({
        key: n.nodeKey || 'unnamed',
        title: n.title,
        layer: layers[n.nodeKey] ?? 0,
        dependsOnKeys: n.dependsOn,
        state: 'pending',
        criticality: n.criticality,
        outputMode: n.outputMode,
        harnessId: n.harnessId,
        taskId: null,
        truthVerdict: null,
      }));
      dagHolder.appendChild(buildDagBoard(previewNodes, true));
    }
    const warnHolder = $('goal-blueprint-warn-holder');
    if (warnHolder) {
      clear(warnHolder);
      const warns = computeDraftBlueprintWarnings(state.goalDraftNodes ?? [], state.overview?.harnesses ?? []);
      const banner = renderBlueprintWarningsBanner(warns);
      if (banner) warnHolder.appendChild(banner);
    }
    const dirtyPill = $('goal-draft-dirty-pill');
    if (dirtyPill) dirtyPill.classList.remove('hidden');
    const approveBtn = $('btn-goal-approve');
    if (approveBtn) approveBtn.disabled = true;
  };

  const slotsInput = el('input', {
    type: 'number',
    min: '1',
    max: String(state.overview?.info?.maxConcurrentRuns ?? 16),
    value: String(state.goalDraftBudgetSlots ?? goal.budget.goalMaxSlots ?? 2),
    class: 'goal-slots-input',
  });
  slotsInput.addEventListener('input', () => {
    const v = Number(slotsInput.value);
    if (Number.isInteger(v) && v >= 1) {
      state.goalDraftBudgetSlots = v;
      markDirtyAndRefreshDag();
    }
  });

  const wallMinInput = el('input', {
    type: 'number',
    min: '0',
    max: '1440',
    value: String(state.goalDraftWallMin ?? 120),
    class: 'goal-slots-input',
    title: '团队总时长预算（分钟，0 = 不限）',
  });
  wallMinInput.addEventListener('input', () => {
    const v = Number(wallMinInput.value);
    if (Number.isFinite(v) && v >= 0) {
      state.goalDraftWallMin = Math.trunc(v);
      markDirtyAndRefreshDag();
    }
  });

  const maxCostInput = el('input', {
    type: 'number',
    min: '0',
    step: '0.01',
    value: String(state.goalDraftMaxCostUsd ?? ''),
    placeholder: '不限',
    class: 'goal-slots-input',
    title: '可选费用熔断上限（USD，留空 = 仅观测）',
  });
  maxCostInput.addEventListener('input', () => {
    state.goalDraftMaxCostUsd = maxCostInput.value.trim();
    markDirtyAndRefreshDag();
  });

  const toolbar = el('div', { class: 'goal-section-head' }, [
    el('div', { class: 'row-inline' }, [
      el('h4', { text: `蓝图编辑器（${draftNodes.length} / ${maxAllowed} 节点）` }),
      el('span', {
        id: 'goal-draft-dirty-pill',
        class: `badge badge-warn${state.goalDraftDirty ? '' : ' hidden'}`,
        text: '有未保存微调（请先保存再批准）',
      }),
    ]),
    el('div', { class: 'row-inline' }, [
      el('label', { class: 'goal-inline-field' }, [
        el('span', { class: 'muted', text: '并发槽' }),
        slotsInput,
      ]),
      el('label', { class: 'goal-inline-field' }, [
        el('span', { class: 'muted', text: '总时长(分,0不限)' }),
        wallMinInput,
      ]),
      el('label', { class: 'goal-inline-field' }, [
        el('span', { class: 'muted', text: '费用上限($)' }),
        maxCostInput,
      ]),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        text: '+ 添加子目标',
        disabled: draftNodes.length >= 20,
        onClick: () => {
          const nextIdx = draftNodes.length + 1;
          let key = `step-${nextIdx}`;
          const used = new Set(draftNodes.map((n) => n.nodeKey));
          let bump = nextIdx;
          while (used.has(key)) {
            bump += 1;
            key = `step-${bump}`;
          }
          draftNodes.push({
            nodeKey: key,
            title: `子目标 ${bump}`,
            objective: '',
            deliverable: '',
            outputMode: 'workspace',
            criticality: 'critical',
            contextMode: draftNodes.length > 0 ? 'upstream-summary' : 'isolated',
            dependsOn: [],
            harnessId: getDefaultHarnessId(),
            fallbackHarnessId: '',
            acceptanceKind: 'evidence-review',
            scopeHints: [],
          });
          state.goalDraftDirty = true;
          renderGoalDetail();
        },
      }),
      state.goalDraftDirty
        ? el('button', {
            type: 'button',
            class: 'btn btn-ghost btn-sm',
            text: '撤销更改',
            onClick: () => {
              syncGoalDraftFromDetail(detail, true);
              renderGoalDetail();
            },
          })
        : null,
    ]),
  ]);
  section.appendChild(toolbar);

  if (draftNodes.length === 0) {
    section.appendChild(
      el('p', { class: 'muted', text: '当前蓝图为空。推荐使用「生成蓝图」由 Commander 自动分析仓库结构并拆解，或点击「+ 添加子目标」手动录入。' }),
    );
    return section;
  }

  draftNodes.forEach((node, idx) => {
    const card = el('div', { class: 'goal-editor-card stack-sm', dataset: { nodeIndex: String(idx) } });

    const keyInput = el('input', {
      type: 'text',
      value: node.nodeKey,
      placeholder: '如 scan-api',
      class: 'mono',
    });
    keyInput.addEventListener('change', () => {
      const oldKey = node.nodeKey;
      const nextKey = keyInput.value.trim();
      node.nodeKey = nextKey;
      if (oldKey && nextKey && oldKey !== nextKey) {
        for (const other of draftNodes) {
          other.dependsOn = other.dependsOn.map((d) => (d === oldKey ? nextKey : d));
        }
      }
      state.goalDraftDirty = true;
      renderGoalDetail();
    });

    const titleInput = el('input', { type: 'text', value: node.title, placeholder: '子目标标题' });
    titleInput.addEventListener('input', () => {
      node.title = titleInput.value;
      markDirtyAndRefreshDag();
    });

    const harnessSelect = el('select', {}, buildSortedHarnessOptions(null));
    if (node.harnessId && ![...harnessSelect.options].some((o) => o.value === node.harnessId)) {
      harnessSelect.appendChild(el('option', { value: node.harnessId, text: node.harnessId }));
    }
    harnessSelect.value = node.harnessId;
    harnessSelect.addEventListener('change', () => {
      node.harnessId = harnessSelect.value;
      markDirtyAndRefreshDag();
    });

    const fallbackSelect = el('select', {}, buildSortedHarnessOptions('无备选 (none)'));
    if (node.fallbackHarnessId && ![...fallbackSelect.options].some((o) => o.value === node.fallbackHarnessId)) {
      fallbackSelect.appendChild(el('option', { value: node.fallbackHarnessId, text: node.fallbackHarnessId }));
    }
    fallbackSelect.value = node.fallbackHarnessId || '';
    fallbackSelect.addEventListener('change', () => {
      node.fallbackHarnessId = fallbackSelect.value;
      state.goalDraftDirty = true;
      const dirtyPill = $('goal-draft-dirty-pill');
      if (dirtyPill) dirtyPill.classList.remove('hidden');
      const approveBtn = $('btn-goal-approve');
      if (approveBtn) approveBtn.disabled = true;
    });

    const outputSelect = el('select', {}, [
      el('option', { value: 'workspace', text: 'workspace（改仓库代码）' }),
      el('option', { value: 'artifact', text: 'artifact（只读分析/报告）' }),
    ]);
    outputSelect.value = node.outputMode;
    outputSelect.addEventListener('change', () => {
      node.outputMode = outputSelect.value;
      markDirtyAndRefreshDag();
    });

    const critSelect = el('select', {}, [
      el('option', { value: 'critical', text: 'critical（主线·失败阻塞下游）' }),
      el('option', { value: 'optional', text: 'optional（支线·失败可降级）' }),
    ]);
    critSelect.value = node.criticality;
    critSelect.addEventListener('change', () => {
      node.criticality = critSelect.value;
      markDirtyAndRefreshDag();
    });

    const ctxSelect = el('select', {}, [
      el('option', { value: 'isolated', text: 'isolated（严格隔离）' }),
      el('option', { value: 'upstream-summary', text: 'upstream-summary（注入上游摘要）' }),
      el('option', { value: 'blind-diff', text: 'blind-diff（盲审 Diff）' }),
    ]);
    ctxSelect.value = node.dependsOn.length === 0 ? 'isolated' : node.contextMode;
    ctxSelect.addEventListener('change', () => {
      node.contextMode = node.dependsOn.length === 0 ? 'isolated' : ctxSelect.value;
      ctxSelect.value = node.contextMode;
      markDirtyAndRefreshDag();
    });

    const accSelect = el('select', {}, [
      el('option', { value: 'evidence-review', text: 'evidence-review（证据验收）' }),
      el('option', { value: 'byte-review', text: 'byte-review（字节提案）' }),
    ]);
    accSelect.value = node.acceptanceKind;
    accSelect.addEventListener('change', () => {
      node.acceptanceKind = accSelect.value;
      state.goalDraftDirty = true;
      const dirtyPill = $('goal-draft-dirty-pill');
      if (dirtyPill) dirtyPill.classList.remove('hidden');
      const approveBtn = $('btn-goal-approve');
      if (approveBtn) approveBtn.disabled = true;
    });

    const objInput = el('textarea', {
      rows: '2',
      placeholder: '描述该子目标的具体目标、边界与注意事项...',
      text: node.objective,
    });
    objInput.value = node.objective;
    objInput.addEventListener('input', () => {
      node.objective = objInput.value;
      state.goalDraftDirty = true;
      const dirtyPill = $('goal-draft-dirty-pill');
      if (dirtyPill) dirtyPill.classList.remove('hidden');
      const approveBtn = $('btn-goal-approve');
      if (approveBtn) approveBtn.disabled = true;
    });

    const delivInput = el('input', {
      type: 'text',
      value: node.deliverable,
      placeholder: '预期交付物（如 JSON 摘要 / 新增测试文件）',
    });
    delivInput.addEventListener('input', () => {
      node.deliverable = delivInput.value;
      state.goalDraftDirty = true;
      const dirtyPill = $('goal-draft-dirty-pill');
      if (dirtyPill) dirtyPill.classList.remove('hidden');
      const approveBtn = $('btn-goal-approve');
      if (approveBtn) approveBtn.disabled = true;
    });

    const scopeInput = el('input', {
      type: 'text',
      value: (node.scopeHints ?? []).join(', '),
      placeholder: '可选路径围栏（逗号分隔，如 src/core/foo.ts, test/foo.test.ts）',
      class: 'mono',
    });
    scopeInput.addEventListener('input', () => {
      node.scopeHints = parseLinesOrComma(scopeInput.value);
      state.goalDraftDirty = true;
      const dirtyPill = $('goal-draft-dirty-pill');
      if (dirtyPill) dirtyPill.classList.remove('hidden');
      const approveBtn = $('btn-goal-approve');
      if (approveBtn) approveBtn.disabled = true;
    });

    // Dependencies multi-checkboxes
    const otherNodes = draftNodes.filter((_, oi) => oi !== idx && _.nodeKey);
    const depBox = el('div', { class: 'goal-dep-checks' });
    if (otherNodes.length === 0) {
      depBox.appendChild(el('span', { class: 'muted', text: '无其他可选前置节点' }));
    } else {
      for (const other of otherNodes) {
        const cb = el('input', { type: 'checkbox', checked: node.dependsOn.includes(other.nodeKey) });
        cb.addEventListener('change', () => {
          if (cb.checked) {
            if (!node.dependsOn.includes(other.nodeKey)) node.dependsOn.push(other.nodeKey);
          } else {
            node.dependsOn = node.dependsOn.filter((d) => d !== other.nodeKey);
            if (node.dependsOn.length === 0) {
              node.contextMode = 'isolated';
              ctxSelect.value = 'isolated';
            }
          }
          markDirtyAndRefreshDag();
        });
        depBox.appendChild(
          el('label', { class: 'goal-dep-chip' }, [cb, el('span', { class: 'mono', text: other.nodeKey })]),
        );
      }
    }

    card.appendChild(
      el('div', { class: 'goal-editor-card-head' }, [
        el('strong', { text: `#${idx + 1} ${node.nodeKey || '(未设 key)'}` }),
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-sm',
          text: '删除',
          onClick: () => {
            const removedKey = node.nodeKey;
            draftNodes.splice(idx, 1);
            if (removedKey) {
              for (const other of draftNodes) {
                other.dependsOn = other.dependsOn.filter((d) => d !== removedKey);
              }
            }
            state.goalDraftDirty = true;
            renderGoalDetail();
          },
        }),
      ]),
    );

    card.appendChild(
      el('div', { class: 'goal-editor-grid-4' }, [
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Node Key' }), keyInput]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '子目标标题' }), titleInput]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '执行 Harness' }), harnessSelect]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '降级备选 Harness' }), fallbackSelect]),
      ]),
    );

    card.appendChild(
      el('div', { class: 'goal-editor-grid-4' }, [
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '产出模式' }), outputSelect]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '关键度' }), critSelect]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '上下文隔离' }), ctxSelect]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '验收口径' }), accSelect]),
      ]),
    );

    card.appendChild(
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '执行目标 / 指令' }), objInput]),
    );

    card.appendChild(
      el('div', { class: 'form-grid-2' }, [
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '预期交付物' }), delivInput]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '路径提示 (scopeHints)' }), scopeInput]),
      ]),
    );

    card.appendChild(
      el('div', { class: 'field' }, [el('span', { class: 'field-label', text: '前置依赖 (dependsOn)' }), depBox]),
    );

    section.appendChild(card);
  });

  return section;
}

export function renderGoalsList() {
  const box = $('goals-list');
  if (!box) return;
  clear(box);

  const goals = getFilteredGoals();
  if (goals.length === 0) {
    box.appendChild(
      el('div', { class: 'empty-state' }, [
        el('h3', { text: '暂无目标团队' }),
        el('p', { class: 'muted', text: '点击右上角「+ 新建目标」，输入高层目标由 Commander 拆解成并行 DAG 子目标团队。' }),
      ]),
    );
    return;
  }

  for (const g of goals) {
    const c = g.node_counts ?? { total: 0, succeeded: 0, degraded: 0, failed: 0, blocked: 0, running: 0 };
    const progressParts = [`${c.succeeded}/${c.total} 完成`];
    if (c.running > 0) progressParts.push(`${c.running} 运行`);
    if (c.degraded > 0) progressParts.push(`${c.degraded} 降级`);
    if (c.failed > 0) progressParts.push(`${c.failed} 失败`);
    if (c.blocked > 0) progressParts.push(`${c.blocked} 阻塞`);

    const item = el(
      'button',
      {
        type: 'button',
        class: `task-item${state.selectedGoalId === g.id ? ' active' : ''}`,
        dataset: { goalId: g.id },
        onClick: () => void loadGoalDetail(g.id),
      },
      [
        el('div', { class: 'task-item-top' }, [
          el('span', { class: 'task-item-title', text: g.title }),
          stateBadge(g.state),
        ]),
        el('div', { class: 'task-item-meta' }, [
          el('span', { text: g.project_name }),
          el('span', { class: 'mono', text: `v${g.version}` }),
          el('span', { class: 'mono', text: progressParts.join(' · ') }),
        ]),
      ],
    );
    box.appendChild(item);
  }
}

export function renderGoalDetail() {
  const panel = $('goal-detail-panel');
  if (!panel) return;
  clear(panel);

  const detail = state.goalDetail;
  if (!detail || !detail.goal || detail.goal.id !== state.selectedGoalId) {
    panel.appendChild(
      el('div', { class: 'empty-state' }, [
        el('h3', { text: '选择一个目标团队' }),
        el('p', { class: 'muted', text: '从左侧选择目标查看 DAG 拓扑、微调子目标蓝图、观察并发进度，或点击右上角「+ 新建目标」。' }),
      ]),
    );
    return;
  }

  const goal = detail.goal;
  const editable = isEditableGoalState(goal.state);
  if (editable) {
    syncGoalDraftFromDetail(detail, false);
  }

  const container = el('div', { class: 'panel-body stack-lg' });

  // Top Header + Meta
  const actionRow = el('div', { class: 'row-inline' });

  if (editable) {
    actionRow.appendChild(
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        dataset: { action: 'goal-plan' },
        text: detail.nodes.length > 0 ? '反馈重拆' : '生成蓝图',
        onClick: () => openReplanModal(detail, syncGoalDraftFromDetail),
      }),
    );

    const saveBtn = el('button', {
      type: 'button',
      class: 'btn btn-secondary btn-sm',
      dataset: { action: 'goal-save-blueprint' },
      text: '保存微调',
      disabled: !(state.goalDraftNodes && state.goalDraftNodes.length > 0),
      onClick: async () => {
        saveBtn.disabled = true;
        try {
          const payloadNodes = (state.goalDraftNodes ?? []).map((n) => ({
            nodeKey: n.nodeKey.trim(),
            title: n.title.trim(),
            objective: n.objective.trim(),
            deliverable: n.deliverable.trim(),
            outputMode: n.outputMode,
            criticality: n.criticality,
            contextMode: n.contextMode,
            dependsOn: n.dependsOn,
            harnessId: n.harnessId,
            fallbackHarnessId: n.fallbackHarnessId || null,
            acceptanceKind: n.acceptanceKind,
            scopeHints: n.scopeHints,
          }));
          const wallMin = Number(state.goalDraftWallMin);
          const maxWallMs = wallMin === 0 ? 0 : Math.max(60_000, Math.round((wallMin || 120) * 60_000));
          const costStr = String(state.goalDraftMaxCostUsd ?? '').trim();
          const maxCostMicroUsd = costStr !== '' && Number(costStr) > 0 ? Math.round(Number(costStr) * 1_000_000) : null;
          const updated = await api(`/api/v1/goals/${encodeURIComponent(goal.id)}/blueprint`, {
            method: 'POST',
            body: {
              version: goal.version,
              budget: {
                goalMaxSlots: Number(state.goalDraftBudgetSlots ?? goal.budget.goalMaxSlots),
                maxWallMs,
                maxCostMicroUsd,
              },
              nodes: payloadNodes,
            },
          });
          state.goalDetail = updated;
          syncGoalDraftFromDetail(updated, true);
          toast(`蓝图已保存（v${updated.goal.version}）`, 'ok');
          await loadOverview({ quiet: true });
          renderGoalDetail();
        } catch (err) {
          toast(err.message || '保存蓝图失败', 'danger');
          saveBtn.disabled = false;
        }
      },
    });
    actionRow.appendChild(saveBtn);

    if (goal.state === 'awaiting_approval') {
      const approveBtn = el('button', {
        id: 'btn-goal-approve',
        type: 'button',
        class: 'btn btn-primary btn-sm',
        dataset: { action: 'goal-approve' },
        text: '批准并启动团队',
        disabled: detail.nodes.length === 0 || Boolean(state.goalDraftDirty),
        onClick: async () => {
          approveBtn.disabled = true;
          try {
            const updated = await api(`/api/v1/goals/${encodeURIComponent(goal.id)}/approve`, {
              method: 'POST',
              body: { version: goal.version },
            });
            state.goalDetail = updated;
            state.goalDraftDirty = false;
            toast('目标团队已批准并开始并发调度', 'ok');
            await loadOverview({ quiet: true });
            renderGoalDetail();
          } catch (err) {
            toast(err.message || '启动失败', 'danger');
            approveBtn.disabled = false;
          }
        },
      });
      actionRow.appendChild(approveBtn);
    }
  }

  if (goal.state === 'running' || goal.state === 'reducing') {
    actionRow.appendChild(
      el('button', {
        type: 'button',
        class: 'btn btn-danger btn-sm',
        dataset: { action: 'goal-stop' },
        text: '停止全部',
        onClick: async () => {
          try {
            const updated = await api(`/api/v1/goals/${encodeURIComponent(goal.id)}/stop`, {
              method: 'POST',
              body: {},
            });
            state.goalDetail = updated;
            toast('已停止目标团队', 'ok');
            await loadOverview({ quiet: true });
            renderGoalDetail();
          } catch (err) {
            toast(err.message || '停止目标失败', 'danger');
          }
        },
      }),
    );
  }

  if (goal.state === 'review_required' || goal.state === 'partial_failed') {
    const needsAdj = goal.verdict === 'amber' || goal.verdict === 'red' || !goal.verdict;
    actionRow.appendChild(
      el('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm',
        dataset: { action: 'goal-accept' },
        text: needsAdj ? '裁决并验收汇总' : '验收汇总',
        onClick: async () => {
          if (needsAdj) {
            openAcceptGoalModal(detail);
            return;
          }
          try {
            const updated = await api(`/api/v1/goals/${encodeURIComponent(goal.id)}/accept`, {
              method: 'POST',
              body: { decidedBy: 'owner' },
            });
            state.goalDetail = updated;
            toast('目标团队已标记验收完成', 'ok');
            await loadOverview({ quiet: true });
            renderGoalDetail();
          } catch (err) {
            toast(err.message || '验收失败', 'danger');
          }
        },
      }),
    );
  }

  actionRow.appendChild(
    el('button', {
      type: 'button',
      class: 'btn btn-ghost btn-sm',
      text: '刷新',
      onClick: () => void loadGoalDetail(goal.id),
    }),
  );

  const usage = detail.budgetUsage;
  const totalTcs = Number(usage.totalToolCalls ?? 0);
  const totalIn = Number(usage.totalTokenIn ?? 0);
  const totalOut = Number(usage.totalTokenOut ?? 0);

  container.appendChild(
    el('div', { class: 'goal-detail-header' }, [
      el('div', { class: 'stack-xs' }, [
        el('div', { class: 'row-inline' }, [
          el('h3', { text: goal.title }),
          stateBadge(goal.state),
          goal.verdict ? truthVerdictBadge(goal.verdict, null, null) : null,
          el('span', { class: 'badge badge-neutral mono', text: `v${goal.version}` }),
          totalTcs >= 120
            ? el('span', { class: 'badge badge-usage-danger mono', text: `⚠ 累计 ${totalTcs} tool calls` })
            : totalTcs >= 60
              ? el('span', { class: 'badge badge-usage-warn mono', text: `累计 ${totalTcs} calls` })
              : null,
          Number(usage.unknownUsageCount ?? 0) > 0
            ? el('span', { class: 'badge badge-warn mono', text: `⚠ ${usage.unknownUsageCount} 次用量未知` })
            : null,
        ]),
        el('div', { class: 'muted mono goal-meta-line' }, [
          `${goal.project_name} · base ${shortSha(goal.base_sha)} · 并发槽 ${usage.activeSlots}/${goal.budget.goalMaxSlots} · 节点 ${usage.nodeCount}/${goal.budget.maxNodes} · 时长上限 ${formatWallBudget(goal.budget.maxWallMs)}`,
          usage.elapsedMs > 0 ? ` · 已耗时 ${formatDuration(usage.elapsedMs)}` : '',
          totalTcs > 0 ? ` · calls ${totalTcs}` : '',
          totalIn > 0 ? ` · tok ${formatCountShort(totalIn)}/${formatCountShort(totalOut)}` : '',
          usage.promptCacheHitTokens !== null && usage.promptCacheHitTokens !== undefined
            ? ` · cache hit ${formatCountShort(usage.promptCacheHitTokens)}${usage.promptCacheMissTokens !== null && usage.promptCacheMissTokens !== undefined ? ` / miss ${formatCountShort(usage.promptCacheMissTokens)}` : ''}${usage.cacheWriteTokens !== null && usage.cacheWriteTokens !== undefined ? ` / write ${formatCountShort(usage.cacheWriteTokens)}` : ''}`
            : '',
          usage.totalCostMicroUsd > 0 ? ` · 费用 ${formatCostUsd(usage.totalCostMicroUsd, usage.hasContextDeltaEstimate)}` : '',
          goal.budget.maxCostMicroUsd ? ` (上限 ${formatCostUsd(goal.budget.maxCostMicroUsd)})` : '',
          ` · 创建于 ${formatTime(goal.created_at)}`,
        ]),
      ]),
      actionRow,
    ]),
  );

  container.appendChild(el('p', { class: 'goal-objective-box', text: goal.objective }));

  if (goal.dispatch_paused === 1) {
    container.appendChild(
      el('div', {
        class: 'banner banner-warn',
        text: goal.state === 'halted_budget'
          ? '⛔ 预算已耗尽（非退还语义），已禁用直接续跑/重跑。请查看下方「停机交接单」：可对已有检查点执行独立验真、确认有效产物继续或导出完整报告。'
          : '⚠️ 已触发主线失败 / 安全拒绝，派发器已暂停新节点调度。请在下方对异常节点执行「重跑」或「跳过」后继续。',
      }),
    );
  }
  if (goal.error) {
    container.appendChild(el('div', { class: 'banner banner-danger', text: `错误: ${goal.error}` }));
  }

  // SVG DAG Topology Board
  const dagHolder = el('div', { id: 'goal-dag-holder' });
  if (editable) {
    const draftNodes = state.goalDraftNodes ?? [];
    const layers = computeDraftLayers(draftNodes);
    const previewNodes = draftNodes.map((n) => ({
      key: n.nodeKey || 'unnamed',
      title: n.title,
      layer: layers[n.nodeKey] ?? 0,
      dependsOnKeys: n.dependsOn,
      state: 'pending',
      criticality: n.criticality,
      outputMode: n.outputMode,
      harnessId: n.harnessId,
      taskId: null,
      truthVerdict: null,
    }));
    dagHolder.appendChild(buildDagBoard(previewNodes, true));
  } else {
    const runtimeNodes = detail.nodes.map((n) => ({
      key: n.node_key,
      title: n.title,
      layer: n.layer,
      dependsOnKeys: n.dependsOnKeys,
      state: n.state,
      criticality: n.criticality,
      outputMode: n.output_mode,
      harnessId: n.harness_id,
      taskId: n.task_id,
      truthVerdict: n.truthVerdict,
    }));
    dagHolder.appendChild(buildDagBoard(runtimeNodes, false));
  }
  container.appendChild(dagHolder);

  // Anti-anchoring & structural blueprint warnings (amber alert)
  const warnHolder = el('div', { id: 'goal-blueprint-warn-holder' });
  const initialWarnings = editable
    ? computeDraftBlueprintWarnings(state.goalDraftNodes ?? [], state.overview?.harnesses ?? [])
    : (detail.blueprintWarnings ?? []);
  const warnBanner = renderBlueprintWarningsBanner(initialWarnings);
  if (warnBanner) warnHolder.appendChild(warnBanner);
  container.appendChild(warnHolder);

  // v1.2-a: Reduce merge / conflict resolution / total truth / delivery bar
  if (!editable) {
    const deliverySection = renderGoalDeliverySection(detail);
    if (deliverySection) container.appendChild(deliverySection);
  }

  // Body: Blueprint editor (draft/awaiting) OR runtime node cards
  if (editable) {
    container.appendChild(renderBlueprintEditor(detail));
  } else {
    container.appendChild(renderRuntimeNodes(detail));
  }

  // Final aggregated Markdown report (full un-truncated + copy & .md download!)
  const hasAnyArtifact = detail.nodes.some((n) => n.artifact_text && n.artifact_text.trim());
  if (goal.summary_markdown || hasAnyArtifact) {
    const summaryText = goal.summary_markdown || '';
    container.appendChild(
      el('div', { class: 'stack-xs' }, [
        el('div', { class: 'goal-section-head' }, [
          el('h4', {
            text: summaryText
              ? `团队汇总报告（${summaryText.length.toLocaleString()} 字 · 支持导出完整全文）`
              : '团队汇总报告（可导出当前已产出全文）',
          }),
          el('div', { class: 'row-inline' }, [
            summaryText
              ? el('button', {
                  type: 'button',
                  class: 'btn btn-secondary btn-sm',
                  dataset: { action: 'goal-copy-summary' },
                  text: '复制报告',
                  onClick: async () => {
                    try {
                      await navigator.clipboard.writeText(summaryText);
                      toast('已复制汇总报告到剪贴板', 'ok');
                    } catch {
                      toast('剪贴板不可用，请点击「下载 .md」导出', 'danger');
                    }
                  },
                })
              : null,
            el('button', {
              type: 'button',
              class: 'btn btn-primary btn-sm',
              dataset: { action: 'goal-download-summary' },
              text: '下载完整 .md',
              onClick: () => void downloadGoalSummaryMarkdown(goal.id),
            }),
          ]),
        ]),
        summaryText ? el('pre', { class: 'goal-summary-box', text: summaryText }) : null,
      ]),
    );
  }

  panel.appendChild(container);
}

export function renderGoalsView() {
  renderGoalsList();
  renderGoalDetail();
}

export function openNewGoalModal() {
  openNewGoalDialog(syncGoalDraftFromDetail);
}
