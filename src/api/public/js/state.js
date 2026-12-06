// Shared mutable client state and late-bound hook registry (prevents ESM cycles).

export const state = {
  authenticated: false,
  view: 'workbench',
  projectFilter: '',
  taskFilter: 'all',
  overview: null,
  selectedTaskId: null,
  selectedRunId: null,
  taskDetail: null,
  runDiff: null,
  runEvents: [],
  auditEntries: [],
  storageOverview: null,
  sandboxStatus: null,
  backupsOverview: null,
  selectedSuiteId: null,
  suiteDetail: null,
  selectedBatchId: null,
  batchReport: null,
  policyFilter: 'all',
  policyRules: [],
  policySummary: null,
  selectedPolicyId: null,
  policyDetail: null,
  selectedGoalId: null,
  goalDetail: null,
  goalDraftGoalId: null,
  goalDraftVersion: null,
  goalDraftBudgetSlots: null,
  goalDraftWallMin: null,
  goalDraftMaxCostUsd: '',
  goalDraftNodes: null,
  goalDraftDirty: false,
  cursor: 0,
  ws: null,
  wsStatus: 'connecting',
  wsBackoffMs: 1000,
  wsReconnectTimer: null,
  refreshDebounceTimer: null,
  countdownTimer: null,
  probingHarnessIds: new Set(),
};

/**
 * Late-bound callbacks wired once in `app.js` so lower layers (`api`, `store`, `realtime`, views)
 * never need circular ES module imports back up into `chrome` or sibling views.
 */
export const hooks = {
  renderChrome: () => {},
  renderActiveView: () => {},
  switchView: (_view) => {},
  renderTaskList: () => {},
  renderTaskDetail: () => {},
  renderGoalsList: () => {},
  renderGoalDetail: () => {},
  renderHarnessesView: () => {},
  renderEvalSuitesList: () => {},
  renderEvalDetail: () => {},
  renderPoliciesView: () => {},
  openDraftPolicyModal: (_preset) => {},
  renderAuditView: () => {},
  connectWebSocket: () => {},
  closeWebSocket: () => {},
  loadOverview: async (_options) => {},
  openNewTaskModal: () => {},
  openNewGoalModal: () => {},
  openHarnessModal: (_existing) => {},
  openAgentModal: (_existing) => {},
  openNewProjectModal: () => {},
  openNewEvalSuiteModal: () => {},
};

export function resetState() {
  state.authenticated = false;
  state.view = 'workbench';
  state.projectFilter = '';
  state.taskFilter = 'all';
  state.overview = null;
  state.selectedTaskId = null;
  state.selectedRunId = null;
  state.taskDetail = null;
  state.runDiff = null;
  state.runEvents = [];
  state.auditEntries = [];
  state.storageOverview = null;
  state.sandboxStatus = null;
  state.selectedSuiteId = null;
  state.suiteDetail = null;
  state.selectedBatchId = null;
  state.batchReport = null;
  state.policyFilter = 'all';
  state.policyRules = [];
  state.policySummary = null;
  state.selectedPolicyId = null;
  state.policyDetail = null;
  state.selectedGoalId = null;
  state.goalDetail = null;
  state.goalDraftGoalId = null;
  state.goalDraftVersion = null;
  state.goalDraftBudgetSlots = null;
  state.goalDraftWallMin = null;
  state.goalDraftMaxCostUsd = '';
  state.goalDraftNodes = null;
  state.goalDraftDirty = false;
  state.cursor = 0;
  state.wsStatus = 'connecting';
  state.wsBackoffMs = 1000;
  state.probingHarnessIds.clear();
}
