// View 7: PolicyCompiler (D10 AI raw-blob drafting, counterfactual replay, D11 4-SHA tiered gate, metabolism).
// Strict CSP compliant: textContent only, zero innerHTML, zero inline styles/handlers.

import { api } from '../api.js';
import {
  $,
  clear,
  closeModal,
  el,
  formatTime,
  openModal,
  shortSha,
  toast,
} from '../dom.js';
import { hooks, state } from '../state.js';
import {
  loadOverview,
  loadPolicies,
  loadPolicyDetail,
} from '../store.js';

const PRIORITY_META = {
  P1: { label: 'P1 · hard_guard', cls: 'badge-danger' },
  P2: { label: 'P2 · truth_check', cls: 'badge-warn' },
  P3: { label: 'P3 · eval_case', cls: 'badge-info' },
  P4: { label: 'P4 · soft_instruction_pr', cls: 'badge-neutral' },
};

const STATE_META = {
  draft: { label: '草稿待审', cls: 'badge-info' },
  active: { label: '生效中', cls: 'badge-ok' },
  stale_review: { label: '误报/陈旧待退役', cls: 'badge-danger' },
  retired: { label: '已退役', cls: 'badge-neutral' },
  rolled_back: { label: '已回滚', cls: 'badge-warn' },
};

const VERIFICATION_META = {
  unverified_suggestion: { label: '待验证建议', cls: 'badge-warn' },
  counterfactual_verified: { label: '反事实复现通过', cls: 'badge-info' },
  eval_verified: { label: 'Eval 4-SHA 已验', cls: 'badge-ok' },
  bootstrap_waived: { label: '冷启动人工豁免 (0 Eval)', cls: 'badge-warn' },
};

const DEFAULT_SPECS = {
  P1: {
    kind: 'hard_guard',
    guardType: 'forbid_diff_pattern',
    patterns: ['TODO_FORBIDDEN'],
    message: '禁止提交该高风险模式',
  },
  P2: {
    kind: 'truth_check',
    check: { kind: 'no_ignored_touched' },
    severity: 'red',
  },
  P3: {
    kind: 'eval_case',
    suiteName: 'Policy Regression Suite',
    caseTitle: '回归用例标题',
    description: '复现历史故障的指令描述',
    split: 'development',
    paths: [],
    checks: [{ kind: 'no_ignored_touched' }],
  },
  P4: {
    kind: 'soft_instruction_pr',
    heading: '新增运行时规范',
    instruction: '在修改核心代码前先核查边界条件与对应测试。',
  },
};

function formatMicroUsd(val) {
  if (val === null || val === undefined) return '未知 (null)';
  if (val === 0) return '$0.0000';
  const sign = val < 0 ? '-' : '';
  return `${sign}$${(Math.abs(val) / 1_000_000).toFixed(4)}`;
}

function priorityBadge(p) {
  const m = PRIORITY_META[p] ?? { label: String(p || '—'), cls: 'badge-neutral' };
  return el('span', { class: `badge ${m.cls} mono`, text: m.label });
}

function policyStateBadge(st) {
  const m = STATE_META[st] ?? { label: String(st || '—'), cls: 'badge-neutral' };
  return el('span', { class: `badge ${m.cls}`, dataset: { policyState: st }, text: m.label });
}

function verificationBadge(vs) {
  const m = VERIFICATION_META[vs] ?? { label: String(vs || '—'), cls: 'badge-neutral' };
  return el('span', { class: `badge ${m.cls}`, dataset: { verificationState: vs }, text: m.label });
}

function getFilteredPolicies() {
  const list = state.policyRules ?? [];
  const f = state.policyFilter || 'all';
  return list.filter((r) => {
    if (state.projectFilter && r.projectId !== state.projectFilter) return false;
    if (f === 'draft') return r.state === 'draft';
    if (f === 'active') return r.state === 'active';
    if (f === 'stale_review') return r.state === 'stale_review';
    if (f === 'closed') return r.state === 'retired' || r.state === 'rolled_back';
    return true;
  });
}

function projectNameById(projectId) {
  const p = (state.overview?.projects ?? []).find((x) => x.id === projectId);
  return p ? p.name : shortSha(projectId);
}

export function renderPoliciesView() {
  renderPoliciesList();
  renderPolicyDetail();
}

