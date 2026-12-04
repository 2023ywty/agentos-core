// AgentOS Core — Zero-build Web Workbench Client
// Strict CSP compliant (no inline styles, no inline handlers, DOM built with textContent only).

const DOC_EXTS = new Set(['.docx', '.doc', '.md', '.txt', '.tex', '.pdf', '.rtf', '.xlsx', '.pptx']);

const VIEW_META = {
  workbench: {
    title: '工作台',
    subtitle: '按任务审阅交付 Diff、宿主实证时间线、Checkpoint 分叉与多 Harness 对比实验',
  },
  decisions: {
    title: '决策中心',
    subtitle: '统一处理待审批写入提案与外部副作用工具调用，所有审批强制携带 acceptance_kind 与摘要校验',
  },
  harnesses: {
    title: 'Harness Studio',
    subtitle: '版本化管理本地与远程执行内核，并核验各平台实测能力矩阵（缺失即 fail-closed）',
  },
  agents: {
    title: 'Agent Studio',
    subtitle: '管理项目作用域内的版本化 Agent 角色、指令、默认 Harness 与 Git 仓库 Skills',
  },
  projects: {
    title: '项目与定时',
    subtitle: '管理授权 Git 工作区及 Cron / 周期 / 单次定时触发规则',
  },
  evals: {
    title: '评估基准（Eval Bench）',
    subtitle: '沉淀回归任务集，跨多 Harness / Agent 版本批量回放并以宿主实证检查统计通过率、耗时与同口径 Token 成本',
  },
  audit: {
    title: '审计与状态',
    subtitle: '查看控制面运行槽位、适配器注册表与安全拒绝审计日志',
  },
};

const FEEDBACK_TAGS = [
  { value: '', label: '无标签' },
  { value: 'missing-test', label: 'missing-test (缺少测试)' },
  { value: 'scope-drift', label: 'scope-drift (范围漂移)' },
  { value: 'style', label: 'style (风格问题)' },
  { value: 'unsafe-command', label: 'unsafe-command (危险操作)' },
];

const HARNESS_PRESETS = [
  {
    label: 'DeepSeek Harness (dsh acp)',
    id: 'dsh-v41-flash',
    adapterKind: 'acp',
    name: 'DeepSeek Harness (deepseek-flash)',
    binOrUrl: '.tools/node_modules/.bin/dsh.cmd',
    args: ['acp'],
    envRefs: ['DEEPSEEK_API_KEY'],
    policy: {
      model: 'deepseek-flash',
      autoApproveInWorktree: true,
      allowDirectDiskWrite: true,
      externalEffectDefault: 'ask',
      checkpointEveryToolCalls: 3,
    },
  },
  {
    label: 'Tencent CodeBuddy (hy4flash-free)',
    id: 'codebuddy-hy4-flash',
    adapterKind: 'acp',
    name: 'Tencent CodeBuddy (hy4flash-free)',
    binOrUrl: '.tools/node_modules/.bin/codebuddy.cmd',
    args: ['--acp'],
    envRefs: [],
    policy: { model: 'hy4flash-free', autoApproveInWorktree: true, externalEffectDefault: 'ask', checkpointEveryToolCalls: 3 },
  },
  {
    label: 'DeepSeek Proposal (只读字节提案)',
    id: 'deepseek-proposal-flash',
    adapterKind: 'proposal',
    name: 'DeepSeek Proposal API (deepseek-flash)',
    binOrUrl: 'https://api.deepseek.com/responses',
    args: [],
    envRefs: ['DEEPSEEK_API_KEY'],
    policy: { model: 'deepseek-flash', sandboxMode: 'readonly' },
  },
];

const state = {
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
  selectedSuiteId: null,
  suiteDetail: null,
  selectedBatchId: null,
  batchReport: null,
  cursor: 0,
  ws: null,
  wsStatus: 'connecting',
  wsBackoffMs: 1000,
  wsReconnectTimer: null,
  refreshDebounceTimer: null,
  countdownTimer: null,
  probingHarnessIds: new Set(),
};

// ---------------- Safe DOM Helpers ----------------

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') {
      node.className = v;
    } else if (k === 'text') {
      node.textContent = String(v);
    } else if (k === 'dataset') {
      for (const [dk, dv] of Object.entries(v)) {
        if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
      }
    } else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (typeof v === 'boolean') {
      if (v) node.setAttribute(k, '');
    } else {
      node.setAttribute(k, String(v));
    }
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function $(id) {
  return typeof document !== 'undefined' ? document.getElementById(id) : null;
}

function makeIdempotencyKey(prefix = 'ui') {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return `${prefix}:${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}:${Date.now()}-${Math.random().toString(16).slice(2, 12)}`;
}

// ---------------- Formatting Helpers ----------------

function shortSha(sha) {
  return sha ? String(sha).slice(0, 10) : '—';
}

function formatTime(ms) {
  if (!ms) return '—';
  try {
    return new Date(ms).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return String(ms);
  }
}

function formatDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatRunTokens(run) {
  if (run.token_in === null && run.token_out === null) return '—';
  if (run.token_source === 'context-delta') {
    return `${run.token_in ?? 0} ctx-Δ`;
  }
  return `${run.token_in ?? 0} in / ${run.token_out ?? 0} out`;
}

function tokenSourceBadge(source) {
  if (!source) return null;
  if (source === 'provider-usage') {
    return el('span', { class: 'badge badge-ok mono', text: 'provider-usage' });
  }
  if (source === 'context-delta') {
    return el('span', { class: 'badge badge-warn mono', text: 'context-delta (窗口增量)' });
  }
  return el('span', { class: 'badge badge-danger mono', text: 'mixed (混合口径)' });
}

function writeEnforcementBadge(mode) {
  if (!mode) return null;
  if (mode === 'client-fenced') {
    return el('span', { class: 'badge badge-ok', text: 'client-fenced · 宿主写围栏' });
  }
  if (mode === 'readonly-proposal') {
    return el('span', { class: 'badge badge-info', text: 'readonly-proposal · 审批前零写盘' });
  }
  return el('span', { class: 'badge badge-danger', text: 'worktree-only-unverified · 绕过写围栏' });
}

