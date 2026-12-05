// View 3: Harness Studio (registered harnesses, capability matrix, live probes, and modals).

import { api } from '../api.js';
import { HARNESS_PRESETS } from '../constants.js';
import { $, clear, closeModal, el, formatTime, openModal, parseLinesOrComma, toast } from '../dom.js';
import { state } from '../state.js';
import { loadOverview, runLiveHarnessProbe } from '../store.js';

export function renderHarnessesView() {
  const ov = state.overview;
  const listEl = $('harnesses-list');
  clear(listEl);

  if (ov.harnesses.length === 0) {
    listEl.appendChild(el('div', { class: 'empty-state' }, [
      el('p', { class: 'muted', text: '尚未注册任何 Harness，请点击右上角「新建 Harness」并选用国产预设。' }),
    ]));
  } else {
    const grid = el('div', { class: 'card-grid' });
    for (const h of ov.harnesses) {
      grid.appendChild(el('div', { class: 'entity-card' }, [
        el('div', { class: 'row-between' }, [
          el('div', { class: 'row' }, [
            el('strong', { text: h.name }),
            el('span', { class: 'badge badge-neutral mono', text: `v${h.version}` }),
          ]),
          el('div', { class: 'row' }, [
            el('span', { class: 'badge badge-info mono', text: h.adapterKind }),
            h.enabled
              ? el('span', { class: 'badge badge-ok', text: '启用' })
              : el('span', { class: 'badge badge-neutral', text: '停用' }),
          ]),
        ]),
        el('div', { class: 'text-sm mono muted', text: `ID: ${h.harnessId}` }),
        el('div', { class: 'text-sm mono', text: `${h.binOrUrl}${h.args.length ? ' ' + h.args.join(' ') : ''}` }),
        el('div', { class: 'row text-sm' }, [
          el('span', { class: 'muted', text: '环境变量引用:' }),
          ...(h.envRefs.length ? h.envRefs.map((e) => el('code', { text: e })) : [el('span', { class: 'muted', text: '无' })]),
        ]),
        el('div', { class: 'text-sm muted mono', text: `policy: ${JSON.stringify(h.policy)}` }),
        el('div', { class: 'row-between' }, [
          el('span', { class: 'text-sm muted', text: formatTime(h.createdAt) }),
          el('div', { class: 'row' }, [
            el('button', {
              type: 'button',
              class: 'btn btn-primary btn-sm',
              dataset: { probeHarness: h.harnessId },
              disabled: state.probingHarnessIds.has(h.harnessId),
              text: state.probingHarnessIds.has(h.harnessId) ? '探针实测中…' : '在线实测探针',
              onClick: () => runLiveHarnessProbe(h.harnessId),
            }),
            el('button', {
              type: 'button',
              class: 'btn btn-secondary btn-sm',
              text: '编辑 / 升版本',
              onClick: () => openHarnessModal(h),
            }),
            el('button', {
              type: 'button',
              class: h.enabled ? 'btn btn-ghost btn-sm' : 'btn btn-secondary btn-sm',
              text: h.enabled ? '停用' : '重新启用',
              onClick: async () => {
                try {
                  if (h.enabled) {
                    await api(`/api/v1/harnesses/${encodeURIComponent(h.harnessId)}`, { method: 'DELETE' });
                    toast(`已停用 Harness ${h.harnessId}`, 'ok');
                  } else {
                    await api(`/api/v1/harnesses/${encodeURIComponent(h.harnessId)}`, {
                      method: 'POST',
                      body: { version: h.version, enabled: true },
                    });
                    toast(`已重新启用 Harness ${h.harnessId}`, 'ok');
                  }
                  await loadOverview({ quiet: true });
                } catch (err) {
                  toast(err.message || '切换 Harness 状态失败', 'danger');
                }
              },
            }),
          ]),
        ]),
      ]));
    }
    listEl.appendChild(grid);
  }

  // Capabilities matrix
  const capWrap = $('capabilities-matrix');
  clear(capWrap);
  const currentEnv = ov.info.env;
  const rows = [];

  for (const h of ov.harnesses) {
    const matching = ov.capabilities.filter((c) => c.harnessId === h.harnessId);
    if (matching.length === 0) {
      rows.push({ harnessId: h.harnessId, versionId: '—', env: currentEnv, measured: false });
    } else {
      for (const c of matching) rows.push(c);
      if (!matching.some((c) => c.env === currentEnv)) {
        rows.push({ harnessId: h.harnessId, versionId: '—', env: currentEnv, measured: false });
      }
    }
  }

  if (rows.length === 0) {
    capWrap.appendChild(el('p', { class: 'muted text-sm', text: '注册 Harness 后此处将显示各平台实测能力矩阵。' }));
    return;
  }

  const boolBadge = (val) => val
    ? el('span', { class: 'badge badge-ok mono', text: '1' })
    : el('span', { class: 'badge badge-neutral mono', text: '0' });

  const bypassBadge = (c) => {
    if (!c.measured) return el('span', { class: 'badge badge-warn mono', text: '1 (fail-closed)' });
    return c.directDiskWriteBypass
      ? el('span', { class: 'badge badge-danger mono', text: '1 (绕过)' })
      : el('span', { class: 'badge badge-ok mono', text: '0 (无绕过)' });
  };

  capWrap.appendChild(el('table', { class: 'data-table' }, [
    el('thead', {}, [
      el('tr', {}, [
        el('th', { text: 'Harness ID' }),
        el('th', { text: '二进制版本' }),
        el('th', { text: '平台 env' }),
        el('th', { text: '状态' }),
        el('th', { text: 'fs_delegate' }),
        el('th', { text: 'direct_disk_write_bypass' }),
        el('th', { text: 'terminal_delegate' }),
        el('th', { text: 'session_load' }),
        el('th', { text: 'session_resume' }),
        el('th', { text: '实测证据' }),
      ]),
    ]),
    el('tbody', {}, rows.map((c) => el('tr', {}, [
      el('td', { class: 'mono', text: c.harnessId }),
      el('td', { class: 'mono', text: c.versionId }),
      el('td', { class: 'mono', text: c.env }),
      el('td', {}, [
        c.measured
          ? el('span', { class: 'badge badge-ok', text: 'measured' })
          : el('span', { class: 'badge badge-warn', text: 'unmeasured (fail-closed)' }),
      ]),
      el('td', {}, [c.measured ? boolBadge(c.fsDelegate) : el('span', { class: 'muted', text: '0' })]),
      el('td', {}, [bypassBadge(c)]),
      el('td', {}, [c.measured ? boolBadge(c.terminalDelegate) : el('span', { class: 'muted', text: '0' })]),
      el('td', {}, [c.measured ? boolBadge(c.sessionLoad) : el('span', { class: 'muted', text: '0' })]),
      el('td', {}, [c.measured ? boolBadge(c.sessionResume) : el('span', { class: 'muted', text: '0' })]),
      el('td', { class: 'mono text-sm', text: c.evidenceRef ?? '未探针实测' }),
    ]))),
  ]));
}

