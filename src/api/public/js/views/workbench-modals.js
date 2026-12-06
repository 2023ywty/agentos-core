// Task, Experiment, Fork, Resume, Accept, and Apply-Branch modals for Workbench view.

import { api } from '../api.js';
import { FEEDBACK_TAGS } from '../constants.js';
import {
  clear,
  closeModal,
  el,
  inferAcceptance,
  openModal,
  parseLinesOrComma,
  shortSha,
  toast,
} from '../dom.js';
import { hooks, state } from '../state.js';
import { loadOverview, loadTaskDetail } from '../store.js';

export function openNewTaskModal() {
  const ov = state.overview;
  if (!ov || ov.projects.length === 0) {
    toast('请先在「项目与定时」中注册至少一个授权 Git 项目', 'danger');
    hooks.switchView('projects');
    return;
  }
  const enabledHarnesses = ov.harnesses.filter((h) => h.enabled);

  const projectSel = el('select', { required: true }, ov.projects.map((p) => el('option', { value: p.id, text: p.name })));
  if (state.projectFilter) projectSel.value = state.projectFilter;

  const agentSel = el('select');
  const harnessSel = el('select', {}, [
    el('option', { value: '', text: '使用所选 Agent 默认 Harness' }),
    ...enabledHarnesses.map((h) => el('option', { value: h.harnessId, text: `${h.name} (${h.harnessId}@v${h.version})` })),
  ]);

  const syncAgents = () => {
    clear(agentSel);
    agentSel.appendChild(el('option', { value: '', text: '不绑定 Agent（直接指定 Harness）' }));
    const scoped = ov.agents.filter((a) => a.projectId === projectSel.value && a.enabled);
    for (const a of scoped) {
      agentSel.appendChild(el('option', { value: a.id, text: `${a.name} (${a.role} · 默认 ${a.defaultHarnessId})` }));
    }
  };
  projectSel.addEventListener('change', syncAgents);
  syncAgents();

  const titleInput = el('input', { type: 'text', required: true, placeholder: '例如：为计费模块补充单元测试' });
  const descInput = el('textarea', { required: true, placeholder: '明确任务目标、修改要求与约束...' });
  const accInput = el('input', { type: 'text', placeholder: '例如：npm test 全部通过' });
  const pathsInput = el('textarea', { placeholder: '可选，逗号或换行分隔相对路径；若全部为文档后缀将自动推断 byte-review' });
  const kindSel = el('select', {}, [
    el('option', { value: '', text: '自动推断（按路径后缀）' }),
    el('option', { value: 'evidence-review', text: 'evidence-review（Agentic worktree + 证据验收）' }),
    el('option', { value: 'byte-review', text: 'byte-review（Proposal 只读提案 + 逐字节审批）' }),
  ]);
  const inferredHint = el('div', { class: 'field-hint', text: '当前自动推断：evidence-review' });
  const gateWarnBanner = el('div', { class: 'banner banner-warn text-sm hidden' });

  const updateInfer = () => {
    const paths = parseLinesOrComma(pathsInput.value);
    const effectiveKind = kindSel.value || inferAcceptance(paths);
    inferredHint.textContent = kindSel.value
      ? `已手动指定：${kindSel.value}`
      : `当前自动推断：${effectiveKind}`;

    // Proactive compatibility hint before submitting so doomed Harness x acceptanceKind combos are caught upfront
    const chosenAgent = ov.agents.find((a) => a.id === agentSel.value);
    const chosenHarnessId = harnessSel.value || chosenAgent?.defaultHarnessId || '';
    const h = ov.harnesses.find((x) => x.harnessId === chosenHarnessId);
    let warn = '';
    if (h) {
      const cap = ov.capabilities.find((c) => c.harnessId === h.harnessId && c.env === ov.info.env);
      if (h.adapterKind === 'proposal' && paths.length === 0) {
        warn = `提示：${h.harnessId} 为只读 ProposalAdapter，必须在「限定文件路径」中填写至少一个目标文件（例如 README.md）。`;
      } else if (h.adapterKind === 'acp') {
        if (!cap) {
          warn = `提示：${h.harnessId} 在 ${ov.info.env} 尚未完成实测探针（unmeasured），提交后将被能力闸门拦截；请先到 Harness Studio 运行「在线实测探针」。`;
        } else if (effectiveKind === 'byte-review' && (!cap.fsDelegate || cap.directDiskWriteBypass)) {
          warn = `提示：${h.harnessId} 实测绕过客户端文件围栏（direct_disk_write_bypass=1），不支持 byte-review；请改选 deepseek-proposal-flash / codebuddy-hy4-flash，或将验收模式改为 evidence-review。`;
        }
      }
    }
    if (warn) {
      gateWarnBanner.textContent = warn;
      gateWarnBanner.classList.remove('hidden');
    } else {
      gateWarnBanner.textContent = '';
      gateWarnBanner.classList.add('hidden');
    }
  };
  pathsInput.addEventListener('input', updateInfer);
  kindSel.addEventListener('change', updateInfer);
  harnessSel.addEventListener('change', updateInfer);
  agentSel.addEventListener('change', updateInfer);
  updateInfer();

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        const paths = parseLinesOrComma(pathsInput.value);
        const body = {
          projectId: projectSel.value,
          title: titleInput.value.trim(),
          description: descInput.value.trim(),
          acceptance: accInput.value.trim() || undefined,
          acceptanceKind: kindSel.value || undefined,
          paths: paths.length ? paths : undefined,
          agentId: agentSel.value || undefined,
          harnessId: harnessSel.value || undefined,
        };
        const res = await api('/api/v1/tasks', {
          method: 'POST',
          body,
          idempotent: true,
          idempotentPrefix: 'task',
        });
        closeModal();
        toast('任务已入队执行', 'ok');
        await loadOverview({ quiet: true });
        await loadTaskDetail(res.taskId);
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '目标项目' }), projectSel]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '验收模式' }), kindSel]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '任务标题' }), titleInput]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '任务描述 / 指令' }), descInput]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '验收标准（可选）' }), accInput]),
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '执行 Agent（可选）' }), agentSel]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '任务级 Harness 覆盖（可选）' }), harnessSel]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '限定文件路径（可选）' }), pathsInput, inferredHint]),
    gateWarnBanner,
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '提交任务' }),
    ]),
  ]);

  openModal('新建任务', form);
}

