// Eval Bench modals (create suite, add case, import from historical task, launch batch replay).

import { api } from '../api.js';
import { closeModal, el, openModal, toast } from '../dom.js';
import { hooks, state } from '../state.js';
import { loadOverview, loadSuiteDetail } from '../store.js';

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
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '首条基准用例标题' }), caseTitle]),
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
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '用例标题' }), titleInput]),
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
            ? { fromTaskId: taskSel.value, checks: explicitChecks }
            : { fromTaskId: taskSel.value },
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
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '选择历史任务' }), taskSel]),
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
          body: { variants, maxSlots: Number(maxSlotsSel.value), createdBy: 'owner' },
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
    el('p', { class: 'text-sm muted', text: `将在当前仓库 HEAD 上冻结统一 base_sha，回放全部 ${detail.cases.length} 条用例并通过能力闸门与宿主检查自动评分。` }),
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
