// View 7: Audit & Runtime Status (runtime slots, Feishu channel status/binding, and security audit).

import { api } from '../api.js';
import { $, clear, closeModal, el, formatTime, openModal, toast } from '../dom.js';
import { state } from '../state.js';
import { loadBackups, loadOverview, loadSandboxStatus, loadStorage } from '../store.js';

function formatBytes(bytes) {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function formatAge(ms) {
  const sec = Math.max(0, Math.floor(Number(ms ?? 0) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${(sec / 3600).toFixed(1)}h`;
  return `${(sec / 86400).toFixed(1)}d`;
}

const WORKTREE_CATEGORY_META = {
  active: { label: '活跃占用', cls: 'badge-info' },
  review_required: { label: '待验收保留', cls: 'badge-warn' },
  interrupted: { label: '中断保护(L1)', cls: 'badge-warn' },
  retention: { label: '保留期内', cls: 'badge-neutral' },
  reclaimable: { label: '可安全回收', cls: 'badge-ok' },
  orphan: { label: '孤儿可回收', cls: 'badge-danger' },
  orphan_cooling: { label: '孤儿冷静期', cls: 'badge-neutral' },
};

export function renderAuditView() {
  const ov = state.overview;
  const grid = $('runtime-status-grid');
  clear(grid);
  const cards = [
    ['当前平台 (env)', ov.info.env],
    ['活跃并发槽', `${ov.info.activeGlobalSlots} / ${ov.info.maxConcurrentRuns}`],
    ['已注册适配器', ov.info.adapters.join(', ')],
    ['允许根目录', ov.info.allowedRoots.join('; ')],
    ['控制面数据目录', ov.info.dataDir],
  ];
  for (const [label, val] of cards) {
    grid.appendChild(el('div', { class: 'stat-card' }, [
      el('div', { class: 'stat-label', text: label }),
      el('div', { class: 'stat-value', text: val }),
    ]));
  }

  renderSandboxPanel(state.sandboxStatus, ov.sandbox);
  renderFeishuChannelPanel(ov.feishu);
  renderStoragePanel(state.storageOverview);
  renderBackupPanel(state.backupsOverview);

  const wrap = $('audit-table-wrap');
  clear(wrap);
  if (state.auditEntries.length === 0) {
    wrap.appendChild(el('p', { class: 'muted text-sm', text: '暂无安全拒绝审计记录。' }));
    return;
  }

  wrap.appendChild(el('table', { class: 'data-table' }, [
    el('thead', {}, [
      el('tr', {}, [
        el('th', { text: '序号' }),
        el('th', { text: '时间' }),
        el('th', { text: '来源' }),
        el('th', { text: '操作' }),
        el('th', { text: '拒绝原因' }),
        el('th', { text: 'Request / Run' }),
      ]),
    ]),
    el('tbody', {}, state.auditEntries.map((e) => el('tr', {}, [
      el('td', { class: 'mono', text: `#${e.seq}` }),
      el('td', { class: 'text-sm', text: formatTime(e.occurred_at) }),
      el('td', { class: 'mono', text: e.source }),
      el('td', { class: 'mono', text: e.operation }),
      el('td', {}, [el('span', { class: 'badge badge-danger mono', text: e.reason })]),
      el('td', { class: 'mono text-sm', text: e.run_id ? `run:${e.run_id.slice(0, 8)}` : (e.request_id ? `req:${e.request_id.slice(0, 8)}` : '—') }),
    ]))),
  ]));
}