export function openExperimentModal(task) {
  const harnesses = (state.overview?.harnesses ?? []).filter((h) => h.enabled);
  if (harnesses.length === 0) {
    toast('暂无可用 Harness', 'danger');
    return;
  }

  const maxSlotsSel = el('select', {}, [
    el('option', { value: '1', text: '1 槽位（最保守，不抢占普通任务）' }),
    el('option', { value: '2', text: '2 槽位（双路并行）' }),
  ]);

  const variantsWrap = el('div', { class: 'stack-sm' });
  const variantRows = [];

  const addVariantRow = (defaultHarnessId) => {
    const hSel = el('select', {}, harnesses.map((h) => el('option', { value: h.harnessId, text: `${h.name} (${h.harnessId})` })));
    if (defaultHarnessId) hSel.value = defaultHarnessId;
    const instInput = el('input', { type: 'text', placeholder: '可选：覆盖此变体的附加指令' });
    const row = el('div', { class: 'entity-card' }, [
      el('div', { class: 'form-grid-2' }, [
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Harness' }), hSel]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '变体指令（可选）' }), instInput]),
      ]),
    ]);
    variantRows.push({ hSel, instInput, row });
    variantsWrap.appendChild(row);
  };

  addVariantRow(harnesses[0]?.harnessId);
  addVariantRow(harnesses[1]?.harnessId ?? harnesses[0]?.harnessId);

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        const variants = variantRows.map((v) => ({
          harnessId: v.hSel.value,
          instruction: v.instInput.value.trim() || undefined,
        }));
        await api(`/api/v1/tasks/${encodeURIComponent(task.id)}/experiments`, {
          method: 'POST',
          body: { createdBy: 'owner', maxSlots: Number(maxSlotsSel.value), variants },
        });
        closeModal();
        toast(`已创建 ${variants.length} 路 Fork-Run 对比实验`, 'ok');
        await loadOverview({ quiet: true });
        await loadTaskDetail(task.id);
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('p', { class: 'text-sm muted', text: '所有变体共享同一 base_sha，但各自在独立 Git worktree 中运行并接受实验组槽位上限约束。' }),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '实验组并发槽位上限 (maxSlots)' }), maxSlotsSel]),
    variantsWrap,
    el('div', { class: 'row-between' }, [
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        text: '+ 添加变体',
        onClick: () => {
          if (variantRows.length < 8) addVariantRow(harnesses[0]?.harnessId);
        },
      }),
      el('div', { class: 'row' }, [
        el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
        el('button', { type: 'submit', class: 'btn btn-primary', text: '启动对比实验' }),
      ]),
    ]),
  ]);

  openModal('发起 Fork-Run 对比实验', form);
}