export function renderPoliciesList() {
  const listEl = $('policies-list');
  if (!listEl) return;
  clear(listEl);

  const rules = getFilteredPolicies();
  if (rules.length === 0) {
    listEl.appendChild(el('div', { class: 'empty-state' }, [
      el('p', { class: 'muted', text: '暂无匹配的制度规则' }),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        dataset: { action: 'new-policy-draft' },
        text: '+ 编译/起草规则',
        onClick: () => openDraftPolicyModal(),
      }),
    ]));
    return;
  }

  for (const r of rules) {
    const ovPct = r.payback?.overrideRate !== null && r.payback?.overrideRate !== undefined
      ? `${Math.round(r.payback.overrideRate * 100)}%`
      : null;
    listEl.appendChild(el('button', {
      type: 'button',
      class: `task-card${r.id === state.selectedPolicyId ? ' selected' : ''}`,
      dataset: { policyRuleId: r.id, policyState: r.state },
      onClick: () => loadPolicyDetail(r.id),
    }, [
      el('div', { class: 'row-between' }, [
        el('span', { class: 'task-card-title', text: r.title }),
        policyStateBadge(r.state),
      ]),
      el('div', { class: 'row' }, [
        priorityBadge(r.priority),
        r.verificationState === 'unverified_suggestion'
          ? el('span', { class: 'badge badge-warn', text: '待验证建议' })
          : null,
        r.state === 'stale_review' && ovPct
          ? el('span', { class: 'badge badge-danger mono', text: `覆写 ${ovPct}` })
          : null,
      ]),
      el('div', { class: 'task-card-meta' }, [
        el('span', { class: 'mono', text: `${r.ruleKey} v${r.version}` }),
        el('span', { text: '·' }),
        el('span', { text: projectNameById(r.projectId) }),
        el('span', { text: '·' }),
        el('span', { class: 'mono', text: `命中 ${r.hitCount}` }),
      ]),
    ]));
  }
}

function renderBlobToggleRow(label, sha) {
  const pre = el('pre', { class: 'code-block hidden mono text-sm', dataset: { blobContent: sha } });
  let loaded = false;
  const btn = el('button', {
    type: 'button',
    class: 'btn btn-ghost btn-sm',
    dataset: { action: 'expand-policy-blob', blobSha: sha },
    text: '展开原文（重哈希校验）',
    onClick: async () => {
      if (!loaded) {
        try {
          const res = await api(`/api/v1/blobs/${encodeURIComponent(sha)}`);
          pre.textContent = res.content ?? res.text ?? '';
          loaded = true;
        } catch (err) {
          toast(err.message || '读取 .blobs/ 原文失败（可能已损坏）', 'danger');
          return;
        }
      }
      const hidden = pre.classList.toggle('hidden');
      btn.textContent = hidden ? '展开原文（重哈希校验）' : '收起原文';
    },
  });
  return el('div', { class: 'stack-sm' }, [
    el('div', { class: 'row-between' }, [
      el('div', { class: 'row' }, [
        el('span', { class: 'badge badge-neutral', text: label }),
        el('code', { class: 'mono text-sm', text: sha }),
      ]),
      btn,
    ]),
    pre,
  ]);
}