function renderSandboxPanel(status, overviewSandbox) {
  const actionsEl = $('sandbox-panel-actions');
  const bodyEl = $('sandbox-status-body');
  if (!actionsEl || !bodyEl) return;
  clear(actionsEl);
  clear(bodyEl);

  actionsEl.appendChild(el('button', {
    type: 'button',
    class: 'btn btn-secondary btn-sm',
    dataset: { action: 'sandbox-refresh' },
    text: '刷新状态',
    onClick: () => loadSandboxStatus({ refresh: true }),
  }));
  actionsEl.appendChild(el('button', {
    type: 'button',
    class: 'btn btn-secondary btn-sm',
    dataset: { action: 'sandbox-gc' },
    text: '清理孤儿容器/卷',
    onClick: async () => {
      try {
        const res = await api('/api/v1/system/sandbox/gc', { method: 'POST', body: { dryRun: false } });
        const r = res.result;
        if (r?.skipped) {
          toast(`已跳过容器 GC（${r.reason || 'Docker 未启动'}）`, 'warn');
        } else {
          toast(
            `容器 GC 完成：清理容器 ${r?.removedContainers?.length ?? 0} 个，卷 ${r?.removedVolumes?.length ?? 0} 个`,
            'ok',
          );
        }
        await Promise.all([loadSandboxStatus({ refresh: true }), loadStorage({ quiet: true })]);
      } catch (err) {
        toast(err.message || '清理容器/卷失败', 'danger');
      }
    },
  }));

  const health = status?.health ?? overviewSandbox?.health ?? null;
  const resources = status?.resources ?? null;
  const backend = health?.backend ?? overviewSandbox?.backend ?? 'docker';
  const wslDistro = health?.wslDistro ?? overviewSandbox?.wslDistro ?? null;
  const backendLabel = backend === 'wsl-docker' && wslDistro ? `WSL Docker (${wslDistro})` : (backend === 'mock' ? 'Mock T1' : 'Docker Desktop');
  const boundaryText = status?.securityBoundary ?? overviewSandbox?.securityBoundary ?? '';

  if (!health) {
    bodyEl.appendChild(el('p', { class: 'muted text-sm', text: '正在探测 T1 Docker 引擎状态，或点击右上角「刷新状态」。' }));
    return;
  }

  const imageEntries = Object.entries(health.images ?? {});
  const summaryRows = [
    el('div', { class: 'row-inline' }, [
      health.available
        ? el('span', { class: 'badge badge-ok', text: `已就绪 · ${health.serverVersion || 'linux'}` })
        : el('span', { class: 'badge badge-danger', text: '未启动 / 不可用（bypass=1 将 409 拒跑）' }),
      el('span', { class: 'badge badge-info mono', text: backendLabel }),
      resources
        ? el('span', { class: 'badge badge-neutral mono', text: `容器: ${resources.containersCount}（孤儿 ${resources.orphanContainersCount}）` })
        : null,
      resources
        ? el('span', { class: 'badge badge-neutral mono', text: `命名卷: ${resources.volumesCount}（孤儿 ${resources.orphanVolumesCount}）` })
        : null,
    ]),
    !health.available && health.error
      ? el('div', { class: 'text-sm muted mono', text: `原因: ${health.error}` })
      : null,
    imageEntries.length > 0
      ? el('div', { class: 'row-inline text-sm' }, [
          el('span', { class: 'muted', text: '镜像就绪:' }),
          ...imageEntries.map(([img, ok]) => el('span', {
            class: `badge mono ${ok ? 'badge-ok' : 'badge-warn'}`,
            text: `${img} ${ok ? '✓' : '缺失'}`,
          })),
        ])
      : null,
  ];

  if (resources && resources.containers.length > 0) {
    summaryRows.push(el('table', { class: 'data-table' }, [
      el('thead', {}, [
        el('tr', {}, [
          el('th', { text: '容器名' }),
          el('th', { text: '角色' }),
          el('th', { text: '状态' }),
          el('th', { text: '镜像' }),
          el('th', { text: 'Run' }),
          el('th', { text: '存活' }),
        ]),
      ]),
      el('tbody', {}, resources.containers.map((c) => el('tr', {}, [
        el('td', { class: 'mono text-sm', text: c.name }),
        el('td', { class: 'mono text-sm', text: c.role }),
        el('td', {}, [
          c.orphan
            ? el('span', { class: `badge ${c.cooling ? 'badge-neutral' : 'badge-danger'}`, text: c.cooling ? '孤儿冷静期' : '孤儿可回收' })
            : el('span', { class: 'badge badge-info', text: c.state || 'active' }),
        ]),
        el('td', { class: 'mono text-sm', text: c.image }),
        el('td', { class: 'mono text-sm', text: c.runId ? c.runId.slice(0, 12) : '—' }),
        el('td', { class: 'mono text-sm', text: formatAge(c.ageMs) }),
      ]))),
    ]));
  }

  if (boundaryText) {
    summaryRows.push(el('div', { class: 'entity-card stack-sm', dataset: { alert: 't1-security-boundary' } }, [
      el('strong', { class: 'text-sm', text: 'D7 安全边界说明（诚实声明）' }),
      el('p', { class: 'muted text-sm', text: boundaryText }),
    ]));
  }

  bodyEl.appendChild(el('div', { class: 'stack-sm' }, summaryRows));
}

