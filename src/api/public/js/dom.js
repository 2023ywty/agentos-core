// Safe DOM construction, formatting helpers, badges, toast, and modal primitives.
// Strict CSP compliant: textContent only, zero innerHTML, zero inline styles/handlers.

import { DOC_EXTS } from './constants.js';

export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') {
      node.className = v;
    } else if (k === 'text') {
      node.textContent = String(v);
    } else if (k === 'dataset') {
      for (const [dk, dv] of Object.entries(v)) {
        if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
      }
    } else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (typeof v === 'boolean') {
      if (v) node.setAttribute(k, '');
    } else {
      node.setAttribute(k, String(v));
    }
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

export function $(id) {
  return typeof document !== 'undefined' ? document.getElementById(id) : null;
}

export function makeIdempotencyKey(prefix = 'ui') {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return `${prefix}:${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}:${Date.now()}-${Math.random().toString(16).slice(2, 12)}`;
}

export function shortSha(sha) {
  return sha ? String(sha).slice(0, 10) : '—';
}

export function formatTime(ms) {
  if (!ms) return '—';
  try {
    return new Date(ms).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return String(ms);
  }
}

export function formatDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export function formatRunTokens(run) {
  if (run.token_in === null && run.token_out === null) return '—';
  if (run.token_source === 'context-delta') {
    return `${run.token_in ?? 0} ctx-Δ`;
  }
  return `${run.token_in ?? 0} in / ${run.token_out ?? 0} out`;
}

export function tokenSourceBadge(source) {
  if (!source) return null;
  if (source === 'provider-usage') {
    return el('span', { class: 'badge badge-ok mono', text: 'provider-usage' });
  }
  if (source === 'context-delta') {
    return el('span', { class: 'badge badge-warn mono', text: 'context-delta (窗口增量)' });
  }
  return el('span', { class: 'badge badge-danger mono', text: 'mixed (混合口径)' });
}

export function writeEnforcementBadge(mode) {
  if (!mode) return null;
  if (mode === 'client-fenced') {
    return el('span', { class: 'badge badge-ok', text: 'client-fenced · 宿主写围栏' });
  }
  if (mode === 'container-isolated') {
    return el('span', { class: 'badge badge-ok', text: 'container-isolated · T1 容器强隔离' });
  }
  if (mode === 'readonly-proposal') {
    return el('span', { class: 'badge badge-info', text: 'readonly-proposal · 审批前零写盘' });
  }
  return el('span', { class: 'badge badge-danger', text: 'worktree-only-unverified · 绕过写围栏' });
}

export function sandboxTierBadge(tier) {
  if (!tier) return null;
  if (tier === 'T1-container') {
    return el('span', { class: 'badge badge-info mono', text: 'T1-container' });
  }
  return el('span', { class: 'badge badge-neutral mono', text: 'T0-worktree' });
}