export function renderPolicyDetail() {
  const panel = $('policy-detail-panel');
  if (!panel) return;
  clear(panel);

  const detail = state.policyDetail;
  if (!detail || !detail.rule) {
    panel.appendChild(el('div', { class: 'empty-state' }, [
      el('h3', { text: '制度编译器（PolicyCompiler · D10 / D11）' }),
      el('p', {
        class: 'muted',
        text: '从左侧选择规则查看详情，或在工作台打回/失败的 Run 上点击「编译为制度草稿」。所有草稿严格按 P1 hard_guard > P2 truth_check > P3 eval_case > P4 soft_instruction_pr 降序，且必须经人类 byte-review 激活。',
      }),
    ]));
    return;
  }

  const { rule, evalCasesCount, events, versions } = detail;
  const pb = rule.payback;
  const actionButtons = [];

  if (rule.state === 'draft') {
    actionButtons.push(
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        dataset: { action: 'edit-policy-draft' },
        text: '编辑草稿',
        onClick: () => openEditDraftModal(rule),
      }),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        dataset: { action: 'run-policy-counterfactual' },
        text: '反事实复现',
        onClick: async () => {
          try {
            const res = await api(`/api/v1/policies/${encodeURIComponent(rule.id)}/counterfactual`, {
              method: 'POST',
              body: { actor: 'owner' },
            });
            toast(
              res.receipt.wouldHaveCaught
                ? '反事实复现通过：确实可拦住原始失败快照'
                : '反事实未拦住原始快照（防假因果：保持待验证建议）',
              res.receipt.wouldHaveCaught ? 'ok' : 'danger',
            );
            await loadPolicyDetail(rule.id);
            await loadPolicies({ quiet: true });
          } catch (err) {
            toast(err.message || '反事实复现失败', 'danger');
          }
        },
      }),
      el('button', {
        type: 'button',
        class: 'btn btn-ok btn-sm',
        dataset: { action: 'activate-policy' },
        text: '审批激活 (byte-review)',
        onClick: () => openActivatePolicyModal(rule, evalCasesCount),
      }),
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        dataset: { action: 'retire-policy' },
        text: '弃用',
        onClick: () => openRetirePolicyModal(rule),
      }),
    );
  } else if (rule.state === 'active' || rule.state === 'stale_review') {
    actionButtons.push(
      el('button', {
        type: 'button',
        class: 'btn btn-danger btn-sm',
        dataset: { action: 'rollback-policy' },
        text: '一键回滚',
        onClick: () => openRollbackPolicyModal(rule),
      }),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        dataset: { action: 'retire-policy' },
        text: '退役规则',
        onClick: () => openRetirePolicyModal(rule),
      }),
    );
  }

  panel.appendChild(el('div', { class: 'stack-sm', dataset: { panel: 'policy-header', policyId: rule.id } }, [
    el('div', { class: 'row-between' }, [
      el('div', { class: 'row' }, [
        el('h3', { text: rule.title }),
        priorityBadge(rule.priority),
        policyStateBadge(rule.state),
        verificationBadge(rule.verificationState),
      ]),
      el('div', { class: 'row' }, actionButtons),
    ]),
    el('div', { class: 'row text-sm muted' }, [
      el('span', { class: 'mono', text: `${rule.ruleKey} · v${rule.version}` }),
      el('span', { text: `项目: ${projectNameById(rule.projectId)}` }),
      el('span', { text: `起草: ${rule.draftMode === 'ai' ? `AI (${rule.draftHarnessId ?? 'auto'})` : '手工'}` }),
      rule.feedbackTag ? el('span', { class: 'badge badge-neutral mono', text: rule.feedbackTag }) : null,
      el('span', { class: 'mono', text: `项目 Eval 用例: ${evalCasesCount}` }),
    ]),
    el('div', { class: 'row text-sm' }, [
      el('span', { class: 'muted', text: 'rule_sha:' }),
      el('code', { class: 'mono', dataset: { field: 'rule-sha' }, text: rule.ruleSha }),
    ]),
    rule.rationale ? el('p', { class: 'text-sm', text: rule.rationale }) : null,
  ]));

  if (rule.verificationState === 'unverified_suggestion') {
    panel.appendChild(el('div', { class: 'adjudication-box stack-sm', dataset: { callout: 'unverified-suggestion' } }, [
      el('strong', { text: '待验证建议（unverified_suggestion）' }),
      el('p', {
        class: 'text-sm muted',
        text: '该草稿尚未通过单变量反事实复现或 Eval 回放门禁验证。仅凭历史事件 ID 不代表因果成立，激活前请逐字节审阅 rule_sha 并完成验证（0 Eval 项目需显式冷启动豁免）。',
      }),
    ]));
  }

  if (rule.state === 'stale_review') {
    panel.appendChild(el('div', { class: 'adjudication-box stack-sm', dataset: { callout: 'stale-review' } }, [
      el('strong', { text: `新陈代谢告警 · 建议退役或回滚（${rule.staleReason ?? 'stale_review'}）` }),
      el('p', {
        class: 'text-sm muted',
        text: '规则触发人工误报豁免率 > 35%（hit ≥ 5）或连续 90 天零命中。回滚/退役仅切换活跃指针并写墓碑，绝不改写历史审批、裁决或交付记录。',
      }),
    ]));
  }

  if (rule.releaseTombstone) {
    panel.appendChild(el('div', { class: 'entity-card stack-sm', dataset: { panel: 'release-tombstone' } }, [
      el('div', { class: 'row-between' }, [
        el('strong', { text: '非破坏释放墓碑（release_tombstone）' }),
        el('span', { class: 'mono text-sm muted', text: `released_at: ${formatTime(rule.releasedAt)}` }),
      ]),
      el('pre', { class: 'code-block mono text-sm', text: rule.releaseTombstone }),
    ]));
  }

  // Bitemporal timeline + Payback & Metabolism
  const overrideRatePct = pb.overrideRate === null ? '—' : `${Math.round(pb.overrideRate * 100)}%`;
  const highOverride = pb.overrideRate !== null && pb.overrideRate > 0.35 && pb.hitCount >= 5;
  panel.appendChild(el('div', { class: 'section-block stack-sm', dataset: { panel: 'policy-payback' } }, [
    el('div', { class: 'section-title', text: '双时间轴 · 代谢与回本统计' }),
    el('div', { class: 'form-grid-2' }, [
      el('div', { class: 'entity-card stack-sm' }, [
        el('strong', { text: '双时间轴（Bitemporal）' }),
        el('div', { class: 'text-sm mono', text: `received_on（入库）: ${formatTime(rule.receivedOn)}` }),
        el('div', { class: 'text-sm mono', text: `valid_from（生效）: ${formatTime(rule.validFrom)}` }),
        el('div', { class: 'text-sm mono', text: `released_at（释放）: ${formatTime(rule.releasedAt)}` }),
        el('div', { class: 'text-sm muted', text: `创建: ${rule.createdBy} · 审批: ${rule.approvedBy ?? '—'}` }),
      ]),
      el('div', { class: 'entity-card stack-sm' }, [
        el('strong', { text: '编译成本 vs 回本与误报率' }),
        el('div', { class: 'row' }, [
          el('span', { class: 'badge badge-neutral mono', text: `命中 ${pb.hitCount}` }),
          el('span', { class: 'badge badge-info mono', text: `拦截 ${pb.blockedCount}` }),
          el('span', {
            class: `badge ${highOverride ? 'badge-danger' : 'badge-neutral'} mono`,
            text: `人工豁免 ${pb.humanOverrideCount} (${overrideRatePct})`,
          }),
        ]),
        el('div', { class: 'text-sm mono', text: `编译成本: ${formatMicroUsd(pb.compileCostMicroUsd)} · 单次预计节省: ${formatMicroUsd(pb.estSavePerHitMicroUsd)}` }),
        el('div', {
          class: 'text-sm mono',
          text: `预计回本次数: ${pb.hitsToBreakEven === null ? '—' : `${pb.hitsToBreakEven} 次`} · 有效净节省: ${formatMicroUsd(pb.netSavedMicroUsd)}`,
        }),
      ]),
    ]),
  ]));

  // Rule Spec & optional P4 Diff Preview
  panel.appendChild(el('div', { class: 'section-block stack-sm' }, [
    el('div', { class: 'section-title', text: `规则规格（${rule.priority} · ${rule.kind}）` }),
    el('pre', { class: 'code-block mono text-sm', text: JSON.stringify(rule.spec, null, 2) }),
    rule.diffPreview
      ? el('div', { class: 'stack-sm' }, [
          el('div', { class: 'section-title', text: 'P4 运行时指令统一 Diff 预览（只读尾部追加）' }),
          el('pre', { class: 'code-block mono text-sm', text: rule.diffPreview }),
        ])
      : null,
  ]));

  // Counterfactual receipt
  if (rule.counterfactual) {
    const cf = rule.counterfactual;
    panel.appendChild(el('div', { class: 'section-block stack-sm', dataset: { panel: 'policy-counterfactual' } }, [
      el('div', { class: 'row-between' }, [
        el('div', { class: 'section-title', text: '单变量反事实复现（防假因果）' }),
        el('span', {
          class: `badge ${cf.wouldHaveCaught ? 'badge-ok' : 'badge-danger'}`,
          text: cf.wouldHaveCaught ? '✓ 能拦住原始失败快照' : '✗ 未拦住原始失败快照',
        }),
      ]),
      el('div', { class: 'entity-card stack-sm' }, [
        el('p', { class: 'text-sm', text: cf.causalNote }),
        el('div', { class: 'text-sm muted mono', text: `run=${shortSha(cf.targetRunId)} · tree=${shortSha(cf.treeSha)} · ${formatTime(cf.checkedAt)}` }),
        el('p', { class: 'text-sm mono', text: cf.detail }),
      ]),
    ]));
  }

  // Promotion receipt (D11)
  if (rule.promotionReceipt) {
    const pr = rule.promotionReceipt;
    panel.appendChild(el('div', { class: 'section-block stack-sm', dataset: { panel: 'promotion-receipt' } }, [
      el('div', { class: 'section-title', text: `D11 激活审批收据（${pr.mode}）` }),
      el('pre', { class: 'code-block mono text-sm', text: JSON.stringify(pr, null, 2) }),
    ]));
  }

  // Raw .blobs traceability
  const blobItems = [];
  if (rule.draftPromptBlobSha) blobItems.push(renderBlobToggleRow('AI 起草 Prompt', rule.draftPromptBlobSha));
  if (rule.draftResponseBlobSha) blobItems.push(renderBlobToggleRow('AI 原始回复', rule.draftResponseBlobSha));
  for (const sha of rule.sourceBlobShas ?? []) {
    blobItems.push(renderBlobToggleRow('原始轨迹 .blob', sha));
  }
  panel.appendChild(el('div', { class: 'section-block stack-sm', dataset: { panel: 'policy-blobs' } }, [
    el('div', { class: 'section-title', text: `.blobs/ 原始轨迹溯源 (${blobItems.length})` }),
    blobItems.length > 0
      ? el('div', { class: 'entity-card stack-sm' }, blobItems)
      : el('p', { class: 'text-sm muted', text: '无外置 .blobs/ 轨迹引用' }),
  ]));

  // Version history
  if (versions && versions.length > 1) {
    panel.appendChild(el('div', { class: 'section-block stack-sm' }, [
      el('div', { class: 'section-title', text: `同 Key 版本链 (${versions.length})` }),
      el('div', { class: 'run-tabs' }, versions.map((v) => el('button', {
        type: 'button',
        class: `run-tab${v.id === rule.id ? ' active' : ''}`,
        onClick: () => loadPolicyDetail(v.id),
      }, [
        el('span', { class: 'mono', text: `v${v.version}` }),
        el('span', { class: 'mono', text: v.priority }),
        policyStateBadge(v.state),
      ]))),
    ]));
  }

  // Append-only policy_rule_events timeline
  const evRows = (events ?? []).map((ev) => el('tr', {}, [
    el('td', { class: 'mono text-sm', text: formatTime(ev.checkedAt) }),
    el('td', {}, [el('span', { class: 'badge badge-neutral mono', text: ev.eventKind })]),
    el('td', { class: 'mono text-sm', text: ev.actor }),
    el('td', { class: 'mono text-sm', text: ev.treeSha ? shortSha(ev.treeSha) : '—' }),
    el('td', { class: 'mono text-sm', text: ev.accepted === null ? '—' : (ev.accepted ? 'PASS' : 'BLOCK') }),
    el('td', { class: 'text-sm muted mono', text: JSON.stringify(ev.detail).slice(0, 160) }),
  ]));
  panel.appendChild(el('div', { class: 'section-block stack-sm', dataset: { panel: 'policy-events' } }, [
    el('div', { class: 'section-title', text: `只增审计时间线 · policy_rule_events (${evRows.length})` }),
    evRows.length > 0
      ? el('div', { class: 'table-wrap' }, [
          el('table', { class: 'data-table' }, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', { text: '时间' }),
                el('th', { text: '事件' }),
                el('th', { text: '操作者' }),
                el('th', { text: 'Tree SHA' }),
                el('th', { text: '结果' }),
                el('th', { text: '摘要' }),
              ]),
            ]),
            el('tbody', {}, evRows),
          ]),
        ])
      : el('p', { class: 'text-sm muted', text: '暂无事件记录' }),
  ]));
}

