// WebSocket realtime cursor sync with exponential backoff and debounced view refresh.

import { handleSignedOut } from './api.js';
import { $, toast } from './dom.js';
import { state } from './state.js';
import { loadAudit, loadGoalDetail, loadOverview, loadSuiteDetail, loadTaskDetail } from './store.js';

export function setWsStatus(status) {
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

export function closeWebSocket() {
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

export function scheduleRefreshFromEvents() {
  if (state.refreshDebounceTimer) clearTimeout(state.refreshDebounceTimer);
  state.refreshDebounceTimer = setTimeout(async () => {
    state.refreshDebounceTimer = null;
    if (!state.authenticated) return;
    try {
      await loadOverview({ quiet: true });
      if (state.view === 'workbench' && state.selectedTaskId) {
        await loadTaskDetail(state.selectedTaskId, { keepRun: true, quiet: true });
      } else if (state.view === 'goals' && state.selectedGoalId) {
        await loadGoalDetail(state.selectedGoalId, { quiet: true });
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

export function connectWebSocket() {
  if (!state.authenticated) return;
  closeWebSocket();
  setWsStatus('connecting');
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${window.location.host}/api/v1/ws`);
  state.ws = ws;

  let opened = false;

  ws.addEventListener('open', () => {
    opened = true;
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
    const scheduleRetry = () => {
      if (state.ws !== ws || !state.authenticated) return;
      const delay = state.wsBackoffMs;
      state.wsBackoffMs = Math.min(state.wsBackoffMs * 2, 10_000);
      state.wsReconnectTimer = setTimeout(() => {
        if (state.authenticated) connectWebSocket();
      }, delay);
    };

    // If handshake failed before ever opening (browser hides HTTP 403 as close 1006),
    // verify session auth once so expired tabs stop hammering `/api/v1/ws` every 10s!
    if (!opened && typeof fetch === 'function') {
      fetch('/api/v1/session', { credentials: 'same-origin' })
        .then((res) => {
          if (res.status === 401 && state.authenticated) {
            handleSignedOut();
            toast('会话已过期，请重新登录', 'danger');
            return;
          }
          scheduleRetry();
        })
        .catch(() => {
          scheduleRetry();
        });
      return;
    }
    scheduleRetry();
  });
}
