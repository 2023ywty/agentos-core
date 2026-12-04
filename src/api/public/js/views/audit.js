// View 7: Audit & Runtime Status (runtime slots, Feishu channel status/binding, and security audit).

import { api } from '../api.js';
import { $, clear, closeModal, el, formatTime, openModal, toast } from '../dom.js';
import { state } from '../state.js';
import { loadOverview } from '../store.js';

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

  renderFeishuChannelPanel(ov.feishu);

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