export function openDraftPolicyModal(preset = {}) {
  const ov = state.overview;
  if (!ov || ov.projects.length === 0) {
    toast('请先在「项目与定时」中注册至少一个授权 Git 项目', 'danger');
    hooks.switchView('projects');
    return;
  }

  const projectSel = el('select', { required: true }, ov.projects.map((p) => el('option', { value: p.id, text: p.name })));
  if (preset.projectId) projectSel.value = preset.projectId;
  else if (state.projectFilter) projectSel.value = state.projectFilter;

  const modeSel = el('select', { dataset: { field: 'draft-mode' } }, [
    el('option', { value: 'ai', text: 'AI 原始轨迹起草（默认 · D10 读未剪辑 .blobs/）' }),
    el('option', { value: 'manual', text: '手工编写草稿 (manual)' }),
  ]);
  if (preset.mode) modeSel.value = preset.mode;

  const enabledHarnesses = (ov.harnesses ?? []).filter((h) => h.enabled && (h.adapterKind === 'proposal' || h.adapterKind === 'acp'));
  const harnessSel = el('select', {}, [
    el('option', { value: '', text: '自动优选（proposal · local > free > paid）' }),
    ...enabledHarnesses.map((h) => el('option', {
      value: h.harnessId,
      text: `${h.name} (${h.adapterKind} · ${h.policy?.pricingTier ?? 'paid'})`,
    })),
  ]);

  const prefPrioritySel = el('select', {}, [
    el('option', { value: '', text: '由 AI 按 P1>P2>P3>P4 自动选择' }),
    el('option', { value: 'P1', text: 'P1 · hard_guard（交付硬闸门）' }),
    el('option', { value: 'P2', text: 'P2 · truth_check（Tier 1 宿主检查）' }),
    el('option', { value: 'P3', text: 'P3 · eval_case（回归评估用例）' }),
    el('option', { value: 'P4', text: 'P4 · soft_instruction_pr（只读追加指令）' }),
  ]);

  const noteInput = el('textarea', {
    rows: '2',
    placeholder: '可选：补充你对这次失败/打回的观察或约束提示...',
    text: preset.userNote ?? '',
  });

  // Manual fields
  const ruleKeyIn = el('input', { type: 'text', placeholder: '例如：forbid-eval-call' });
  const manPrioritySel = el('select', {}, [
    el('option', { value: 'P1', text: 'P1 · hard_guard' }),
    el('option', { value: 'P2', text: 'P2 · truth_check' }),
    el('option', { value: 'P3', text: 'P3 · eval_case' }),
    el('option', { value: 'P4', text: 'P4 · soft_instruction_pr' }),
  ]);
  const titleIn = el('input', { type: 'text', placeholder: '规则标题（如：禁止修改 .env 密钥文件）' });
  const rationaleIn = el('textarea', { rows: '2', placeholder: '归因说明 / 为什么要制定该规则...' });
  const specIn = el('textarea', { rows: '6', class: 'mono', text: JSON.stringify(DEFAULT_SPECS.P1, null, 2) });
  manPrioritySel.addEventListener('change', () => {
    specIn.value = JSON.stringify(DEFAULT_SPECS[manPrioritySel.value] ?? DEFAULT_SPECS.P1, null, 2);
  });

  const aiBox = el('div', { class: 'stack-sm' }, [
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '起草 Harness' }), harnessSel]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '优先级倾向（可选）' }), prefPrioritySel]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '补充提示（可选）' }), noteInput]),
  ]);

  const manualBox = el('div', { class: 'stack-sm hidden' }, [
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'ruleKey (kebab-case)' }), ruleKeyIn]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '优先级' }), manPrioritySel]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '规则标题' }), titleIn]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '归因理由' }), rationaleIn]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Spec JSON' }), specIn]),
  ]);

  const submitBtn = el('button', {
    type: 'submit',
    class: 'btn btn-primary',
    dataset: { action: 'submit-policy-draft' },
    text: 'AI 原始轨迹起草',
  });

  const syncMode = () => {
    const isAi = modeSel.value === 'ai';
    aiBox.classList.toggle('hidden', !isAi);
    manualBox.classList.toggle('hidden', isAi);
    submitBtn.textContent = isAi ? 'AI 原始轨迹起草' : '创建手工草稿';
  };
  modeSel.addEventListener('change', syncMode);
  syncMode();

  const originHint = preset.originRunId || preset.originGoalId
    ? el('div', { class: 'entity-card text-sm mono' }, [
        el('span', {
          text: `溯源：${preset.titleHint ? `${preset.titleHint} · ` : ''}${preset.originRunId ? `run=${shortSha(preset.originRunId)}` : ''}${preset.originGoalId ? ` goal=${shortSha(preset.originGoalId)}` : ''}${preset.feedbackTag ? ` tag=${preset.feedbackTag}` : ''}`,
        }),
      ])
    : null;

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      submitBtn.disabled = true;
      try {
        const body = {
          projectId: projectSel.value,
          mode: modeSel.value,
          createdBy: 'owner',
        };
        if (preset.originKind) body.originKind = preset.originKind;
        if (preset.originRunId) body.originRunId = preset.originRunId;
        if (preset.originTaskId) body.originTaskId = preset.originTaskId;
        if (preset.originApprovalId) body.originApprovalId = preset.originApprovalId;
        if (preset.originGoalId) body.originGoalId = preset.originGoalId;
        if (preset.originNodeId) body.originNodeId = preset.originNodeId;
        if (preset.feedbackTag) body.feedbackTag = preset.feedbackTag;

        if (modeSel.value === 'ai') {
          if (harnessSel.value) body.draftHarnessId = harnessSel.value;
          if (prefPrioritySel.value) body.preferredPriority = prefPrioritySel.value;
          if (noteInput.value.trim()) body.userNote = noteInput.value.trim();
        } else {
          let spec;
          try {
            spec = JSON.parse(specIn.value);
          } catch {
            toast('Spec JSON 格式不合法', 'danger');
            submitBtn.disabled = false;
            return;
          }
          body.ruleKey = ruleKeyIn.value.trim();
          body.priority = manPrioritySel.value;
          body.title = titleIn.value.trim();
          body.rationale = rationaleIn.value.trim();
          body.spec = spec;
        }

        const res = await api('/api/v1/policies/draft', { method: 'POST', body });
        closeModal();
        toast(`已生成制度草稿 ${res.rule.priority} ${res.rule.ruleKey} v${res.rule.version}`, 'ok');
        state.selectedPolicyId = res.rule.id;
        await loadOverview({ quiet: true });
        hooks.switchView('policies');
        await loadPolicies({ quiet: true });
        await loadPolicyDetail(res.rule.id);
      } catch (err) {
        toast(err.message || '编译制度草稿失败', 'danger');
      } finally {
        submitBtn.disabled = false;
      }
    },
  }, [
    originHint,
    el('p', {
      class: 'text-sm muted',
      text: 'Holdout 防泄漏闸门已开启：若来源命中 validation 留出集将直接 422 拦截；所有草稿均需人类 byte-review 审批后才生效。',
    }),
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '所属项目' }), projectSel]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '起草模式' }), modeSel]),
    ]),
    aiBox,
    manualBox,
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      submitBtn,
    ]),
  ]);

  openModal('编译为制度草稿（PolicyCompiler）', form);
}

