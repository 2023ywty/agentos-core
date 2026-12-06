// View 5: Projects & Schedules (authorized Git repos, optimistic-lock rename, and Cron schedules).

import { api } from '../api.js';
import { $, clear, closeModal, el, formatTime, openModal, parseLinesOrComma, stateBadge, toast } from '../dom.js';
import { state } from '../state.js';
import { loadOverview } from '../store.js';

export function renderProjectsView() {
  const ov = state.overview;
  const projEl = $('projects-list');
  clear(projEl);

  if (ov.projects.length === 0) {
    projEl.appendChild(el('div', { class: 'empty-state' }, [
      el('p', { class: 'muted', text: '暂无已授权 Git 项目，请点击「注册项目」。' }),
    ]));
  } else {
    const grid = el('div', { class: 'card-grid' });
    for (const p of ov.projects) {
      let profileSummary = '未配真值 · 仅异常推送';
      try {
        const parsed = p.truth_profile_json ? JSON.parse(p.truth_profile_json) : {};
        const checkCount = Array.isArray(parsed.checks) ? parsed.checks.length : 0;
        const modeText = parsed.notifyMode === 'all' ? '全量推送' : '仅异常推送';
        const brText = parsed.blindReview?.enabled ? ` · 盲审:${parsed.blindReview.trigger || 'sensitive_or_goal'}` : '';
        profileSummary = checkCount > 0 ? `真值 ${checkCount} 项 · ${modeText}${brText}` : `未配真值 · ${modeText}${brText}`;
      } catch {
        // Ignore malformed profile string
      }
      grid.appendChild(el('div', { class: 'entity-card' }, [
        el('div', { class: 'row-between' }, [
          el('div', { class: 'row' }, [
            el('strong', { text: p.name }),
            el('span', { class: 'badge badge-neutral mono', text: `v${p.version}` }),
          ]),
          stateBadge(p.status),
        ]),
        el('div', { class: 'text-sm mono muted', text: p.workspace_root }),
        el('div', { class: 'row-between' }, [
          el('span', { class: 'badge badge-info', text: profileSummary }),
          el('div', { class: 'row' }, [
            el('button', {
              type: 'button',
              class: 'btn btn-secondary btn-sm',
              text: '真值策略',
              onClick: () => { void openTruthProfileModal(p); },
            }),
            el('button', {
              type: 'button',
              class: 'btn btn-secondary btn-sm',
              text: '重命名',
              onClick: () => openRenameProjectModal(p),
            }),
          ]),
        ]),
      ]));
    }
    projEl.appendChild(grid);
  }

  // Schedules
  const schedEl = $('schedules-list');
  clear(schedEl);
  const projectMap = new Map(ov.projects.map((p) => [p.id, p.name]));
  const schedules = state.projectFilter
    ? ov.schedules.filter((s) => s.projectId === state.projectFilter)
    : ov.schedules;

  if (schedules.length === 0) {
    schedEl.appendChild(el('p', { class: 'muted text-sm', text: '暂无定时任务。' }));
    return;
  }

  const list = el('div', { class: 'stack-md' });
  for (const s of schedules) {
    const ruleText = s.rule.kind === 'cron'
      ? `cron: ${s.rule.expression} (${s.rule.timezone})`
      : s.rule.kind === 'interval'
        ? `interval: 每 ${Math.round(s.rule.everyMs / 1000)}s`
        : `once: ${s.rule.runAt}`;

    const runAction = async (action) => {
      try {
        const res = await api(`/api/v1/schedules/${encodeURIComponent(s.id)}/action`, {
          method: 'POST',
          body: { action },
          idempotent: true,
          idempotentPrefix: `sched-${action}`,
        });
        toast(res.reason ? `触发结果: ${res.reason}` : `定时任务已执行 ${action}`, 'ok');
        await loadOverview({ quiet: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    };

    list.appendChild(el('div', { class: 'entity-card' }, [
      el('div', { class: 'row-between' }, [
        el('div', { class: 'row' }, [
          el('strong', { text: s.title }),
          stateBadge(s.state),
          el('span', { class: 'badge badge-neutral', text: projectMap.get(s.projectId) ?? s.projectId.slice(0, 8) }),
        ]),
        el('div', { class: 'row' }, [
          s.state === 'active'
            ? el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: '暂停', onClick: () => runAction('pause') })
            : s.state === 'paused'
              ? el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: '恢复', onClick: () => runAction('resume') })
              : null,
          el('button', { type: 'button', class: 'btn btn-primary btn-sm', text: '立即触发', onClick: () => runAction('run') }),
        ]),
      ]),
      el('div', { class: 'row text-sm muted mono' }, [
        el('span', { text: ruleText }),
        el('span', { text: '·' }),
        el('span', { text: `下次触发: ${formatTime(s.nextAt)}` }),
      ]),
      s.firings && s.firings.length > 0
        ? el('div', { class: 'text-sm muted mono', text: `最近触发: ${s.firings.slice(0, 3).map((f) => `${formatTime(f.recorded_at)} (${f.task_id ? 'task:' + f.task_id.slice(0, 8) : f.reason})`).join(' | ')}` })
        : null,
    ]));
  }
  schedEl.appendChild(list);
}