function formatCountdown(expiresAt) {
  const diff = Math.floor((expiresAt - Date.now()) / 1000);
  if (diff <= 0) return '已过期';
  const m = Math.floor(diff / 60);
  const s = diff % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

function stateBadge(value) {
  const map = {
    succeeded: ['已完成', 'badge-ok'],
    completed: ['已验收', 'badge-ok'],
    active: ['运行中', 'badge-ok'],
    running: ['执行中', 'badge-info'],
    starting: ['启动中', 'badge-info'],
    queued: ['排队中', 'badge-neutral'],
    paused: ['已暂停', 'badge-neutral'],
    draft: ['草稿', 'badge-neutral'],
    waiting_approval: ['待审批', 'badge-warn'],
    review_required: ['待验收', 'badge-warn'],
    blocked: ['已阻塞', 'badge-warn'],
    interrupted: ['已中断', 'badge-warn'],
    failed: ['失败', 'badge-danger'],
    cancelled: ['已取消', 'badge-neutral'],
    pending: ['待处理', 'badge-warn'],
    consumed: ['已消费', 'badge-ok'],
    rejected: ['已拒绝', 'badge-danger'],
    expired: ['已过期', 'badge-neutral'],
  };
  const [label, cls] = map[value] ?? [String(value || '—'), 'badge-neutral'];
  return el('span', { class: `badge ${cls}`, text: label });
}

function acceptanceBadge(kind) {
  if (kind === 'byte-review') {
    return el('span', { class: 'badge badge-info', text: 'byte-review · 字节提案' });
  }
  return el('span', { class: 'badge badge-neutral', text: 'evidence-review · 证据验收' });
}

function evidenceBadge(source) {
  if (source === 'client-executed') {
    return el('span', { class: 'badge badge-ok', text: 'client-executed · 宿主实证' });
  }
  return el('span', { class: 'badge badge-warn', text: 'agent-claimed · Agent 自述' });
}

function inferAcceptance(paths) {
  if (paths.length > 0 && paths.every((p) => {
    const dot = p.lastIndexOf('.');
    return dot !== -1 && DOC_EXTS.has(p.slice(dot).toLowerCase());
  })) {
    return 'byte-review';
  }
  return 'evidence-review';
}

function parseLinesOrComma(text) {
  return text
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---------------- Toast & Modal ----------------

function toast(message, tone = 'default') {
  if (typeof document === 'undefined') return;
  const stack = $('toast-stack');
  if (!stack) return;
  const cls = tone === 'ok' ? 'toast toast-ok' : tone === 'danger' ? 'toast toast-danger' : 'toast';
  const item = el('div', { class: cls, text: message });
  stack.appendChild(item);
  const timer = setTimeout(() => {
    item.remove();
  }, 4200);
  if (typeof timer === 'object' && typeof timer.unref === 'function') timer.unref();
}

function openModal(title, contentNode) {
  $('modal-title').textContent = title;
  const body = $('modal-body');
  clear(body);
  body.appendChild(contentNode);
  $('modal-overlay').classList.remove('hidden');
}

function closeModal() {
  $('modal-overlay').classList.add('hidden');
  clear($('modal-body'));
}

// ---------------- HTTP API Client ----------------

async function api(path, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  let body = options.body;
  if (body !== undefined && typeof body !== 'string') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  if (options.idempotent) {
    headers['Idempotency-Key'] = makeIdempotencyKey(options.idempotentPrefix ?? 'ui');
  }

  const res = await fetch(path, {
    method: options.method ?? 'GET',
    credentials: 'same-origin',
    headers,
    body,
  });

  if (res.status === 401 && path !== '/api/v1/login') {
    handleSignedOut();
    throw new Error('会话已失效，请重新登录');
  }

  const ct = res.headers.get('content-type') ?? '';
  const data = ct.includes('application/json') ? await res.json() : await res.text();
  if (!res.ok) {
    const msg = typeof data === 'object' && data && data.error ? data.error : `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return data;
}

// ---------------- Auth & Boot ----------------

function extractHashToken() {
  const hash = window.location.hash || '';
  if (!hash.startsWith('#')) return null;
  const params = new URLSearchParams(hash.slice(1));
  const token = params.get('access');
  if (token) {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }
  return token;
}

function showAuthScreen(errorMsg = '') {
  $('app-shell').classList.add('hidden');
  $('auth-screen').classList.remove('hidden');
  const errNode = $('login-error');
  if (errorMsg) {
    errNode.textContent = errorMsg;
    errNode.classList.remove('hidden');
  } else {
    errNode.classList.add('hidden');
  }
}

function showAppShell() {
  $('auth-screen').classList.add('hidden');
  $('app-shell').classList.remove('hidden');
}

function handleSignedOut() {
  state.authenticated = false;
  closeWebSocket();
  showAuthScreen();
}

async function loginWithToken(token) {
  const errNode = $('login-error');
  errNode.classList.add('hidden');
  try {
    await api('/api/v1/login', { method: 'POST', body: { token } });
    state.authenticated = true;
    showAppShell();
    await loadOverview({ selectDefault: true });
    connectWebSocket();
    toast('已登录 AgentOS Core 控制面', 'ok');
  } catch (err) {
    showAuthScreen(err.message || '登录失败');
  }
}

// ---------------- WebSocket Realtime ----------------

function setWsStatus(status) {
  state.wsStatus = status;
  const map = {
    connected: ['实时连接', 'status-ok'],
    connecting: ['连接中', 'status-warn'],
    offline: ['已断开', 'status-danger'],
  };
  const [label, cls] = map[status] ?? ['未知', 'status-neutral'];
  for (const id of ['ws-status-pill', 'mobile-ws-pill']) {
    const node = $(id);
    if (!node) continue;
    node.textContent = label;
    node.className = `status-pill ${cls}`;
  }
}

function closeWebSocket() {
  if (state.wsReconnectTimer) {
    clearTimeout(state.wsReconnectTimer);
    state.wsReconnectTimer = null;
  }
  if (state.ws) {
    try {
      state.ws.onclose = null;
      state.ws.close();
    } catch {
      // ignore
    }
    state.ws = null;
  }
  setWsStatus('offline');
}

function scheduleRefreshFromEvents() {
  if (state.refreshDebounceTimer) clearTimeout(state.refreshDebounceTimer);
  state.refreshDebounceTimer = setTimeout(async () => {
    state.refreshDebounceTimer = null;
    if (!state.authenticated) return;
    try {
      await loadOverview({ quiet: true });
      if (state.view === 'workbench' && state.selectedTaskId) {
        await loadTaskDetail(state.selectedTaskId, { keepRun: true, quiet: true });
      } else if (state.view === 'evals' && state.selectedSuiteId) {
        await loadSuiteDetail(state.selectedSuiteId, { keepBatch: true, quiet: true });
      } else if (state.view === 'audit') {
        await loadAudit({ quiet: true });
      }
    } catch {
      // ignore transient error
    }
  }, 260);
}

function connectWebSocket() {
  if (!state.authenticated) return;
  closeWebSocket();
  setWsStatus('connecting');
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${window.location.host}/api/v1/ws`);
  state.ws = ws;

  ws.addEventListener('open', () => {
    state.wsBackoffMs = 1000;
    setWsStatus('connected');
    ws.send(JSON.stringify({ op: 'subscribe', after: state.cursor, projects: [] }));
  });

  ws.addEventListener('message', (evt) => {
    try {
      const msg = JSON.parse(evt.data);
      if (typeof msg.cursor === 'number') {
        state.cursor = msg.cursor;
        $('event-cursor').textContent = `#${state.cursor}`;
      }
      if (msg.type === 'resync_required') {
        loadOverview({ quiet: true }).then(() => {
          if (state.authenticated) connectWebSocket();
        }).catch(() => {});
        return;
      }
      if (msg.type === 'events' && Array.isArray(msg.events) && msg.events.length > 0) {
        scheduleRefreshFromEvents();
      }
    } catch {
      // ignore malformed frame
    }
  });

  ws.addEventListener('error', () => {
    if (state.ws !== ws) return;
    setWsStatus('offline');
  });

  ws.addEventListener('close', () => {
    if (state.ws !== ws || !state.authenticated) return;
    setWsStatus('offline');
    const delay = state.wsBackoffMs;
    state.wsBackoffMs = Math.min(state.wsBackoffMs * 2, 10_000);
    state.wsReconnectTimer = setTimeout(() => {
      if (state.authenticated) connectWebSocket();
    }, delay);
  });
}

// ---------------- Data Loading ----------------

async function loadOverview(options = {}) {
  const data = await api('/api/v1/overview');
  state.overview = data;
  if (typeof data.cursor === 'number') {
    state.cursor = data.cursor;
  }
  renderChrome();
  renderActiveView();

  if (options.selectDefault && !state.selectedTaskId && data.tasks.length > 0) {
    const filtered = getFilteredTasks();
    if (filtered.length > 0) {
      await loadTaskDetail(filtered[0].id);
    }
  }
}

async function loadTaskDetail(taskId, options = {}) {
  state.selectedTaskId = taskId;
  renderTaskList();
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
    renderTaskDetail();
  } catch (err) {
    if (!options.quiet) toast(err.message || '加载任务详情失败', 'danger');
  }
}

async function loadRunArtifacts(runId) {
  const [diff, evs] = await Promise.all([
    api(`/api/v1/runs/${encodeURIComponent(runId)}/diff`).catch(() => null),
    api(`/api/v1/runs/${encodeURIComponent(runId)}/events`).catch(() => ({ events: [] })),
  ]);
  state.runDiff = diff;
  state.runEvents = evs.events ?? [];
}

async function loadAudit(options = {}) {
  try {
    const res = await api('/api/v1/audit?limit=100');
    if (!state.authenticated) return;
    state.auditEntries = res.entries ?? [];
    if (state.view === 'audit') renderAuditView();
  } catch (err) {
    if (!options.quiet && state.authenticated) toast(err.message || '加载审计日志失败', 'danger');
  }
}

// ---------------- Chrome & Navigation ----------------

function getFilteredTasks() {
  const tasks = state.overview?.tasks ?? [];
  return tasks.filter((t) => {
    if (state.projectFilter && t.project_id !== state.projectFilter) return false;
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

function getFilteredTodos() {
  const todos = state.overview?.pendingTodos ?? [];
  return state.projectFilter ? todos.filter((a) => a.project_id === state.projectFilter) : todos;
}

function getFilteredAgents() {
  const agents = state.overview?.agents ?? [];
  return state.projectFilter ? agents.filter((a) => a.projectId === state.projectFilter) : agents;
}

function renderChrome() {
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

  renderHeaderActions();
}

function renderHeaderActions() {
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
  }
}

function switchView(view) {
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
  } else if (view === 'evals') {
    const suites = getFilteredEvalSuites();
    if (!state.selectedSuiteId && suites.length > 0) {
      void loadSuiteDetail(suites[0].id);
    }
  }
  renderActiveView();
}

function renderActiveView() {
  if (!state.overview) return;
  if (state.view === 'workbench') {
    renderTaskList();
    renderTaskDetail();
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
  } else if (state.view === 'audit') {
    renderAuditView();
  }
}

// ---------------- View 1: Workbench ----------------

function renderTaskList() {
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
        el('span', { class: 'mono', text: `${t.run_count} 次运行` }),
        t.duration_ms !== null ? el('span', { class: 'mono', text: formatDuration(t.duration_ms) }) : null,
      ]),
    ]);
    container.appendChild(card);
  }
}

