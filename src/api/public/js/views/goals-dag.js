// Layered inline SVG DAG topology board extracted from `goals.js` (v2.0-b).
// Strict CSP compliant: zero inline style="...", zero innerHTML; uses createElementNS + textContent.

import { el } from '../dom.js';
import { hooks } from '../state.js';
import { loadTaskDetail } from '../store.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export const NODE_STATE_LABELS = {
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

export const FAILURE_CATEGORY_LABELS = {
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

export function computeDraftLayers(draftNodes) {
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

export function computeDraftBlueprintWarnings(draftNodes, harnesses) {
  const keyToNode = new Map();
  for (const n of draftNodes) {
    if (n.nodeKey) keyToNode.set(n.nodeKey, n);
  }
  const familyById = new Map(
    (harnesses ?? []).map((h) => [
      h.harnessId,
      typeof h.policy?.modelFamily === 'string' && h.policy.modelFamily.trim()
        ? h.policy.modelFamily.trim().toLowerCase()
        : null,
    ]),
  );
  const warnings = [];
  for (const n of draftNodes) {
    const ups = (n.dependsOn ?? []).map((k) => keyToNode.get(k)).filter(Boolean);
    if (ups.length === 0) continue;
    if (n.criticality === 'critical' && ups.every((u) => u.criticality === 'optional')) {
      const keys = ups.map((u) => u.nodeKey);
      warnings.push({
        code: 'critical_all_optional_upstream',
        severity: 'amber',
        nodeKey: n.nodeKey,
        message: `主线节点 [${n.nodeKey}] 的全部上游依赖（${keys.join(', ')}）均为 optional 支线；若支线失败，主线仍会在缺失上游产物的情况下启动。`,
      });
    }
    if (n.contextMode === 'blind-diff') {
      const rFam = familyById.get(n.harnessId) ?? null;
      const same = ups.filter((u) => {
        const uFam = familyById.get(u.harnessId) ?? null;
        return !rFam || !uFam || rFam === uFam;
      });
      if (same.length > 0) {
        const keys = same.map((u) => u.nodeKey);
        warnings.push({
          code: 'blind_diff_same_model_family',
          severity: 'amber',
          nodeKey: n.nodeKey,
          message: `盲审节点 [${n.nodeKey}]（${n.harnessId}: ${rFam ?? '未声明 modelFamily'}）与上游（${keys.join(', ')}）同源或缺少 modelFamily，无法保证异构盲审。`,
        });
      }
    }
  }
  return warnings;
}

export function buildDagBoard(nodes, isPreview) {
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
    g.appendChild(svgEl('text', { x: pos.x + 11, y: pos.y + 18, class: 'goal-svg-key' }, truncateText(n.key, 15)));
    g.appendChild(svgEl('text', { x: pos.x + NODE_W - 11, y: pos.y + 18, 'text-anchor': 'end', class: 'goal-svg-tag' }, `${critLabel}·${modeLabel}`));
    g.appendChild(svgEl('text', { x: pos.x + 11, y: pos.y + 41, class: 'goal-svg-title' }, truncateText(n.title || '(未命名)', 20)));
    const truthDot = n.truthVerdict === 'green' ? '🟢 ' : n.truthVerdict === 'red' ? '🔴 ' : n.truthVerdict === 'amber' ? '🟡 ' : '';
    const stateText = isPreview ? '待批准' : (NODE_STATE_LABELS[nodeState] ?? nodeState);
    g.appendChild(svgEl('text', { x: pos.x + 11, y: pos.y + 60, class: 'goal-svg-meta' }, `${truthDot}${stateText}`));
    g.appendChild(svgEl('text', { x: pos.x + NODE_W - 11, y: pos.y + 60, 'text-anchor': 'end', class: 'goal-svg-meta' }, truncateText(n.harnessId || '—', 14)));

    nodeGroup.appendChild(g);
  }
  svg.appendChild(nodeGroup);

  wrap.appendChild(el('div', { class: 'goal-dag-wrap' }, [svg]));
  return wrap;
}
