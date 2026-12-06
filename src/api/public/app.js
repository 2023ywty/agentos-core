// AgentOS Core — Zero-build Web Workbench Client Entrypoint
// Strict CSP compliant (no inline styles, no inline handlers, DOM built with textContent only).
// Uses native relative ES module imports so the exact same files run in browsers AND Node DOM tests.

import { api, extractHashToken, handleSignedOut, loginWithToken, showAppShell, showAuthScreen } from './js/api.js';
import { renderActiveView, renderChrome, switchView } from './js/chrome.js';
import {
  $,
  closeMobileSidebar,
  formatCountdown,
  formatRunTokens,
  inferAcceptance,
  requestCloseModal,
  toast,
} from './js/dom.js';
import { closeWebSocket, connectWebSocket } from './js/realtime.js';
import { hooks, resetState, state } from './js/state.js';
import { loadAudit, loadBatchReport, loadGoalDetail, loadOverview, loadPolicies, loadPolicyDetail, loadSuiteDetail, loadTaskDetail } from './js/store.js';
import { openAgentModal } from './js/views/agents.js';
import { renderAuditView } from './js/views/audit.js';
import { openNewEvalSuiteModal } from './js/views/evals-modals.js';
import { renderEvalDetail, renderEvalSuitesList } from './js/views/evals.js';
import { openNewGoalModal, renderGoalDetail, renderGoalsList } from './js/views/goals.js';
import { openHarnessModal, openRecordCapabilityModal, renderHarnessesView } from './js/views/harnesses.js';
import { openDraftPolicyModal, renderPoliciesView } from './js/views/policies.js';
import { openNewProjectModal, openNewScheduleModal } from './js/views/projects.js';
import { openNewTaskModal } from './js/views/workbench-modals.js';
import { renderTaskDetail, renderTaskList } from './js/views/workbench.js';

// Wire late-bound hooks once so lower layers stay strictly acyclic.
hooks.renderChrome = renderChrome;
hooks.renderActiveView = renderActiveView;
hooks.switchView = switchView;
hooks.renderTaskList = renderTaskList;
hooks.renderTaskDetail = renderTaskDetail;
hooks.renderGoalsList = renderGoalsList;
hooks.renderGoalDetail = renderGoalDetail;
hooks.renderHarnessesView = renderHarnessesView;
hooks.renderEvalSuitesList = renderEvalSuitesList;
hooks.renderEvalDetail = renderEvalDetail;
hooks.renderPoliciesView = renderPoliciesView;
hooks.openDraftPolicyModal = openDraftPolicyModal;
hooks.renderAuditView = renderAuditView;
hooks.connectWebSocket = connectWebSocket;
hooks.closeWebSocket = closeWebSocket;
hooks.loadOverview = loadOverview;
hooks.openNewTaskModal = openNewTaskModal;
hooks.openNewGoalModal = openNewGoalModal;
hooks.openHarnessModal = openHarnessModal;
hooks.openAgentModal = openAgentModal;
hooks.openNewProjectModal = openNewProjectModal;
hooks.openNewEvalSuiteModal = openNewEvalSuiteModal;

