// Eval Bench modals (create suite, add case, import from historical task, launch batch replay).

import { api } from '../api.js';
import { clear, closeModal, el, openModal, shortSha, toast } from '../dom.js';
import { hooks, state } from '../state.js';
import { loadOverview, loadSuiteDetail } from '../store.js';

function makeSplitSelect(defaultValue = 'development') {
  const sel = el('select', { dataset: { field: 'case-split' } }, [
    el('option', { value: 'development', text: 'development（开发集 · 允许反馈编译规则）' }),
    el('option', { value: 'validation', text: 'validation（holdout 留出集 · 严禁泄漏给编译器）' }),
  ]);
  sel.value = defaultValue;
  return sel;
}

function formatEvalCost(microUsd) {
  if (microUsd === null || microUsd === undefined) return '未知';
  if (microUsd === 0) return '$0';
  const sign = microUsd < 0 ? '-' : '';
  return `${sign}$${(Math.abs(microUsd) / 1_000_000).toFixed(4)}`;
}

function formatPctDelta(d) {
  if (d === null || d === undefined) return '—';
  const pct = (d * 100).toFixed(1);
  return `${d > 0 ? '+' : ''}${pct}%`;
}

export function openNewEvalSuiteModal() {
  const ov = state.overview;
  if (!ov || ov.projects.length === 0) {
    toast('请先在「项目与定时」中注册至少一个授权 Git 项目', 'danger');
    hooks.switchView('projects');
    return;
  }
  const projectSel = el('select', { required: true }, ov.projects.map((p) => el('option', { value: p.id, text: p.name })));
  if (state.projectFilter) projectSel.value = state.projectFilter;
  const nameInput = el('input', { type: 'text', required: true, placeholder: '例如：核心逻辑回归基准 v1' });
  const descInput = el('input', { type: 'text', placeholder: '评估目标说明（可选）' });
  const caseTitle = el('input', { type: 'text', required: true, placeholder: '首条用例标题，例如：修复加法函数' });
  const caseSplitSel = makeSplitSelect('development');
  const caseDesc = el('textarea', { required: true, placeholder: '首条用例执行指令...' });
  const checkPath = el('input', { type: 'text', placeholder: '可选 file_changed 检查路径，如 src/math.ts' });
  const checkPattern = el('input', { type: 'text', placeholder: '可选 diff_contains 期望片段，如 return a + b' });

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      const checks = [{ kind: 'no_ignored_touched' }];
      if (checkPath.value.trim()) checks.push({ kind: 'file_changed', path: checkPath.value.trim() });
      if (checkPattern.value.trim()) checks.push({ kind: 'diff_contains', pattern: checkPattern.value.trim() });
      try {
        const res = await api('/api/v1/evals/suites', {
          method: 'POST',
          body: {
            projectId: projectSel.value,
            name: nameInput.value.trim(),
            description: descInput.value.trim(),
            cases: [{
              title: caseTitle.value.trim(),
              description: caseDesc.value.trim(),
              acceptanceKind: 'evidence-review',
              split: caseSplitSel.value,
              checks,
            }],
          },
        });
        closeModal();
        toast('已创建回归评估集', 'ok');
        await loadOverview({ quiet: true });
        await loadSuiteDetail(res.suite.id);
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '所属项目' }), projectSel]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '评估集名称' }), nameInput]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '说明（可选）' }), descInput]),
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '首条基准用例标题' }), caseTitle]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '数据分区 (split)' }), caseSplitSel]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '首条用例指令' }), caseDesc]),
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '宿主检查：变更文件（可选）' }), checkPath]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '宿主检查：Diff 包含片段（可选）' }), checkPattern]),
    ]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '创建评估集' }),
    ]),
  ]);
  openModal('新建回归评估集', form);
}