function renderTaskDetail() {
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
          onClick: () => switchView('decisions'),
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
                      onClick: () => openAcceptModal(task, r),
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
      activeRun ? renderRunActions(task, activeRun) : null,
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
    runSec.appendChild(el('div', { class: 'row text-sm muted' }, [
      el('span', { class: 'mono', text: `Run: ${activeRun.id.slice(0, 8)}` }),
      el('span', { class: 'mono', text: `Harness: ${activeRun.harness_id}@v${activeRun.harness_version} (${activeRun.harness_bin_version})` }),
      el('span', { class: 'mono', text: `耗时: ${formatDuration(activeRun.duration_ms)}` }),
      el('span', { class: 'mono', text: `Tokens: ${formatRunTokens(activeRun)}` }),
      tokenSourceBadge(activeRun.token_source),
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

  // 4. Diff & Evidence Summary
  if (activeRun) {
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

function renderRunActions(task, run) {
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
  if (run.state === 'succeeded') {
    if (task.state === 'review_required') {
      buttons.push(el('button', {
        type: 'button',
        class: 'btn btn-ok btn-sm',
        text: '验收交付',
        onClick: () => openAcceptModal(task, run),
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
  return el('div', { class: 'row' }, buttons);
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
    let payloadPretty = '';
    if (ev.payload_json) {
      try {
        payloadPretty = JSON.stringify(JSON.parse(ev.payload_json), null, 2);
      } catch {
        payloadPretty = ev.payload_json;
      }
    }

    const item = el('div', { class: `timeline-item${isCkpt ? ' timeline-item-checkpoint' : ''}` }, [
      el('div', { class: 'row-between' }, [
        el('div', { class: 'row' }, [
          el('span', { class: 'mono badge badge-neutral', text: `#${ev.seq}` }),
          el('strong', { class: 'mono', text: ev.kind }),
          evidenceBadge(ev.evidence_source),
          ev.tree_sha ? el('span', { class: 'badge badge-info mono', text: `tree:${shortSha(ev.tree_sha)}` }) : null,
          ignored.length > 0 ? el('span', { class: 'badge badge-danger', text: `ignored:${ignored.length}` }) : null,
        ]),
        el('div', { class: 'row' }, [
          el('span', { class: 'text-sm muted', text: formatTime(ev.created_at) }),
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
    ]);
    list.appendChild(item);
  }
  sec.appendChild(list);
  return sec;
}

async function selectRun(runId) {
  state.selectedRunId = runId;
  await loadRunArtifacts(runId);
  renderTaskDetail();
}

async function downloadRunPatch(runId) {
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

// ---------------- View 2: Decision Center ----------------

function renderDecisionsView() {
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
              switchView('workbench');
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

// ---------------- View 3: Harness Studio ----------------

function renderHarnessesView() {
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

async function runInitDomesticPresets() {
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

async function runLiveHarnessProbe(harnessId) {
  if (state.probingHarnessIds.has(harnessId)) return;
  state.probingHarnessIds.add(harnessId);
  if (state.view === 'harnesses') renderHarnessesView();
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
    if (state.view === 'harnesses') renderHarnessesView();
  }
}

// ---------------- View 4: Agent Studio ----------------

function renderAgentsView() {
  const ov = state.overview;
  const listEl = $('agents-list');
  clear(listEl);
  const agents = getFilteredAgents();
  const projectMap = new Map(ov.projects.map((p) => [p.id, p.name]));

  if (agents.length === 0) {
    listEl.appendChild(el('div', { class: 'empty-state' }, [
      el('p', { class: 'muted', text: '当前范围内暂无 Agent，点击右上角「新建 Agent」创建。' }),
    ]));
    return;
  }

  const grid = el('div', { class: 'card-grid' });
  for (const a of agents) {
    grid.appendChild(el('div', { class: 'entity-card' }, [
      el('div', { class: 'row-between' }, [
        el('div', { class: 'row' }, [
          el('strong', { text: a.name }),
          el('span', { class: 'badge badge-neutral mono', text: `v${a.version}` }),
        ]),
        el('div', { class: 'row' }, [
          el('span', { class: 'badge badge-info', text: a.role }),
          a.enabled
            ? el('span', { class: 'badge badge-ok', text: '启用' })
            : el('span', { class: 'badge badge-neutral', text: '停用' }),
        ]),
      ]),
      el('div', { class: 'row text-sm muted' }, [
        el('span', { text: `项目: ${projectMap.get(a.projectId) ?? a.projectId.slice(0, 8)}` }),
        el('span', { text: '·' }),
        el('span', { class: 'mono', text: `默认 Harness: ${a.defaultHarnessId}` }),
      ]),
      a.requireApproval
        ? el('span', { class: 'badge badge-warn', text: '要求人工审批' })
        : null,
      a.instructions
        ? el('p', { class: 'text-sm muted', text: a.instructions.slice(0, 180) + (a.instructions.length > 180 ? '…' : '') })
        : el('p', { class: 'text-sm muted', text: '（无附加系统指令）' }),
      el('div', { class: 'row' }, [
        el('span', { class: 'text-sm muted', text: '绑定 Skills:' }),
        ...(a.skills.length
          ? a.skills.map((s) => el('span', { class: 'badge badge-neutral mono', text: `${s.name}@${shortSha(s.blobSha)}` }))
          : [el('span', { class: 'text-sm muted', text: '无' })]),
      ]),
      el('div', { class: 'row-between' }, [
        el('span', { class: 'text-sm muted', text: formatTime(a.createdAt) }),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          text: '编辑 / 升版本',
          onClick: () => openAgentModal(a),
        }),
      ]),
    ]));
  }
  listEl.appendChild(grid);
}

// ---------------- View 5: Projects & Schedules ----------------

function renderProjectsView() {
  const ov = state.overview;
  const projEl = $('projects-list');
  clear(projEl);

  if (ov.projects.length === 0) {
    projEl.appendChild(el('div', { class: 'empty-state' }, [
      el('p', { class: 'muted', text: '暂无已授权 Git 项目，请点击「注册项目」。' }),
    ]));
  } else {
    const grid = el('div', { class: 'card-grid' });
    for (const p of ov.projects) {
      grid.appendChild(el('div', { class: 'entity-card' }, [
        el('div', { class: 'row-between' }, [
          el('div', { class: 'row' }, [
            el('strong', { text: p.name }),
            el('span', { class: 'badge badge-neutral mono', text: `v${p.version}` }),
          ]),
          stateBadge(p.status),
        ]),
        el('div', { class: 'text-sm mono muted', text: p.workspace_root }),
        el('div', { class: 'row-between' }, [
          el('span', { class: 'text-sm muted mono', text: p.slug }),
          el('button', {
            type: 'button',
            class: 'btn btn-secondary btn-sm',
            text: '重命名',
            onClick: () => openRenameProjectModal(p),
          }),
        ]),
      ]));
    }
    projEl.appendChild(grid);
  }

  // Schedules
  const schedEl = $('schedules-list');
  clear(schedEl);
  const projectMap = new Map(ov.projects.map((p) => [p.id, p.name]));
  const schedules = state.projectFilter
    ? ov.schedules.filter((s) => s.projectId === state.projectFilter)
    : ov.schedules;

  if (schedules.length === 0) {
    schedEl.appendChild(el('p', { class: 'muted text-sm', text: '暂无定时任务。' }));
    return;
  }

  const list = el('div', { class: 'stack-md' });
  for (const s of schedules) {
    const ruleText = s.rule.kind === 'cron'
      ? `cron: ${s.rule.expression} (${s.rule.timezone})`
      : s.rule.kind === 'interval'
        ? `interval: 每 ${Math.round(s.rule.everyMs / 1000)}s`
        : `once: ${s.rule.runAt}`;

    const runAction = async (action) => {
      try {
        const res = await api(`/api/v1/schedules/${encodeURIComponent(s.id)}/action`, {
          method: 'POST',
          body: { action },
          idempotent: true,
          idempotentPrefix: `sched-${action}`,
        });
        toast(res.reason ? `触发结果: ${res.reason}` : `定时任务已执行 ${action}`, 'ok');
        await loadOverview({ quiet: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    };

    list.appendChild(el('div', { class: 'entity-card' }, [
      el('div', { class: 'row-between' }, [
        el('div', { class: 'row' }, [
          el('strong', { text: s.title }),
          stateBadge(s.state),
          el('span', { class: 'badge badge-neutral', text: projectMap.get(s.projectId) ?? s.projectId.slice(0, 8) }),
        ]),
        el('div', { class: 'row' }, [
          s.state === 'active'
            ? el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: '暂停', onClick: () => runAction('pause') })
            : s.state === 'paused'
              ? el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: '恢复', onClick: () => runAction('resume') })
              : null,
          el('button', { type: 'button', class: 'btn btn-primary btn-sm', text: '立即触发', onClick: () => runAction('run') }),
        ]),
      ]),
      el('div', { class: 'row text-sm muted mono' }, [
        el('span', { text: ruleText }),
        el('span', { text: '·' }),
        el('span', { text: `下次触发: ${formatTime(s.nextAt)}` }),
      ]),
      s.firings && s.firings.length > 0
        ? el('div', { class: 'text-sm muted mono', text: `最近触发: ${s.firings.slice(0, 3).map((f) => `${formatTime(f.recorded_at)} (${f.task_id ? 'task:' + f.task_id.slice(0, 8) : f.reason})`).join(' | ')}` })
        : null,
    ]));
  }
  schedEl.appendChild(list);
}

// ---------------- View 6: Eval Bench ----------------

function getFilteredEvalSuites() {
  const suites = state.overview?.evalSuites ?? [];
  return state.projectFilter ? suites.filter((s) => s.project_id === state.projectFilter) : suites;
}

async function loadSuiteDetail(suiteId, options = {}) {
  state.selectedSuiteId = suiteId;
  if (state.view === 'evals') renderEvalSuitesList();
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
    if (state.view === 'evals') renderEvalDetail();
  } catch (err) {
    if (!options.quiet) toast(err.message || '加载评估集失败', 'danger');
  }
}

async function loadBatchReport(batchId, options = {}) {
  state.selectedBatchId = batchId;
  try {
    const report = await api(`/api/v1/evals/batches/${encodeURIComponent(batchId)}`);
    if (!state.authenticated) return;
    state.batchReport = report;
    if (state.view === 'evals') renderEvalDetail();
  } catch (err) {
    if (!options.quiet) toast(err.message || '加载评估批次报告失败', 'danger');
  }
}

function gradeBadge(gradeState) {
  const map = {
    passed: ['PASS', 'badge-ok'],
    failed: ['FAIL', 'badge-danger'],
    error: ['ERROR', 'badge-danger'],
    pending: ['PENDING', 'badge-warn'],
  };
  const [label, cls] = map[gradeState] ?? [String(gradeState || '—'), 'badge-neutral'];
  return el('span', { class: `badge ${cls} mono`, text: label });
}

function renderEvalsView() {
  renderEvalSuitesList();
  renderEvalDetail();
}

function renderEvalSuitesList() {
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

function renderEvalDetail() {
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
          acceptanceBadge(c.acceptance_kind),
        ]),
        el('span', { class: 'badge badge-ok mono', text: `${c.checks.length} 项宿主检查` }),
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
    stateBadge(b.state),
  ]))));

  const report = state.batchReport;
  if (report && report.batch.id === state.selectedBatchId) {
    const cmp = report.tokenComparison;
    batchSec.appendChild(el('div', { class: 'row text-sm muted' }, [
      el('span', { class: 'mono', text: `冻结基线 base_sha: ${shortSha(report.batch.base_sha)}` }),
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
          el('th', { text: '通过率（宿主实证）' }),
          el('th', { text: '平均 / P50 耗时' }),
          el('th', { text: cmp.comparable ? `总 Tokens (${cmp.source})` : '总 Tokens (跨口径不可比)' }),
          el('th', { text: '风险计数' }),
          el('th', { text: '反馈标签' }),
        ]),
      ]),
      el('tbody', {}, report.scoreboard.map((row) => {
        const rateText = row.passRate === null
          ? '待评分'
          : `${row.passedCases}/${row.totalCases - row.pendingCases} (${Math.round(row.passRate * 100)}%)`;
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
              class: `badge ${row.passRate === 1 ? 'badge-ok' : row.passRate === null ? 'badge-neutral' : 'badge-warn'} mono`,
              text: rateText,
            }),
            row.errorCases > 0 ? el('div', { class: 'text-sm muted', text: `错误/拦截: ${row.errorCases}` }) : null,
          ]),
          el('td', { class: 'mono', text: `${formatDuration(row.avgDurationMs)} / ${formatDuration(row.p50DurationMs)}` }),
          el('td', { class: 'mono', dataset: { col: 'eval-tokens' } }, [
            el('div', { text: tokText }),
            !cmp.comparable && row.tokenSource
              ? el('div', { class: 'text-sm muted', text: `口径: ${row.tokenSource}` })
              : null,
          ]),
          el('td', {}, [
            row.bypassCount > 0
              ? el('span', { class: 'badge badge-danger', text: `绕过围栏 ×${row.bypassCount}` })
              : null,
            row.ignoredTouchedCount > 0
              ? el('span', { class: 'badge badge-warn', text: `忽略污染 ×${row.ignoredTouchedCount}` })
              : null,
            row.bypassCount === 0 && row.ignoredTouchedCount === 0
              ? el('span', { class: 'badge badge-ok', text: '零风险' })
              : null,
          ]),
          el('td', {}, tags.length > 0
            ? tags.map(([k, v]) => el('span', { class: 'badge badge-neutral mono', text: `${k}×${v}` }))
            : [el('span', { class: 'muted text-sm', text: '—' })]),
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
          el('div', { text: `#${row.ordinal + 1} ${row.title}` }),
          el('div', { class: 'text-sm muted mono', text: `${row.acceptanceKind} · ${row.checksCount} checks` }),
        ]),
        ...row.cells.map((cell) => {
          if (!cell) return el('td', { text: '—' });
          return el('td', {}, [
            el('div', { class: 'stack-sm' }, [
              el('div', { class: 'row' }, [
                gradeBadge(cell.gradeState),
                el('span', { class: 'mono text-sm', text: `${cell.passedChecks}/${cell.totalChecks}` }),
              ]),
              el('div', { class: 'text-sm muted mono', text: formatDuration(cell.durationMs) }),
              el('button', {
                type: 'button',
                class: 'btn btn-ghost btn-sm',
                text: '查看 Diff',
                onClick: async () => {
                  switchView('workbench');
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

function openNewEvalSuiteModal() {
  const ov = state.overview;
  if (!ov || ov.projects.length === 0) {
    toast('请先在「项目与定时」中注册至少一个授权 Git 项目', 'danger');
    switchView('projects');
    return;
  }
  const projectSel = el('select', { required: true }, ov.projects.map((p) => el('option', { value: p.id, text: p.name })));
  if (state.projectFilter) projectSel.value = state.projectFilter;
  const nameInput = el('input', { type: 'text', required: true, placeholder: '例如：核心逻辑回归基准 v1' });
  const descInput = el('input', { type: 'text', placeholder: '评估目标说明（可选）' });
  const caseTitle = el('input', { type: 'text', required: true, placeholder: '首条用例标题，例如：修复加法函数' });
  const caseDesc = el('textarea', { required: true, placeholder: '首条用例执行指令...' });
  const checkPath = el('input', { type: 'text', placeholder: '可选 file_changed 检查路径，如 src/math.ts' });
  const checkPattern = el('input', { type: 'text', placeholder: '可选 diff_contains 期望片段，如 return a + b' });

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      const checks = [{ kind: 'no_ignored_touched' }];
      if (checkPath.value.trim()) checks.push({ kind: 'file_changed', path: checkPath.value.trim() });
      if (checkPattern.value.trim()) checks.push({ kind: 'diff_contains', pattern: checkPattern.value.trim() });
      try {
        const res = await api('/api/v1/evals/suites', {
          method: 'POST',
          body: {
            projectId: projectSel.value,
            name: nameInput.value.trim(),
            description: descInput.value.trim(),
            cases: [{
              title: caseTitle.value.trim(),
              description: caseDesc.value.trim(),
              acceptanceKind: 'evidence-review',
              checks,
            }],
          },
        });
        closeModal();
        toast('已创建回归评估集', 'ok');
        await loadOverview({ quiet: true });
        await loadSuiteDetail(res.suite.id);
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '所属项目' }), projectSel]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '评估集名称' }), nameInput]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '说明（可选）' }), descInput]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '首条基准用例标题' }), caseTitle]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '首条用例指令' }), caseDesc]),
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '宿主检查：变更文件（可选）' }), checkPath]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '宿主检查：Diff 包含片段（可选）' }), checkPattern]),
    ]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '创建评估集' }),
    ]),
  ]);
  openModal('新建回归评估集', form);
}

