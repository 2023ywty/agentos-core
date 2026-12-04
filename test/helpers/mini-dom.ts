import { readFileSync } from 'node:fs';
import { WebSocket as WsClient } from 'ws';

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function camelToKebab(str: string): string {
  return str.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function kebabToCamel(str: string): string {
  return str.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
}

export class MiniText {
  parentNode: MiniElement | null = null;
  constructor(public data: string) {}
  get textContent(): string {
    return this.data;
  }
  set textContent(val: string) {
    this.data = String(val);
  }
  remove(): void {
    this.parentNode?.removeChild(this);
  }
}

type MiniNode = MiniElement | MiniText;
type Listener = (evt: Record<string, unknown>) => void;

export class MiniElement {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly childNodes: MiniNode[] = [];
  parentNode: MiniElement | null = null;
  private readonly listeners = new Map<string, Listener[]>();
  private _value: string | undefined;
  private _checked = false;

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get id(): string {
    return this.attributes.get('id') ?? '';
  }
  set id(v: string) {
    this.attributes.set('id', String(v));
  }

  get className(): string {
    return this.attributes.get('class') ?? '';
  }
  set className(v: string) {
    this.attributes.set('class', String(v));
  }

  get classList() {
    const classes = () => new Set(this.className.split(/\s+/).filter(Boolean));
    const save = (set: Set<string>) => {
      this.className = [...set].join(' ');
    };
    return {
      add: (...names: string[]) => {
        const s = classes();
        for (const n of names) if (n) s.add(n);
        save(s);
      },
      remove: (...names: string[]) => {
        const s = classes();
        for (const n of names) s.delete(n);
        save(s);
      },
      contains: (name: string) => classes().has(name),
      toggle: (name: string, force?: boolean) => {
        const s = classes();
        const shouldAdd = force !== undefined ? Boolean(force) : !s.has(name);
        if (shouldAdd) s.add(name);
        else s.delete(name);
        save(s);
        return shouldAdd;
      },
    };
  }

  get dataset(): Record<string, string> {
    return new Proxy({} as Record<string, string>, {
      get: (_t, prop) => {
        if (typeof prop !== 'string') return undefined;
        return this.attributes.get(`data-${camelToKebab(prop)}`);
      },
      set: (_t, prop, value) => {
        if (typeof prop === 'string') {
          this.attributes.set(`data-${camelToKebab(prop)}`, String(value));
        }
        return true;
      },
      ownKeys: () =>
        [...this.attributes.keys()]
          .filter((k) => k.startsWith('data-'))
          .map((k) => kebabToCamel(k.slice(5))),
      getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
    });
  }

  get value(): string {
    if (this._value !== undefined) return this._value;
    if (this.tagName === 'SELECT') {
      const opt = this.querySelector('option');
      return opt ? opt.value : '';
    }
    return this.attributes.get('value') ?? (this.tagName === 'TEXTAREA' || this.tagName === 'OPTION' ? this.textContent : '');
  }
  set value(v: string) {
    this._value = String(v);
    this.attributes.set('value', String(v));
  }

  get checked(): boolean {
    return this._checked || this.attributes.has('checked');
  }
  set checked(v: boolean) {
    this._checked = Boolean(v);
    if (this._checked) this.attributes.set('checked', '');
    else this.attributes.delete('checked');
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }

  get children(): MiniElement[] {
    return this.childNodes.filter((n): n is MiniElement => n instanceof MiniElement);
  }

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(val: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes.length = 0;
    const text = String(val);
    if (text.length > 0) {
      const tn = new MiniText(text);
      tn.parentNode = this;
      this.childNodes.push(tn);
    }
  }

  setAttribute(name: string, value: string): void {
    const key = name.toLowerCase();
    this.attributes.set(key, String(value));
    if (key === 'value') this._value = String(value);
    if (key === 'checked') this._checked = true;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name.toLowerCase());
  }

  appendChild<T extends MiniNode>(node: T): T {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }

  removeChild<T extends MiniNode>(node: T): T {
    const idx = this.childNodes.indexOf(node);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      node.parentNode = null;
    }
    return node;
  }

  remove(): void {
    this.parentNode?.removeChild(this);
  }

  replaceWith(replacement: MiniNode): void {
    if (!this.parentNode) return;
    const parent = this.parentNode;
    const idx = parent.childNodes.indexOf(this);
    if (idx === -1) return;
    if (replacement.parentNode) replacement.parentNode.removeChild(replacement);
    replacement.parentNode = parent;
    parent.childNodes[idx] = replacement;
    this.parentNode = null;
  }

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatchEvent(evt: { type: string; [key: string]: unknown }): void {
    const eventObj = {
      target: this,
      currentTarget: this,
      preventDefault: () => {},
      stopPropagation: () => {},
      ...evt,
    };
    const list = this.listeners.get(evt.type) ?? [];
    for (const fn of [...list]) {
      fn(eventObj);
    }
  }

  click(): void {
    this.dispatchEvent({ type: 'click' });
  }

  matchesSimple(part: string): boolean {
    let rest = part.trim();
    const tagMatch = /^([a-zA-Z][a-zA-Z0-9_-]*)/.exec(rest);
    if (tagMatch) {
      if (this.tagName !== tagMatch[1]!.toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    const tokenRe = /#([a-zA-Z0-9_-]+)|\.([a-zA-Z0-9_-]+)|\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
    let m: RegExpExecArray | null;
    let matchedLen = 0;
    while ((m = tokenRe.exec(rest)) !== null) {
      matchedLen += m[0].length;
      if (m[1]) {
        if (this.id !== m[1]) return false;
      } else if (m[2]) {
        if (!this.classList.contains(m[2])) return false;
      } else if (m[3]) {
        const attrVal = this.getAttribute(m[3]);
        const expected = m[4] ?? m[5] ?? m[6];
        if (expected === undefined) {
          if (attrVal === null) return false;
        } else if (attrVal !== expected) {
          return false;
        }
      }
    }
    return matchedLen === rest.length;
  }

  matchesSelector(selector: string): boolean {
    const parts = selector.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return false;
    if (!this.matchesSimple(parts[parts.length - 1]!)) return false;
    let cur: MiniElement | null = this.parentNode;
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      let found = false;
      while (cur) {
        if (cur.matchesSimple(parts[i]!)) {
          found = true;
          cur = cur.parentNode;
          break;
        }
        cur = cur.parentNode;
      }
      if (!found) return false;
    }
    return true;
  }

  querySelectorAll(selector: string): MiniElement[] {
    const selectors = selector.split(',').map((s) => s.trim()).filter(Boolean);
    const out: MiniElement[] = [];
    const walk = (node: MiniElement) => {
      for (const child of node.children) {
        if (selectors.some((sel) => child.matchesSelector(sel))) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

export class MiniDocument {
  readonly root = new MiniElement('html');
  readonly body: MiniElement;
  private readonly listeners = new Map<string, Listener[]>();

  constructor(htmlSource: string) {
    parseHtmlInto(this.root, htmlSource);
    this.body = this.root.querySelector('body') ?? this.root.appendChild(new MiniElement('body'));
  }

  createElement(tag: string): MiniElement {
    return new MiniElement(tag);
  }

  createTextNode(text: string): MiniText {
    return new MiniText(text);
  }

  getElementById(id: string): MiniElement | null {
    return this.root.querySelector(`#${id}`);
  }

  querySelector(selector: string): MiniElement | null {
    return this.root.querySelector(selector);
  }

  querySelectorAll(selector: string): MiniElement[] {
    return this.root.querySelectorAll(selector);
  }

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatchEvent(evt: { type: string; [key: string]: unknown }): void {
    for (const fn of [...(this.listeners.get(evt.type) ?? [])]) fn(evt);
  }
}

function parseHtmlInto(root: MiniElement, html: string): void {
  const cleaned = html
    .replace(/<!DOCTYPE[^>]*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  const stack: MiniElement[] = [root];
  const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(cleaned)) !== null) {
    const parent = stack[stack.length - 1] ?? root;
    if (m[5] !== undefined) {
      const text = m[5]
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"');
      if (text.trim()) parent.appendChild(new MiniText(text));
      continue;
    }
    const isClose = m[1] === '/';
    const tag = m[2]!.toLowerCase();
    const attrStr = m[3] ?? '';
    const selfClose = m[4] === '/' || VOID_TAGS.has(tag);

    if (isClose) {
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i]!.tagName === tag.toUpperCase()) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    if (tag === 'html') continue;
    const elem = new MiniElement(tag);
    const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(attrStr)) !== null) {
      const name = am[1]!;
      const val = am[2] ?? am[3] ?? am[4] ?? '';
      elem.setAttribute(name, val);
    }
    parent.appendChild(elem);
    if (!selfClose) stack.push(elem);
  }
}