export function formatCountdown(expiresAt) {
  const diff = Math.floor((expiresAt - Date.now()) / 1000);
  if (diff <= 0) return '已过期';
  const m = Math.floor(diff / 60);
  const s = diff % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

export function stateBadge(value) {
  const map = {
    succeeded: ['已完成', 'badge-ok'],
    completed: ['已验收', 'badge-ok'],
    active: ['运行中', 'badge-ok'],
    running: ['执行中', 'badge-info'],
    starting: ['启动中', 'badge-info'],
    queued: ['排队中', 'badge-neutral'],
    paused: ['已暂停', 'badge-neutral'],
    draft: ['草稿', 'badge-neutral'],
    drafting: ['起草中', 'badge-neutral'],
    awaiting_approval: ['待批准', 'badge-warn'],
    reducing: ['汇总中', 'badge-info'],
    conflict_escalated: ['冲突升级', 'badge-danger'],
    partial_failed: ['部分失败', 'badge-danger'],
    halted_budget: ['预算中止', 'badge-danger'],
    ready: ['已就绪', 'badge-info'],
    retrying: ['重试中', 'badge-warn'],
    degraded: ['已降级', 'badge-warn'],
    blocked_safety: ['安全阻塞', 'badge-danger'],
    skipped: ['已跳过', 'badge-neutral'],
    waiting_approval: ['待审批', 'badge-warn'],
    review_required: ['待验收', 'badge-warn'],
    blocked: ['已阻塞', 'badge-warn'],
    interrupted: ['已中断', 'badge-warn'],
    failed: ['失败', 'badge-danger'],
    cancelled: ['已取消', 'badge-neutral'],
    pending: ['待处理', 'badge-warn'],
    consumed: ['已消费', 'badge-ok'],
    rejected: ['已拒绝', 'badge-danger'],
    expired: ['已过期', 'badge-neutral'],
  };
  const [label, cls] = map[value] ?? [String(value || '—'), 'badge-neutral'];
  return el('span', { class: `badge ${cls}`, text: label });
}

export function acceptanceBadge(kind) {
  if (kind === 'byte-review') {
    return el('span', { class: 'badge badge-info', text: 'byte-review · 字节提案' });
  }
  return el('span', { class: 'badge badge-neutral', text: 'evidence-review · 证据验收' });
}

export function evidenceBadge(source) {
  if (source === 'client-executed') {
    return el('span', { class: 'badge badge-ok', text: 'client-executed · 宿主实证' });
  }
  return el('span', { class: 'badge badge-warn', text: 'agent-claimed · Agent 自述' });
}

export function gradeBadge(gradeState) {
  const map = {
    passed: ['PASS', 'badge-ok'],
    failed: ['FAIL', 'badge-danger'],
    error: ['ERROR', 'badge-danger'],
    pending: ['PENDING', 'badge-warn'],
  };
  const [label, cls] = map[gradeState] ?? [String(gradeState || '—'), 'badge-neutral'];
  return el('span', { class: `badge ${cls} mono`, text: label });
}

export function truthVerdictBadge(verdict, passed, total, suppressed = false) {
  if (!verdict) return null;
  const score = typeof passed === 'number' && typeof total === 'number' && total > 0 ? ` ${passed}/${total}` : '';
  if (verdict === 'green') {
    return el('span', {
      class: 'badge badge-ok mono',
      text: `🟢 全绿${score}${suppressed ? ' · 静默' : ''}`,
    });
  }
  if (verdict === 'red') {
    return el('span', { class: 'badge badge-danger mono', text: `🔴 失败${score}` });
  }
  return el('span', {
    class: 'badge badge-warn mono',
    text: total === 0 ? '🟡 未配真值' : `🟡 待复核${score}`,
  });
}

export function inferAcceptance(paths) {
  if (paths.length > 0 && paths.every((p) => {
    const dot = p.lastIndexOf('.');
    return dot !== -1 && DOC_EXTS.has(p.slice(dot).toLowerCase());
  })) {
    return 'byte-review';
  }
  return 'evidence-review';
}

export function parseLinesOrComma(text) {
  return text
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function toast(message, tone = 'default') {
  if (typeof document === 'undefined') return;
  const stack = $('toast-stack');
  if (!stack) return;
  const cls = tone === 'ok' ? 'toast toast-ok' : tone === 'danger' ? 'toast toast-danger' : 'toast';
  const item = el('div', { class: cls, text: message });
  stack.appendChild(item);
  const timer = setTimeout(() => {
    item.remove();
  }, 4200);
  if (typeof timer === 'object' && typeof timer.unref === 'function') timer.unref();
}

let modalDirty = false;
let modalReadOnly = false;
let modalDirtyBound = false;

function dismissModalConfirmBar() {
  const existing = $('modal-confirm-bar');
  if (existing) existing.remove();
}

function showModalConfirmBar() {
  const body = $('modal-body');
  if (!body) return;
  if ($('modal-confirm-bar')) return;
  const bar = el('div', { id: 'modal-confirm-bar', class: 'modal-confirm-bar', role: 'alert' }, [
    el('span', { text: '当前表单有未保存的修改，确定放弃并关闭吗？' }),
    el('div', { class: 'row-inline' }, [
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        dataset: { action: 'modal-keep-editing' },
        text: '继续编辑',
        onClick: () => dismissModalConfirmBar(),
      }),
      el('button', {
        type: 'button',
        class: 'btn btn-danger btn-sm',
        dataset: { action: 'modal-discard-close' },
        text: '放弃并关闭',
        onClick: () => closeModal({ force: true }),
      }),
    ]),
  ]);
  if (typeof body.insertBefore === 'function') {
    body.insertBefore(bar, body.firstChild);
  } else {
    body.appendChild(bar);
  }
  if (typeof body.scrollTop === 'number') body.scrollTop = 0;
}