function openAddEvalCaseModal(suite) {
  const titleInput = el('input', { type: 'text', required: true, placeholder: '用例标题' });
  const descInput = el('textarea', { required: true, placeholder: '用例执行指令...' });
  const checksInput = el('textarea', {
    text: JSON.stringify([{ kind: 'no_ignored_touched' }], null, 2),
    placeholder: 'EvalCheckSpec[] JSON',
  });
  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      let checks = [];
      try {
        checks = checksInput.value.trim() ? JSON.parse(checksInput.value) : [];
      } catch {
        toast('Checks JSON 格式不合法', 'danger');
        return;
      }
      try {
        await api(`/api/v1/evals/suites/${encodeURIComponent(suite.id)}/cases`, {
          method: 'POST',
          body: {
            title: titleInput.value.trim(),
            description: descInput.value.trim(),
            acceptanceKind: 'evidence-review',
            checks,
          },
        });
        closeModal();
        toast('已添加评估用例', 'ok');
        await loadOverview({ quiet: true });
        await loadSuiteDetail(suite.id, { keepBatch: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '用例标题' }), titleInput]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '任务指令' }), descInput]),
    el('label', { class: 'field' }, [
      el('span', { class: 'field-label', text: '宿主检查列表 (JSON)' }),
      checksInput,
      el('span', {
        class: 'field-hint',
        text: '支持 paths_within_scope 越界检查与 detached git worktree command 评分（仅隔离工作目录，不隔离网络/宿主环境；linkDirs 与 prepare 互斥防止通过目录联接污染源仓；单步最长 10 分钟，仅适用于单人本机信任模型）。',
      }),
    ]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '添加用例' }),
    ]),
  ]);
  openModal(`向「${suite.name}」添加用例`, form);
}