function openEditDraftModal(rule) {
  const prioritySel = el('select', {}, [
    el('option', { value: 'P1', text: 'P1 · hard_guard' }),
    el('option', { value: 'P2', text: 'P2 · truth_check' }),
    el('option', { value: 'P3', text: 'P3 · eval_case' }),
    el('option', { value: 'P4', text: 'P4 · soft_instruction_pr' }),
  ]);
  prioritySel.value = rule.priority;
  const titleIn = el('input', { type: 'text', required: true, value: rule.title });
  const rationaleIn = el('textarea', { rows: '3', text: rule.rationale ?? '' });
  const specIn = el('textarea', { rows: '7', class: 'mono', text: JSON.stringify(rule.spec, null, 2) });

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      let spec;
      try {
        spec = JSON.parse(specIn.value);
      } catch {
        toast('Spec JSON 格式不合法', 'danger');
        return;
      }
      try {
        await api(`/api/v1/policies/${encodeURIComponent(rule.id)}/edit`, {
          method: 'POST',
          body: {
            priority: prioritySel.value,
            title: titleIn.value.trim(),
            rationale: rationaleIn.value.trim(),
            spec,
            actor: 'owner',
          },
        });
        closeModal();
        toast('草稿已更新（rule_sha 已重算，状态重置为待验证建议）', 'ok');
        await loadPolicies({ quiet: true });
        await loadPolicyDetail(rule.id);
      } catch (err) {
        toast(err.message || '编辑草稿失败', 'danger');
      }
    },
  }, [
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '优先级' }), prioritySel]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '标题' }), titleIn]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '归因说明' }), rationaleIn]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Spec JSON' }), specIn]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '保存修改' }),
    ]),
  ]);
  openModal(`编辑草稿：${rule.ruleKey} v${rule.version}`, form);
}