function renderFeishuChannelPanel(feishu) {
  const actionsEl = $('feishu-panel-actions');
  const bodyEl = $('feishu-status-body');
  if (!actionsEl || !bodyEl) return;
  clear(actionsEl);
  clear(bodyEl);

  if (!feishu || !feishu.configured) {
    bodyEl.appendChild(el('p', {
      class: 'muted text-sm',
      text: '未配置飞书通道（在 .env 中设置 FEISHU_APP_ID 与 FEISHU_APP_SECRET 后重启控制面即可启用长连接与 Outbox 卡片推送）。',
    }));
    return;
  }

  actionsEl.appendChild(el('button', {
    type: 'button',
    class: 'btn btn-secondary btn-sm',
    text: '绑定接收目标 / 测试推送',
    onClick: () => openFeishuBindModal(feishu),
  }));
  actionsEl.appendChild(el('button', {
    type: 'button',
    class: 'btn btn-primary btn-sm',
    text: '立即补发 Outbox',
    onClick: async () => {
      try {
        const res = await api('/api/v1/channels/feishu/flush', { method: 'POST', body: {} });
        const r = res.result;
        toast(
          r.reason === 'no_target_bound'
            ? '尚未绑定飞书接收目标，请先绑定群或私聊，或在飞书中给机器人发送 /bind'
            : `Outbox 补发完成：已送达 ${r.delivered}，剩余 ${r.pending}`,
          r.reason === 'no_target_bound' ? 'danger' : 'ok',
        );
        await loadOverview({ quiet: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }));

  const wsState = feishu.longConn?.state ?? 'stopped';
  const wsBadgeCls = wsState === 'connected' ? 'badge-ok' : wsState === 'error' ? 'badge-danger' : 'badge-warn';

  bodyEl.appendChild(el('div', { class: 'stack-sm' }, [
    el('div', { class: 'row' }, [
      el('strong', { text: feishu.bot?.appName ?? 'Feishu Bot' }),
      el('span', { class: `badge ${wsBadgeCls} mono`, text: `LongConn: ${wsState}` }),
      feishu.target
        ? el('span', { class: 'badge badge-info mono', text: `目标: ${feishu.target.receiveIdType}:${feishu.target.receiveId}` })
        : el('span', { class: 'badge badge-warn', text: '未绑定接收目标（可私聊机器人发 /bind）' }),
      feishu.target?.ownerOpenId
        ? el('span', { class: 'badge badge-neutral mono', text: `审批所有者: ${feishu.target.ownerOpenId}` })
        : null,
    ]),
    el('div', { class: 'row text-sm muted mono' }, [
      el('span', { text: `Outbox 待补发: ${feishu.outbox?.pending ?? 0}` }),
      el('span', { text: '·' }),
      el('span', { text: `已送达: ${feishu.outbox?.delivered ?? 0}` }),
      feishu.outbox?.lastDeliveredAt
        ? el('span', { text: `· 最近送达: ${formatTime(feishu.outbox.lastDeliveredAt)}` })
        : null,
    ]),
    feishu.outbox?.lastError
      ? el('div', { class: 'banner banner-danger text-sm mono', text: `最近推送错误: ${feishu.outbox.lastError}` })
      : null,
  ]));
}

function openFeishuBindModal(feishu) {
  const typeSel = el('select', {}, [
    el('option', { value: 'chat_id', text: 'chat_id（群聊）' }),
    el('option', { value: 'open_id', text: 'open_id（个人私聊）' }),
  ]);
  typeSel.value = feishu.target?.receiveIdType ?? 'chat_id';
  const idInput = el('input', { type: 'text', required: true, value: feishu.target?.receiveId ?? '', placeholder: '例如 oc_xxx 或 ou_xxx' });
  const ownerInput = el('input', { type: 'text', value: feishu.target?.ownerOpenId ?? '', placeholder: '授权审批人 open_id（ou_xxx，用于 fail-closed 远程审批鉴权）' });
  const testCheck = el('input', { type: 'checkbox', checked: true });
  const chatListWrap = el('div', { class: 'row' });

  const loadChatsBtn = el('button', {
    type: 'button',
    class: 'btn btn-secondary btn-sm',
    text: '拉取机器人所在群列表',
    onClick: async () => {
      clear(chatListWrap);
      chatListWrap.appendChild(el('span', { class: 'text-sm muted', text: '正在拉取...' }));
      try {
        const res = await api('/api/v1/channels/feishu/chats');
        clear(chatListWrap);
        if (!res.chats || res.chats.length === 0) {
          chatListWrap.appendChild(el('span', { class: 'text-sm muted', text: '机器人暂未加入任何群聊；也可直接在飞书私聊机器人发送 /bind 自动绑定。' }));
          return;
        }
        for (const c of res.chats) {
          chatListWrap.appendChild(el('button', {
            type: 'button',
            class: 'btn btn-secondary btn-sm',
            text: `${c.name} (${c.chatId.slice(0, 10)}…)`,
            onClick: () => {
              typeSel.value = 'chat_id';
              idInput.value = c.chatId;
            },
          }));
        }
      } catch (err) {
        clear(chatListWrap);
        chatListWrap.appendChild(el('span', { class: 'text-sm muted', text: `拉取失败: ${err.message}` }));
      }
    },
  });

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        const res = await api('/api/v1/channels/feishu/target', {
          method: 'POST',
          body: {
            receiveId: idInput.value.trim(),
            receiveIdType: typeSel.value,
            ownerOpenId: ownerInput.value.trim() || undefined,
            testSend: testCheck.checked,
          },
        });
        closeModal();
        toast(res.testMessageId ? '已绑定飞书目标并发送测试卡片' : '已绑定飞书目标', 'ok');
        await loadOverview({ quiet: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('div', { class: 'row-between' }, [
      el('span', { class: 'text-sm muted', text: '提示：也可以直接在飞书私聊机器人发送 /bind 完成自动绑定。' }),
      loadChatsBtn,
    ]),
    chatListWrap,
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'ID 类型' }), typeSel]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '接收目标 ID' }), idInput]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '授权审批人 open_id（可选，强烈推荐）' }), ownerInput]),
    el('label', { class: 'checkbox-row' }, [testCheck, el('span', { text: '保存后立即发送一张连通测试卡片' })]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '保存绑定' }),
    ]),
  ]);

  openModal('绑定飞书接收目标', form);
}