function openImportTaskCaseModal(suite) {
  const tasks = (state.overview?.tasks ?? []).filter((t) => t.project_id === suite.project_id);
  if (tasks.length === 0) {
    toast('该项目下暂无可导入的历史任务', 'danger');
    return;
  }
  const taskSel = el('select', {}, tasks.map((t) => el('option', { value: t.id, text: `${t.title} (${t.state})` })));
  const checksInput = el('textarea', {
    placeholder: '可选：留空由后端根据 feedback_tag / 历史 Diff / 路径范围自动推断；若无法推断将返回 422 要求手动填写 EvalCheckSpec[] JSON',
  });
  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      let explicitChecks;
      if (checksInput.value.trim()) {
        try {
          explicitChecks = JSON.parse(checksInput.value);
          if (!Array.isArray(explicitChecks)) {
            toast('自定义检查必须是 EvalCheckSpec[] JSON 数组', 'danger');
            return;
          }
        } catch {
          toast('Checks JSON 格式不合法', 'danger');
          return;
        }
      }
      try {
        await api(`/api/v1/evals/suites/${encodeURIComponent(suite.id)}/cases`, {
          method: 'POST',
          body: explicitChecks
            ? { fromTaskId: taskSel.value, checks: explicitChecks }
            : { fromTaskId: taskSel.value },
        });
        closeModal();
        toast('已将历史任务沉淀为回归用例', 'ok');
        await loadOverview({ quiet: true });
        await loadSuiteDetail(suite.id, { keepBatch: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('p', { class: 'text-sm muted', text: '将真实历史任务（包括曾被拒绝或打标的任务）转化为永久回归基准用例。系统拒绝生成仅含 no_ignored_touched 的空判据。' }),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '选择历史任务' }), taskSel]),
    el('label', { class: 'field' }, [
      el('span', { class: 'field-label', text: '覆盖或补充宿主检查 JSON（可选）' }),
      checksInput,
      el('span', {
        class: 'field-hint',
        text: '留空将自动从该任务的 feedback_tag、历史 Diff 与路径范围推断实质判据（如 file_changed / diff_contains）；推断不出时返回 422。',
      }),
    ]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '导入用例' }),
    ]),
  ]);
  openModal('从历史任务导入回归用例', form);
}

function openRunEvalBatchModal(detail) {
  const harnesses = (state.overview?.harnesses ?? []).filter((h) => h.enabled);
  const agents = (state.overview?.agents ?? []).filter((a) => a.projectId === detail.suite.project_id && a.enabled);
  if (harnesses.length === 0) {
    toast('请先注册至少一个启用的 Harness', 'danger');
    return;
  }

  const maxSlotsSel = el('select', {}, [
    el('option', { value: '1', text: '1 槽位（不抢占日常任务）' }),
    el('option', { value: '2', text: '2 槽位（双路并行加速）' }),
  ]);
  const rowsWrap = el('div', { class: 'stack-sm' });
  const variantInputs = [];

  const addRow = (defaultHarness) => {
    const labelIn = el('input', { type: 'text', required: true, value: defaultHarness ?? harnesses[0].harnessId });
    const hSel = el('select', {}, harnesses.map((h) => el('option', { value: h.harnessId, text: `${h.name} (${h.harnessId})` })));
    if (defaultHarness) hSel.value = defaultHarness;
    hSel.addEventListener('change', () => {
      labelIn.value = hSel.value;
    });
    const aSel = el('select', {}, [
      el('option', { value: '', text: '不绑定 Agent' }),
      ...agents.map((a) => el('option', { value: a.id, text: `${a.name} (v${a.version})` })),
    ]);
    variantInputs.push({ labelIn, hSel, aSel });
    rowsWrap.appendChild(el('div', { class: 'entity-card' }, [
      el('div', { class: 'form-grid-2' }, [
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '变体标签' }), labelIn]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Harness' }), hSel]),
      ]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '绑定 Agent（可选）' }), aSel]),
    ]));
  };

  addRow(harnesses[0]?.harnessId);
  if (harnesses.length > 1) addRow(harnesses[1]?.harnessId);

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        const variants = variantInputs.map((v) => ({
          label: v.labelIn.value.trim(),
          harnessId: v.hSel.value,
          agentId: v.aSel.value || undefined,
        }));
        const res = await api(`/api/v1/evals/suites/${encodeURIComponent(detail.suite.id)}/run`, {
          method: 'POST',
          body: { variants, maxSlots: Number(maxSlotsSel.value), createdBy: 'owner' },
        });
        closeModal();
        toast(`已启动评估回放批次 (${res.itemCount} 个运行任务)`, 'ok');
        await loadOverview({ quiet: true });
        state.selectedBatchId = res.batch.id;
        await loadSuiteDetail(detail.suite.id, { keepBatch: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('p', { class: 'text-sm muted', text: `将在当前仓库 HEAD 上冻结统一 base_sha，回放全部 ${detail.cases.length} 条用例并通过能力闸门与宿主检查自动评分。` }),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '并发槽位上限 (maxSlots)' }), maxSlotsSel]),
    rowsWrap,
    el('div', { class: 'row-between' }, [
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        text: '+ 添加对比变体',
        onClick: () => {
          if (variantInputs.length < 8) addRow(harnesses[0]?.harnessId);
        },
      }),
      el('div', { class: 'row' }, [
        el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
        el('button', { type: 'submit', class: 'btn btn-primary', text: '开始批量回放' }),
      ]),
    ]),
  ]);
  openModal(`批量回放：${detail.suite.name}`, form);
}

