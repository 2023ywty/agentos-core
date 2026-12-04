// HTTP API client and Cookie session authentication lifecycle.

import { $, makeIdempotencyKey, toast } from './dom.js';
import { hooks, state } from './state.js';

export async function api(path, options = {}) {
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

export function extractHashToken() {
  const hash = window.location.hash || '';
  if (!hash.startsWith('#')) return null;
  const params = new URLSearchParams(hash.slice(1));
  const token = params.get('access');
  if (token) {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }
  return token;
}

export function showAuthScreen(errorMsg = '') {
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

export function showAppShell() {
  $('auth-screen').classList.add('hidden');
  $('app-shell').classList.remove('hidden');
}

export function handleSignedOut() {
  state.authenticated = false;
  hooks.closeWebSocket();
  showAuthScreen();
}

export async function loginWithToken(token) {
  const errNode = $('login-error');
  errNode.classList.add('hidden');
  try {
    await api('/api/v1/login', { method: 'POST', body: { token } });
    state.authenticated = true;
    showAppShell();
    await hooks.loadOverview({ selectDefault: true });
    hooks.connectWebSocket();
    toast('已登录 AgentOS Core 控制面', 'ok');
  } catch (err) {
    showAuthScreen(err.message || '登录失败');
  }
}