function renderStoragePanel(storage) {
  const actionsEl = $('storage-panel-actions');
  const bodyEl = $('storage-status-body');
  if (!actionsEl || !bodyEl) return;
  clear(actionsEl);
  clear(bodyEl);

  actionsEl.appendChild(el('button', {
    type: 'button',
    class: 'btn btn-secondary btn-sm',
    text: '刷新水位',
    onClick: () => { void loadStorage(); },
  }));

  if (!storage) {
    bodyEl.appendChild(el('p', { class: 'muted text-sm', text: '正在加载磁盘与 Worktree 统计...' }));
    return;
  }

  const wt = storage.worktrees;
  const cfg = storage.config;

  actionsEl.appendChild(el('button', {
    type: 'button',
    class: 'btn btn-secondary btn-sm',
    text: '保留策略设置',
    onClick: () => openStorageConfigModal(cfg),
  }));
  actionsEl.appendChild(el('button', {
    type: 'button',
    class: 'btn btn-secondary btn-sm',
    text: '高级清理 / 预览',
    onClick: () => openAdvancedGcModal(),
  }));
  actionsEl.appendChild(el('button', {
    type: 'button',
    class: 'btn btn-primary btn-sm',
    text: `一键清理可回收 (${wt.reclaimableCount})`,
    disabled: wt.reclaimableCount === 0,
    onClick: async () => {
      try {
        const res = await api('/api/v1/system/worktrees/gc', {
          method: 'POST',
          body: { dryRun: false, includeRetentionWindow: false, includeReviewRequired: false },
        });
        state.storageOverview = res.storage;
        toast(
          `Worktree GC 完成：回收 ${res.result.removedCount} 个目录，释放 ${formatBytes(res.result.reclaimedBytes)}`,
          res.result.errors.length > 0 ? 'danger' : 'ok',
        );
        renderStoragePanel(state.storageOverview);
      } catch (err) {
        toast(err.message || '清理失败', 'danger');
      }
    },
  }));

  const summary = el('div', { class: 'stack-sm' }, [
    storage.warning
      ? el('div', {
        class: 'banner banner-danger text-sm',
        text: `磁盘水位告警：当前 Worktree 总占用 ${formatBytes(wt.totalBytes)} 已达到阈值 ${cfg.warnDiskMb} MiB，建议执行清理。`,
      })
      : null,
    el('div', { class: 'row' }, [
      el('span', {
        class: `badge ${storage.warning ? 'badge-danger' : 'badge-info'} mono`,
        text: `Worktree: ${wt.totalCount} 个 · ${formatBytes(wt.totalBytes)}`,
      }),
      el('span', { class: 'badge badge-ok mono', text: `可立即回收: ${wt.reclaimableCount} 个 (${formatBytes(wt.reclaimableBytes)})` }),
      el('span', { class: 'badge badge-neutral mono', text: `活跃: ${wt.activeCount} · 待验收: ${wt.reviewRequiredCount} · 保留期内: ${wt.retentionCount}` }),
      el('span', { class: 'badge badge-neutral mono', text: `DB: ${formatBytes(storage.databaseBytes)} · 日志: ${formatBytes(storage.logsBytes)} · Blobs: ${formatBytes(storage.blobsBytes ?? 0)}${storage.blobs ? ` (${storage.blobs.totalCount} 个 / 孤儿 ${storage.blobs.orphanCount})` : ''}` }),
    ]),
    el('div', { class: 'row text-sm muted mono' }, [
      el('span', { text: `自动 GC: ${cfg.autoEnabled ? '开启' : '关闭'}` }),
      el('span', { text: '·' }),
      el('span', { text: `终态保留: ${cfg.retentionHours}h` }),
      el('span', { text: '·' }),
      el('span', { text: `巡检间隔: ${cfg.intervalMinutes}m` }),
      el('span', { text: '·' }),
      el('span', { text: `告警阈值: ${cfg.warnDiskMb} MiB` }),
      storage.lastGc
        ? el('span', {
          text: `· 最近清理(${storage.lastGc.trigger}): ${formatTime(storage.lastGc.ranAt)} 回收 ${storage.lastGc.removedCount} 个 (${formatBytes(storage.lastGc.reclaimedBytes)})${storage.lastGc.blobsRemovedCount ? ` + ${storage.lastGc.blobsRemovedCount} blob (${formatBytes(storage.lastGc.blobsReclaimedBytes ?? 0)})` : ''}`,
        })
        : el('span', { text: '· 尚未执行过 Worktree GC' }),
    ]),
  ]);
  bodyEl.appendChild(summary);

  if (wt.entries.length === 0) {
    bodyEl.appendChild(el('p', { class: 'muted text-sm', text: '当前数据目录下无残留会话 Worktree。' }));
    return;
  }

  const visibleEntries = wt.entries.slice(0, 20);
  bodyEl.appendChild(el('div', { class: 'table-wrap' }, [
    el('table', { class: 'data-table' }, [
      el('thead', {}, [
        el('tr', {}, [
          el('th', { text: '目录 / Session' }),
          el('th', { text: '项目' }),
          el('th', { text: '分类' }),
          el('th', { text: '占用' }),
          el('th', { text: '闲置时长' }),
          el('th', { text: '说明' }),
        ]),
      ]),
      el('tbody', {}, visibleEntries.map((entry) => {
        const meta = WORKTREE_CATEGORY_META[entry.category] ?? { label: entry.category, cls: 'badge-neutral' };
        return el('tr', {}, [
          el('td', { class: 'mono text-sm', text: entry.dirName.slice(0, 8), title: entry.dirName }),
          el('td', { class: 'text-sm', text: entry.projectName ?? '—' }),
          el('td', {}, [el('span', { class: `badge ${meta.cls}`, text: meta.label })]),
          el('td', { class: 'mono text-sm', text: formatBytes(entry.bytes) }),
          el('td', { class: 'mono text-sm', text: formatAge(entry.ageMs) }),
          el('td', { class: 'text-sm muted', text: entry.reason }),
        ]);
      })),
    ]),
  ]));
  if (wt.entries.length > visibleEntries.length) {
    bodyEl.appendChild(el('p', {
      class: 'muted text-sm',
      text: `仅展示占用最大的前 ${visibleEntries.length} 条（共 ${wt.entries.length} 个 Worktree）。`,
    }));
  }
}