export function openHarnessModal(existing) {
  const isEdit = Boolean(existing);
  const idInput = el('input', {
    type: 'text',
    value: existing?.harnessId ?? '',
    disabled: isEdit,
    placeholder: '小写字母/数字/-/_，留空自动生成',
  });
  const kindSel = el('select', { disabled: isEdit }, ['acp', 'proposal', 'openhands', 'fake'].map((k) => el('option', { value: k, text: k })));
  if (existing) kindSel.value = existing.adapterKind;

  const nameInput = el('input', { type: 'text', value: existing?.name ?? '', required: true, placeholder: '展示名称' });
  const binInput = el('input', { type: 'text', value: existing?.binOrUrl ?? '', required: true, placeholder: '可执行路径或 API URL' });
  const argsInput = el('input', { type: 'text', value: (existing?.args ?? []).join(' '), placeholder: '空格分隔参数，如 acp 或 --acp' });
  const envInput = el('input', { type: 'text', value: (existing?.envRefs ?? []).join(', '), placeholder: '仅填环境变量名，如 DEEPSEEK_API_KEY' });
  const policyInput = el('textarea', { text: JSON.stringify(existing?.policy ?? { model: 'deepseek-flash', autoApproveInWorktree: true, externalEffectDefault: 'ask' }, null, 2) });
  const enabledCheck = el('input', { type: 'checkbox', checked: existing ? existing.enabled : true });

  const presetStrip = !isEdit
    ? el('div', { class: 'preset-strip' }, [
        el('span', { class: 'text-sm muted', text: '国产预设一键填充:' }),
        ...HARNESS_PRESETS.map((p) => el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          text: p.label,
          onClick: () => {
            idInput.value = p.id;
            kindSel.value = p.adapterKind;
            nameInput.value = p.name;
            binInput.value = p.binOrUrl;
            argsInput.value = p.args.join(' ');
            envInput.value = p.envRefs.join(', ');
            policyInput.value = JSON.stringify(p.policy, null, 2);
          },
        })),
      ])
    : null;

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      let policy = {};
      try {
        policy = policyInput.value.trim() ? JSON.parse(policyInput.value) : {};
      } catch {
        toast('Policy 必须是合法 JSON 对象', 'danger');
        return;
      }
      const args = argsInput.value.trim() ? argsInput.value.trim().split(/\s+/) : [];
      const envRefs = parseLinesOrComma(envInput.value);

      try {
        if (isEdit) {
          await api(`/api/v1/harnesses/${encodeURIComponent(existing.harnessId)}`, {
            method: 'POST',
            body: {
              version: existing.version,
              name: nameInput.value.trim(),
              binOrUrl: binInput.value.trim(),
              args,
              envRefs,
              policy,
              enabled: enabledCheck.checked,
            },
          });
          toast(`已升级 Harness ${existing.harnessId} 至 v${existing.version + 1}`, 'ok');
        } else {
          await api('/api/v1/harnesses', {
            method: 'POST',
            body: {
              id: idInput.value.trim() || undefined,
              adapterKind: kindSel.value,
              name: nameInput.value.trim(),
              binOrUrl: binInput.value.trim(),
              args,
              envRefs,
              policy,
              enabled: enabledCheck.checked,
            },
          });
          toast('已注册新 Harness', 'ok');
        }
        closeModal();
        await loadOverview({ quiet: true });
      } catch (err) {
        toast(err.status === 409 ? '乐观锁冲突：该 Harness 已被更新，请刷新后重试' : err.message, 'danger');
        if (err.status === 409) await loadOverview({ quiet: true });
      }
    },
  }, [
    presetStrip,
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Harness ID' }), idInput]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Adapter Kind' }), kindSel]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '名称' }), nameInput]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '可执行路径 / Endpoint URL' }), binInput]),
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '启动参数 (args)' }), argsInput]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '环境变量名 (envRefs)' }), envInput]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Policy JSON' }), policyInput]),
    el('label', { class: 'checkbox-row' }, [enabledCheck, el('span', { text: '启用此 Harness' })]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: isEdit ? `保存为 v${existing.version + 1}` : '创建 Harness' }),
    ]),
  ]);

  openModal(isEdit ? `编辑 Harness: ${existing.harnessId}` : '新建 Harness', form);
}