export function openAddEvalCaseModal(suite) {
  const titleInput = el('input', { type: 'text', required: true, placeholder: '用例标题' });
  const splitSel = makeSplitSelect('development');
  const descInput = el('textarea', { required: true, placeholder: '用例执行指令...' });
  const checksInput = el('textarea', {
    text: JSON.stringify([{ kind: 'no_ignored_touched' }], null, 2),
    placeholder: 'EvalCheckSpec[] JSON',
  });
  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      let checks = [];
      try {
        checks = checksInput.value.trim() ? JSON.parse(checksInput.value) : [];
      } catch {
        toast('Checks JSON 格式不合法', 'danger');
        return;
      }
      try {
        await api(`/api/v1/evals/suites/${encodeURIComponent(suite.id)}/cases`, {
          method: 'POST',
          body: {
            title: titleInput.value.trim(),
            description: descInput.value.trim(),
            acceptanceKind: 'evidence-review',
            split: splitSel.value,
            checks,
          },
        });
        closeModal();
        toast('已添加评估用例', 'ok');
        await loadOverview({ quiet: true });
        await loadSuiteDetail(suite.id, { keepBatch: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '用例标题' }), titleInput]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '数据分区 (split)' }), splitSel]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '任务指令' }), descInput]),
    el('label', { class: 'field' }, [
      el('span', { class: 'field-label', text: '宿主检查列表 (JSON)' }),
      checksInput,
      el('span', {
        class: 'field-hint',
        text: '支持 paths_within_scope 越界检查与 detached git worktree command 评分（仅隔离工作目录，不隔离网络/宿主环境；linkDirs 与 prepare 互斥防止通过目录联接污染源仓；单步最长 10 分钟，仅适用于单人本机信任模型）。',
      }),
    ]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '添加用例' }),
    ]),
  ]);
  openModal(`向「${suite.name}」添加用例`, form);
}

export function openImportTaskCaseModal(suite) {
  const tasks = (state.overview?.tasks ?? []).filter((t) => t.project_id === suite.project_id);
  if (tasks.length === 0) {
    toast('该项目下暂无可导入的历史任务', 'danger');
    return;
  }
  const taskSel = el('select', {}, tasks.map((t) => el('option', { value: t.id, text: `${t.title} (${t.state})` })));
  const splitSel = makeSplitSelect('development');
  const checksInput = el('textarea', {
    placeholder: '可选：留空由后端根据 feedback_tag / 历史 Diff / 路径范围自动推断；若无法推断将返回 422 要求手动填写 EvalCheckSpec[] JSON',
  });
  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      let explicitChecks;
      if (checksInput.value.trim()) {
        try {
          explicitChecks = JSON.parse(checksInput.value);
          if (!Array.isArray(explicitChecks)) {
            toast('自定义检查必须是 EvalCheckSpec[] JSON 数组', 'danger');
            return;
          }
        } catch {
          toast('Checks JSON 格式不合法', 'danger');
          return;
        }
      }
      try {
        await api(`/api/v1/evals/suites/${encodeURIComponent(suite.id)}/cases`, {
          method: 'POST',
          body: explicitChecks
            ? { fromTaskId: taskSel.value, split: splitSel.value, checks: explicitChecks }
            : { fromTaskId: taskSel.value, split: splitSel.value },
        });
        closeModal();
        toast('已将历史任务沉淀为回归用例', 'ok');
        await loadOverview({ quiet: true });
        await loadSuiteDetail(suite.id, { keepBatch: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('p', { class: 'text-sm muted', text: '将真实历史任务（包括曾被拒绝或打标的任务）转化为永久回归基准用例。系统拒绝生成仅含 no_ignored_touched 的空判据。' }),
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '选择历史任务' }), taskSel]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '数据分区 (split)' }), splitSel]),
    ]),
    el('label', { class: 'field' }, [
      el('span', { class: 'field-label', text: '覆盖或补充宿主检查 JSON（可选）' }),
      checksInput,
      el('span', {
        class: 'field-hint',
        text: '留空将自动从该任务的 feedback_tag、历史 Diff 与路径范围推断实质判据（如 file_changed / diff_contains）；推断不出时返回 422。',
      }),
    ]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '导入用例' }),
    ]),
  ]);
  openModal('从历史任务导入回归用例', form);
}