export function openForkModal(run, ckptSeq) {
  const harnesses = (state.overview?.harnesses ?? []).filter((h) => h.enabled);
  const hSel = el('select', {}, [
    el('option', { value: '', text: `保持原 Harness (${run.harness_id})` }),
    ...harnesses.map((h) => el('option', { value: h.harnessId, text: `${h.name} (${h.harnessId})` })),
  ]);
  const instInput = el('textarea', { placeholder: '可选：从该 Checkpoint 继续的新指令或纠偏提示...' });

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        const res = await api(`/api/v1/runs/${encodeURIComponent(run.id)}/fork`, {
          method: 'POST',
          body: {
            harnessId: hSel.value || undefined,
            instruction: instInput.value.trim() || undefined,
            ckptSeq,
          },
        });
        closeModal();
        toast(`已从 Checkpoint #${ckptSeq} 分叉新 Run`, 'ok');
        await loadOverview({ quiet: true });
        state.selectedRunId = res.runId;
        await loadTaskDetail(run.task_id, { keepRun: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('div', { class: 'banner banner-info', text: `将基于 Run ${run.id.slice(0, 8)} 的 Checkpoint #${ckptSeq} tree 快照创建独立 worktree 分叉运行。` }),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '切换 Harness（可选）' }), hSel]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '分叉后指令（可选）' }), instInput]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '创建分叉 Run' }),
    ]),
  ]);
  openModal(`Checkpoint #${ckptSeq} 分叉重跑`, form);
}

export function openResumeModal(task, run) {
  const instInput = el('textarea', { placeholder: '可选：补充恢复续跑指令（留空则使用控制面确定性恢复摘要）' });
  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        const res = await api(`/api/v1/runs/${encodeURIComponent(run.id)}/resume`, {
          method: 'POST',
          body: { instruction: instInput.value.trim() || undefined },
        });
        closeModal();
        toast(`已以 ${res.mode} 模式恢复续跑`, 'ok');
        await loadOverview({ quiet: true });
        state.selectedRunId = res.runId;
        await loadTaskDetail(task.id, { keepRun: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('p', { class: 'text-sm muted', text: '若该 Harness 实测支持 session_load/session_resume 将走 L1 续跑；否则自动重放最后一个 Checkpoint 进入 L2 冷启动恢复。' }),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '附加恢复指令（可选）' }), instInput]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '开始恢复续跑' }),
    ]),
  ]);
  openModal('恢复中断运行 (L1 / L2)', form);
}

export function openAcceptModal(task, run, verdict = null) {
  const tagSel = el('select', {}, FEEDBACK_TAGS.map((t) => el('option', { value: t.value, text: t.label })));
  const needsAdjudication = Boolean(verdict && (verdict.verdict === 'amber' || verdict.verdict === 'red'));
  const catSel = el('select', {}, [
    el('option', { value: 'process_violation', text: 'process_violation（流程违规：如未配检查/同源降级但产物有效）' }),
    el('option', { value: 'accepted_risk', text: 'accepted_risk（风险已评估并接受）' }),
    el('option', { value: 'business_defect', text: 'business_defect（已知业务缺陷·带限放行）' }),
  ]);
  if (verdict?.verdict === 'red') catSel.value = 'accepted_risk';
  const limitsInput = el('textarea', {
    rows: '2',
    placeholder: '可选：已知局限 / 后续补救项（knownLimits）...',
  });
  const rationaleInput = el('textarea', {
    rows: '2',
    placeholder: '可选：人工放行理由（rationale）...',
  });

  const adjudicationBlock = needsAdjudication
    ? el('div', { class: 'adjudication-box stack-sm', dataset: { block: 'adjudication-form' } }, [
        el('div', { class: 'row-inline' }, [
          el('strong', { text: `⚖️ 非破坏性人工裁决（原始真值：${verdict.verdict.toUpperCase()}）` }),
          verdict.verdictDigest
            ? el('span', { class: 'badge badge-neutral mono', text: `anchor ${shortSha(verdict.verdictDigest)}` })
            : null,
        ]),
        el('p', {
          class: 'text-sm muted',
          text: '放行后将在只追加表 run_adjudications 新增不可变裁决票据，绝不原地篡改原始 run_truth_verdicts.verdict。',
        }),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '裁决分类 (category)' }), catSel]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '已知局限 (knownLimits)' }), limitsInput]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '放行理由 (rationale)' }), rationaleInput]),
      ])
    : null;

  const hasPolicyBlock = Boolean(
    verdict?.reasons?.some((r) => typeof r === 'string' && r.startsWith('policy_guard_blocked:')),
  );
  const overrideCheck = el('input', { type: 'checkbox', dataset: { field: 'allow-policy-override' } });
  const overrideReasonIn = el('textarea', {
    rows: '2',
    placeholder: '必填：人类覆写 P1 hard_guard 的明确理由（将计入 human_override_count 驱动 >35% 淘汰）...',
    dataset: { field: 'policy-override-reason' },
  });
  const overrideBox = el('div', {
    class: `adjudication-box stack-sm${hasPolicyBlock ? '' : ' hidden'}`,
    dataset: { block: 'policy-override-form' },
  }, [
    el('strong', { text: 'P1 hard_guard 人工豁免（仅限人类操作者）' }),
    el('p', {
      class: 'text-sm muted',
      text: '勾选并填写理由后将写入只增表 policy_rule_events (human_override)，累计覆写率 >35%（hit ≥ 5）将自动转 stale_review。Agent 身份一律 403 拒绝。',
    }),
    el('label', { class: 'checkbox-row' }, [overrideCheck, el('span', { text: '显式覆写本次 P1 hard_guard 拦截 (allowPolicyOverride)' })]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '覆写理由（≥ 3 字符）' }), overrideReasonIn]),
  ]);

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        const body = { runId: run.id, decidedBy: 'owner', feedbackTag: tagSel.value || undefined };
        if (needsAdjudication) {
          body.adjudication = {
            category: catSel.value,
            knownLimits: limitsInput.value.trim() || undefined,
            rationale: rationaleInput.value.trim() || undefined,
          };
        }
        if (overrideCheck.checked) {
          body.allowPolicyOverride = true;
          body.overrideReason = overrideReasonIn.value.trim();
        }
        await api(`/api/v1/tasks/${encodeURIComponent(task.id)}/accept`, {
          method: 'POST',
          body,
        });
        closeModal();
        toast(needsAdjudication ? '已验收交付并追加不可变裁决票据（原真值保持不变）' : '已验收该交付快照', 'ok');
        await loadOverview({ quiet: true });
        await loadTaskDetail(task.id, { keepRun: true });
      } catch (err) {
        if (String(err.message || '').includes('hard_guard') || err.denial === 'policy_guard_blocked') {
          overrideBox.classList.remove('hidden');
        }
        toast(err.message, 'danger');
      }
    },
  }, [
    el('p', { text: `确认将 Run #${run.attempt_no} (${run.harness_id}, tree ${shortSha(run.result_tree_sha)}) 标记为最终验收交付？` }),
    adjudicationBlock,
    overrideBox,
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '反馈标签（可选）' }), tagSel]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-ok', text: needsAdjudication ? '记录裁决并确认验收' : '确认验收' }),
    ]),
  ]);
  openModal('验收任务交付', form);
}