function wireEvents() {
  $('login-form').addEventListener('submit', async (evt) => {
    evt.preventDefault();
    const token = $('login-token').value.trim();
    if (!token) return;
    $('login-token').value = '';
    await loginWithToken(token);
  });

  $('btn-logout').addEventListener('click', async () => {
    await api('/api/v1/logout', { method: 'POST' }).catch(() => {});
    handleSignedOut();
    toast('已退出控制面');
  });

  $('btn-refresh').addEventListener('click', async () => {
    try {
      await loadOverview({ quiet: true });
      if (state.view === 'workbench' && state.selectedTaskId) {
        await loadTaskDetail(state.selectedTaskId, { keepRun: true, quiet: true });
      } else if (state.view === 'goals' && state.selectedGoalId) {
        await loadGoalDetail(state.selectedGoalId, { quiet: true });
      } else if (state.view === 'evals' && state.selectedSuiteId) {
        await loadSuiteDetail(state.selectedSuiteId, { keepBatch: true, quiet: true });
      } else if (state.view === 'policies') {
        await loadPolicies({ quiet: true });
        if (state.selectedPolicyId) await loadPolicyDetail(state.selectedPolicyId, { quiet: true });
      } else if (state.view === 'audit') {
        await loadAudit({ quiet: true });
      }
      toast('已刷新状态');
    } catch (err) {
      toast(err.message, 'danger');
    }
  });

  $('global-project-filter').addEventListener('change', (evt) => {
    state.projectFilter = evt.target.value;
    renderChrome();
    renderActiveView();
  });

  for (const btn of document.querySelectorAll('.nav-item')) {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  }

  for (const btn of document.querySelectorAll('#task-state-filters .chip-btn')) {
    btn.addEventListener('click', () => {
      state.taskFilter = btn.dataset.filter;
      for (const b of document.querySelectorAll('#task-state-filters .chip-btn')) {
        b.classList.toggle('active', b === btn);
      }
      renderTaskList();
    });
  }

  for (const btn of document.querySelectorAll('#policy-state-filters .chip-btn')) {
    btn.addEventListener('click', () => {
      state.policyFilter = btn.dataset.filter;
      for (const b of document.querySelectorAll('#policy-state-filters .chip-btn')) {
        b.classList.toggle('active', b === btn);
      }
      renderPoliciesView();
    });
  }

  $('btn-record-cap').addEventListener('click', () => openRecordCapabilityModal());
  $('btn-new-project').addEventListener('click', () => openNewProjectModal());
  $('btn-new-schedule').addEventListener('click', () => openNewScheduleModal());
  $('btn-refresh-audit').addEventListener('click', () => loadAudit());

  $('modal-close').addEventListener('click', () => requestCloseModal());
  // Decision #6: disable clicking modal backdrop to prevent accidental dismissal & lost form drafts.
  document.addEventListener('keydown', (evt) => {
    if (evt.key === 'Escape' && !$('modal-overlay').classList.contains('hidden')) {
      requestCloseModal();
    }
  });

  $('mobile-nav-toggle').addEventListener('click', () => {
    const open = $('sidebar').classList.toggle('open');
    $('sidebar-backdrop').classList.toggle('hidden', !open);
  });
  $('sidebar-backdrop').addEventListener('click', closeMobileSidebar);

  // Live approval expiry countdown ticker
  if (state.countdownTimer) clearInterval(state.countdownTimer);
  state.countdownTimer = setInterval(() => {
    if (state.view !== 'decisions') return;
    for (const node of document.querySelectorAll('[data-expires-at]')) {
      const ts = Number(node.dataset.expiresAt);
      node.textContent = `剩余 ${formatCountdown(ts)}`;
    }
  }, 1000);
  if (typeof state.countdownTimer === 'object' && typeof state.countdownTimer.unref === 'function') {
    state.countdownTimer.unref();
  }
}

let eventsWired = false;

function resetForTest() {
  closeWebSocket();
  if (state.refreshDebounceTimer) {
    clearTimeout(state.refreshDebounceTimer);
    state.refreshDebounceTimer = null;
  }
  if (state.countdownTimer) {
    clearInterval(state.countdownTimer);
    state.countdownTimer = null;
  }
  eventsWired = false;
  resetState();
}

async function boot() {
  if (!eventsWired) {
    wireEvents();
    eventsWired = true;
  }
  const fragmentToken = extractHashToken();
  if (fragmentToken) {
    await loginWithToken(fragmentToken);
    return;
  }

  // Try existing HttpOnly session cookie
  try {
    await loadOverview({ selectDefault: true });
    state.authenticated = true;
    showAppShell();
    connectWebSocket();
  } catch {
    showAuthScreen();
  }
}

export {
  state,
  boot,
  switchView,
  loadOverview,
  loadTaskDetail,
  loadGoalDetail,
  loadSuiteDetail,
  loadBatchReport,
  formatRunTokens,
  extractHashToken,
  inferAcceptance,
  closeWebSocket,
  resetForTest,
};

if (typeof window !== 'undefined' && typeof document !== 'undefined' && !globalThis.__AGENTOS_UI_MANUAL_BOOT__) {
  boot();
}