export function openRunEvalBatchModal(detail) {
  const harnesses = (state.overview?.harnesses ?? []).filter((h) => h.enabled);
  const agents = (state.overview?.agents ?? []).filter((a) => a.projectId === detail.suite.project_id && a.enabled);
  if (harnesses.length === 0) {
    toast('请先注册至少一个启用的 Harness', 'danger');
    return;
  }

  const maxSlotsSel = el('select', {}, [
    el('option', { value: '1', text: '1 槽位（不抢占日常任务）' }),
    el('option', { value: '2', text: '2 槽位（双路并行加速）' }),
  ]);
  const repeatSel = el('select', { dataset: { field: 'eval-repeat-count' } }, [
    el('option', { value: '1', text: '1 次（单次回放）' }),
    el('option', { value: '3', text: '3 次（推荐 · pass-all@3 抗随机波动）' }),
    el('option', { value: '2', text: '2 次' }),
    el('option', { value: '4', text: '4 次' }),
    el('option', { value: '5', text: '5 次（上限 · 稳健复测）' }),
  ]);
  const splitFilterSel = el('select', { dataset: { field: 'eval-split-filter' } }, [
    el('option', { value: 'all', text: '全部用例 (all)' }),
    el('option', { value: 'development', text: '仅 development 开发集' }),
    el('option', { value: 'validation', text: '仅 validation (holdout 留出集)' }),
  ]);
  const rowsWrap = el('div', { class: 'stack-sm' });
  const variantInputs = [];

  const addRow = (defaultHarness) => {
    const labelIn = el('input', { type: 'text', required: true, value: defaultHarness ?? harnesses[0].harnessId });
    const hSel = el('select', {}, harnesses.map((h) => el('option', { value: h.harnessId, text: `${h.name} (${h.harnessId})` })));
    if (defaultHarness) hSel.value = defaultHarness;
    hSel.addEventListener('change', () => {
      labelIn.value = hSel.value;
    });
    const aSel = el('select', {}, [
      el('option', { value: '', text: '不绑定 Agent' }),
      ...agents.map((a) => el('option', { value: a.id, text: `${a.name} (v${a.version})` })),
    ]);
    variantInputs.push({ labelIn, hSel, aSel });
    rowsWrap.appendChild(el('div', { class: 'entity-card' }, [
      el('div', { class: 'form-grid-2' }, [
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '变体标签' }), labelIn]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Harness' }), hSel]),
      ]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '绑定 Agent（可选）' }), aSel]),
    ]));
  };

  addRow(harnesses[0]?.harnessId);
  if (harnesses.length > 1) addRow(harnesses[1]?.harnessId);

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        const variants = variantInputs.map((v) => ({
          label: v.labelIn.value.trim(),
          harnessId: v.hSel.value,
          agentId: v.aSel.value || undefined,
        }));
        const res = await api(`/api/v1/evals/suites/${encodeURIComponent(detail.suite.id)}/run`, {
          method: 'POST',
          body: {
            variants,
            maxSlots: Number(maxSlotsSel.value),
            repeatCount: Number(repeatSel.value),
            splitFilter: splitFilterSel.value,
            createdBy: 'owner',
          },
        });
        closeModal();
        toast(`已启动评估回放批次 (${res.itemCount} 个运行任务)`, 'ok');
        await loadOverview({ quiet: true });
        state.selectedBatchId = res.batch.id;
        await loadSuiteDetail(detail.suite.id, { keepBatch: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('p', { class: 'text-sm muted', text: `将在当前仓库 HEAD 上冻结统一 base_sha 与 input_fingerprint，每次重复均在独立 worktree 中回放。` }),
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '重复次数 (repeat = 1..5)' }), repeatSel]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '用例分区过滤 (splitFilter)' }), splitFilterSel]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '并发槽位上限 (maxSlots)' }), maxSlotsSel]),
    rowsWrap,
    el('div', { class: 'row-between' }, [
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        text: '+ 添加对比变体',
        onClick: () => {
          if (variantInputs.length < 8) addRow(harnesses[0]?.harnessId);
        },
      }),
      el('div', { class: 'row' }, [
        el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
        el('button', { type: 'submit', class: 'btn btn-primary', text: '开始批量回放' }),
      ]),
    ]),
  ]);
  openModal(`批量回放：${detail.suite.name}`, form);
}

