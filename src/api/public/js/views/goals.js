// Multi-Agent Goal Team view (v1.1-a):
// - Strict CSP compliant (zero inline style="...", zero innerHTML, DOM via textContent + SVG createElementNS)
// - Layered inline SVG DAG topology board with click-to-drilldown into Workbench task detail
// - Lightweight inline blueprint editor (drafting / awaiting_approval) with optimistic lock version
// - Runtime node status cards with retry / skip recovery & report summary display

import { api } from '../api.js';
import {
  $,
  clear,
  el,
  formatCostUsd,
  formatDuration,
  formatTime,
  parseLinesOrComma,
  pricingTierBadge,
  shortSha,
  stateBadge,
  toast,
  truthVerdictBadge,
} from '../dom.js';
import { hooks, state } from '../state.js';
import { getFilteredGoals, loadGoalDetail, loadOverview, loadTaskDetail } from '../store.js';
import {
  buildSortedHarnessOptions,
  getDefaultHarnessId,
  getSortedHarnesses,
  openConfirmArtifactModal,
  openForkNodeModal,
  openNewGoalModal as openNewGoalDialog,
  openNodeExperimentModal,
  openReplanModal,
  openResumeNodeModal,
  openRetryNodeModal,
} from './goals-modals.js';
import { renderGoalDeliverySection } from './goals-delivery.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

const NODE_STATE_LABELS = {
  pending: '待就绪',
  ready: '已就绪',
  running: '执行中',
  retrying: '重试中',
  succeeded: '已完成',
  degraded: '已降级',
  failed: '失败',
  blocked: '已阻塞',
  blocked_safety: '安全阻塞',
  skipped: '已跳过',
};

const FAILURE_CATEGORY_LABELS = {
  transient: '瞬时故障 (transient)',
  truth_failed: '真值未过 (truth_failed)',
  conflict: '合并冲突 (conflict)',
  safety_denied: '安全拒绝 (safety_denied · 禁止重试)',
  budget_or_cancelled: '预算/取消 (budget_or_cancelled · 禁止重试)',
};

function svgEl(tag, attrs = {}, text = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined) continue;
    node.setAttribute(k, String(v));
  }
  if (text !== null && text !== undefined) {
    node.textContent = String(text);
  }
  return node;
}