function openActivatePolicyModal(rule, evalCasesCount) {
  const shaInput = el('input', {
    type: 'text',
    class: 'mono',
    required: true,
    value: rule.ruleSha,
    dataset: { field: 'expected-rule-sha' },
  });

  const isBootstrap = evalCasesCount === 0;
  const waiverCheck = el('input', { type: 'checkbox', dataset: { field: 'bootstrap-waiver-check' } });
  const waiverReason = el('textarea', {
    rows: '2',
    placeholder: '请填写冷启动人工豁免理由（至少 5 个字符）...',
    dataset: { field: 'bootstrap-waiver-reason' },
  });

  const baseBatchIn = el('input', { type: 'text', class: 'mono', placeholder: 'baselineBatchId (UUID)', dataset: { field: 'receipt-baseline-batch' } });
  const candBatchIn = el('input', { type: 'text', class: 'mono', placeholder: 'candidateBatchId (UUID)', dataset: { field: 'receipt-candidate-batch' } });
  const baseShaIn = el('input', { type: 'text', class: 'mono', placeholder: 'baselineSha (64 hex)', dataset: { field: 'receipt-baseline-sha' } });
  const candShaIn = el('input', { type: 'text', class: 'mono', placeholder: 'candidateSha (64 hex)', dataset: { field: 'receipt-candidate-sha' } });
  const evalShaIn = el('input', { type: 'text', class: 'mono', placeholder: 'evaluatorSha (64 hex)', dataset: { field: 'receipt-evaluator-sha' } });

  const autoFillBtn = el('button', {
    type: 'button',
    class: 'btn btn-secondary btn-sm',
    dataset: { action: 'autofill-4sha' },
    text: '从对比接口拉取 4-SHA',
    onClick: async () => {
      const b = baseBatchIn.value.trim();
      const c = candBatchIn.value.trim();
      if (!b || !c) {
        toast('请先填写 baselineBatchId 和 candidateBatchId', 'danger');
        return;
      }
      try {
        const cmp = await api(`/api/v1/evals/compare?baseline=${encodeURIComponent(b)}&candidate=${encodeURIComponent(c)}`);
        baseShaIn.value = cmp.baselineSha || '';
        candShaIn.value = cmp.candidateSha || '';
        evalShaIn.value = cmp.evaluatorDigest || '';
        toast('已拉取精确 4-SHA 哈希收据', 'ok');
      } catch (err) {
        toast(err.message || '拉取 4-SHA 失败', 'danger');
      }
    },
  });

  const gateBlock = isBootstrap
    ? el('div', { class: 'adjudication-box stack-sm', dataset: { gateMode: 'bootstrap-waiver' } }, [
        el('strong', { text: 'D11 分层门禁：当前项目尚无 Eval 用例（0 条）' }),
        el('p', { class: 'text-sm muted', text: '允许人类操作者显式勾选冷启动豁免（bootstrap_waiver）并填写理由激活。一旦项目新增 Eval 用例，后续规则必须提供 4-SHA 回放收据。' }),
        el('label', { class: 'checkbox-row' }, [waiverCheck, el('span', { text: '我已逐字节审阅 rule_sha 并显式启用 bootstrap_waiver' })]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '豁免理由（必填，≥ 5 字符）' }), waiverReason]),
      ])
    : el('div', { class: 'adjudication-box stack-sm', dataset: { gateMode: 'eval-replay' } }, [
        el('div', { class: 'row-between' }, [
          el('strong', { text: `D11 分层门禁：项目已有 ${evalCasesCount} 条 Eval 用例（强制 4-SHA 核验）` }),
          autoFillBtn,
        ]),
        el('p', { class: 'text-sm muted', text: '服务端拒信裸布尔值 passed: true 与 bootstrap_waiver，将重新核查 4 项 SHA-256 及 SQLite 原始 eval_batch_items 逐条记录。' }),
        el('div', { class: 'form-grid-2' }, [
          el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'baselineBatchId' }), baseBatchIn]),
          el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'candidateBatchId' }), candBatchIn]),
        ]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'baselineSha (64 hex)' }), baseShaIn]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'candidateSha (64 hex)' }), candShaIn]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'evaluatorSha (64 hex)' }), evalShaIn]),
      ]);

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        const body = {
          expectedRuleSha: shaInput.value.trim(),
          actor: 'owner',
        };
        if (isBootstrap) {
          body.bootstrapWaiver = {
            enabled: waiverCheck.checked,
            reason: waiverReason.value.trim(),
          };
        } else {
          body.replayReceipt = {
            baselineBatchId: baseBatchIn.value.trim(),
            candidateBatchId: candBatchIn.value.trim(),
            baselineSha: baseShaIn.value.trim(),
            candidateSha: candShaIn.value.trim(),
            ruleSha: shaInput.value.trim(),
            evaluatorSha: evalShaIn.value.trim(),
          };
        }
        await api(`/api/v1/policies/${encodeURIComponent(rule.id)}/activate`, { method: 'POST', body });
        closeModal();
        toast(`已激活规则 ${rule.priority} ${rule.ruleKey} v${rule.version}`, 'ok');
        await loadOverview({ quiet: true });
        await loadPolicies({ quiet: true });
        await loadPolicyDetail(rule.id);
      } catch (err) {
        toast(err.message || '激活规则被拒绝', 'danger');
      }
    },
  }, [
    el('label', { class: 'field' }, [
      el('span', { class: 'field-label', text: 'expectedRuleSha（64 位 CAS 字节指纹）' }),
      shaInput,
    ]),
    gateBlock,
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-ok', dataset: { action: 'confirm-activate-policy' }, text: '确认激活' }),
    ]),
  ]);

  openModal(`审批激活：${rule.ruleKey} v${rule.version}`, form);
}