export interface BrowserTestEnv {
  document: MiniDocument;
  window: {
    location: { protocol: string; host: string; pathname: string; search: string; hash: string };
    history: { replaceState: (_state: unknown, _title: string, url: string) => void };
  };
  replaceStateCalls: string[];
  cookies: Map<string, string>;
  restore: () => void;
}

export function installBrowserEnv(origin: string, indexHtmlPath: string, initialHash = ''): BrowserTestEnv {
  const parsed = new URL(origin);
  const html = readFileSync(indexHtmlPath, 'utf8');
  const document = new MiniDocument(html);
  const cookies = new Map<string, string>();
  const replaceStateCalls: string[] = [];

  const location = {
    protocol: parsed.protocol,
    host: parsed.host,
    pathname: '/',
    search: '',
    hash: initialHash,
  };

  const windowObj = {
    location,
    history: {
      replaceState: (_state: unknown, _title: string, nextUrl: string) => {
        replaceStateCalls.push(nextUrl);
        const u = new URL(nextUrl, origin);
        location.pathname = u.pathname;
        location.search = u.search;
        location.hash = u.hash;
      },
    },
  };

  const realFetch = globalThis.fetch;
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origDocument = (globalThis as Record<string, unknown>).document;
  const origWs = (globalThis as Record<string, unknown>).WebSocket;
  const origManual = (globalThis as Record<string, unknown>).__AGENTOS_UI_MANUAL_BOOT__;

  const cookieHeader = () => [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

  const browserFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const urlStr = typeof input === 'string' && input.startsWith('/') ? `${origin}${input}` : String(input);
    const headers = new Headers(init.headers ?? {});
    headers.set('Origin', origin);
    const ck = cookieHeader();
    if (ck) headers.set('Cookie', ck);
    const res = await realFetch(urlStr, { ...init, headers });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const firstPart = setCookie.split(';')[0] ?? '';
      const eq = firstPart.indexOf('=');
      if (eq !== -1) {
        const name = firstPart.slice(0, eq).trim();
        const val = firstPart.slice(eq + 1).trim();
        if (/Max-Age=0/i.test(setCookie) || val === '') cookies.delete(name);
        else cookies.set(name, val);
      }
    }
    return res;
  };

  class BrowserWebSocket {
    private readonly ws: WsClient;
    private readonly listeners = new Map<string, Array<(evt: unknown) => void>>();
    onclose: (() => void) | null = null;

    constructor(url: string) {
      const headers: Record<string, string> = { Origin: origin };
      const ck = cookieHeader();
      if (ck) headers.Cookie = ck;
      this.ws = new WsClient(url, { headers });
      this.ws.on('open', () => this.emit('open', {}));
      this.ws.on('message', (data) => this.emit('message', { data: data.toString() }));
      this.ws.on('error', (err) => this.emit('error', { error: err }));
      this.ws.on('close', () => {
        if (this.onclose) this.onclose();
        this.emit('close', {});
      });
    }

    private emit(type: string, evt: unknown): void {
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn(evt);
    }

    addEventListener(type: string, fn: (evt: unknown) => void): void {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }

    send(data: string): void {
      this.ws.send(data);
    }

    close(): void {
      this.listeners.clear();
      this.onclose = null;
      this.ws.removeAllListeners();
      this.ws.on('error', () => {});
      this.ws.terminate();
    }
  }

  (globalThis as Record<string, unknown>).__AGENTOS_UI_MANUAL_BOOT__ = true;
  (globalThis as Record<string, unknown>).window = windowObj;
  (globalThis as Record<string, unknown>).document = document;
  (globalThis as Record<string, unknown>).fetch = browserFetch;
  (globalThis as Record<string, unknown>).WebSocket = BrowserWebSocket;

  return {
    document,
    window: windowObj,
    replaceStateCalls,
    cookies,
    restore: () => {
      (globalThis as Record<string, unknown>).window = origWindow;
      (globalThis as Record<string, unknown>).document = origDocument;
      (globalThis as Record<string, unknown>).fetch = realFetch;
      (globalThis as Record<string, unknown>).WebSocket = origWs;
      (globalThis as Record<string, unknown>).__AGENTOS_UI_MANUAL_BOOT__ = origManual;
    },
  };
}
