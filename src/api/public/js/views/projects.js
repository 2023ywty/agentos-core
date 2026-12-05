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
          el('span', { class: 'text-sm muted mono', text: p.slug }),
          el('button', {
            type: 'button',
            class: 'btn btn-secondary btn-sm',
            text: '重命名',
            onClick: () => openRenameProjectModal(p),
          }),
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
