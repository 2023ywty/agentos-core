// View 1: Workbench (task list, task detail, Fork-Run comparison, Diff, and C4 timeline).

import { api } from '../api.js';
import {
  $,
  acceptanceBadge,
  clear,
  el,
  evidenceBadge,
  formatDuration,
  formatRunTokens,
  formatTime,
  shortSha,
  stateBadge,
  toast,
  tokenSourceBadge,
  sandboxTierBadge,
  truthVerdictBadge,
  writeEnforcementBadge,
} from '../dom.js';
import { hooks, state } from '../state.js';
import {
  downloadRunPatch,
  getFilteredTasks,
  loadOverview,
  loadTaskDetail,
  selectRun,
} from '../store.js';
import {
  openAcceptModal,
  openApplyBranchModal,
  openExperimentModal,
  openForkModal,
  openNewTaskModal,
  openResumeModal,
} from './workbench-modals.js';

export function renderTaskList() {
  const poolBar = $('green-pool-bar');
  if (poolBar) {
    const allTasks = (state.overview?.tasks ?? []).filter(
      (t) => (!state.projectFilter || t.project_id === state.projectFilter),
    );
    const greenReady = allTasks.filter((t) => t.state === 'review_required' && t.truth_verdict === 'green');
    clear(poolBar);
    if (greenReady.length > 0) {
      poolBar.className = 'banner banner-ok row-between';
      poolBar.dataset.banner = 'green-pool';
      poolBar.appendChild(el('span', {
        class: 'text-sm',
        text: `🟢 ${greenReady.length} 项实证全绿待收（已静默防打扰）`,
      }));
      poolBar.appendChild(el('button', {
        type: 'button',
        class: 'btn btn-ok btn-sm',
        text: '批量验收',
        onClick: async () => {
          try {
            const res = await api('/api/v1/tasks/batch-accept-green', {
              method: 'POST',
              body: {
                ...(state.projectFilter ? { projectId: state.projectFilter } : {}),
                decidedBy: 'owner',
              },
            });
            toast(`已批量验收 ${res.accepted.length} 项绿灯任务${res.skipped.length ? `（跳过 ${res.skipped.length} 项）` : ''}`, 'ok');
            await loadOverview({ quiet: true });
            if (state.selectedTaskId) {
              await loadTaskDetail(state.selectedTaskId, { keepRun: true, quiet: true });
            }
          } catch (err) {
            toast(err.message || '批量验收失败', 'danger');
          }
        },
      }));
    } else {
      poolBar.className = 'hidden';
    }
  }

  const container = $('task-list');
  clear(container);
  const tasks = getFilteredTasks();
  if (tasks.length === 0) {
    container.appendChild(el('div', { class: 'empty-state' }, [
      el('p', { class: 'muted', text: '当前筛选下暂无任务' }),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        text: '+ 新建任务',
        onClick: () => openNewTaskModal(),
      }),
    ]));
    return;
  }

  for (const t of tasks) {
    const card = el('button', {
      type: 'button',
      class: `task-card${t.id === state.selectedTaskId ? ' selected' : ''}`,
      onClick: () => loadTaskDetail(t.id),
    }, [
      el('div', { class: 'row-between' }, [
        el('span', { class: 'task-card-title', text: t.title }),
        stateBadge(t.state),
      ]),
      el('div', { class: 'task-card-meta' }, [
        el('span', { text: t.project_name }),
        el('span', { text: '·' }),
        el('span', { class: 'mono', text: t.harness_id ? `${t.harness_id}@v${t.harness_version}` : '—' }),
        t.experiment_count > 0
          ? el('span', { class: 'badge badge-info', text: `实验组 ×${t.experiment_count}` })
          : null,
      ]),
      el('div', { class: 'task-card-meta' }, [
        acceptanceBadge(t.acceptance_kind),
        truthVerdictBadge(t.truth_verdict, t.truth_passed, t.truth_total, Boolean(t.truth_notify_suppressed)),
        el('span', { class: 'mono', text: `${t.run_count} 次运行` }),
        t.duration_ms !== null ? el('span', { class: 'mono', text: formatDuration(t.duration_ms) }) : null,
      ]),
    ]);
    container.appendChild(card);
  }
}