function openRollbackPolicyModal(rule) {
  const reasonIn = el('textarea', {
    rows: '2',
    required: true,
    placeholder: '填写回滚原因（如：误报过高，先回滚并收紧正则）...',
    dataset: { field: 'rollback-reason' },
  });
  const restoreCheck = el('input', { type: 'checkbox' });
  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        await api(`/api/v1/policies/${encodeURIComponent(rule.id)}/rollback`, {
          method: 'POST',
          body: {
            reason: reasonIn.value.trim(),
            restorePrevious: Boolean(rule.previousRuleId && restoreCheck.checked),
            actor: 'owner',
          },
        });
        closeModal();
        toast(`已非破坏回滚 ${rule.ruleKey} v${rule.version}（已写 release_tombstone）`, 'ok');
        await loadOverview({ quiet: true });
        await loadPolicies({ quiet: true });
        await loadPolicyDetail(rule.id);
      } catch (err) {
        toast(err.message || '回滚失败', 'danger');
      }
    },
  }, [
    el('p', {
      class: 'text-sm muted',
      text: '非破坏性回滚：仅切换活跃指针并写入 released_at 墓碑，历史审批、裁决、真值与交付记录零篡改。',
    }),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '回滚原因（必填）' }), reasonIn]),
    rule.previousRuleId
      ? el('label', { class: 'checkbox-row' }, [restoreCheck, el('span', { text: '同时恢复上一版本为 active' })])
      : null,
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-danger', dataset: { action: 'confirm-rollback-policy' }, text: '确认回滚' }),
    ]),
  ]);
  openModal(`一键回滚：${rule.ruleKey} v${rule.version}`, form);
}

function openRetirePolicyModal(rule) {
  const reasonIn = el('textarea', { rows: '2', required: true, placeholder: '填写退役原因...' });
  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        await api(`/api/v1/policies/${encodeURIComponent(rule.id)}/retire`, {
          method: 'POST',
          body: { reason: reasonIn.value.trim(), actor: 'owner' },
        });
        closeModal();
        toast(`已退役 ${rule.ruleKey} v${rule.version}`, 'ok');
        await loadOverview({ quiet: true });
        await loadPolicies({ quiet: true });
        await loadPolicyDetail(rule.id);
      } catch (err) {
        toast(err.message || '退役失败', 'danger');
      }
    },
  }, [
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '退役原因（必填）' }), reasonIn]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-secondary', text: '确认退役' }),
    ]),
  ]);
  openModal(`退役规则：${rule.ruleKey} v${rule.version}`, form);
}