function truncateText(text, maxLen) {
  const s = String(text ?? '');
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1))}…`;
}

function isEditableGoalState(goalState) {
  return goalState === 'drafting' || goalState === 'awaiting_approval';
}

function isRetryableGoalState(goalState) {
  return ['running', 'partial_failed', 'conflict_escalated', 'review_required', 'halted_budget'].includes(goalState);
}

function findHarnessObj(harnessId) {
  return (state.overview?.harnesses ?? []).find((h) => h.harnessId === harnessId) ?? null;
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

function computeDraftLayers(draftNodes) {
  const keyToNode = new Map();
  for (const n of draftNodes) {
    if (n.nodeKey) keyToNode.set(n.nodeKey, n);
  }
  const memo = new Map();
  const visiting = new Set();
  function depth(key) {
    if (memo.has(key)) return memo.get(key);
    if (visiting.has(key)) return 0; // cycle tolerated for preview; backend validates 422 on save
    visiting.add(key);
    const node = keyToNode.get(key);
    let maxParent = -1;
    if (node) {
      for (const dep of node.dependsOn ?? []) {
        if (dep !== key && keyToNode.has(dep)) {
          maxParent = Math.max(maxParent, depth(dep));
        }
      }
    }
    visiting.delete(key);
    const layer = maxParent + 1;
    memo.set(key, layer);
    return layer;
  }
  const out = {};
  for (const n of draftNodes) {
    out[n.nodeKey] = depth(n.nodeKey);
  }
  return out;
}

function buildDagBoard(nodes, isPreview) {
  const wrap = el('div', { class: 'goal-dag-section' });
  const head = el('div', { class: 'goal-section-head' }, [
    el('h4', { text: isPreview ? 'DAG 拓扑预览（实时映射下方蓝图）' : 'DAG 执行拓扑板（点击已派发节点下钻任务详情）' }),
    el('div', { class: 'goal-dag-legend' }, [
      el('span', { class: 'goal-legend-item' }, [el('span', { class: 'goal-dot state-pending' }), '待执行']),
      el('span', { class: 'goal-legend-item' }, [el('span', { class: 'goal-dot state-running' }), '执行中']),
      el('span', { class: 'goal-legend-item' }, [el('span', { class: 'goal-dot state-succeeded' }), '已完成']),
      el('span', { class: 'goal-legend-item' }, [el('span', { class: 'goal-dot state-degraded' }), '降级']),
      el('span', { class: 'goal-legend-item' }, [el('span', { class: 'goal-dot state-failed' }), '失败']),
      el('span', { class: 'goal-legend-item' }, [el('span', { class: 'goal-dot state-blocked_safety' }), '安全阻塞']),
    ]),
  ]);
  wrap.appendChild(head);

  if (!nodes || nodes.length === 0) {
    wrap.appendChild(
      el('div', { class: 'goal-dag-empty muted', text: '暂无子目标节点。点击上方「生成蓝图」由 Commander 自动拆解，或在下方「+ 添加子目标」手工构建 DAG。' }),
    );
    return wrap;
  }

  // Group nodes by topological layer
  const columns = new Map();
  let maxLayer = 0;
  for (const n of nodes) {
    const layer = typeof n.layer === 'number' ? n.layer : 0;
    maxLayer = Math.max(maxLayer, layer);
    if (!columns.has(layer)) columns.set(layer, []);
    columns.get(layer).push(n);
  }

  const NODE_W = 204;
  const NODE_H = 74;
  const COL_GAP = 64;
  const ROW_GAP = 22;
  const PAD_X = 24;
  const PAD_Y = 28;

  let maxRows = 1;
  for (const col of columns.values()) {
    maxRows = Math.max(maxRows, col.length);
  }

  const svgW = Math.max(520, PAD_X * 2 + (maxLayer + 1) * NODE_W + maxLayer * COL_GAP);
  const svgH = Math.max(150, PAD_Y * 2 + maxRows * NODE_H + (maxRows - 1) * ROW_GAP + 14);

  const svg = svgEl('svg', {
    class: 'goal-svg',
    viewBox: `0 0 ${svgW} ${svgH}`,
    width: svgW,
    height: svgH,
    role: 'img',
    'aria-label': '目标团队子目标依赖 DAG 拓扑图',
  });

  // Arrowhead markers
  const defs = svgEl('defs');
  const makeMarker = (id, cls) => {
    const m = svgEl('marker', {
      id,
      viewBox: '0 0 10 10',
      refX: '9',
      refY: '5',
      markerWidth: '6',
      markerHeight: '6',
      orient: 'auto-start-reverse',
    });
    m.appendChild(svgEl('path', { d: 'M 0 1.5 L 10 5 L 0 8.5 z', class: cls }));
    return m;
  };
  defs.appendChild(makeMarker('goal-arrow-default', 'goal-arrow-head'));
  defs.appendChild(makeMarker('goal-arrow-ok', 'goal-arrow-head is-ok'));
  defs.appendChild(makeMarker('goal-arrow-blocked', 'goal-arrow-head is-blocked'));
  svg.appendChild(defs);

  // Layer header labels & compute exact node centers
  const posByKey = new Map();
  for (let l = 0; l <= maxLayer; l += 1) {
    const col = columns.get(l) ?? [];
    const x = PAD_X + l * (NODE_W + COL_GAP);
    svg.appendChild(
      svgEl('text', { x: x + NODE_W / 2, y: 16, 'text-anchor': 'middle', class: 'goal-svg-layer-label' }, `Layer ${l}`),
    );
    const colH = col.length * NODE_H + Math.max(0, col.length - 1) * ROW_GAP;
    const startY = PAD_Y + (svgH - PAD_Y * 2 - colH) / 2;
    col.forEach((n, idx) => {
      const y = startY + idx * (NODE_H + ROW_GAP);
      posByKey.set(n.key, { x, y, node: n });
    });
  }

  // Draw cubic Bezier dependency edges first (behind nodes)
  const edgeGroup = svgEl('g', { class: 'goal-svg-edges' });
  for (const n of nodes) {
    const dst = posByKey.get(n.key);
    if (!dst) continue;
    for (const depKey of n.dependsOnKeys ?? []) {
      const src = posByKey.get(depKey);
      if (!src) continue;
      const x1 = src.x + NODE_W;
      const y1 = src.y + NODE_H / 2;
      const x2 = dst.x;
      const y2 = dst.y + NODE_H / 2;
      const dx = Math.max(28, (x2 - x1) * 0.45);
      const pathD = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      const srcState = src.node.state;
      let edgeCls = 'goal-svg-edge';
      let marker = 'url(#goal-arrow-default)';
      if (srcState === 'succeeded') {
        edgeCls += ' is-ok';
        marker = 'url(#goal-arrow-ok)';
      } else if (srcState === 'failed' || srcState === 'blocked' || srcState === 'blocked_safety') {
        edgeCls += ' is-blocked';
        marker = 'url(#goal-arrow-blocked)';
      } else if (n.criticality === 'optional') {
        edgeCls += ' is-optional';
      }
      edgeGroup.appendChild(svgEl('path', { d: pathD, class: edgeCls, 'marker-end': marker }));
    }
  }
  svg.appendChild(edgeGroup);

  // Draw nodes
  const nodeGroup = svgEl('g', { class: 'goal-svg-nodes' });
  for (const n of nodes) {
    const pos = posByKey.get(n.key);
    if (!pos) continue;
    const nodeState = n.state || 'pending';
    const clickable = Boolean(n.taskId);
    const g = svgEl('g', {
      class: `goal-svg-node state-${nodeState} crit-${n.criticality}${clickable ? ' is-clickable' : ''}`,
      'data-node-key': n.key,
    });
    if (clickable) {
      g.setAttribute('tabindex', '0');
      g.setAttribute('role', 'button');
      g.setAttribute('aria-label', `查看子目标 ${n.title} 对应的任务详情`);
      const openTask = () => {
        hooks.switchView('workbench');
        void loadTaskDetail(n.taskId);
      };
      g.addEventListener('click', openTask);
      g.addEventListener('keydown', (evt) => {
        if (evt.key === 'Enter' || evt.key === ' ') {
          evt.preventDefault();
          openTask();
        }
      });
    }

    g.appendChild(
      svgEl('rect', {
        x: pos.x,
        y: pos.y,
        width: NODE_W,
        height: NODE_H,
        rx: 9,
        ry: 9,
        class: 'goal-svg-rect',
      }),
    );

    const critLabel = n.criticality === 'optional' ? '支线' : '主线';
    const modeLabel = n.outputMode === 'artifact' ? '产物' : '代码';
    g.appendChild(
      svgEl('text', { x: pos.x + 11, y: pos.y + 18, class: 'goal-svg-key' }, truncateText(n.key, 15)),
    );
    g.appendChild(
      svgEl('text', { x: pos.x + NODE_W - 11, y: pos.y + 18, 'text-anchor': 'end', class: 'goal-svg-tag' }, `${critLabel}·${modeLabel}`),
    );
    g.appendChild(
      svgEl('text', { x: pos.x + 11, y: pos.y + 41, class: 'goal-svg-title' }, truncateText(n.title || '(未命名)', 20)),
    );
    const truthDot = n.truthVerdict === 'green' ? '🟢 ' : n.truthVerdict === 'red' ? '🔴 ' : n.truthVerdict === 'amber' ? '🟡 ' : '';
    const stateText = isPreview ? '待批准' : (NODE_STATE_LABELS[nodeState] ?? nodeState);
    g.appendChild(
      svgEl('text', { x: pos.x + 11, y: pos.y + 60, class: 'goal-svg-meta' }, `${truthDot}${stateText}`),
    );
    g.appendChild(
      svgEl('text', { x: pos.x + NODE_W - 11, y: pos.y + 60, 'text-anchor': 'end', class: 'goal-svg-meta' }, truncateText(n.harnessId || '—', 14)),
    );

    nodeGroup.appendChild(g);
  }
  svg.appendChild(nodeGroup);

  const scrollBox = el('div', { class: 'goal-dag-wrap' }, [svg]);
  wrap.appendChild(scrollBox);
  return wrap;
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
    ctxSelect.value = node.contextMode;
    ctxSelect.addEventListener('change', () => {
      node.contextMode = ctxSelect.value;
      state.goalDraftDirty = true;
      const dirtyPill = $('goal-draft-dirty-pill');
      if (dirtyPill) dirtyPill.classList.remove('hidden');
      const approveBtn = $('btn-goal-approve');
      if (approveBtn) approveBtn.disabled = true;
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

function renderRuntimeNodes(detail) {
  const goal = detail.goal;
  const canRecover = isRetryableGoalState(goal.state);
  const allowDirectResume = detail.stopHandoff
    ? detail.stopHandoff.allowDirectResume
    : !(goal.state === 'halted_budget' || detail.budgetUsage?.budgetExhausted);
  const enabledHarnessCount = getSortedHarnesses().filter((h) => h.enabled).length;
  const section = el('div', { class: 'stack-sm' }, [
    el('div', { class: 'goal-section-head' }, [
      el('h4', { text: `子目标执行明细与 6 合 1 恢复动作箱（${detail.nodes.length}）` }),
      el('span', { class: 'muted text-sm', text: '1 节点 = 1 持久化任务；工作台验收 / 续跑 / 分叉 / 实验选胜者自动回流推进' }),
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
    const verifiableRunId = node.latest_run_id && (node.result_tree_sha || runs.some((r) => r.id === node.latest_run_id && r.resultTreeSha) || ckpts.some((c) => c.runId === node.latest_run_id))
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
              renderGoalDetail();
            } catch (err) {
              toast(err.message || '跳过节点失败', 'danger');
            }
          },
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

    const badges = el('div', { class: 'row-inline' }, [
      stateBadge(node.state),
      el('span', {
        class: `badge ${node.criticality === 'optional' ? 'badge-neutral' : 'badge-info'}`,
        text: node.criticality === 'optional' ? '支线 optional' : '主线 critical',
      }),
      el('span', { class: 'badge badge-neutral mono', text: node.output_mode }),
      el('span', { class: 'badge badge-neutral mono', text: node.context_mode }),
      el('span', { class: 'badge badge-neutral mono', text: node.harness_id }),
      harnessObj ? pricingTierBadge(harnessObj) : null,
      tcBadge,
      tokBadge,
      truthVerdictBadge(node.truthVerdict, node.truthPassed, node.truthTotal),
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
    actionRow.appendChild(
      el('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm',
        dataset: { action: 'goal-accept' },
        text: '验收汇总',
        onClick: async () => {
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