// ---------------- View 7: Audit & Status ----------------

function renderAuditView() {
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

// ---------------- Modals ----------------

function openNewTaskModal() {
  const ov = state.overview;
  if (!ov || ov.projects.length === 0) {
    toast('请先在「项目与定时」中注册至少一个授权 Git 项目', 'danger');
    switchView('projects');
    return;
  }
  const enabledHarnesses = ov.harnesses.filter((h) => h.enabled);

  const projectSel = el('select', { required: true }, ov.projects.map((p) => el('option', { value: p.id, text: p.name })));
  if (state.projectFilter) projectSel.value = state.projectFilter;

  const agentSel = el('select');
  const harnessSel = el('select', {}, [
    el('option', { value: '', text: '使用所选 Agent 默认 Harness' }),
    ...enabledHarnesses.map((h) => el('option', { value: h.harnessId, text: `${h.name} (${h.harnessId}@v${h.version})` })),
  ]);

  const syncAgents = () => {
    clear(agentSel);
    agentSel.appendChild(el('option', { value: '', text: '不绑定 Agent（直接指定 Harness）' }));
    const scoped = ov.agents.filter((a) => a.projectId === projectSel.value && a.enabled);
    for (const a of scoped) {
      agentSel.appendChild(el('option', { value: a.id, text: `${a.name} (${a.role} · 默认 ${a.defaultHarnessId})` }));
    }
  };
  projectSel.addEventListener('change', syncAgents);
  syncAgents();

  const titleInput = el('input', { type: 'text', required: true, placeholder: '例如：为计费模块补充单元测试' });
  const descInput = el('textarea', { required: true, placeholder: '明确任务目标、修改要求与约束...' });
  const accInput = el('input', { type: 'text', placeholder: '例如：npm test 全部通过' });
  const pathsInput = el('textarea', { placeholder: '可选，逗号或换行分隔相对路径；若全部为文档后缀将自动推断 byte-review' });
  const kindSel = el('select', {}, [
    el('option', { value: '', text: '自动推断（按路径后缀）' }),
    el('option', { value: 'evidence-review', text: 'evidence-review（Agentic worktree + 证据验收）' }),
    el('option', { value: 'byte-review', text: 'byte-review（Proposal 只读提案 + 逐字节审批）' }),
  ]);
  const inferredHint = el('div', { class: 'field-hint', text: '当前自动推断：evidence-review' });

  const updateInfer = () => {
    const paths = parseLinesOrComma(pathsInput.value);
    inferredHint.textContent = `当前自动推断：${inferAcceptance(paths)}`;
  };
  pathsInput.addEventListener('input', updateInfer);

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        const paths = parseLinesOrComma(pathsInput.value);
        const body = {
          projectId: projectSel.value,
          title: titleInput.value.trim(),
          description: descInput.value.trim(),
          acceptance: accInput.value.trim() || undefined,
          acceptanceKind: kindSel.value || undefined,
          paths: paths.length ? paths : undefined,
          agentId: agentSel.value || undefined,
          harnessId: harnessSel.value || undefined,
        };
        const res = await api('/api/v1/tasks', {
          method: 'POST',
          body,
          idempotent: true,
          idempotentPrefix: 'task',
        });
        closeModal();
        toast('任务已入队执行', 'ok');
        await loadOverview({ quiet: true });
        await loadTaskDetail(res.taskId);
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '目标项目' }), projectSel]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '验收模式' }), kindSel]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '任务标题' }), titleInput]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '任务描述 / 指令' }), descInput]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '验收标准（可选）' }), accInput]),
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '执行 Agent（可选）' }), agentSel]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '任务级 Harness 覆盖（可选）' }), harnessSel]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '限定文件路径（可选）' }), pathsInput, inferredHint]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '提交任务' }),
    ]),
  ]);

  openModal('新建任务', form);
}

function openExperimentModal(task) {
  const harnesses = (state.overview?.harnesses ?? []).filter((h) => h.enabled);
  if (harnesses.length === 0) {
    toast('暂无可用 Harness', 'danger');
    return;
  }

  const maxSlotsSel = el('select', {}, [
    el('option', { value: '1', text: '1 槽位（最保守，不抢占普通任务）' }),
    el('option', { value: '2', text: '2 槽位（双路并行）' }),
  ]);

  const variantsWrap = el('div', { class: 'stack-sm' });
  const variantRows = [];

  const addVariantRow = (defaultHarnessId) => {
    const hSel = el('select', {}, harnesses.map((h) => el('option', { value: h.harnessId, text: `${h.name} (${h.harnessId})` })));
    if (defaultHarnessId) hSel.value = defaultHarnessId;
    const instInput = el('input', { type: 'text', placeholder: '可选：覆盖此变体的附加指令' });
    const row = el('div', { class: 'entity-card' }, [
      el('div', { class: 'form-grid-2' }, [
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Harness' }), hSel]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '变体指令（可选）' }), instInput]),
      ]),
    ]);
    variantRows.push({ hSel, instInput, row });
    variantsWrap.appendChild(row);
  };

  addVariantRow(harnesses[0]?.harnessId);
  addVariantRow(harnesses[1]?.harnessId ?? harnesses[0]?.harnessId);

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        const variants = variantRows.map((v) => ({
          harnessId: v.hSel.value,
          instruction: v.instInput.value.trim() || undefined,
        }));
        await api(`/api/v1/tasks/${encodeURIComponent(task.id)}/experiments`, {
          method: 'POST',
          body: { createdBy: 'owner', maxSlots: Number(maxSlotsSel.value), variants },
        });
        closeModal();
        toast(`已创建 ${variants.length} 路 Fork-Run 对比实验`, 'ok');
        await loadOverview({ quiet: true });
        await loadTaskDetail(task.id);
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('p', { class: 'text-sm muted', text: '所有变体共享同一 base_sha，但各自在独立 Git worktree 中运行并接受实验组槽位上限约束。' }),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '实验组并发槽位上限 (maxSlots)' }), maxSlotsSel]),
    variantsWrap,
    el('div', { class: 'row-between' }, [
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        text: '+ 添加变体',
        onClick: () => {
          if (variantRows.length < 8) addVariantRow(harnesses[0]?.harnessId);
        },
      }),
      el('div', { class: 'row' }, [
        el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
        el('button', { type: 'submit', class: 'btn btn-primary', text: '启动对比实验' }),
      ]),
    ]),
  ]);

  openModal('发起 Fork-Run 对比实验', form);
}

function openForkModal(run, ckptSeq) {
  const harnesses = (state.overview?.harnesses ?? []).filter((h) => h.enabled);
  const hSel = el('select', {}, [
    el('option', { value: '', text: `保持原 Harness (${run.harness_id})` }),
    ...harnesses.map((h) => el('option', { value: h.harnessId, text: `${h.name} (${h.harnessId})` })),
  ]);
  const instInput = el('textarea', { placeholder: '可选：从该 Checkpoint 继续的新指令或纠偏提示...' });

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        const res = await api(`/api/v1/runs/${encodeURIComponent(run.id)}/fork`, {
          method: 'POST',
          body: {
            harnessId: hSel.value || undefined,
            instruction: instInput.value.trim() || undefined,
            ckptSeq,
          },
        });
        closeModal();
        toast(`已从 Checkpoint #${ckptSeq} 分叉新 Run`, 'ok');
        await loadOverview({ quiet: true });
        state.selectedRunId = res.runId;
        await loadTaskDetail(run.task_id, { keepRun: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('div', { class: 'banner banner-info', text: `将基于 Run ${run.id.slice(0, 8)} 的 Checkpoint #${ckptSeq} tree 快照创建独立 worktree 分叉运行。` }),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '切换 Harness（可选）' }), hSel]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '分叉后指令（可选）' }), instInput]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '创建分叉 Run' }),
    ]),
  ]);
  openModal(`Checkpoint #${ckptSeq} 分叉重跑`, form);
}

