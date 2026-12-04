// View 2: Decision Center (pending byte-review proposals & external-effect tool approvals).

import { api } from '../api.js';
import { FEEDBACK_TAGS } from '../constants.js';
import { $, acceptanceBadge, clear, el, formatCountdown, toast } from '../dom.js';
import { hooks, state } from '../state.js';
import { getFilteredTodos, loadOverview, loadTaskDetail } from '../store.js';

export function renderDecisionsView() {
  const container = $('decisions-container');
  clear(container);
  const todos = getFilteredTodos();
  if (todos.length === 0) {
    container.appendChild(el('div', { class: 'panel empty-state' }, [
      el('h3', { text: '当前无待审批决策' }),
      el('p', { class: 'muted', text: '所有 Proposal 字节提案与外部副作用工具调用均已处理完毕。' }),
    ]));
    return;
  }

  for (const item of todos) {
    const isExternal = item.effect_class === 'external-effect';
    const feedbackSelect = el('select', {}, FEEDBACK_TAGS.map((t) => el('option', { value: t.value, text: t.label })));
    const countdownNode = el('span', {
      class: 'badge badge-warn mono',
      dataset: { expiresAt: String(item.expires_at) },
      text: `剩余 ${formatCountdown(item.expires_at)}`,
    });

    const previewNodes = [];
    if (item.proposal_json) {
      try {
        const parsed = JSON.parse(item.proposal_json);
        if (Array.isArray(parsed.edits)) {
          if (parsed.summary) {
            previewNodes.push(el('p', { text: `提案摘要: ${parsed.summary}` }));
          }
          for (const edit of parsed.edits) {
            previewNodes.push(el('div', { class: 'proposal-file' }, [
              el('div', { class: 'proposal-file-head', text: edit.path }),
              el('pre', { class: 'proposal-file-body', text: edit.content ?? '' }),
            ]));
          }
        } else {
          previewNodes.push(el('pre', { class: 'timeline-payload', text: JSON.stringify(parsed, null, 2) }));
        }
      } catch {
        previewNodes.push(el('pre', { class: 'timeline-payload', text: item.proposal_json }));
      }
    }

    const decide = async (decision) => {
      try {
        const feedbackTag = feedbackSelect.value || undefined;
        await api(`/api/v1/approvals/${encodeURIComponent(item.id)}/decide`, {
          method: 'POST',
          body: { digest: item.subject_digest, decision, decidedBy: 'owner', feedbackTag },
        });
        toast(decision === 'approve' ? '已批准该操作' : '已拒绝该操作', 'ok');
        await loadOverview({ quiet: true });
        if (state.selectedTaskId === item.task_id) {
          await loadTaskDetail(item.task_id, { keepRun: true, quiet: true });
        }
      } catch (err) {
        toast(err.message, 'danger');
      }
    };

    const card = el('article', { class: `decision-card${isExternal ? ' decision-card-danger' : ''}` }, [
      el('div', { class: 'row-between' }, [
        el('div', { class: 'row' }, [
          el('strong', { text: item.title }),
          el('span', { class: 'badge badge-neutral', text: item.project_name }),
          el('span', { class: 'badge badge-info mono', text: item.kind }),
          acceptanceBadge(item.acceptance_kind),
          isExternal
            ? el('span', { class: 'badge badge-danger', text: 'external-effect · 外部副作用' })
            : el('span', { class: 'badge badge-neutral', text: 'in-worktree' }),
        ]),
        el('div', { class: 'row' }, [
          countdownNode,
          el('button', {
            type: 'button',
            class: 'btn btn-ghost btn-sm',
            text: '查看任务',
            onClick: async () => {
              hooks.switchView('workbench');
              await loadTaskDetail(item.task_id);
            },
          }),
        ]),
      ]),
      el('div', { class: 'text-sm muted mono', text: `subject_digest: ${item.subject_digest.slice(0, 24)}… · run: ${item.run_id.slice(0, 8)}` }),
      ...previewNodes,
      el('div', { class: 'row-between' }, [
        el('div', { class: 'row' }, [
          el('span', { class: 'text-sm muted', text: '反馈标签:' }),
          feedbackSelect,
        ]),
        el('div', { class: 'row' }, [
          el('button', { type: 'button', class: 'btn btn-danger btn-sm', text: '拒绝', onClick: () => decide('reject') }),
          el('button', { type: 'button', class: 'btn btn-ok btn-sm', text: '批准并继续', onClick: () => decide('approve') }),
        ]),
      ]),
    ]);
    container.appendChild(card);
  }
}
