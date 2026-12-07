// View 6: Eval Bench (suites list, cases overview, batch controls, scoreboard, and matrix).

import { api } from '../api.js';
import {
  $,
  acceptanceBadge,
  clear,
  el,
  formatDuration,
  gradeBadge,
  shortSha,
  stateBadge,
  toast,
} from '../dom.js';
import { hooks, state } from '../state.js';
import {
  getFilteredEvalSuites,
  loadBatchReport,
  loadOverview,
  loadSuiteDetail,
  loadTaskDetail,
} from '../store.js';
import {
  openAddEvalCaseModal,
  openCompareEvalBatchesModal,
  openImportTaskCaseModal,
  openNewEvalSuiteModal,
  openRunEvalBatchModal,
} from './evals-modals.js';

function formatRate(val) {
  if (val === null || val === undefined) return '—';
  return `${Math.round(val * 100)}%`;
}

function formatCostMicro(val) {
  if (val === null || val === undefined) return '未知';
  if (val === 0) return '$0';
  const sign = val < 0 ? '-' : '';
  return `${sign}$${(Math.abs(val) / 1_000_000).toFixed(4)}`;
}

function splitBadge(split) {
  if (split === 'validation') {
    return el('span', { class: 'badge badge-warn mono', dataset: { split: 'validation' }, text: 'validation (holdout)' });
  }
  return el('span', { class: 'badge badge-neutral mono', dataset: { split: 'development' }, text: 'development' });
}

export function renderEvalsView() {
  renderEvalSuitesList();
  renderEvalDetail();
}

export function renderEvalSuitesList() {
  const listEl = $('eval-suites-list');
  if (!listEl) return;
  clear(listEl);
  const suites = getFilteredEvalSuites();
  if (suites.length === 0) {
    listEl.appendChild(el('div', { class: 'empty-state' }, [
      el('p', { class: 'muted', text: '暂无回归评估集' }),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        text: '+ 新建评估集',
        onClick: () => openNewEvalSuiteModal(),
      }),
    ]));
    return;
  }

  for (const s of suites) {
    listEl.appendChild(el('button', {
      type: 'button',
      class: `task-card${s.id === state.selectedSuiteId ? ' selected' : ''}`,
      dataset: { evalSuiteId: s.id },
      onClick: () => loadSuiteDetail(s.id),
    }, [
      el('div', { class: 'row-between' }, [
        el('span', { class: 'task-card-title', text: s.name }),
        el('span', { class: 'badge badge-neutral mono', text: `v${s.version}` }),
      ]),
      el('div', { class: 'task-card-meta' }, [
        el('span', { text: s.project_name }),
        el('span', { text: '·' }),
        el('span', { class: 'mono', text: `${s.case_count} 用例` }),
        el('span', { text: '·' }),
        el('span', { class: 'mono', text: `${s.batch_count} 批次` }),
      ]),
    ]));
  }
}