function openResumeModal(task, run) {
  const instInput = el('textarea', { placeholder: '可选：补充恢复续跑指令（留空则使用控制面确定性恢复摘要）' });
  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        const res = await api(`/api/v1/runs/${encodeURIComponent(run.id)}/resume`, {
          method: 'POST',
          body: { instruction: instInput.value.trim() || undefined },
        });
        closeModal();
        toast(`已以 ${res.mode} 模式恢复续跑`, 'ok');
        await loadOverview({ quiet: true });
        state.selectedRunId = res.runId;
        await loadTaskDetail(task.id, { keepRun: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('p', { class: 'text-sm muted', text: '若该 Harness 实测支持 session_load/session_resume 将走 L1 续跑；否则自动重放最后一个 Checkpoint 进入 L2 冷启动恢复。' }),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '附加恢复指令（可选）' }), instInput]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '开始恢复续跑' }),
    ]),
  ]);
  openModal('恢复中断运行 (L1 / L2)', form);
}

function openAcceptModal(task, run) {
  const tagSel = el('select', {}, FEEDBACK_TAGS.map((t) => el('option', { value: t.value, text: t.label })));
  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        await api(`/api/v1/tasks/${encodeURIComponent(task.id)}/accept`, {
          method: 'POST',
          body: { runId: run.id, decidedBy: 'owner', feedbackTag: tagSel.value || undefined },
        });
        closeModal();
        toast('已验收该交付快照', 'ok');
        await loadOverview({ quiet: true });
        await loadTaskDetail(task.id, { keepRun: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('p', { text: `确认将 Run #${run.attempt_no} (${run.harness_id}, tree ${shortSha(run.result_tree_sha)}) 标记为最终验收交付？` }),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '反馈标签（可选）' }), tagSel]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-ok', text: '确认验收' }),
    ]),
  ]);
  openModal('验收任务交付', form);
}

function openApplyBranchModal(task, run) {
  const defaultBranch = `agentos/${task.id.slice(0, 8)}-${run.id.slice(0, 8)}`;
  const branchInput = el('input', { type: 'text', value: defaultBranch, required: true });
  const autoAcceptCheck = el('input', { type: 'checkbox', checked: task.state === 'review_required' });

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        const res = await api(`/api/v1/runs/${encodeURIComponent(run.id)}/apply-branch`, {
          method: 'POST',
          body: {
            branchName: branchInput.value.trim(),
            autoAccept: autoAcceptCheck.checked,
            decidedBy: 'owner',
          },
        });
        closeModal();
        toast(`已原子提交至分支 ${res.branchName} (${shortSha(res.commitSha)})`, 'ok');
        await loadOverview({ quiet: true });
        await loadTaskDetail(task.id, { keepRun: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('p', { class: 'text-sm muted', text: '通过 commit-tree + update-ref 原子创建全新分支，绝不触碰源仓库工作区，且拒绝覆盖 main/master 或已存在分支。' }),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '目标新分支名' }), branchInput]),
    task.state !== 'completed'
      ? el('label', { class: 'checkbox-row' }, [autoAcceptCheck, el('span', { text: '同时自动验收当前交付 (autoAccept)' })])
      : null,
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '创建交付分支' }),
    ]),
  ]);
  openModal('交付快照到新分支', form);
}

function openHarnessModal(existing) {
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

function openRecordCapabilityModal() {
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

function openAgentModal(existing) {
  const ov = state.overview;
  if (!ov || ov.projects.length === 0 || ov.harnesses.length === 0) {
    toast('请先注册至少一个项目和一个 Harness', 'danger');
    return;
  }
  const isEdit = Boolean(existing);
  const projectSel = el('select', { disabled: isEdit }, ov.projects.map((p) => el('option', { value: p.id, text: p.name })));
  if (existing) projectSel.value = existing.projectId;
  else if (state.projectFilter) projectSel.value = state.projectFilter;

  const roleSel = el('select', { disabled: isEdit }, ['developer', 'product', 'reviewer'].map((r) => el('option', { value: r, text: r })));
  if (existing) roleSel.value = existing.role;

  const harnessSel = el('select', {}, ov.harnesses.map((h) => el('option', { value: h.harnessId, text: `${h.name} (${h.harnessId})` })));
  if (existing) harnessSel.value = existing.defaultHarnessId;

  const nameInput = el('input', { type: 'text', value: existing?.name ?? '', required: true, placeholder: '例如：后端主力工程师' });
  const instInput = el('textarea', { text: existing?.instructions ?? '', placeholder: '角色职责、代码规范、测试要求...' });
  const approvalCheck = el('input', { type: 'checkbox', checked: existing ? existing.requireApproval : false });
  const enabledCheck = el('input', { type: 'checkbox', checked: existing ? existing.enabled : true });

  // Bound skills state (map keyed by source + blobSha)
  const boundSkills = new Map((existing?.skills ?? []).map((s) => [`${s.source}:${s.blobSha}`, s]));
  const skillsBox = el('div', { class: 'stack-sm' });
  const skillPreviewBox = el('pre', { class: 'timeline-payload hidden' });

  const loadSkillsForProject = async () => {
    clear(skillsBox);
    skillsBox.appendChild(el('span', { class: 'text-sm muted', text: '正在从项目 Git HEAD 读取已提交 Skills...' }));
    try {
      const res = await api(`/api/v1/projects/${encodeURIComponent(projectSel.value)}/skills`);
      clear(skillsBox);
      if (!res.skills || res.skills.length === 0) {
        skillsBox.appendChild(el('span', { class: 'text-sm muted', text: '该仓库 HEAD 中未发现 .agents/skills/<name>/SKILL.md 已提交技能文件。' }));
        return;
      }
      for (const ref of res.skills) {
        const key = `${ref.source}:${ref.blobSha}`;
        const renderSkillRow = () => {
          const isBound = boundSkills.has(key);
          const toggleBtn = el('button', {
            type: 'button',
            class: isBound ? 'btn btn-ok btn-sm' : 'btn btn-secondary btn-sm',
            text: isBound ? '已绑定（点击解绑）' : '绑定 Skill',
            onClick: async () => {
              if (boundSkills.has(key)) {
                boundSkills.delete(key);
                row.replaceWith(renderSkillRow());
                return;
              }
              try {
                const loaded = await api(`/api/v1/projects/${encodeURIComponent(projectSel.value)}/skills/read`, {
                  method: 'POST',
                  body: ref,
                });
                boundSkills.set(key, loaded.skill);
                row.replaceWith(renderSkillRow());
              } catch (err) {
                toast(err.message, 'danger');
              }
            },
          });
          const previewBtn = el('button', {
            type: 'button',
            class: 'btn btn-ghost btn-sm',
            text: '预览',
            onClick: async () => {
              try {
                const loaded = await api(`/api/v1/projects/${encodeURIComponent(projectSel.value)}/skills/read`, {
                  method: 'POST',
                  body: ref,
                });
                skillPreviewBox.textContent = `# ${loaded.skill.name} (${loaded.skill.source} @ ${shortSha(loaded.skill.blobSha)})\n\n${loaded.skill.content}`;
                skillPreviewBox.classList.remove('hidden');
              } catch (err) {
                toast(err.message, 'danger');
              }
            },
          });
          const row = el('div', { class: 'skill-item' }, [
            el('div', { class: 'row' }, [
              el('strong', { text: ref.name }),
              el('code', { text: ref.source }),
              el('span', { class: 'text-sm muted mono', text: shortSha(ref.blobSha) }),
            ]),
            el('div', { class: 'row' }, [previewBtn, toggleBtn]),
          ]);
          return row;
        };
        skillsBox.appendChild(renderSkillRow());
      }
    } catch (err) {
      clear(skillsBox);
      skillsBox.appendChild(el('span', { class: 'text-sm muted', text: `读取仓库 Skills 失败: ${err.message}` }));
    }
  };
  projectSel.addEventListener('change', () => {
    boundSkills.clear();
    skillPreviewBox.classList.add('hidden');
    loadSkillsForProject();
  });
  loadSkillsForProject();

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      const skills = [...boundSkills.values()];
      try {
        if (isEdit) {
          await api(`/api/v1/agents/${encodeURIComponent(existing.id)}`, {
            method: 'POST',
            body: {
              version: existing.version,
              name: nameInput.value.trim(),
              defaultHarnessId: harnessSel.value,
              instructions: instInput.value,
              requireApproval: approvalCheck.checked,
              enabled: enabledCheck.checked,
              skills,
            },
          });
          toast(`已升级 Agent「${nameInput.value.trim()}」至 v${existing.version + 1}`, 'ok');
        } else {
          await api('/api/v1/agents', {
            method: 'POST',
            body: {
              projectId: projectSel.value,
              role: roleSel.value,
              name: nameInput.value.trim(),
              defaultHarnessId: harnessSel.value,
              instructions: instInput.value,
              requireApproval: approvalCheck.checked,
              enabled: enabledCheck.checked,
              skills,
            },
          });
          toast('已创建新 Agent', 'ok');
        }
        closeModal();
        await loadOverview({ quiet: true });
      } catch (err) {
        toast(err.status === 409 ? '乐观锁冲突：该 Agent 已被更新，请刷新后重试' : err.message, 'danger');
        if (err.status === 409) await loadOverview({ quiet: true });
      }
    },
  }, [
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '所属项目' }), projectSel]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '角色' }), roleSel]),
    ]),
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Agent 名称' }), nameInput]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '默认 Harness' }), harnessSel]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '系统指令 (instructions)' }), instInput]),
    el('div', { class: 'row' }, [
      el('label', { class: 'checkbox-row' }, [approvalCheck, el('span', { text: '默认要求审批' })]),
      el('label', { class: 'checkbox-row' }, [enabledCheck, el('span', { text: '启用此 Agent' })]),
    ]),
    el('div', { class: 'field' }, [
      el('span', { class: 'field-label', text: '仓库已提交 Skills（按 blobSha 锁定）' }),
      skillsBox,
      skillPreviewBox,
    ]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: isEdit ? `保存为 v${existing.version + 1}` : '创建 Agent' }),
    ]),
  ]);

  openModal(isEdit ? `编辑 Agent: ${existing.name}` : '新建 Agent', form);
}