export function renderTaskDetail() {
  const panel = $('task-detail-panel');
  clear(panel);
  const detail = state.taskDetail;
  if (!detail) {
    panel.appendChild(el('div', { class: 'empty-state' }, [
      el('h3', { text: '选择一个任务' }),
      el('p', { class: 'muted', text: '从左侧列表点击任务以查看 Diff、宿主实证时间线、Checkpoint 分叉和交付操作。' }),
    ]));
    return;
  }

  const { task, project, scopePaths, runs, approvals, experimentGroups, artifacts } = detail;
  const activeRun = runs.find((r) => r.id === state.selectedRunId) ?? runs[0] ?? null;

  // 1. Task Header
  const header = el('div', { class: 'stack-sm' }, [
    el('div', { class: 'row-between' }, [
      el('div', { class: 'row' }, [
        el('h3', { text: task.title }),
        stateBadge(task.state),
        acceptanceBadge(task.acceptance_kind),
      ]),
      el('div', { class: 'row' }, [
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          text: '发起 Fork-Run 对比实验',
          onClick: () => openExperimentModal(task),
        }),
      ]),
    ]),
    el('div', { class: 'row text-sm muted' }, [
      el('span', { text: `项目: ${project.name}` }),
      el('span', { text: '·' }),
      el('span', { class: 'mono', text: `approval_base: ${shortSha(task.approval_base)}` }),
      el('span', { text: '·' }),
      el('span', { text: `创建于 ${formatTime(task.created_at)}` }),
    ]),
    el('p', { text: task.description }),
    task.acceptance
      ? el('div', { class: 'text-sm muted', text: `验收标准: ${task.acceptance}` })
      : null,
    scopePaths.length > 0
      ? el('div', { class: 'row' }, [
          el('span', { class: 'text-sm muted', text: '路径范围:' }),
          ...scopePaths.map((p) => el('code', { text: p })),
        ])
      : null,
  ]);
  panel.appendChild(header);

  // Pending approvals banner for this task
  const pendingHere = approvals.filter((a) => a.state === 'pending' && a.expires_at > Date.now());
  if (pendingHere.length > 0) {
    panel.appendChild(el('div', { class: 'banner banner-warn' }, [
      el('div', { class: 'row-between' }, [
        el('strong', { text: `此任务有 ${pendingHere.length} 项待审批操作` }),
        el('button', {
          type: 'button',
          class: 'btn btn-primary btn-sm',
          text: '前往决策中心审批',
          onClick: () => hooks.switchView('decisions'),
        }),
      ]),
    ]));
  }

  // 2. Experiment Groups side-by-side comparison
  if (experimentGroups.length > 0) {
    const expSec = el('div', { class: 'section-block' }, [
      el('div', { class: 'section-title', text: '多 Harness Fork-Run 对比实验' }),
    ]);
    for (const group of experimentGroups) {
      const groupRuns = runs
        .filter((r) => r.experiment_group_id === group.id)
        .sort((a, b) => a.attempt_no - b.attempt_no);
      const tokenCmp = group.tokenComparison ?? { comparable: false, source: null, sources: [] };

      const table = el('table', { class: 'data-table', dataset: { experimentGroup: group.id } }, [
        el('thead', {}, [
          el('tr', {}, [
            el('th', { text: '变体' }),
            el('th', { text: 'Harness' }),
            el('th', { text: '状态' }),
            el('th', { text: '耗时' }),
            el('th', { text: tokenCmp.comparable ? `Tokens (${tokenCmp.source})` : 'Tokens (跨口径不可比)' }),
            el('th', { text: 'Tree SHA' }),
            el('th', { text: '操作' }),
          ]),
        ]),
        el('tbody', {}, groupRuns.map((r) => {
          const isWinner = group.winning_run_id === r.id;
          return el('tr', { dataset: { runId: r.id } }, [
            el('td', { class: 'mono' }, [
              el('span', { text: `#${r.attempt_no}` }),
              isWinner ? el('span', { class: 'badge badge-ok', text: '胜出' }) : null,
            ]),
            el('td', {}, [
              el('div', { class: 'mono', text: `${r.harness_id}@v${r.harness_version}` }),
              el('div', { class: 'text-sm muted mono', text: r.harness_bin_version }),
              r.write_enforcement === 'worktree-only-unverified'
                ? el('span', { class: 'badge badge-danger', text: '绕过写围栏' })
                : null,
            ]),
            el('td', {}, [stateBadge(r.state)]),
            el('td', { class: 'mono', text: formatDuration(r.duration_ms) }),
            el('td', { class: 'mono', dataset: { col: 'tokens' } }, [
              el('div', { text: tokenCmp.comparable ? formatRunTokens(r) : '—' }),
              !tokenCmp.comparable && r.token_source
                ? el('div', { class: 'text-sm muted', text: `口径: ${r.token_source}` })
                : null,
            ]),
            el('td', { class: 'mono', text: shortSha(r.result_tree_sha) }),
            el('td', {}, [
              el('div', { class: 'row' }, [
                el('button', {
                  type: 'button',
                  class: 'btn btn-secondary btn-sm',
                  text: '查看 Diff',
                  onClick: () => selectRun(r.id),
                }),
                r.state === 'succeeded' && task.state === 'review_required'
                  ? el('button', {
                      type: 'button',
                      class: 'btn btn-ok btn-sm',
                      text: '选为胜出者',
                      onClick: () => openAcceptModal(task, r, detail.truthVerdicts?.[r.id] ?? null),
                    })
                  : null,
              ]),
            ]),
          ]);
        })),
      ]);

      expSec.appendChild(el('div', { class: 'stack-sm' }, [
        el('div', { class: 'row text-sm muted' }, [
          el('span', { class: 'mono', text: `实验组 ${group.id.slice(0, 8)}` }),
          el('span', { text: `base: ${shortSha(group.base_sha)}` }),
          el('span', { text: `槽位上限: ${group.max_slots}` }),
          group.winning_run_id
            ? el('span', { class: 'badge badge-ok', text: `已决出胜出 Run ${group.winning_run_id.slice(0, 8)}` })
            : el('span', { class: 'badge badge-neutral', text: '待择优' }),
          !tokenCmp.comparable && tokenCmp.sources.length > 0
            ? el('span', { class: 'badge badge-warn', text: `Token 口径不同 (${tokenCmp.sources.join(' vs ')})，对决列已置为 —` })
            : null,
        ]),
        el('div', { class: 'table-wrap' }, [table]),
      ]));
    }
    panel.appendChild(expSec);
  }

  // 3. Run Selector & Actions
  const runSec = el('div', { class: 'section-block' }, [
    el('div', { class: 'row-between' }, [
      el('div', { class: 'section-title', text: `执行记录 (${runs.length})` }),
      activeRun ? renderRunActions(task, activeRun, detail.truthVerdicts?.[activeRun.id] ?? null) : null,
    ]),
    el('div', { class: 'run-tabs' }, runs.map((r) => el('button', {
      type: 'button',
      class: `run-tab${activeRun && r.id === activeRun.id ? ' active' : ''}`,
      onClick: () => selectRun(r.id),
    }, [
      el('span', { class: 'mono', text: `#${r.attempt_no}` }),
      el('span', { text: r.harness_id }),
      stateBadge(r.state),
    ]))),
  ]);

  if (activeRun) {
    const isTerminalRun = ['succeeded', 'failed', 'interrupted', 'cancelled'].includes(activeRun.state);
    const isUnknownUsage = isTerminalRun
      && activeRun.started_at !== null
      && activeRun.token_source === null
      && activeRun.cost_micro_usd === null;
    const durText = activeRun.interrupted === 1 && activeRun.duration_ms === null
      ? '— (已中断)'
      : formatDuration(activeRun.duration_ms);
    const cacheParts = [];
    if (activeRun.prompt_cache_hit_tokens !== null && activeRun.prompt_cache_hit_tokens !== undefined) {
      cacheParts.push(`hit ${activeRun.prompt_cache_hit_tokens}`);
    }
    if (activeRun.prompt_cache_miss_tokens !== null && activeRun.prompt_cache_miss_tokens !== undefined) {
      cacheParts.push(`miss ${activeRun.prompt_cache_miss_tokens}`);
    }
    if (activeRun.cache_write_tokens !== null && activeRun.cache_write_tokens !== undefined) {
      cacheParts.push(`write ${activeRun.cache_write_tokens}`);
    }

    runSec.appendChild(el('div', { class: 'row text-sm muted' }, [
      el('span', { class: 'mono', text: `Run: ${activeRun.id.slice(0, 8)}` }),
      el('span', { class: 'mono', text: `Harness: ${activeRun.harness_id}@v${activeRun.harness_version} (${activeRun.harness_bin_version})` }),
      el('span', { class: 'mono', text: `耗时: ${durText}` }),
      activeRun.interrupted === 1
        ? el('span', { class: 'badge badge-warn mono', text: 'interrupted' })
        : null,
      el('span', { class: 'mono', text: `Tokens: ${formatRunTokens(activeRun)}` }),
      isUnknownUsage
        ? el('span', { class: 'badge badge-warn mono', text: 'usage: unknown' })
        : tokenSourceBadge(activeRun.token_source),
      cacheParts.length > 0
        ? el('span', { class: 'badge badge-info mono', text: `cache ${cacheParts.join(' / ')}` })
        : null,
      sandboxTierBadge(activeRun.sandbox_tier),
      writeEnforcementBadge(activeRun.write_enforcement),
      activeRun.fork_from_tree
        ? el('span', { class: 'badge badge-info', text: `分叉自 tree ${shortSha(activeRun.fork_from_tree)}` })
        : null,
    ]));

    if (activeRun.summary) {
      runSec.appendChild(el('div', { class: 'banner banner-info' }, [
        el('strong', { text: '执行摘要' }),
        el('p', { text: activeRun.summary }),
      ]));
    }
    if (activeRun.error) {
      runSec.appendChild(el('div', { class: 'banner banner-danger' }, [
        el('strong', { text: '运行错误' }),
        el('p', { class: 'mono', text: activeRun.error }),
      ]));
    }
  }
  panel.appendChild(runSec);

  // 4. Pre-delivery Truth Gate Verdict, Tier 2 Blind Review, Adjudications & Diff Summary
  if (activeRun) {
    const verdict = detail.truthVerdicts?.[activeRun.id] ?? null;
    const runAdjs = (detail.adjudications ?? []).filter((a) => a.runId === activeRun.id);
    if (verdict || runAdjs.length > 0) {
      panel.appendChild(renderTruthVerdictSection(verdict, runAdjs));
    }
    panel.appendChild(renderDiffSection(activeRun));
  }

  // 5. Artifacts
  if (artifacts.length > 0) {
    panel.appendChild(el('div', { class: 'section-block' }, [
      el('div', { class: 'section-title', text: '交付产物（Artifacts）' }),
      el('div', { class: 'row' }, artifacts.map((a) => el('span', { class: 'artifact-chip mono' }, [
        `${a.kind}: ${a.title} (${a.ref})`,
      ]))),
    ]));
  }

  // 6. C4 Write-side Timeline
  if (activeRun) {
    panel.appendChild(renderTimelineSection(activeRun));
  }
}