function openStorageConfigModal(cfg) {
  const autoCheck = el('input', { type: 'checkbox', checked: Boolean(cfg.autoEnabled) });
  const retentionInput = el('input', { type: 'number', min: '0', max: '8760', step: '1', required: true, value: String(cfg.retentionHours) });
  const intervalInput = el('input', { type: 'number', min: '5', max: '1440', step: '1', required: true, value: String(cfg.intervalMinutes) });
  const orphanInput = el('input', { type: 'number', min: '0', max: '1440', step: '1', required: true, value: String(cfg.orphanCooldownMinutes) });
  const warnInput = el('input', { type: 'number', min: '1', max: '1048576', step: '1', required: true, value: String(cfg.warnDiskMb) });

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        const res = await api('/api/v1/system/worktrees/config', {
          method: 'POST',
          body: {
            autoEnabled: autoCheck.checked,
            retentionHours: Number(retentionInput.value),
            intervalMinutes: Number(intervalInput.value),
            orphanCooldownMinutes: Number(orphanInput.value),
            warnDiskMb: Number(warnInput.value),
          },
        });
        state.storageOverview = res.storage;
        closeModal();
        toast('Worktree 自动 GC 保留策略已保存', 'ok');
        renderStoragePanel(state.storageOverview);
      } catch (err) {
        toast(err.message || '保存配置失败', 'danger');
      }
    },
  }, [
    el('label', { class: 'checkbox-row' }, [autoCheck, el('span', { text: '在常驻 Daemon / serve 模式下启用后台自动 GC' })]),
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '终态保留时长（小时，默认 24）' }), retentionInput]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '后台巡检间隔（分钟，默认 30）' }), intervalInput]),
    ]),
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '孤儿目录冷静期（分钟，默认 10）' }), orphanInput]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '磁盘水位告警阈值（MiB，默认 512）' }), warnInput]),
    ]),
    el('p', { class: 'muted text-sm', text: '说明：活跃任务、持有资源锁及待验收（review_required）任务默认绝不会被自动 GC 删除。' }),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '保存策略' }),
    ]),
  ]);

  openModal('配置 Worktree 自动 GC 保留策略', form);
}