export function openApplyBranchModal(task, run) {
  const defaultBranch = `agentos/${task.id.slice(0, 8)}-${run.id.slice(0, 8)}`;
  const branchInput = el('input', { type: 'text', value: defaultBranch, required: true });
  const autoAcceptCheck = el('input', { type: 'checkbox', checked: task.state === 'review_required' });
  const overrideCheck = el('input', { type: 'checkbox' });
  const overrideReasonIn = el('textarea', { rows: '2', placeholder: '人类覆写 P1 hard_guard 的理由（≥ 3 字符）...' });
  const overrideBox = el('div', { class: 'adjudication-box stack-sm hidden' }, [
    el('strong', { text: 'P1 hard_guard 人工豁免' }),
    el('label', { class: 'checkbox-row' }, [overrideCheck, el('span', { text: '显式覆写 P1 hard_guard (allowPolicyOverride)' })]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '覆写理由' }), overrideReasonIn]),
  ]);

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        const body = {
          branchName: branchInput.value.trim(),
          autoAccept: autoAcceptCheck.checked,
          decidedBy: 'owner',
        };
        if (overrideCheck.checked) {
          body.allowPolicyOverride = true;
          body.overrideReason = overrideReasonIn.value.trim();
        }
        const res = await api(`/api/v1/runs/${encodeURIComponent(run.id)}/apply-branch`, {
          method: 'POST',
          body,
        });
        closeModal();
        toast(`已原子提交至分支 ${res.branchName} (${shortSha(res.commitSha)})`, 'ok');
        await loadOverview({ quiet: true });
        await loadTaskDetail(task.id, { keepRun: true });
      } catch (err) {
        if (String(err.message || '').includes('hard_guard') || err.denial === 'policy_guard_blocked') {
          overrideBox.classList.remove('hidden');
        }
        toast(err.message, 'danger');
      }
    },
  }, [
    el('p', { class: 'text-sm muted', text: '通过 commit-tree + update-ref 原子创建全新分支，绝不触碰源仓库工作区，且拒绝覆盖 main/master 或已存在分支。' }),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '目标新分支名' }), branchInput]),
    task.state !== 'completed'
      ? el('label', { class: 'checkbox-row' }, [autoAcceptCheck, el('span', { text: '同时自动验收当前交付 (autoAccept)' })])
      : null,
    overrideBox,
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '创建交付分支' }),
    ]),
  ]);
  openModal('交付快照到新分支', form);
}