function renderRunActions(task, run, verdict = null) {
  const buttons = [];
  if (['queued', 'starting', 'running', 'waiting_approval'].includes(run.state)) {
    buttons.push(el('button', {
      type: 'button',
      class: 'btn btn-danger btn-sm',
      text: '停止运行',
      onClick: async () => {
        try {
          await api(`/api/v1/runs/${encodeURIComponent(run.id)}/stop`, { method: 'POST', body: {} });
          toast('已发送停止指令', 'ok');
          await loadOverview({ quiet: true });
          await loadTaskDetail(task.id, { keepRun: true });
        } catch (err) {
          toast(err.message, 'danger');
        }
      },
    }));
  }
  if (run.state === 'interrupted') {
    buttons.push(el('button', {
      type: 'button',
      class: 'btn btn-primary btn-sm',
      text: '恢复续跑 (L1/L2)',
      onClick: () => openResumeModal(task, run),
    }));
  }
  const hasCheckpointTree = Boolean(
    run.result_tree_sha
    || (state.selectedRunId === run.id && state.runEvents.some((ev) => ev.kind === 'checkpoint' && ev.tree_sha)),
  );
  if (['interrupted', 'cancelled', 'failed'].includes(run.state) && hasCheckpointTree) {
    buttons.push(el('button', {
      type: 'button',
      class: 'btn btn-secondary btn-sm',
      dataset: { action: 'verify-checkpoint' },
      text: '独立验真检查点',
      onClick: async () => {
        try {
          const res = await api(`/api/v1/runs/${encodeURIComponent(run.id)}/verify`, { method: 'POST', body: {} });
          const v = res.verdict;
          toast(`检查点验真完成：${v.verdict.toUpperCase()} (${v.passedChecks}/${v.totalChecks})`, v.verdict === 'red' ? 'danger' : 'ok');
          await loadOverview({ quiet: true });
          await loadTaskDetail(task.id, { keepRun: true, quiet: true });
        } catch (err) {
          toast(err.message || '独立验真失败', 'danger');
        }
      },
    }));
  }
  if (run.state === 'succeeded') {
    if (task.state === 'review_required') {
      buttons.push(el('button', {
        type: 'button',
        class: 'btn btn-ok btn-sm',
        dataset: { action: 'accept-delivery' },
        text: verdict && (verdict.verdict === 'amber' || verdict.verdict === 'red') ? '裁决并验收' : '验收交付',
        onClick: () => openAcceptModal(task, run, verdict),
      }));
    }
    const canVerifyOrReview = Boolean(run.result_tree_sha || (run.summary && run.summary.trim()));
    if (canVerifyOrReview) {
      buttons.push(el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        text: '重新验真',
        onClick: async () => {
          try {
            const res = await api(`/api/v1/runs/${encodeURIComponent(run.id)}/verify`, { method: 'POST', body: {} });
            const v = res.verdict;
            toast(`验真完成：${v.verdict.toUpperCase()} (${v.passedChecks}/${v.totalChecks})`, v.verdict === 'red' ? 'danger' : 'ok');
            await loadOverview({ quiet: true });
            await loadTaskDetail(task.id, { keepRun: true, quiet: true });
          } catch (err) {
            toast(err.message || '重新验真失败', 'danger');
          }
        },
      }));
      buttons.push(el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        dataset: { action: 'run-blind-review' },
        text: '异构盲审',
        onClick: async () => {
          try {
            toast('正在执行 Tier 2 异构盲审（blind-diff-only）…', 'ok');
            const res = await api(`/api/v1/runs/${encodeURIComponent(run.id)}/blind-review`, { method: 'POST', body: {} });
            const br = res.verdict?.blindReview;
            toast(`盲审完成：${br?.status ?? 'unknown'}（P0=${br?.p0Count ?? 0}, P1=${br?.p1Count ?? 0}）`, br?.status === 'failed_p0' ? 'danger' : 'ok');
            await loadOverview({ quiet: true });
            await loadTaskDetail(task.id, { keepRun: true, quiet: true });
          } catch (err) {
            toast(err.message || '异构盲审失败', 'danger');
          }
        },
      }));
    }
    buttons.push(el('button', {
      type: 'button',
      class: 'btn btn-secondary btn-sm',
      text: '下载 .patch',
      onClick: () => downloadRunPatch(run.id),
    }));
    buttons.push(el('button', {
      type: 'button',
      class: 'btn btn-primary btn-sm',
      text: '交付到新分支',
      onClick: () => openApplyBranchModal(task, run),
    }));
  }
  const rejectedApp = (state.taskDetail?.approvals ?? []).find(
    (a) => a.run_id === run.id && a.state === 'rejected',
  );
  const canCompilePolicy =
    Boolean(rejectedApp)
    || ['failed', 'interrupted', 'cancelled'].includes(run.state)
    || (verdict && (verdict.verdict === 'red' || verdict.verdict === 'amber'));
  if (canCompilePolicy) {
    buttons.push(el('button', {
      type: 'button',
      class: 'btn btn-secondary btn-sm',
      dataset: { action: 'compile-policy-draft', runId: run.id },
      text: '编译为制度草稿',
      onClick: () => hooks.openDraftPolicyModal({
        projectId: task.project_id,
        mode: 'ai',
        originKind: rejectedApp ? 'approval_reject' : 'run_failure',
        originRunId: run.id,
        originTaskId: task.id,
        originApprovalId: rejectedApp?.id,
        feedbackTag: rejectedApp?.feedback_tag || undefined,
        titleHint: task.title,
      }),
    }));
  }
  return el('div', { class: 'row' }, buttons);
}

