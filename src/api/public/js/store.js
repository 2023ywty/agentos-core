// Client data loaders, project/status filters, and shared async mutations.

import { api } from './api.js';
import { toast } from './dom.js';
import { hooks, state } from './state.js';

export function getFilteredTasks() {
  const tasks = state.overview?.tasks ?? [];
  return tasks.filter((t) => {
    if (state.projectFilter && t.project_id !== state.projectFilter) return false;
    if (state.taskFilter === 'green_pool') {
      return t.state === 'review_required' && t.truth_verdict === 'green';
    }
    if (state.taskFilter === 'exceptions') {
      return (
        ['waiting_approval', 'blocked', 'failed'].includes(t.state)
        || (t.state === 'review_required' && t.truth_verdict !== 'green')
      );
    }
    if (state.taskFilter === 'attention') {
      return ['waiting_approval', 'review_required', 'blocked', 'failed'].includes(t.state);
    }
    if (state.taskFilter === 'active') {
      return ['queued', 'running'].includes(t.state);
    }
    if (state.taskFilter === 'done') {
      return ['completed', 'cancelled'].includes(t.state);
    }
    return true;
  });
}

export function getFilteredTodos() {
  const todos = state.overview?.pendingTodos ?? [];
  return state.projectFilter ? todos.filter((a) => a.project_id === state.projectFilter) : todos;
}

export function getFilteredAgents() {
  const agents = state.overview?.agents ?? [];
  return state.projectFilter ? agents.filter((a) => a.projectId === state.projectFilter) : agents;
}

export function getFilteredEvalSuites() {
  const suites = state.overview?.evalSuites ?? [];
  return state.projectFilter ? suites.filter((s) => s.project_id === state.projectFilter) : suites;
}

export function getFilteredGoals() {
  const goals = state.overview?.goals ?? [];
  return state.projectFilter ? goals.filter((g) => g.project_id === state.projectFilter) : goals;
}

export async function loadOverview(options = {}) {
  const data = await api('/api/v1/overview');
  state.overview = data;
  if (typeof data.cursor === 'number') {
    state.cursor = data.cursor;
  }
  hooks.renderChrome();
  hooks.renderActiveView();

  if (options.selectDefault && !state.selectedTaskId && data.tasks.length > 0) {
    const filtered = getFilteredTasks();
    if (filtered.length > 0) {
      await loadTaskDetail(filtered[0].id);
    }
  }
}

export async function loadRunArtifacts(runId) {
  const [diff, evs] = await Promise.all([
    api(`/api/v1/runs/${encodeURIComponent(runId)}/diff`).catch(() => null),
    api(`/api/v1/runs/${encodeURIComponent(runId)}/events`).catch(() => ({ events: [] })),
  ]);
  state.runDiff = diff;
  state.runEvents = evs.events ?? [];
}

export async function loadTaskDetail(taskId, options = {}) {
  state.selectedTaskId = taskId;
  hooks.renderTaskList();
  try {
    const detail = await api(`/api/v1/tasks/${encodeURIComponent(taskId)}`);
    state.taskDetail = detail;
    const validIds = new Set(detail.runs.map((r) => r.id));
    if (!options.keepRun || !state.selectedRunId || !validIds.has(state.selectedRunId)) {
      state.selectedRunId = detail.runs[0]?.id ?? null;
    }
    if (state.selectedRunId) {
      await loadRunArtifacts(state.selectedRunId);
    } else {
      state.runDiff = null;
      state.runEvents = [];
    }
    hooks.renderTaskDetail();
  } catch (err) {
    if (!options.quiet) toast(err.message || '加载任务详情失败', 'danger');
  }
}

export async function selectRun(runId) {
  state.selectedRunId = runId;
  await loadRunArtifacts(runId);
  hooks.renderTaskDetail();
}

export async function downloadRunPatch(runId) {
  try {
    const res = await fetch(`/api/v1/runs/${encodeURIComponent(runId)}/patch`, { credentials: 'same-origin' });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `agentos-${runId}.patch`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('已导出 .patch 补丁文件', 'ok');
  } catch (err) {
    toast(err.message || '导出补丁失败', 'danger');
  }
}

export async function loadStorage(options = {}) {
  try {
    const res = await api('/api/v1/system/storage');
    if (!state.authenticated) return;
    state.storageOverview = res.storage ?? null;
    if (state.view === 'audit') hooks.renderAuditView();
  } catch (err) {
    if (!options.quiet && state.authenticated) toast(err.message || '加载存储水位失败', 'danger');
  }
}

export async function loadBackups(options = {}) {
  try {
    const res = await api('/api/v1/system/backups');
    if (!state.authenticated) return;
    state.backupsOverview = res ?? null;
    if (state.view === 'audit') hooks.renderAuditView();
  } catch (err) {
    if (!options.quiet && state.authenticated) toast(err.message || '加载快照备份失败', 'danger');
  }
}

export async function loadSandboxStatus(options = {}) {
  try {
    const qs = options.refresh ? '?refresh=1' : '';
    const res = await api(`/api/v1/system/sandbox${qs}`);
    if (!state.authenticated) return;
    state.sandboxStatus = res ?? null;
    if (state.view === 'audit') hooks.renderAuditView();
  } catch (err) {
    if (!options.quiet && state.authenticated) toast(err.message || '加载 T1 沙箱状态失败', 'danger');
  }
}