function openAdvancedGcModal() {
  const includeRetention = el('input', { type: 'checkbox', checked: true });
  const includeReview = el('input', { type: 'checkbox', checked: false });
  const previewBox = el('div', { class: 'text-sm muted', text: '点击「预览可释放空间」先执行 dry-run，不会删除任何文件。' });

  const runGc = async (dryRun) => {
    try {
      const res = await api('/api/v1/system/worktrees/gc', {
        method: 'POST',
        body: {
          dryRun,
          includeRetentionWindow: includeRetention.checked,
          includeReviewRequired: includeReview.checked,
        },
      });
      if (dryRun) {
        previewBox.textContent = `预览结果：将清理 ${res.result.candidateCount} 个 Worktree，预计释放 ${formatBytes(res.result.reclaimedBytes)}（跳过受保护项 ${res.result.skippedCount} 个）。`;
      } else {
        state.storageOverview = res.storage;
        closeModal();
        toast(`高级清理完成：回收 ${res.result.removedCount} 个目录，释放 ${formatBytes(res.result.reclaimedBytes)}`, 'ok');
        renderStoragePanel(state.storageOverview);
      }
    } catch (err) {
      toast(err.message || '执行清理失败', 'danger');
    }
  };

  const body = el('div', { class: 'stack-md' }, [
    el('label', { class: 'checkbox-row' }, [
      includeRetention,
      el('span', { text: '包含仍在保留期内的已完成 / 已失败 / 已取消 Worktree（推荐用于快速腾出空间）' }),
    ]),
    el('label', { class: 'checkbox-row' }, [
      includeReview,
      el('span', { text: '同时包含待验收（review_required）与中断（interrupted）Worktree（Diff/Patch 仍保留，L1 续跑将自动降级 L2 重放）' }),
    ]),
    el('p', { class: 'muted text-sm', text: '安全保障：运行中 / 排队中 / 审批中及持有活跃锁的 Worktree 永远不会被清理。' }),
    previewBox,
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'button', class: 'btn btn-secondary', text: '预览可释放空间', onClick: () => { void runGc(true); } }),
      el('button', { type: 'button', class: 'btn btn-primary', text: '确认执行清理', onClick: () => { void runGc(false); } }),
    ]),
  ]);

  openModal('高级 Worktree 清理', body);
}