function openNewProjectModal() {
  const roots = state.overview?.info?.allowedRoots ?? [];
  const pathInput = el('input', { type: 'text', required: true, placeholder: '本地 Git 仓库绝对路径，例如 D:\\AiSpace\\Development\\my-repo' });
  const nameInput = el('input', { type: 'text', placeholder: '可选：显示名称（留空默认目录名）' });

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        await api('/api/v1/projects', {
          method: 'POST',
          body: { path: pathInput.value.trim(), name: nameInput.value.trim() || undefined },
        });
        closeModal();
        toast('已注册授权 Git 项目', 'ok');
        await loadOverview({ quiet: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('div', { class: 'field-hint', text: `当前允许根目录：${roots.join(' ; ')}` }),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Git 仓库路径' }), pathInput]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '项目名称（可选）' }), nameInput]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '注册项目' }),
    ]),
  ]);
  openModal('注册授权 Git 项目', form);
}

function openRenameProjectModal(project) {
  const nameInput = el('input', { type: 'text', value: project.name, required: true });
  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      try {
        await api(`/api/v1/projects/${encodeURIComponent(project.id)}/rename`, {
          method: 'POST',
          body: { version: project.version, name: nameInput.value.trim() },
        });
        closeModal();
        toast('项目已重命名', 'ok');
        await loadOverview({ quiet: true });
      } catch (err) {
        toast(err.status === 409 ? '乐观锁冲突：项目版本已变化' : err.message, 'danger');
        if (err.status === 409) await loadOverview({ quiet: true });
      }
    },
  }, [
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: `新名称（当前版本 v${project.version}）` }), nameInput]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '保存' }),
    ]),
  ]);
  openModal('重命名项目', form);
}

function openNewScheduleModal() {
  const ov = state.overview;
  if (!ov || ov.projects.length === 0 || ov.harnesses.length === 0) {
    toast('请先注册项目与 Harness', 'danger');
    return;
  }

  const projectSel = el('select', {}, ov.projects.map((p) => el('option', { value: p.id, text: p.name })));
  const harnessSel = el('select', {}, ov.harnesses.filter((h) => h.enabled).map((h) => el('option', { value: h.harnessId, text: `${h.name} (${h.harnessId})` })));
  const titleInput = el('input', { type: 'text', required: true, placeholder: '例如：每日巡检依赖更新' });
  const descInput = el('textarea', { required: true, placeholder: '定时任务的执行指令...' });
  const ruleKindSel = el('select', {}, [
    el('option', { value: 'cron', text: 'Cron 表达式' }),
    el('option', { value: 'interval', text: '固定间隔 (分钟)' }),
    el('option', { value: 'once', text: '单次 ISO 时间' }),
  ]);
  const ruleValInput = el('input', { type: 'text', value: '0 9 * * *', required: true });
  const tzInput = el('input', { type: 'text', value: 'Asia/Shanghai' });
  const ruleHint = el('span', { class: 'field-hint', text: 'Cron 格式如 0 9 * * *（每天 09:00）' });

  ruleKindSel.addEventListener('change', () => {
    if (ruleKindSel.value === 'cron') {
      ruleValInput.value = '0 9 * * *';
      ruleHint.textContent = '标准 5 段 Cron 表达式';
    } else if (ruleKindSel.value === 'interval') {
      ruleValInput.value = '60';
      ruleHint.textContent = '输入分钟数（1 - 1440 分钟）';
    } else {
      ruleValInput.value = new Date(Date.now() + 3600_000).toISOString();
      ruleHint.textContent = 'ISO 8601 时间戳（必须晚于当前时间）';
    }
  });

  const form = el('form', {
    class: 'stack-md',
    onSubmit: async (evt) => {
      evt.preventDefault();
      let rule;
      if (ruleKindSel.value === 'cron') {
        rule = { kind: 'cron', expression: ruleValInput.value.trim(), timezone: tzInput.value.trim() || 'Asia/Shanghai' };
      } else if (ruleKindSel.value === 'interval') {
        const mins = Number(ruleValInput.value);
        rule = { kind: 'interval', everyMs: Math.round(mins * 60_000) };
      } else {
        rule = { kind: 'once', runAt: ruleValInput.value.trim() };
      }

      try {
        await api('/api/v1/schedules', {
          method: 'POST',
          idempotent: true,
          idempotentPrefix: 'sched',
          body: {
            template: {
              projectId: projectSel.value,
              title: titleInput.value.trim(),
              description: descInput.value.trim(),
              acceptance: '',
              harnessId: harnessSel.value,
            },
            rule,
          },
        });
        closeModal();
        toast('定时任务已创建', 'ok');
        await loadOverview({ quiet: true });
      } catch (err) {
        toast(err.message, 'danger');
      }
    },
  }, [
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '项目' }), projectSel]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: 'Harness' }), harnessSel]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '定时任务标题' }), titleInput]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '执行指令' }), descInput]),
    el('div', { class: 'form-grid-2' }, [
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '调度类型' }), ruleKindSel]),
      el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '时区（仅 Cron）' }), tzInput]),
    ]),
    el('label', { class: 'field' }, [el('span', { class: 'field-label', text: '调度参数' }), ruleValInput, ruleHint]),
    el('div', { class: 'modal-footer' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeModal }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: '创建定时任务' }),
    ]),
  ]);

  openModal('新建定时任务', form);
}

// ---------------- Mobile Drawer & Event Wiring ----------------

function closeMobileSidebar() {
  $('sidebar').classList.remove('open');
  $('sidebar-backdrop').classList.add('hidden');
}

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
      } else if (state.view === 'evals' && state.selectedSuiteId) {
        await loadSuiteDetail(state.selectedSuiteId, { keepBatch: true, quiet: true });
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

  $('btn-record-cap').addEventListener('click', () => openRecordCapabilityModal());
  $('btn-new-project').addEventListener('click', () => openNewProjectModal());
  $('btn-new-schedule').addEventListener('click', () => openNewScheduleModal());
  $('btn-refresh-audit').addEventListener('click', () => loadAudit());

  $('modal-close').addEventListener('click', closeModal);
  $('modal-overlay').addEventListener('click', (evt) => {
    if (evt.target === $('modal-overlay')) closeModal();
  });
  document.addEventListener('keydown', (evt) => {
    if (evt.key === 'Escape' && !$('modal-overlay').classList.contains('hidden')) {
      closeModal();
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
  state.selectedSuiteId = null;
  state.suiteDetail = null;
  state.selectedBatchId = null;
  state.batchReport = null;
  state.cursor = 0;
  state.wsStatus = 'connecting';
  state.wsBackoffMs = 1000;
  state.probingHarnessIds.clear();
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