export function openCompareEvalBatchesModal(detail) {
  const batches = detail.batches ?? [];
  if (batches.length < 2) {
    toast('至少需要 2 个评估批次才可进行 A/B 对比', 'danger');
    return;
  }
  const makeLabel = (b) =>
    `${b.id.slice(0, 8)} · r${b.repeat_count ?? 1} · ${b.split_filter ?? 'all'} · fp:${shortSha(b.input_fingerprint)} (${b.state})`;
  const baseSel = el('select', { dataset: { field: 'compare-baseline' } }, batches.map((b) => el('option', { value: b.id, text: makeLabel(b) })));
  const candSel = el('select', { dataset: { field: 'compare-candidate' } }, batches.map((b) => el('option', { value: b.id, text: makeLabel(b) })));
  baseSel.value = batches[1].id;
  candSel.value = batches[0].id;

  const resultBox = el('div', { class: 'stack-sm', dataset: { panel: 'eval-compare-result' } });

  const runCompare = async () => {
    clear(resultBox);
    try {
      const cmp = await api(
        `/api/v1/evals/compare?baseline=${encodeURIComponent(baseSel.value)}&candidate=${encodeURIComponent(candSel.value)}`,
      );
      resultBox.appendChild(el('div', { class: 'row text-sm' }, [
        el('span', { class: 'badge badge-ok', text: 'input_fingerprint 完全一致 · 可比' }),
        el('code', { class: 'mono', text: `fp:${shortSha(cmp.inputFingerprint)}` }),
        el('span', { class: 'mono muted', text: `repeat=${cmp.repeatCount} · split=${cmp.splitFilter}` }),
      ]));
      const rows = (cmp.variantDeltas ?? []).map((vd) => el('tr', {}, [
        el('td', { text: vd.label }),
        el('td', { class: 'mono', text: formatPctDelta(vd.singlePassRateDelta) }),
        el('td', { class: 'mono', text: formatPctDelta(vd.passAllAtNDelta) }),
        el('td', { class: 'mono', text: formatPctDelta(vd.flipRateDelta) }),
        el('td', { class: 'mono', text: vd.costPerSolvedDeltaMicroUsd === null ? '—' : formatEvalCost(vd.costPerSolvedDeltaMicroUsd) }),
        el('td', { class: 'mono', text: `${vd.errorMatrixDelta.falseRejections}/${vd.errorMatrixDelta.missedViolations}/${vd.errorMatrixDelta.executionFailures}` }),
      ]));
      resultBox.appendChild(el('div', { class: 'table-wrap' }, [
        el('table', { class: 'data-table' }, [
          el('thead', {}, [
            el('tr', {}, [
              el('th', { text: '变体' }),
              el('th', { text: 'Δ 单次均分' }),
              el('th', { text: `Δ pass-all@${cmp.repeatCount}` }),
              el('th', { text: 'Δ 翻转率' }),
              el('th', { text: 'Δ 单题成本' }),
              el('th', { text: 'Δ 错误(误拒/漏检/故障)' }),
            ]),
          ]),
          el('tbody', {}, rows),
        ]),
      ]));
      const splitInfo = ['development', 'validation'].map((sp) => {
        const s = cmp.splitBreakdown?.[sp];
        if (!s || (s.baseline.itemCount === 0 && s.candidate.itemCount === 0)) return null;
        return el('div', { class: 'text-sm mono' }, [
          el('span', {
            class: `badge ${sp === 'validation' ? 'badge-warn' : 'badge-neutral'} mono`,
            text: sp === 'validation' ? 'validation (holdout 仅聚合)' : 'development',
          }),
          el('span', { text: ` Δ均分 ${formatPctDelta(s.singlePassRateDelta)} · Δpass-all ${formatPctDelta(s.passAllAtNDelta)} · Δ翻转 ${formatPctDelta(s.flipRateDelta)}` }),
        ]);
      });
      resultBox.appendChild(el('div', { class: 'stack-sm' }, splitInfo));
      resultBox.appendChild(el('pre', {
        class: 'code-block mono text-sm',
        text: JSON.stringify({
          baselineBatchId: cmp.baselineBatchId,
          candidateBatchId: cmp.candidateBatchId,
          baselineSha: cmp.baselineSha,
          candidateSha: cmp.candidateSha,
          evaluatorSha: cmp.evaluatorDigest,
        }, null, 2),
      }));
    } catch (err) {
      resultBox.appendChild(el('div', { class: 'inline-error', dataset: { error: 'fingerprint-mismatch' }, role: 'alert', text: err.message || '对比被拒绝' }));
    }
  };

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      await runCompare();
    },
  }, [
    el('p', {
      class: 'text-sm muted',
      text: '强制校验 base_sha、用例集（含 split/checks）、repeat_count、max_slots、split_filter 与 evaluator_digest 指纹完全一致；错配返回 422 拒绝。',
    }),
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '基线批次 (baseline)' }), baseSel]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '候选批次 (candidate)' }), candSel]),
    ]),
    el('div', { class: 'row' }, [
      el('button', { type: 'submit', class: 'btn btn-primary btn-sm', dataset: { action: 'submit-eval-compare' }, text: '执行同指纹对比' }),
    ]),
    resultBox,
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '关闭', onClick: closeModal }),
    ]),
  ]);

  openModal(`A/B 批次对比：${detail.suite.name}`, form);
  void runCompare();
}