function renderBackupPanel(backups) {
  const actionsEl = $('backup-panel-actions');
  const bodyEl = $('backup-status-body');
  if (!actionsEl || !bodyEl) return;
  clear(actionsEl);
  clear(bodyEl);

  actionsEl.appendChild(el('button', {
    type: 'button',
    class: 'btn btn-secondary btn-sm',
    text: '刷新列表',
    onClick: () => { void loadBackups(); },
  }));
  actionsEl.appendChild(el('button', {
    type: 'button',
    class: 'btn btn-primary btn-sm',
    text: '立即创建快照',
    onClick: async () => {
      try {
        const res = await api('/api/v1/system/backups', { method: 'POST', body: {} });
        state.backupsOverview = res.backups ?? state.backupsOverview;
        toast(`快照备份已创建：${res.manifest.id.slice(0, 22)}… (${formatBytes(res.manifest.sizeBytes)})`, 'ok');
        renderBackupPanel(state.backupsOverview);
      } catch (err) {
        toast(err.message || '创建快照失败', 'danger');
      }
    },
  }));

  if (!backups) {
    bodyEl.appendChild(el('p', { class: 'muted text-sm', text: '正在加载备份目录…' }));
    return;
  }

  bodyEl.appendChild(el('p', { class: 'text-sm muted mono', text: `备份目录：${backups.directory}` }));
  const list = backups.snapshots ?? [];
  if (list.length === 0) {
    bodyEl.appendChild(el('p', { class: 'muted text-sm', text: '尚无快照备份。升级版本或修改重要配置前建议先点右上角「立即创建快照」。' }));
    return;
  }

  bodyEl.appendChild(el('div', { class: 'table-wrap' }, [
    el('table', { class: 'data-table' }, [
      el('thead', {}, [
        el('tr', {}, [
          el('th', { text: '快照 ID' }),
          el('th', { text: '创建时间' }),
          el('th', { text: 'Schema' }),
          el('th', { text: '大小' }),
          el('th', { text: '状态' }),
          el('th', { text: '操作' }),
        ]),
      ]),
      el('tbody', {}, list.map((s) => el('tr', {}, [
        el('td', { class: 'mono text-sm', text: `${s.id.slice(0, 22)}…` }),
        el('td', { class: 'text-sm', text: s.createdAt ? formatTime(s.createdAt) : '—' }),
        el('td', { class: 'mono text-sm', text: s.schemaVersion ? `v${s.schemaVersion}${s.formatVersion ? ` · fmt${s.formatVersion}` : ''}` : '—' }),
        el('td', { class: 'mono text-sm', text: s.sizeBytes ? `${formatBytes(s.sizeBytes)}${typeof s.blobCount === 'number' ? ` + ${s.blobCount} blobs (${formatBytes(s.blobsTotalBytes ?? 0)})` : ''}` : '—' }),
        el('td', {}, [
          s.damaged
            ? el('span', { class: 'badge badge-danger', text: '清单损坏' })
            : el('span', { class: 'badge badge-ok', text: '完整' }),
        ]),
        el('td', {}, [
          el('div', { class: 'row' }, [
            el('button', {
              type: 'button',
              class: 'btn btn-secondary btn-sm',
              text: '校验',
              onClick: async () => {
                try {
                  const res = await api(`/api/v1/system/backups/${encodeURIComponent(s.id)}/verify`, { method: 'POST', body: {} });
                  toast(`校验通过 · SHA-256 与外键一致 (${res.integrityCheck}${typeof res.verifiedBlobs === 'number' ? `, ${res.verifiedBlobs} blobs` : ''})`, 'ok');
                } catch (err) {
                  toast(`校验失败：${err.message}`, 'danger');
                }
              },
            }),
            el('button', {
              type: 'button',
              class: 'btn btn-secondary btn-sm',
              text: '隔离恢复',
              onClick: async () => {
                try {
                  const res = await api(`/api/v1/system/backups/${encodeURIComponent(s.id)}/restore`, { method: 'POST', body: {} });
                  toast(`已隔离恢复到：${res.restoredPath}`, 'ok');
                } catch (err) {
                  toast(`恢复失败：${err.message}`, 'danger');
                }
              },
            }),
          ]),
        ]),
      ]))),
    ]),
  ]));
}