export function openNewProjectModal() {
  const roots = state.overview?.info?.allowedRoots ?? [];
  const pathInput = el('input', { type: 'text', required: true, placeholder: '本地 Git 仓库绝对路径，例如 D:\\AiSpace\\Development\\my-repo' });
  const nameInput = el('input', { type: 'text', placeholder: '可选：显示名称（留空默认目录名）' });

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        await api('/api/v1/projects', {
          method: 'POST',
          body: { path: pathInput.value.trim(), name: nameInput.value.trim() || undefined },
        });
        closeModal();
        toast('已注册授权 Git 项目', 'ok');
        await loadOverview({ quiet: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('div', { class: 'field-hint', text: `当前允许根目录：${roots.join(' ; ')}` }),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Git 仓库路径' }), pathInput]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '项目名称（可选）' }), nameInput]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '注册项目' }),
    ]),
  ]);
  openModal('注册授权 Git 项目', form);
}

export function openRenameProjectModal(project) {
  const nameInput = el('input', { type: 'text', value: project.name, required: true });
  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        await api(`/api/v1/projects/${encodeURIComponent(project.id)}/rename`, {
          method: 'POST',
          body: { version: project.version, name: nameInput.value.trim() },
        });
        closeModal();
        toast('项目已重命名', 'ok');
        await loadOverview({ quiet: true });
      } catch (err) {
        toast(err.status === 409 ? '乐观锁冲突：项目版本已变化' : err.message, 'danger');
        if (err.status === 409) await loadOverview({ quiet: true });
      }
    },
  }, [
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: `新名称（当前版本 v${project.version}）` }), nameInput]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '保存' }),
    ]),
  ]);
  openModal('重命名项目', form);
}

