// View 4: Agent Studio (project-scoped versioned agents and Git HEAD Skills binding).

import { api } from '../api.js';
import { $, clear, closeModal, el, formatTime, openModal, shortSha, toast } from '../dom.js';
import { state } from '../state.js';
import { getFilteredAgents, loadOverview } from '../store.js';

export function renderAgentsView() {
  const ov = state.overview;
  const listEl = $('agents-list');
  clear(listEl);
  const agents = getFilteredAgents();
  const projectMap = new Map(ov.projects.map((p) => [p.id, p.name]));

  if (agents.length === 0) {
    listEl.appendChild(el('div', { class: 'empty-state' }, [
      el('p', { class: 'muted', text: '当前范围内暂无 Agent，点击右上角「新建 Agent」创建。' }),
    ]));
    return;
  }

  const grid = el('div', { class: 'card-grid' });
  for (const a of agents) {
    grid.appendChild(el('div', { class: 'entity-card' }, [
      el('div', { class: 'row-between' }, [
        el('div', { class: 'row' }, [
          el('strong', { text: a.name }),
          el('span', { class: 'badge badge-neutral mono', text: `v${a.version}` }),
        ]),
        el('div', { class: 'row' }, [
          el('span', { class: 'badge badge-info', text: a.role }),
          a.enabled
            ? el('span', { class: 'badge badge-ok', text: '启用' })
            : el('span', { class: 'badge badge-neutral', text: '停用' }),
        ]),
      ]),
      el('div', { class: 'row text-sm muted' }, [
        el('span', { text: `项目: ${projectMap.get(a.projectId) ?? a.projectId.slice(0, 8)}` }),
        el('span', { text: '·' }),
        el('span', { class: 'mono', text: `默认 Harness: ${a.defaultHarnessId}` }),
      ]),
      a.requireApproval
        ? el('span', { class: 'badge badge-warn', text: '要求人工审批' })
        : null,
      a.instructions
        ? el('p', { class: 'text-sm muted', text: a.instructions.slice(0, 180) + (a.instructions.length > 180 ? '…' : '') })
        : el('p', { class: 'text-sm muted', text: '（无附加系统指令）' }),
      el('div', { class: 'row' }, [
        el('span', { class: 'text-sm muted', text: '绑定 Skills:' }),
        ...(a.skills.length
          ? a.skills.map((s) => el('span', { class: 'badge badge-neutral mono', text: `${s.name}@${shortSha(s.blobSha)}` }))
          : [el('span', { class: 'text-sm muted', text: '无' })]),
      ]),
      el('div', { class: 'row-between' }, [
        el('span', { class: 'text-sm muted', text: formatTime(a.createdAt) }),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          text: '编辑 / 升版本',
          onClick: () => openAgentModal(a),
        }),
      ]),
    ]));
  }
  listEl.appendChild(grid);
}