export function openRecordCapabilityModal() {
  const harnesses = state.overview?.harnesses ?? [];
  if (harnesses.length === 0) {
    toast('请先创建至少一个 Harness', 'danger');
    return;
  }
  const hSel = el('select', {}, harnesses.map((h) => el('option', { value: h.harnessId, text: `${h.name} (${h.harnessId})` })));
  const verInput = el('input', { type: 'text', required: true, placeholder: '例如：0.2.2-rc.5 或 2.189.0' });
  const envSel = el('select', {}, ['win32', 'linux', 'darwin'].map((e) => el('option', { value: e, text: e })));
  envSel.value = state.overview.info.env;
  const fsCheck = el('input', { type: 'checkbox' });
  const bypassCheck = el('input', { type: 'checkbox', checked: true });
  fsCheck.addEventListener('change', () => {
    bypassCheck.checked = !fsCheck.checked;
  });
  const termCheck = el('input', { type: 'checkbox' });
  const loadCheck = el('input', { type: 'checkbox' });
  const resumeCheck = el('input', { type: 'checkbox' });
  const evInput = el('input', { type: 'text', required: true, placeholder: '探针报告或实测证据标识，如 probes/exp-e-fork-live' });

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        await api(`/api/v1/harnesses/${encodeURIComponent(hSel.value)}/capabilities`, {
          method: 'POST',
          body: {
            versionId: verInput.value.trim(),
            env: envSel.value,
            fsDelegate: fsCheck.checked,
            directDiskWriteBypass: bypassCheck.checked,
            terminalDelegate: termCheck.checked,
            sessionLoad: loadCheck.checked,
            sessionResume: resumeCheck.checked,
            evidenceRef: evInput.value.trim(),
          },
        });
        closeModal();
        toast('已写入实测能力记录', 'ok');
        await loadOverview({ quiet: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Harness' }), hSel]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '运行平台 (env)' }), envSel]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '二进制版本号 (versionId)' }), verInput]),
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'checkbox-row' }, [fsCheck, el('span', { text: 'fs_delegate（文件委托）' })]),
      el('label', { class: 'checkbox-row' }, [bypassCheck, el('span', { text: 'direct_disk_write_bypass（绕过客户端直写）' })]),
      el('label', { class: 'checkbox-row' }, [termCheck, el('span', { text: 'terminal_delegate（终端委托）' })]),
      el('label', { class: 'checkbox-row' }, [loadCheck, el('span', { text: 'session_load（会话加载）' })]),
      el('label', { class: 'checkbox-row' }, [resumeCheck, el('span', { text: 'session_resume（会话恢复）' })]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '实测证据引用 (evidenceRef)' }), evInput]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '保存能力记录' }),
    ]),
  ]);
  openModal('录入实测能力 (harness_capabilities)', form);
}