export function openNewScheduleModal() {
  const ov = state.overview;
  if (!ov || ov.projects.length === 0 || ov.harnesses.length === 0) {
    toast('请先注册项目与 Harness', 'danger');
    return;
  }

  const projectSel = el('select', {}, ov.projects.map((p) => el('option', { value: p.id, text: p.name })));
  const harnessSel = el('select', {}, ov.harnesses.filter((h) => h.enabled).map((h) => el('option', { value: h.harnessId, text: `${h.name} (${h.harnessId})` })));
  const kindSel = el('select', {}, [
    el('option', { value: '', text: '自动推断（按路径后缀）' }),
    el('option', { value: 'evidence-review', text: 'evidence-review（工作树自动执行）' }),
    el('option', { value: 'byte-review', text: 'byte-review（提案审批落盘）' }),
  ]);
  const titleInput = el('input', { type: 'text', required: true, placeholder: '例如：每日巡检依赖更新' });
  const descInput = el('textarea', { required: true, placeholder: '定时任务的执行指令...' });
  const pathsInput = el('textarea', { placeholder: '可选，逗号或换行分隔相对路径（使用 ProposalAdapter 时必填，如 README.md）' });
  const ruleKindSel = el('select', {}, [
    el('option', { value: 'cron', text: 'Cron 表达式' }),
    el('option', { value: 'interval', text: '固定间隔 (分钟)' }),
    el('option', { value: 'once', text: '单次 ISO 时间' }),
  ]);
  const ruleValInput = el('input', { type: 'text', value: '0 9 * * *', required: true });
  const tzInput = el('input', { type: 'text', value: 'Asia/Shanghai' });
  const ruleHint = el('span', { class: 'field-hint', text: 'Cron 格式如 0 9 * * *（每天 09:00）' });

  ruleKindSel.addEventListener('change', () => {
    if (ruleKindSel.value === 'cron') {
      ruleValInput.value = '0 9 * * *';
      ruleHint.textContent = '标准 5 段 Cron 表达式';
    } else if (ruleKindSel.value === 'interval') {
      ruleValInput.value = '60';
      ruleHint.textContent = '输入分钟数（1 - 1440 分钟）';
    } else {
      ruleValInput.value = new Date(Date.now() + 3600_000).toISOString();
      ruleHint.textContent = 'ISO 8601 时间戳（必须晚于当前时间）';
    }
  });

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      let rule;
      if (ruleKindSel.value === 'cron') {
        rule = { kind: 'cron', expression: ruleValInput.value.trim(), timezone: tzInput.value.trim() || 'Asia/Shanghai' };
      } else if (ruleKindSel.value === 'interval') {
        const mins = Number(ruleValInput.value);
        rule = { kind: 'interval', everyMs: Math.round(mins * 60_000) };
      } else {
        rule = { kind: 'once', runAt: ruleValInput.value.trim() };
      }

      try {
        const paths = parseLinesOrComma(pathsInput.value);
        await api('/api/v1/schedules', {
          method: 'POST',
          idempotent: true,
          idempotentPrefix: 'sched',
          body: {
            template: {
              projectId: projectSel.value,
              title: titleInput.value.trim(),
              description: descInput.value.trim(),
              acceptance: '',
              acceptanceKind: kindSel.value || undefined,
              paths: paths.length ? paths : undefined,
              harnessId: harnessSel.value,
            },
            rule,
          },
        });
        closeModal();
        toast('定时任务已创建', 'ok');
        await loadOverview({ quiet: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '项目' }), projectSel]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Harness' }), harnessSel]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '验收模式' }), kindSel]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '定时任务标题' }), titleInput]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '执行指令' }), descInput]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '限定文件路径（可选，Proposal 必填）' }), pathsInput]),
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '调度类型' }), ruleKindSel]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '时区（仅 Cron）' }), tzInput]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '调度参数' }), ruleValInput, ruleHint]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '创建定时任务' }),
    ]),
  ]);

  openModal('新建定时任务', form);
}