export function renderEvalDetail() {
  const panel = $('eval-detail-panel');
  if (!panel) return;
  clear(panel);
  const detail = state.suiteDetail;
  if (!detail) {
    panel.appendChild(el('div', { class: 'empty-state' }, [
      el('h3', { text: '选择一个评估集' }),
      el('p', { class: 'muted', text: '选择左侧评估集以查看宿主确定性评分计分板、Case × Variant 矩阵，或发起新一轮跨 Harness/Agent 批量回放。' }),
    ]));
    return;
  }

  const { suite, project, cases, batches } = detail;

  panel.appendChild(el('div', { class: 'stack-sm' }, [
    el('div', { class: 'row-between' }, [
      el('div', { class: 'row' }, [
        el('h3', { text: suite.name }),
        el('span', { class: 'badge badge-neutral mono', text: `v${suite.version}` }),
        el('span', { class: 'badge badge-info', text: project.name }),
      ]),
      el('div', { class: 'row' }, [
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          text: '从历史任务导入',
          onClick: () => openImportTaskCaseModal(suite),
        }),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          text: '+ 添加用例',
          onClick: () => openAddEvalCaseModal(suite),
        }),
        el('button', {
          type: 'button',
          class: 'btn btn-primary btn-sm',
          dataset: { action: 'run-eval-batch' },
          text: '启动批量回放对比',
          onClick: () => openRunEvalBatchModal(detail),
        }),
      ]),
    ]),
    suite.description ? el('p', { class: 'muted text-sm', text: suite.description }) : null,
  ]));

  // Cases overview
  panel.appendChild(el('div', { class: 'section-block' }, [
    el('div', { class: 'section-title', text: `基准用例 (${cases.length})` }),
    el('div', { class: 'stack-sm' }, cases.map((c) => el('div', { class: 'entity-card' }, [
      el('div', { class: 'row-between' }, [
        el('div', { class: 'row' }, [
          el('span', { class: 'badge badge-neutral mono', text: `#${c.ordinal + 1}` }),
          el('strong', { text: c.title }),
          splitBadge(c.split ?? 'development'),
          acceptanceBadge(c.acceptance_kind),
        ]),
        el('div', { class: 'row' }, [
          el('span', { class: 'badge badge-ok mono', text: `${c.checks.length} 项宿主检查` }),
          el('button', {
            type: 'button',
            class: 'btn btn-ghost btn-sm',
            text: c.split === 'validation' ? '移回 dev' : '设为 holdout',
            onClick: async () => {
              const nextSplit = c.split === 'validation' ? 'development' : 'validation';
              try {
                await api(`/api/v1/evals/cases/${encodeURIComponent(c.id)}/split`, {
                  method: 'POST',
                  body: { split: nextSplit },
                });
                toast(`用例已切换为 ${nextSplit}`, 'ok');
                await loadSuiteDetail(suite.id, { keepBatch: true });
              } catch (err) {
                toast(err.message || '切换分区失败', 'danger');
              }
            },
          }),
        ]),
      ]),
      el('p', { class: 'text-sm muted', text: c.description }),
      c.checks.length > 0
        ? el('div', { class: 'row' }, c.checks.map((chk) => el('code', {
            text: chk.kind === 'file_changed'
              ? `file_changed:${chk.path}`
              : chk.kind === 'diff_contains'
                ? `diff_contains:${chk.pattern}`
                : chk.kind === 'file_contains'
                  ? `file_contains:${chk.path}~${chk.pattern}`
                  : chk.kind === 'paths_within_scope'
                    ? `paths_within_scope:${chk.paths?.length ? chk.paths.join(',') : 'case.paths'}`
                    : chk.kind === 'command'
                      ? `cmd:${chk.command}${chk.linkDirs?.length ? ` [link:${chk.linkDirs.join(',')}]` : ''}${chk.prepare ? ' [+prepare]' : ''}`
                      : chk.kind,
          })))
        : null,
    ]))),
  ]));

  const selectedBatch = batches.find((b) => b.id === state.selectedBatchId) ?? null;
  const selectedBatchRunning = Boolean(
    (state.batchReport?.batch?.id === state.selectedBatchId && state.batchReport.batch.state === 'running')
    || (selectedBatch && selectedBatch.state === 'running'),
  );

  // Batches & Scoreboard
  const batchSec = el('div', { class: 'section-block' }, [
    el('div', { class: 'row-between' }, [
      el('div', { class: 'section-title', text: `批量回放记录 (${batches.length})` }),
      state.selectedBatchId
        ? el('div', { class: 'row' }, [
            selectedBatchRunning
              ? el('button', {
                  type: 'button',
                  class: 'btn btn-danger btn-sm',
                  dataset: { action: 'cancel-eval-batch' },
                  text: '取消此批次',
                  onClick: async () => {
                    const targetBatchId = state.selectedBatchId;
                    if (!targetBatchId) return;
                    try {
                      const res = await api(`/api/v1/evals/batches/${encodeURIComponent(targetBatchId)}/cancel`, {
                        method: 'POST',
                      });
                      const summary = res.abortingRuns > 0
                        ? `已立即中止 ${res.stoppedRuns} 个、正在中止 ${res.abortingRuns} 个运行中 Run`
                        : `已中止 ${res.stoppedRuns} 个 Run`;
                      toast(`已取消批次 ${targetBatchId.slice(0, 8)}（${summary}）`, 'ok');
                      await loadOverview({ quiet: true });
                      await loadSuiteDetail(suite.id, { keepBatch: true });
                    } catch (err) {
                      toast(err.message || '取消批次失败', 'danger');
                    }
                  },
                })
              : null,
            batches.length >= 2
              ? el('button', {
                  type: 'button',
                  class: 'btn btn-secondary btn-sm',
                  dataset: { action: 'compare-eval-batches' },
                  text: 'A/B 批次对比',
                  onClick: () => openCompareEvalBatchesModal(detail),
                })
              : null,
            el('button', {
              type: 'button',
              class: 'btn btn-secondary btn-sm',
              text: '刷新评分',
              onClick: () => loadBatchReport(state.selectedBatchId),
            }),
          ])
        : null,
    ]),
  ]);

  if (batches.length === 0) {
    batchSec.appendChild(el('p', { class: 'muted text-sm', text: '尚未运行任何回放批次，点击「启动批量回放对比」发起首轮基准评估。' }));
    panel.appendChild(batchSec);
    return;
  }

  batchSec.appendChild(el('div', { class: 'run-tabs' }, batches.map((b) => el('button', {
    type: 'button',
    class: `run-tab${b.id === state.selectedBatchId ? ' active' : ''}`,
    onClick: () => loadBatchReport(b.id),
  }, [
    el('span', { class: 'mono', text: b.id.slice(0, 8) }),
    el('span', { text: `${b.variants.length} 变体` }),
    (b.repeat_count ?? 1) > 1 ? el('span', { class: 'badge badge-info mono', text: `r${b.repeat_count}` }) : null,
    b.split_filter && b.split_filter !== 'all' ? el('span', { class: 'badge badge-neutral mono', text: b.split_filter }) : null,
    stateBadge(b.state),
  ]))));

  const report = state.batchReport;
  if (report && report.batch.id === state.selectedBatchId) {
    const cmp = report.tokenComparison;
    const repN = report.batch.repeat_count ?? 1;
    batchSec.appendChild(el('div', { class: 'row text-sm muted', dataset: { panel: 'eval-batch-meta' } }, [
      el('span', { class: 'mono', text: `base_sha: ${shortSha(report.batch.base_sha)}` }),
      el('span', { class: 'badge badge-info mono', text: `repeat=${repN}` }),
      el('span', { class: 'badge badge-neutral mono', text: `split=${report.batch.split_filter ?? 'all'}` }),
      report.batch.input_fingerprint
        ? el('span', { class: 'badge badge-neutral mono', title: report.batch.input_fingerprint, text: `fp:${shortSha(report.batch.input_fingerprint)}` })
        : null,
      report.replaySha
        ? el('span', { class: 'badge badge-neutral mono', title: report.replaySha, text: `replay:${shortSha(report.replaySha)}` })
        : null,
      el('span', { text: `槽位上限: ${report.batch.max_slots}` }),
      !cmp.comparable && cmp.sources.length > 0
        ? el('span', { class: 'badge badge-warn', text: `Token 口径不同 (${cmp.sources.join(' vs ')})，汇总对比列已置为 —` })
        : null,
    ]));

    // Scoreboard table
    const scoreTable = el('table', { class: 'data-table', dataset: { evalScoreboard: report.batch.id } }, [
      el('thead', {}, [
        el('tr', {}, [
          el('th', { text: '变体' }),
          el('th', { text: '单次均分' }),
          el('th', { text: `pass-all@${repN}` }),
          el('th', { text: '翻转率' }),
          el('th', { text: '平均 / P50 耗时' }),
          el('th', { text: cmp.comparable ? `总 Tokens (${cmp.source})` : '总 Tokens (跨口径不可比)' }),
          el('th', { text: '单题成本' }),
          el('th', { text: '错误矩阵 (误拒/漏检/故障)' }),
          el('th', { text: '风险 / 标签' }),
        ]),
      ]),
      el('tbody', {}, report.scoreboard.map((row) => {
        const sRate = row.singlePassRate !== undefined ? row.singlePassRate : row.passRate;
        const rateText = sRate === null
          ? '待评分'
          : `${row.passedCases}/${row.totalCases - row.pendingCases} (${Math.round(sRate * 100)}%)`;
        const passAllText = row.passAllAtN === null || row.passAllAtN === undefined
          ? '—'
          : `${row.passedAllCases ?? 0}/${row.uniqueCases ?? 0} (${formatRate(row.passAllAtN)})`;
        const flipText = row.flipRate === null || row.flipRate === undefined
          ? '—'
          : `${row.flippedCases ?? 0}/${row.uniqueCases ?? 0} (${formatRate(row.flipRate)})`;
        const em = row.errorMatrix ?? { falseRejections: 0, missedViolations: 0, executionFailures: row.errorCases ?? 0 };
        const tokText = !cmp.comparable
          ? '—'
          : row.tokenSource === 'context-delta'
            ? `${row.totalTokenIn ?? 0} ctx-Δ`
            : `${row.totalTokenIn ?? 0} in / ${row.totalTokenOut ?? 0} out`;
        const tags = Object.entries(row.feedbackTags);
        return el('tr', { dataset: { variantLabel: row.label } }, [
          el('td', {}, [
            el('strong', { text: row.label }),
            el('div', { class: 'text-sm muted mono', text: row.harnessId }),
          ]),
          el('td', {}, [
            el('span', {
              class: `badge ${sRate === 1 ? 'badge-ok' : sRate === null ? 'badge-neutral' : 'badge-warn'} mono`,
              text: rateText,
            }),
          ]),
          el('td', { dataset: { col: 'pass-all' } }, [
            el('span', {
              class: `badge ${row.passAllAtN === 1 ? 'badge-ok' : row.passAllAtN === null ? 'badge-neutral' : 'badge-warn'} mono`,
              text: passAllText,
            }),
          ]),
          el('td', { dataset: { col: 'flip-rate' } }, [
            el('span', {
              class: `badge ${(row.flippedCases ?? 0) > 0 ? 'badge-warn' : 'badge-neutral'} mono`,
              text: flipText,
            }),
          ]),
          el('td', { class: 'mono', text: `${formatDuration(row.avgDurationMs)} / ${formatDuration(row.p50DurationMs)}` }),
          el('td', { class: 'mono', dataset: { col: 'eval-tokens' } }, [
            el('div', { text: tokText }),
            !cmp.comparable && row.tokenSource
              ? el('div', { class: 'text-sm muted', text: `口径: ${row.tokenSource}` })
              : null,
          ]),
          el('td', { class: 'mono', dataset: { col: 'cost-per-solved' } }, [
            el('div', { text: formatCostMicro(row.costPerSolvedMicroUsd) }),
            row.totalCostMicroUsd !== null && row.totalCostMicroUsd !== undefined
              ? el('div', { class: 'text-sm muted', text: `总: ${formatCostMicro(row.totalCostMicroUsd)}` })
              : null,
          ]),
          el('td', { class: 'mono text-sm', dataset: { col: 'error-matrix' } }, [
            el('span', {
              class: `badge ${em.executionFailures > 0 || em.missedViolations > 0 ? 'badge-danger' : em.falseRejections > 0 ? 'badge-warn' : 'badge-ok'} mono`,
              text: `${em.falseRejections} / ${em.missedViolations} / ${em.executionFailures}`,
            }),
          ]),
          el('td', {}, [
            row.bypassCount > 0 ? el('span', { class: 'badge badge-danger', text: `绕过 ×${row.bypassCount}` }) : null,
            row.ignoredTouchedCount > 0 ? el('span', { class: 'badge badge-warn', text: `忽略 ×${row.ignoredTouchedCount}` }) : null,
            ...tags.map(([k, v]) => el('span', { class: 'badge badge-neutral mono', text: `${k}×${v}` })),
            row.bypassCount === 0 && row.ignoredTouchedCount === 0 && tags.length === 0
              ? el('span', { class: 'badge badge-ok', text: '零风险' })
              : null,
          ]),
        ]);
      })),
    ]);
    batchSec.appendChild(el('div', { class: 'table-wrap' }, [scoreTable]));

    // Case x Variant Matrix
    const matrixTable = el('table', { class: 'data-table', dataset: { evalMatrix: report.batch.id } }, [
      el('thead', {}, [
        el('tr', {}, [
          el('th', { text: '用例' }),
          ...report.batch.variants.map((v) => el('th', { text: v.label })),
        ]),
      ]),
      el('tbody', {}, report.matrix.map((row) => el('tr', {}, [
        el('td', {}, [
          el('div', { class: 'row' }, [
            el('span', { text: `#${row.ordinal + 1} ${row.title}` }),
            splitBadge(row.split ?? 'development'),
          ]),
          el('div', { class: 'text-sm muted mono', text: `${row.acceptanceKind} · ${row.checksCount} checks` }),
        ]),
        ...row.cells.map((cell) => {
          if (!cell) return el('td', { text: '—' });
          const enforcementMeta = cell.writeEnforcement === 'worktree-only-unverified'
            ? { label: '绕过围栏', cls: 'badge-warn' }
            : cell.writeEnforcement === 'client-fenced'
              ? { label: '客户端围栏', cls: 'badge-ok' }
              : cell.writeEnforcement === 'readonly-proposal'
                ? { label: '只读提案', cls: 'badge-info' }
                : null;
          const tokenText = report.tokenComparison?.comparable === false
            ? `口径: ${cell.tokenSource ?? '—'} · —`
            : cell.tokenIn != null
              ? `${cell.tokenIn}/${cell.tokenOut ?? 0} (${cell.tokenSource ?? '—'})`
              : `口径: ${cell.tokenSource ?? '—'}`;
          return el('td', {}, [
            el('div', { class: 'stack-sm' }, [
              el('div', { class: 'row' }, [
                gradeBadge(cell.gradeState),
                (cell.totalRepeats ?? 1) > 1
                  ? el('span', { class: 'badge badge-info mono', text: `pass ${cell.passedRepeats}/${cell.totalRepeats}` })
                  : el('span', { class: 'mono text-sm', text: `${cell.passedChecks}/${cell.totalChecks}` }),
                cell.flipped ? el('span', { class: 'badge badge-warn', text: '翻转' }) : null,
              ]),
              el('div', { class: 'text-sm muted mono', text: formatDuration(cell.durationMs) }),
              el('div', { class: 'text-sm muted mono', text: tokenText }),
              enforcementMeta
                ? el('div', { class: 'row' }, [el('span', { class: `badge ${enforcementMeta.cls} mono`, text: enforcementMeta.label })])
                : null,
              el('button', {
                type: 'button',
                class: 'btn btn-ghost btn-sm',
                text: '查看 Diff',
                onClick: async () => {
                  hooks.switchView('workbench');
                  state.selectedRunId = cell.runId;
                  await loadTaskDetail(cell.taskId, { keepRun: true });
                },
              }),
            ]),
          ]);
        }),
      ]))),
    ]);
    batchSec.appendChild(el('div', { class: 'section-title', text: 'Case × Variant 宿主评分矩阵' }));
    batchSec.appendChild(el('div', { class: 'table-wrap' }, [matrixTable]));
  }

  panel.appendChild(batchSec);
}