export function openAgentModal(existing) {
  const ov = state.overview;
  if (!ov || ov.projects.length === 0 || ov.harnesses.length === 0) {
    toast('请先注册至少一个项目和一个 Harness', 'danger');
    return;
  }
  const isEdit = Boolean(existing);
  const projectSel = el('select', { disabled: isEdit }, ov.projects.map((p) => el('option', { value: p.id, text: p.name })));
  if (existing) projectSel.value = existing.projectId;
  else if (state.projectFilter) projectSel.value = state.projectFilter;

  const roleSel = el('select', { disabled: isEdit }, ['developer', 'product', 'reviewer'].map((r) => el('option', { value: r, text: r })));
  if (existing) roleSel.value = existing.role;

  const harnessSel = el('select', {}, ov.harnesses.map((h) => el('option', { value: h.harnessId, text: `${h.name} (${h.harnessId})` })));
  if (existing) harnessSel.value = existing.defaultHarnessId;

  const nameInput = el('input', { type: 'text', value: existing?.name ?? '', required: true, placeholder: '例如：后端主力工程师' });
  const instInput = el('textarea', { text: existing?.instructions ?? '', placeholder: '角色职责、代码规范、测试要求...' });
  const approvalCheck = el('input', { type: 'checkbox', checked: existing ? existing.requireApproval : false });
  const enabledCheck = el('input', { type: 'checkbox', checked: existing ? existing.enabled : true });

  // Bound skills state (map keyed by source + blobSha)
  const boundSkills = new Map((existing?.skills ?? []).map((s) => [`${s.source}:${s.blobSha}`, s]));
  const skillsBox = el('div', { class: 'stack-sm' });
  const skillPreviewBox = el('pre', { class: 'timeline-payload hidden' });

  const loadSkillsForProject = async () => {
    clear(skillsBox);
    skillsBox.appendChild(el('span', { class: 'text-sm muted', text: '正在从项目 Git HEAD 读取已提交 Skills...' }));
    try {
      const res = await api(`/api/v1/projects/${encodeURIComponent(projectSel.value)}/skills`);
      clear(skillsBox);
      if (!res.skills || res.skills.length === 0) {
        skillsBox.appendChild(el('span', { class: 'text-sm muted', text: '该仓库 HEAD 中未发现 .agents/skills/<name>/SKILL.md 已提交技能文件。' }));
        return;
      }
      for (const ref of res.skills) {
        const key = `${ref.source}:${ref.blobSha}`;
        const renderSkillRow = () => {
          const isBound = boundSkills.has(key);
          const toggleBtn = el('button', {
            type: 'button',
            class: isBound ? 'btn btn-ok btn-sm' : 'btn btn-secondary btn-sm',
            text: isBound ? '已绑定（点击解绑）' : '绑定 Skill',
            onClick: async () => {
              if (boundSkills.has(key)) {
                boundSkills.delete(key);
                row.replaceWith(renderSkillRow());
                return;
              }
              try {
                const loaded = await api(`/api/v1/projects/${encodeURIComponent(projectSel.value)}/skills/read`, {
                  method: 'POST',
                  body: ref,
                });
                boundSkills.set(key, loaded.skill);
                row.replaceWith(renderSkillRow());
              } catch (err) {
                toast(err.message, 'danger');
              }
            },
          });
          const previewBtn = el('button', {
            type: 'button',
            class: 'btn btn-ghost btn-sm',
            text: '预览',
            onClick: async () => {
              try {
                const loaded = await api(`/api/v1/projects/${encodeURIComponent(projectSel.value)}/skills/read`, {
                  method: 'POST',
                  body: ref,
                });
                skillPreviewBox.textContent = `# ${loaded.skill.name} (${loaded.skill.source} @ ${shortSha(loaded.skill.blobSha)})\n\n${loaded.skill.content}`;
                skillPreviewBox.classList.remove('hidden');
              } catch (err) {
                toast(err.message, 'danger');
              }
            },
          });
          const row = el('div', { class: 'skill-item' }, [
            el('div', { class: 'row' }, [
              el('strong', { text: ref.name }),
              el('code', { text: ref.source }),
              el('span', { class: 'text-sm muted mono', text: shortSha(ref.blobSha) }),
            ]),
            el('div', { class: 'row' }, [previewBtn, toggleBtn]),
          ]);
          return row;
        };
        skillsBox.appendChild(renderSkillRow());
      }
    } catch (err) {
      clear(skillsBox);
      skillsBox.appendChild(el('span', { class: 'text-sm muted', text: `读取仓库 Skills 失败: ${err.message}` }));
    }
  };
  projectSel.addEventListener('change', () => {
    boundSkills.clear();
    skillPreviewBox.classList.add('hidden');
    loadSkillsForProject();
  });
  loadSkillsForProject();

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      const skills = [...boundSkills.values()];
      try {
        if (isEdit) {
          await api(`/api/v1/agents/${encodeURIComponent(existing.id)}`, {
            method: 'POST',
            body: {
              version: existing.version,
              name: nameInput.value.trim(),
              defaultHarnessId: harnessSel.value,
              instructions: instInput.value,
              requireApproval: approvalCheck.checked,
              enabled: enabledCheck.checked,
              skills,
            },
          });
          toast(`已升级 Agent「${nameInput.value.trim()}」至 v${existing.version + 1}`, 'ok');
        } else {
          await api('/api/v1/agents', {
            method: 'POST',
            body: {
              projectId: projectSel.value,
              role: roleSel.value,
              name: nameInput.value.trim(),
              defaultHarnessId: harnessSel.value,
              instructions: instInput.value,
              requireApproval: approvalCheck.checked,
              enabled: enabledCheck.checked,
              skills,
            },
          });
          toast('已创建新 Agent', 'ok');
        }
        closeModal();
        await loadOverview({ quiet: true });
      } catch (err) {
        toast(err.status === 409 ? '乐观锁冲突：该 Agent 已被更新，请刷新后重试' : err.message, 'danger');
        if (err.status === 409) await loadOverview({ quiet: true });
      }
    },
  }, [
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '所属项目' }), projectSel]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '角色' }), roleSel]),
    ]),
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Agent 名称' }), nameInput]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '默认 Harness' }), harnessSel]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '系统指令 (instructions)' }), instInput]),
    el('div', { class: 'row' }, [
      el('label', { class: 'checkbox-row' }, [approvalCheck, el('span', { text: '默认要求审批' })]),
      el('label', { class: 'checkbox-row' }, [enabledCheck, el('span', { text: '启用此 Agent' })]),
    ]),
    el('div', { class: 'field' }, [
      el('span', { class: 'field-label', text: '仓库已提交 Skills（按 blobSha 锁定）' }),
      skillsBox,
      skillPreviewBox,
    ]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: isEdit ? `保存为 v${existing.version + 1}` : '创建 Agent' }),
    ]),
  ]);

  openModal(isEdit ? `编辑 Agent: ${existing.name}` : '新建 Agent', form);
}
