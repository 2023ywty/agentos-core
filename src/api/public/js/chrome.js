// Shell chrome, navigation badges, header actions, and view routing.

import { VIEW_META } from './constants.js';
import { $, clear, closeMobileSidebar, el } from './dom.js';
import { state } from './state.js';
import {
  getFilteredAgents,
  getFilteredEvalSuites,
  getFilteredGoals,
  getFilteredTasks,
  getFilteredTodos,
  loadAudit,
  loadGoalDetail,
  loadPolicies,
  loadSuiteDetail,
  runInitDomesticPresets,
} from './store.js';
import { openAgentModal, renderAgentsView } from './views/agents.js';
import { renderAuditView } from './views/audit.js';
import { renderDecisionsView } from './views/decisions.js';
import { openNewEvalSuiteModal } from './views/evals-modals.js';
import { renderEvalsView } from './views/evals.js';
import { openNewGoalModal, renderGoalsView } from './views/goals.js';
import { openHarnessModal, renderHarnessesView } from './views/harnesses.js';
import { openDraftPolicyModal, renderPoliciesView } from './views/policies.js';
import { openNewProjectModal, renderProjectsView } from './views/projects.js';
import { openNewTaskModal } from './views/workbench-modals.js';
import { renderTaskDetail, renderTaskList } from './views/workbench.js';

export function renderChrome() {
  const ov = state.overview;
  if (!ov) return;

  $('env-badge').textContent = ov.info.env;
  $('slot-usage').textContent = `${ov.info.activeGlobalSlots} / ${ov.info.maxConcurrentRuns}`;
  $('event-cursor').textContent = `#${state.cursor}`;

  // Project filter dropdown
  const select = $('global-project-filter');
  const prev = state.projectFilter;
  clear(select);
  select.appendChild(el('option', { value: '', text: `全部项目 (${ov.projects.length})` }));
  for (const p of ov.projects) {
    select.appendChild(el('option', { value: p.id, text: `${p.name} (v${p.version})` }));
  }
  select.value = ov.projects.some((p) => p.id === prev) ? prev : '';
  state.projectFilter = select.value;

  // Nav counts
  $('nav-tasks-count').textContent = String(getFilteredTasks().length);
  const goalsBadge = $('nav-goals-count');
  if (goalsBadge) goalsBadge.textContent = String(getFilteredGoals().length);
  const pendingCount = getFilteredTodos().length;
  const decBadge = $('nav-decisions-count');
  decBadge.textContent = String(pendingCount);
  decBadge.classList.toggle('hidden', pendingCount === 0);
  $('nav-harnesses-count').textContent = String(ov.harnesses.length);
  $('nav-agents-count').textContent = String(getFilteredAgents().length);
  $('nav-projects-count').textContent = String(ov.projects.length);
  const evalSuites = getFilteredEvalSuites();
  const evalBadge = $('nav-evals-count');
  if (evalBadge) evalBadge.textContent = String(evalSuites.length);
  const polBadge = $('nav-policies-count');
  if (polBadge) {
    const polSum = ov.policies ?? state.policySummary;
    const attention = (polSum?.draftCount ?? 0) + (polSum?.staleCount ?? 0);
    const totalShown = attention > 0 ? attention : (polSum?.activeCount ?? 0);
    polBadge.textContent = String(totalShown);
    polBadge.classList.toggle('nav-count-alert', (polSum?.staleCount ?? 0) > 0);
  }

  renderHeaderActions();
}

export function renderHeaderActions() {
  const meta = VIEW_META[state.view];
  $('view-title').textContent = meta.title;
  $('view-subtitle').textContent = meta.subtitle;

  const box = $('view-actions');
  clear(box);
  if (state.view === 'workbench') {
    box.appendChild(el('button', {
      type: 'button',
      class: 'btn btn-primary',
      text: '+ 新建任务',
      onClick: () => openNewTaskModal(),
    }));
  } else if (state.view === 'goals') {
    box.appendChild(el('button', {
      type: 'button',
      class: 'btn btn-primary',
      dataset: { action: 'new-goal' },
      text: '+ 新建目标',
      onClick: () => openNewGoalModal(),
    }));
  } else if (state.view === 'harnesses') {
    box.appendChild(el('button', {
      type: 'button',
      class: 'btn btn-secondary',
      dataset: { action: 'init-presets' },
      text: '一键初始化国产预设',
      onClick: () => runInitDomesticPresets(),
    }));
    box.appendChild(el('button', {
      type: 'button',
      class: 'btn btn-primary',
      text: '+ 新建 Harness',
      onClick: () => openHarnessModal(null),
    }));
  } else if (state.view === 'agents') {
    box.appendChild(el('button', {
      type: 'button',
      class: 'btn btn-primary',
      text: '+ 新建 Agent',
      onClick: () => openAgentModal(null),
    }));
  } else if (state.view === 'projects') {
    box.appendChild(el('button', {
      type: 'button',
      class: 'btn btn-primary',
      text: '+ 注册项目',
      onClick: () => openNewProjectModal(),
    }));
  } else if (state.view === 'evals') {
    box.appendChild(el('button', {
      type: 'button',
      class: 'btn btn-primary',
      dataset: { action: 'new-eval-suite' },
      text: '+ 新建评估集',
      onClick: () => openNewEvalSuiteModal(),
    }));
  } else if (state.view === 'policies') {
    box.appendChild(el('button', {
      type: 'button',
      class: 'btn btn-primary',
      dataset: { action: 'new-policy-draft' },
      text: '+ 编译/起草规则',
      onClick: () => openDraftPolicyModal(),
    }));
  }
}

export function switchView(view) {
  state.view = view;
  for (const btn of document.querySelectorAll('.nav-item')) {
    btn.classList.toggle('active', btn.dataset.view === view);
  }
  for (const pane of document.querySelectorAll('.view-pane')) {
    pane.classList.toggle('hidden', pane.id !== `view-${view}`);
  }
  closeMobileSidebar();
  renderHeaderActions();
  if (view === 'audit') {
    loadAudit();
  } else if (view === 'goals') {
    const goals = getFilteredGoals();
    if (!state.selectedGoalId && goals.length > 0) {
      void loadGoalDetail(goals[0].id);
    } else if (state.selectedGoalId) {
      void loadGoalDetail(state.selectedGoalId, { quiet: true });
    }
  } else if (view === 'evals') {
    const suites = getFilteredEvalSuites();
    if (!state.selectedSuiteId && suites.length > 0) {
      void loadSuiteDetail(suites[0].id);
    }
  } else if (view === 'policies') {
    void loadPolicies();
  }
  renderActiveView();
}

export function renderActiveView() {
  if (!state.overview) return;
  if (state.view === 'workbench') {
    renderTaskList();
    renderTaskDetail();
  } else if (state.view === 'goals') {
    renderGoalsView();
  } else if (state.view === 'decisions') {
    renderDecisionsView();
  } else if (state.view === 'harnesses') {
    renderHarnessesView();
  } else if (state.view === 'agents') {
    renderAgentsView();
  } else if (state.view === 'projects') {
    renderProjectsView();
  } else if (state.view === 'evals') {
    renderEvalsView();
  } else if (state.view === 'policies') {
    renderPoliciesView();
  } else if (state.view === 'audit') {
    renderAuditView();
  }
}