function renderTruthVerdictSection(verdict, adjudications = []) {
  const sec = el('div', { class: 'section-block stack-sm', dataset: { panel: 'truth-verdict' } });
  if (verdict) {
    sec.appendChild(el('div', { class: 'row-between' }, [
      el('div', { class: 'section-title', text: '前置自动真值门禁（Truth Gate · Tier 1 / Tier 2）' }),
      el('div', { class: 'row' }, [
        truthVerdictBadge(verdict.verdict, verdict.passedChecks, verdict.totalChecks, verdict.notifySuppressed),
        el('span', { class: 'text-sm muted mono', text: `耗时 ${formatDuration(verdict.durationMs)}` }),
      ]),
    ]));

    if (verdict.reasons && verdict.reasons.length > 0) {
      sec.appendChild(el('div', { class: 'row text-sm' }, verdict.reasons.map((r) => el('span', {
        class: `badge mono ${verdict.verdict === 'red' ? 'badge-danger' : verdict.verdict === 'green' ? 'badge-ok' : 'badge-warn'}`,
        text: r,
      }))));
    }

    // Cryptographic digest pins & negativeScopeFlags
    const ns = verdict.negativeScope ?? null;
    const metaChips = [
      verdict.contractDigest ? el('span', { class: 'badge badge-neutral mono', title: `contractDigest: ${verdict.contractDigest}`, text: `contract:${shortSha(verdict.contractDigest)}` }) : null,
      verdict.evaluatorDigest ? el('span', { class: 'badge badge-neutral mono', title: `evaluatorDigest: ${verdict.evaluatorDigest}`, text: `eval:${shortSha(verdict.evaluatorDigest)}` }) : null,
      verdict.verdictDigest ? el('span', { class: 'badge badge-neutral mono', title: `verdictDigest: ${verdict.verdictDigest}`, text: `verdict:${shortSha(verdict.verdictDigest)}` }) : null,
      ns ? el('span', { class: 'badge badge-neutral mono', text: `commands:${ns.commandsExecuted ? 'yes' : 'false'}` }) : null,
      ns?.commandsExecuted
        ? el('span', {
            class: `badge mono ${ns.verifierNetworkIsolated ? 'badge-ok' : 'badge-neutral'}`,
            text: ns.verifierNetworkIsolated ? 'Verifier: T1 --network none' : 'Verifier: T0 宿主网络',
          })
        : null,
      ns ? el('span', { class: 'badge badge-neutral mono', text: `fullRepoRead:${ns.fullRepoRead ? 'yes' : 'false'}` }) : null,
      ns ? el('span', { class: 'badge badge-neutral mono', text: `binary:${ns.binaryInspected ? 'yes' : 'false'}` }) : null,
      ns?.protectedTestsLocked > 0 ? el('span', { class: 'badge badge-info mono', text: `锁定测试:${ns.protectedTestsLocked}` }) : null,
      ns?.modifiedProtectedTestCount > 0 ? el('span', { class: 'badge badge-warn mono', text: `⚠ 改动既有测试:${ns.modifiedProtectedTestCount}` }) : null,
      ns?.quoteCheckPartial ? el('span', { class: 'badge badge-warn mono', text: 'partial:截断风险' }) : null,
    ].filter(Boolean);
    if (metaChips.length > 0) {
      sec.appendChild(el('div', { class: 'row-inline text-sm' }, metaChips));
    }

    if (verdict.results && verdict.results.length > 0) {
      sec.appendChild(el('div', { class: 'table-wrap' }, [
        el('table', { class: 'data-table' }, [
          el('thead', {}, [
            el('tr', {}, [
              el('th', { text: '检查项' }),
              el('th', { text: '状态' }),
              el('th', { text: '详情（宿主实证）' }),
            ]),
          ]),
          el('tbody', {}, verdict.results.map((r) => el('tr', {}, [
            el('td', { class: 'mono text-sm', text: r.kind }),
            el('td', {}, [el('span', { class: `badge ${r.passed ? 'badge-ok' : 'badge-danger'} mono`, text: r.passed ? 'PASS' : 'FAIL' })]),
            el('td', { class: 'mono text-sm', text: r.detail }),
          ]))),
        ]),
      ]));
    } else if (!verdict.blindReview) {
      sec.appendChild(el('p', {
        class: 'muted text-sm',
        text: '无独立真值检查且未通过 Tier 2 异构盲审，按诚实绿灯原则自动标 🟡 amber (unverified_no_checks)。前往「项目与定时 → 真值策略」配置。',
      }));
    }

    if (verdict.blindReview) {
      const br = verdict.blindReview;
      const brCls = br.status === 'passed' ? 'badge-ok' : br.status === 'failed_p0' ? 'badge-danger' : 'badge-warn';
      const brBox = el('div', { class: 'blind-review-box stack-xs', dataset: { panel: 'blind-review' } }, [
        el('div', { class: 'row-between' }, [
          el('div', { class: 'row-inline' }, [
            el('strong', { class: 'text-sm', text: `🔍 Tier 2 异构交叉盲审 (Round #${br.round})` }),
            el('span', { class: `badge mono ${brCls}`, text: br.status }),
            el('span', { class: 'badge badge-neutral mono', text: `reviewer: ${br.reviewerHarnessId ?? '—'} (${br.reviewerModelFamily ?? '未声明'})` }),
            el('span', { class: 'badge badge-neutral mono', text: `P0=${br.p0Count} · P1=${br.p1Count}` }),
            el('span', {
              class: `badge mono ${br.mechanicalCheckPassed ? 'badge-ok' : 'badge-danger'}`,
              text: br.mechanicalCheckPassed ? '机械强检通过' : '机械强检拒收',
            }),
          ]),
          el('span', { class: 'text-sm muted mono', text: formatDuration(br.durationMs) }),
        ]),
        br.summary ? el('div', { class: 'text-sm', text: br.summary }) : null,
        br.mechanicalError ? el('div', { class: 'text-sm mono muted', text: `mechanicalError: ${br.mechanicalError}` }) : null,
        el('div', { class: 'row-inline text-sm muted mono' }, [
          el('span', { text: `commands_executed=${String(br.negativeScopeFlags?.commandsExecuted ?? false)}` }),
          el('span', { text: `binary_inspected=${String(br.negativeScopeFlags?.binaryInspected ?? false)}` }),
          el('span', { text: `full_repo_read=${String(br.negativeScopeFlags?.fullRepoRead ?? false)}` }),
          br.negativeScopeFlags?.diffTruncated ? el('span', { class: 'badge badge-warn mono', text: 'diff_truncated=true' }) : null,
          br.promptBlobSha ? el('span', { text: `promptBlob:${shortSha(br.promptBlobSha)}` }) : null,
        ]),
        br.findings && br.findings.length > 0
          ? el('div', { class: 'table-wrap' }, [
              el('table', { class: 'data-table' }, [
                el('thead', {}, [el('tr', {}, [el('th', { text: '级别' }), el('th', { text: '位置' }), el('th', { text: '问题与建议' })])]),
                el('tbody', {}, br.findings.map((f) => el('tr', {}, [
                  el('td', {}, [el('span', { class: `badge mono ${f.severity === 'P0' ? 'badge-danger' : f.severity === 'P1' ? 'badge-warn' : 'badge-neutral'}`, text: f.severity })]),
                  el('td', { class: 'mono text-sm', text: f.location || '—' }),
                  el('td', { class: 'text-sm', text: `${f.title}：${f.detail}${f.suggestion ? `（建议：${f.suggestion}）` : ''}` }),
                ]))),
              ]),
            ])
          : null,
      ]);
      sec.appendChild(brBox);
    }
  }

  if (adjudications.length > 0) {
    sec.appendChild(el('div', { class: 'adjudication-box stack-xs', dataset: { panel: 'adjudications' } }, [
      el('strong', { class: 'text-sm', text: `⚖️ 不可变人工裁决记录 (${adjudications.length}) — 原始 TruthVerdict 未被篡改` }),
      ...adjudications.map((a) => el('div', { class: 'adjudication-item text-sm' }, [
        el('div', { class: 'row-between' }, [
          el('div', { class: 'row-inline' }, [
            el('span', { class: 'badge badge-info mono', text: a.category }),
            el('span', { class: 'badge badge-neutral mono', text: `${a.action} · 原:${a.targetVerdict}` }),
            el('span', { class: 'badge badge-neutral mono', text: `anchor:${shortSha(a.targetVerdictDigest)}` }),
          ]),
          el('span', { class: 'muted mono', text: `${a.decidedBy} · ${formatTime(a.decidedAt)}` }),
        ]),
        a.knownLimits ? el('div', { class: 'muted', text: `已知局限：${a.knownLimits}` }) : null,
        a.rationale ? el('div', { text: `裁决理由：${a.rationale}` }) : null,
      ])),
    ]));
  }
  return sec;
}