async function openTruthProfileModal(project) {
  let latestProject = project;
  let profile = { checks: [], sensitivePaths: [], notifyMode: 'exception_only', allowBypassGreen: false };
  try {
    const res = await api(`/api/v1/projects/${encodeURIComponent(project.id)}/truth-profile`);
    latestProject = res.project;
    profile = res.profile;
  } catch (err) {
    toast(err.message || '读取项目真值策略失败', 'danger');
    return;
  }

  const notifySel = el('select', {}, [
    el('option', { value: 'exception_only', text: 'exception_only（推荐：绿灯静默入批量池，仅异常推送飞书）' }),
    el('option', { value: 'all', text: 'all（全量推送每一次交付完成卡片）' }),
  ]);
  notifySel.value = profile.notifyMode === 'all' ? 'all' : 'exception_only';

  const allowBypassChk = el('input', { type: 'checkbox' });
  allowBypassChk.checked = Boolean(profile.allowBypassGreen);

  const sensitiveInput = el('textarea', {
    rows: '2',
    placeholder: '每行或逗号分隔敏感路径，如 package.json, src/storage/schema.ts（触碰即降级为黄灯提醒）',
  });
  sensitiveInput.value = (profile.sensitivePaths ?? []).join('\n');

  const protectedTestsInput = el('textarea', {
    rows: '2',
    placeholder: '默认：test/, tests/, __tests__/, *.test.*, *.spec.*（留空表示关闭；仅修改/删除既有测试标黄，新增测试不误报）',
  });
  protectedTestsInput.value = (profile.protectedTestPaths ?? ['test/', 'tests/', '__tests__/', '*.test.*', '*.spec.*']).join('\n');

  const br = profile.blindReview ?? { enabled: false, trigger: 'sensitive_or_goal', reviewerHarnessId: null, maxReviewRounds: 1 };
  const brEnabledChk = el('input', { type: 'checkbox' });
  brEnabledChk.checked = Boolean(br.enabled);
  const brTriggerSel = el('select', {}, [
    el('option', { value: 'sensitive_or_goal', text: 'sensitive_or_goal（推荐：敏感/测试改动 & Goal 合后）' }),
    el('option', { value: 'goal_only', text: 'goal_only（仅 Goal 合后总交付）' }),
    el('option', { value: 'always', text: 'always（所有任务与 Goal）' }),
  ]);
  brTriggerSel.value = br.trigger || 'sensitive_or_goal';
  const enabledHarnesses = (state.overview?.harnesses ?? []).filter((h) => h.enabled);
  const brReviewerSel = el('select', {}, [
    el('option', { value: '', text: '自动优选异构 Harness（优先 local / free）' }),
    ...enabledHarnesses.map((h) => el('option', {
      value: h.harnessId,
      text: `${h.name} (${h.harnessId} · family:${h.policy?.modelFamily || '未声明'})`,
    })),
  ]);
  brReviewerSel.value = br.reviewerHarnessId || '';
  const brRoundsSel = el('select', {}, [
    el('option', { value: '0', text: '0 轮（仅报告不自动返工）' }),
    el('option', { value: '1', text: '1 轮（推荐默认）' }),
    el('option', { value: '2', text: '2 轮（硬上限）' }),
  ]);
  brRoundsSel.value = String(typeof br.maxReviewRounds === 'number' ? br.maxReviewRounds : 1);

  const vs = profile.verifierSandbox ?? { mode: 'worktree' };
  const vsModeSel = el('select', {}, [
    el('option', { value: 'worktree', text: 'worktree（T0 宿主机临时检出 · 兼容 Windows npm.cmd / NTFS linkDirs）' }),
    el('option', { value: 'container', text: 'container（T1 Docker · 强制 --network none & 零密钥 · D7）' }),
  ]);
  vsModeSel.value = vs.mode === 'container' ? 'container' : 'worktree';
  const vsImageInput = el('input', {
    type: 'text',
    value: vs.image || '',
    placeholder: '默认 agentos-t1-verifier:v1',
  });
  const vsMountRoChk = el('input', { type: 'checkbox' });
  vsMountRoChk.checked = vs.mountLinkDirsReadOnly === true;
  const vsCpusInput = el('input', { type: 'number', min: '0.25', max: '16', step: '0.25', value: vs.cpus ?? '', placeholder: '2' });
  const vsMemInput = el('input', { type: 'number', min: '256', max: '32768', step: '256', value: vs.memoryMb ?? '', placeholder: '2048' });

  const checksInput = el('textarea', {
    rows: '7',
    class: 'mono',
    placeholder: '[{"kind":"no_ignored_touched","allowPrefixes":["dist/"]},{"kind":"artifact_quotes_match"}]',
  });
  checksInput.value = JSON.stringify(profile.checks ?? [], null, 2);

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (ev) => {
      ev.preventDefault();
      let checks;
      try {
        checks = JSON.parse(checksInput.value.trim() || '[]');
        if (!Array.isArray(checks)) throw new Error('checks 必须是 JSON 数组');
      } catch (err) {
        toast(`真值检查 JSON 格式错误: ${err.message}`, 'danger');
        return;
      }
      try {
        await api(`/api/v1/projects/${encodeURIComponent(latestProject.id)}/truth-profile`, {
          method: 'POST',
          body: {
            version: latestProject.version,
            notifyMode: notifySel.value,
            allowBypassGreen: allowBypassChk.checked,
            sensitivePaths: parseLinesOrComma(sensitiveInput.value),
            protectedTestPaths: parseLinesOrComma(protectedTestsInput.value),
            blindReview: {
              enabled: brEnabledChk.checked,
              trigger: brTriggerSel.value,
              reviewerHarnessId: brReviewerSel.value || null,
              maxReviewRounds: Number(brRoundsSel.value),
            },
            verifierSandbox: {
              mode: vsModeSel.value,
              ...(vsImageInput.value.trim() ? { image: vsImageInput.value.trim() } : {}),
              ...(vsMountRoChk.checked ? { mountLinkDirsReadOnly: true } : {}),
              ...(vsCpusInput.value !== '' ? { cpus: Number(vsCpusInput.value) } : {}),
              ...(vsMemInput.value !== '' ? { memoryMb: Math.trunc(Number(vsMemInput.value)) } : {}),
            },
            checks,
          },
        });
        closeModal();
        toast('项目真值与通知策略已保存', 'ok');
        await loadOverview({ quiet: true });
      } catch (err) {
        toast(err.message || '保存失败', 'danger');
      }
    },
  }, [
    el('p', { class: 'muted text-sm', text: `项目：${latestProject.name} (v${latestProject.version})。无独立检查且无通过的异构盲审时，最高评 🟡 amber (unverified_no_checks)。` }),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '飞书通知分流模式' }), notifySel]),
    el('label', { class: 'checkbox-row' }, [
      allowBypassChk,
      el('span', { text: '允许绕过写围栏的 Harness（如 dsh）在全检通过时进入绿灯静默池（默认关闭 / fail-closed）' }),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '敏感路径列表（触碰即降级为 🟡 待复核）' }), sensitiveInput]),
    el('label', { class: 'field' }, [
      el('span', { class: 'field-label', text: '受保护既有测试路径（修改/删除既有测试标 🟡 test_files_modified，绝不自动覆盖；新增测试不误报）' }),
      protectedTestsInput,
    ]),
    el('div', { class: 'entity-card stack-sm' }, [
      el('strong', { class: 'text-sm', text: 'Tier 2 异构交叉盲审（Write-BlindReview · blind-diff-only）' }),
      el('label', { class: 'checkbox-row' }, [
        brEnabledChk,
        el('span', { text: '启用 Tier 2 异构盲审（硬校验 reviewer.modelFamily ≠ author.modelFamily，剥离作者自述）' }),
      ]),
      el('div', { class: 'form-grid-2' }, [
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '触发条件' }), brTriggerSel]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '单任务/子节点自动返工上限' }), brRoundsSel]),
      ]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '指定审校 Harness（可选）' }), brReviewerSel]),
      el('span', { class: 'field-hint', text: 'Goal 合后总盲审失败一律停在 review_required 交人工决策，绝不自动改全仓。' }),
    ]),
    el('div', { class: 'entity-card stack-sm', dataset: { panel: 'verifier-sandbox-config' } }, [
      el('strong', { class: 'text-sm', text: 'Verifier 命令验真沙箱（D7 · 断网防投毒）' }),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '执行层级' }), vsModeSel]),
      el('div', { class: 'form-grid-2' }, [
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Linux 验真镜像' }), vsImageInput]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'CPU / 内存限制' }), el('div', { class: 'row-inline' }, [vsCpusInput, vsMemInput])]),
      ]),
      el('label', { class: 'checkbox-row' }, [
        vsMountRoChk,
        el('span', { text: '将 check.linkDirs 以只读（:ro）挂载入容器（仅适用于纯 JS / Linux 兼容依赖）' }),
      ]),
      el('span', { class: 'field-hint', text: 'container 模式下硬编码 --network none 且绝不注入任何 envRefs 密钥；Docker 未启动时命令检查 fail-closed 判红。' }),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '默认真值检查（JSON 数组；支持 artifact_min_structure / artifact_paths_exist / artifact_quotes_match）' }), checksInput]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '保存策略' }),
    ]),
  ]);

  openModal('项目真值与通知策略', form);
}