export function isModalDirty() {
  return modalDirty;
}

export function markModalClean() {
  modalDirty = false;
  dismissModalConfirmBar();
}

export function openModal(title, contentNode, options = {}) {
  $('modal-title').textContent = title;
  const body = $('modal-body');
  if (!modalDirtyBound && body) {
    const onEdit = (evt) => {
      if (modalReadOnly) return;
      const target = evt.target;
      if (!target) return;
      const tag = String(target.tagName ?? '').toUpperCase();
      if ((tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') && !target.readOnly) {
        modalDirty = true;
      }
    };
    body.addEventListener('input', onEdit);
    body.addEventListener('change', onEdit);
    modalDirtyBound = true;
  }
  modalDirty = false;
  modalReadOnly = Boolean(options.readOnly);
  clear(body);
  body.appendChild(contentNode);
  $('modal-overlay').classList.remove('hidden');
}

export function requestCloseModal() {
  const overlay = $('modal-overlay');
  if (!overlay || overlay.classList.contains('hidden')) return;
  if (modalDirty && !modalReadOnly) {
    showModalConfirmBar();
    return;
  }
  closeModal({ force: true });
}

export function closeModal(arg) {
  // All 22 existing Cancel buttons bind `onClick: closeModal`, passing a DOM Event:
  // treat event-triggered close as `requestCloseModal()` so unsaved drafts are never silently lost!
  const isDomEvent = Boolean(arg && typeof arg === 'object' && ('target' in arg || 'preventDefault' in arg));
  if (isDomEvent && modalDirty && !modalReadOnly) {
    showModalConfirmBar();
    return;
  }
  modalDirty = false;
  modalReadOnly = false;
  dismissModalConfirmBar();
  $('modal-overlay').classList.add('hidden');
  clear($('modal-body'));
}

export function formatCostUsd(costMicroUsd, hasContextDelta = false) {
  const val = Number(costMicroUsd ?? 0);
  if (!Number.isFinite(val) || val <= 0) return hasContextDelta ? '—' : '$0';
  const usd = val / 1_000_000;
  const formatted = usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
  return hasContextDelta ? `≥ ${formatted} (下界)` : formatted;
}

export function pricingTierMeta(harness) {
  const tier = harness?.policy?.pricingTier
    ?? (harness?.adapterKind === 'fake' ? 'local' : null);
  if (tier === 'local') return { tier: 'local', label: '本地 · 零费', short: '本地', cls: 'badge-tier-local', rank: 0 };
  if (tier === 'free') return { tier: 'free', label: '免费', short: '免费', cls: 'badge-tier-free', rank: 1 };
  if (tier === 'paid') return { tier: 'paid', label: '付费 API', short: '付费', cls: 'badge-tier-paid', rank: 2 };
  return { tier: 'unknown', label: '未标档位', short: '', cls: 'badge-neutral', rank: 3 };
}

export function pricingTierBadge(harness) {
  const m = pricingTierMeta(harness);
  return el('span', { class: `badge ${m.cls}`, text: m.label });
}

export function closeMobileSidebar() {
  $('sidebar').classList.remove('open');
  $('sidebar-backdrop').classList.add('hidden');
}