export async function loadAudit(options = {}) {
  try {
    const [auditRes, storageRes, backupRes, sandboxRes] = await Promise.all([
      api('/api/v1/audit?limit=100'),
      api('/api/v1/system/storage').catch(() => null),
      api('/api/v1/system/backups').catch(() => null),
      api('/api/v1/system/sandbox').catch(() => null),
    ]);
    if (!state.authenticated) return;
    state.auditEntries = auditRes.entries ?? [];
    if (storageRes?.storage) state.storageOverview = storageRes.storage;
    if (backupRes) state.backupsOverview = backupRes;
    if (sandboxRes) state.sandboxStatus = sandboxRes;
    if (state.view === 'audit') hooks.renderAuditView();
  } catch (err) {
    if (!options.quiet && state.authenticated) toast(err.message || '加载审计日志失败', 'danger');
  }
}

export async function loadSuiteDetail(suiteId, options = {}) {
  state.selectedSuiteId = suiteId;
  if (state.view === 'evals') hooks.renderEvalSuitesList();
  try {
    const detail = await api(`/api/v1/evals/suites/${encodeURIComponent(suiteId)}`);
    if (!state.authenticated) return;
    state.suiteDetail = detail;
    const validBatches = new Set(detail.batches.map((b) => b.id));
    if (!options.keepBatch || !state.selectedBatchId || !validBatches.has(state.selectedBatchId)) {
      state.selectedBatchId = detail.batches[0]?.id ?? null;
    }
    if (state.selectedBatchId) {
      await loadBatchReport(state.selectedBatchId, { quiet: options.quiet });
    } else {
      state.batchReport = null;
    }
    if (state.view === 'evals') hooks.renderEvalDetail();
  } catch (err) {
    if (!options.quiet) toast(err.message || '加载评估集失败', 'danger');
  }
}

export async function loadBatchReport(batchId, options = {}) {
  state.selectedBatchId = batchId;
  try {
    const report = await api(`/api/v1/evals/batches/${encodeURIComponent(batchId)}`);
    if (!state.authenticated) return;
    state.batchReport = report;
    if (state.view === 'evals') hooks.renderEvalDetail();
  } catch (err) {
    if (!options.quiet) toast(err.message || '加载评估批次报告失败', 'danger');
  }
}

export async function loadPolicies(options = {}) {
  try {
    const qs = state.projectFilter ? `?project=${encodeURIComponent(state.projectFilter)}` : '';
    const res = await api(`/api/v1/policies${qs}`);
    if (!state.authenticated) return;
    state.policyRules = res.rules ?? [];
    state.policySummary = res.summary ?? null;
    if (state.view === 'policies') {
      if (!state.selectedPolicyId && state.policyRules.length > 0) {
        await loadPolicyDetail(state.policyRules[0].id, { quiet: true });
      } else {
        hooks.renderPoliciesView();
      }
    }
  } catch (err) {
    if (!options.quiet && state.authenticated) toast(err.message || '加载制度规则失败', 'danger');
  }
}

export async function loadPolicyDetail(ruleId, options = {}) {
  state.selectedPolicyId = ruleId;
  try {
    const detail = await api(`/api/v1/policies/${encodeURIComponent(ruleId)}`);
    if (!state.authenticated) return;
    state.policyDetail = detail;
    if (state.view === 'policies') hooks.renderPoliciesView();
  } catch (err) {
    if (!options.quiet && state.authenticated) toast(err.message || '加载规则详情失败', 'danger');
  }
}

export async function loadGoalDetail(goalId, options = {}) {
  state.selectedGoalId = goalId;
  if (state.view === 'goals') hooks.renderGoalsList();
  try {
    const detail = await api(`/api/v1/goals/${encodeURIComponent(goalId)}`);
    if (!state.authenticated) return;
    state.goalDetail = detail;
    if (state.view === 'goals') hooks.renderGoalDetail();
  } catch (err) {
    if (!options.quiet) toast(err.message || '加载目标团队详情失败', 'danger');
  }
}

export async function runInitDomesticPresets() {
  try {
    const res = await api('/api/v1/harnesses/init-presets', {
      method: 'POST',
      body: { forceUpdate: false, runProbes: false },
    });
    const created = res.items.filter((i) => i.action === 'created').length;
    const existing = res.items.filter((i) => i.action === 'existing').length;
    toast(`国产预设已就绪（新增 ${created}，已存在 ${existing}）；请点击「在线实测探针」写入实测能力`, 'ok');
    await loadOverview({ quiet: true });
  } catch (err) {
    toast(err.message || '初始化国产预设失败', 'danger');
  }
}

export async function runLiveHarnessProbe(harnessId) {
  if (state.probingHarnessIds.has(harnessId)) return;
  state.probingHarnessIds.add(harnessId);
  if (state.view === 'harnesses') hooks.renderHarnessesView();
  try {
    const res = await api(`/api/v1/harnesses/${encodeURIComponent(harnessId)}/probe`, {
      method: 'POST',
      body: {},
    });
    if (res.ok && res.capabilities) {
      toast(
        `实测完成 ${harnessId}@${res.report.versionId} · fs_delegate=${res.report.fsDelegate ? 1 : 0} · bypass=${res.report.directDiskWriteBypass ? 1 : 0}`,
        'ok',
      );
    } else {
      toast(`探针失败（未写入能力行，维持 fail-closed）: ${res.report?.error ?? 'unknown error'}`, 'danger');
    }
    await loadOverview({ quiet: true });
  } catch (err) {
    toast(err.message || '在线探针执行失败', 'danger');
  } finally {
    state.probingHarnessIds.delete(harnessId);
    if (state.view === 'harnesses') hooks.renderHarnessesView();
  }
}