function renderDiffSection(run) {
  const diffData = state.runDiff;
  const sec = el('div', { class: 'section-block' });

  const headerRow = el('div', { class: 'row-between' }, [
    el('div', { class: 'section-title', text: '交付 Diff 与信任边界证据' }),
    diffData ? el('div', { class: 'row' }, [
      el('span', { class: 'badge badge-ok', text: `宿主实证 ${diffData.evidenceSummary.clientExecuted}` }),
      el('span', { class: 'badge badge-warn', text: `Agent 自述 ${diffData.evidenceSummary.agentClaimed}` }),
      el('span', { class: 'badge badge-neutral mono', text: `${diffData.changedFiles.length} 个变更文件` }),
    ]) : null,
  ]);
  sec.appendChild(headerRow);

  const enforcement = diffData?.writeEnforcement ?? run.write_enforcement;
  if (enforcement === 'worktree-only-unverified') {
    sec.appendChild(el('div', { class: 'banner banner-warn', role: 'alert', dataset: { alert: 'write-bypass' } }, [
      el('strong', { text: '提示：该 Harness 绕过客户端写围栏（direct_disk_write_bypass=1 / 仅 Worktree 隔离）' }),
      el('p', { text: '文件写盘未经单步客户端权限拦截，请勿假设单步修改曾经过审批，务必直接审阅下方最终树快照 Diff。' }),
    ]));
  }

  if (diffData && diffData.ignoredTouched && diffData.ignoredTouched.length > 0) {
    sec.appendChild(el('div', { class: 'banner banner-danger', role: 'alert' }, [
      el('strong', { text: '警告：检测到 .gitignore 忽略文件被触碰（ignoredTouched）' }),
      el('div', { class: 'row' }, diffData.ignoredTouched.map((p) => el('code', { text: p }))),
    ]));
  }

  if (!diffData || !diffData.treeSha) {
    sec.appendChild(el('p', { class: 'muted text-sm', text: '当前运行尚未产出终态 tree 快照（仍在执行中、等待审批或未产生文件变更）。' }));
    return sec;
  }

  sec.appendChild(el('div', { class: 'row text-sm muted mono' }, [
    el('span', { text: `${shortSha(diffData.runBase)} .. ${shortSha(diffData.treeSha)}` }),
    ...diffData.changedFiles.map((f) => el('code', { text: f })),
  ]));

  if (!diffData.diff) {
    sec.appendChild(el('p', { class: 'muted text-sm', text: '相对基准提交无文本差异。' }));
    return sec;
  }

  const diffBox = el('div', { class: 'diff-box' });
  const lines = diffData.diff.split(/\r?\n/);
  for (const line of lines) {
    let cls = 'diff-line';
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git') || line.startsWith('index ')) {
      cls += ' diff-meta';
    } else if (line.startsWith('@@')) {
      cls += ' diff-hunk';
    } else if (line.startsWith('+')) {
      cls += ' diff-add';
    } else if (line.startsWith('-')) {
      cls += ' diff-del';
    }
    diffBox.appendChild(el('div', { class: cls, text: line || ' ' }));
  }
  sec.appendChild(diffBox);
  return sec;
}

function renderTimelineSection(run) {
  const sec = el('div', { class: 'section-block' }, [
    el('div', { class: 'row-between' }, [
      el('div', { class: 'section-title', text: `C4 写侧事件时间线 (${state.runEvents.length})` }),
      el('span', { class: 'text-sm muted', text: 'Checkpoint 节点支持带新 Harness 或指令原地分叉重跑' }),
    ]),
  ]);

  if (state.runEvents.length === 0) {
    sec.appendChild(el('p', { class: 'muted text-sm', text: '暂无运行事件记录。' }));
    return sec;
  }

  const list = el('div', { class: 'timeline' });
  for (const ev of state.runEvents) {
    const isCkpt = ev.kind === 'checkpoint' && Boolean(ev.tree_sha);
    const ignored = ev.ignored_touched_json ? JSON.parse(ev.ignored_touched_json) : [];
    let parsedPayload = null;
    let payloadPretty = '';
    if (ev.payload_json) {
      try {
        parsedPayload = JSON.parse(ev.payload_json);
        payloadPretty = JSON.stringify(parsedPayload, null, 2);
      } catch {
        payloadPretty = ev.payload_json;
      }
    }
    const blobSha = (parsedPayload && parsedPayload.archived === true && typeof parsedPayload.blobSha === 'string')
      ? parsedPayload.blobSha
      : (ev.blob_sha || null);
    const blobBytes = parsedPayload && typeof parsedPayload.bytes === 'number' ? parsedPayload.bytes : null;
    const chunksMerged = parsedPayload && typeof parsedPayload.chunksMerged === 'number' ? parsedPayload.chunksMerged : null;
    const fullBlobPre = blobSha ? el('pre', { class: 'timeline-payload hidden', dataset: { blobSha } }) : null;
    let blobLoaded = false;
    const expandBtn = blobSha
      ? el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-sm',
          dataset: { action: 'expand-blob', blobSha },
          text: '展开原文',
          onClick: async (evt) => {
            const btn = evt.currentTarget;
            if (!fullBlobPre) return;
            if (!fullBlobPre.classList.contains('hidden')) {
              fullBlobPre.classList.add('hidden');
              btn.textContent = '展开原文';
              return;
            }
            if (!blobLoaded) {
              btn.disabled = true;
              try {
                const res = await api(`/api/v1/blobs/${encodeURIComponent(blobSha)}`);
                fullBlobPre.textContent = res.content ?? '';
                blobLoaded = true;
              } catch (err) {
                toast(`读取归档原文失败：${err.message}`, 'danger');
                return;
              } finally {
                btn.disabled = false;
              }
            }
            fullBlobPre.classList.remove('hidden');
            btn.textContent = '收起原文';
          },
        })
      : null;

    const item = el('div', { class: `timeline-item${isCkpt ? ' timeline-item-checkpoint' : ''}` }, [
      el('div', { class: 'row-between' }, [
        el('div', { class: 'row' }, [
          el('span', { class: 'mono badge badge-neutral', text: `#${ev.seq}` }),
          el('strong', { class: 'mono', text: ev.kind }),
          evidenceBadge(ev.evidence_source),
          chunksMerged && chunksMerged > 1
            ? el('span', { class: 'badge badge-neutral mono', text: `合并 ×${chunksMerged}` })
            : null,
          blobSha
            ? el('span', {
                class: 'badge badge-info mono',
                text: `archived · ${blobBytes !== null ? `${blobBytes}B · ` : ''}${shortSha(blobSha)}`,
              })
            : null,
          ev.tree_sha ? el('span', { class: 'badge badge-info mono', text: `tree:${shortSha(ev.tree_sha)}` }) : null,
          ignored.length > 0 ? el('span', { class: 'badge badge-danger', text: `ignored:${ignored.length}` }) : null,
        ]),
        el('div', { class: 'row' }, [
          el('span', { class: 'text-sm muted', text: formatTime(ev.created_at) }),
          expandBtn,
          isCkpt
            ? el('button', {
                type: 'button',
                class: 'btn btn-secondary btn-sm',
                text: '从此 Checkpoint 分叉重跑',
                onClick: () => openForkModal(run, ev.seq),
              })
            : null,
        ]),
      ]),
      payloadPretty ? el('pre', { class: 'timeline-payload', text: payloadPretty }) : null,
      fullBlobPre,
    ]);
    list.appendChild(item);
  }
  sec.appendChild(list);
  return sec;
}
