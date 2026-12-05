/**
 * sync-adapters.js
 *
 * Zero-dependency ES module for encrypted sync envelopes and pluggable backends.
 * Runtime: Chrome MV3 service worker OR Node.js >= 18.
 * Requires: globalThis.crypto.subtle, globalThis.fetch, btoa/atob.
 *
 * Envelope wire format:
 *   { alg:'AES-GCM-256', kdf:'PBKDF2-SHA256', iter:100000, salt, iv, ct }
 */

export const ADAPTER_TYPES = Object.freeze(['webdav', 'gist', 'notion', 'readwise']);

const ENVELOPE_ALG = 'AES-GCM-256';
const ENVELOPE_KDF = 'PBKDF2-SHA256';
const DEFAULT_ITER = 100_000;
const MAX_ITER = 10_000_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const DEFAULT_TIMEOUT_MS = 30_000;

function getSubtleCrypto() {
  const cryptoRef = globalThis.crypto;
  if (!cryptoRef || !cryptoRef.subtle) {
    throw new Error('sync-adapters: crypto.subtle is required (Chrome MV3 / Node >= 18)');
  }
  return cryptoRef;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToBase64(bytes) {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  if (typeof b64 !== 'string') throw new TypeError('sync-adapters: base64 value must be a string');
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function fnv1a32(bytes, seed) {
  let h = seed >>> 0;
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * 确定性 64-bit FNV-1a 校验和（16 位十六进制，用于变更检测与去重）。
 * @param {string} str
 * @returns {string}
 */
export function computeChecksum(str) {
  const bytes = encoder.encode(String(str ?? ''));
  const a = fnv1a32(bytes, 0x811c9dc5);
  const b = fnv1a32(bytes, 0x01000193);
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

async function deriveKey(passphrase, salt, iterations) {
  const cryptoRef = getSubtleCrypto();
  const material = await cryptoRef.subtle.importKey(
    'raw',
    encoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return cryptoRef.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * 使用 PBKDF2-SHA256 + AES-GCM-256 加密 JSON 数据为同步信封。
 * @param {unknown} obj
 * @param {string} passphrase
 */
export async function encryptEnvelope(obj, passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new TypeError('encryptEnvelope: passphrase must be a non-empty string');
  }
  const cryptoRef = getSubtleCrypto();
  const salt = cryptoRef.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = cryptoRef.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await deriveKey(passphrase, salt, DEFAULT_ITER);
  const plaintext = encoder.encode(JSON.stringify(obj));
  const ctBuf = await cryptoRef.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  return {
    alg: ENVELOPE_ALG,
    kdf: ENVELOPE_KDF,
    iter: DEFAULT_ITER,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(ctBuf)),
  };
}

/**
 * 解密同步信封；口令错误或密文被篡改时抛出异常。
 * @param {{alg:string,kdf:string,iter?:number,salt:string,iv:string,ct:string}} env
 * @param {string} passphrase
 */
export async function decryptEnvelope(env, passphrase) {
  if (!env || typeof env !== 'object') throw new TypeError('decryptEnvelope: envelope required');
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new TypeError('decryptEnvelope: passphrase must be a non-empty string');
  }
  if (env.alg !== ENVELOPE_ALG || env.kdf !== ENVELOPE_KDF) {
    throw new Error(`decryptEnvelope: unsupported envelope (alg=${env.alg}, kdf=${env.kdf})`);
  }
  const iterations = env.iter ?? DEFAULT_ITER;
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_ITER) {
    throw new Error(`decryptEnvelope: invalid iter=${iterations}`);
  }
  const cryptoRef = getSubtleCrypto();
  const salt = base64ToBytes(env.salt);
  const iv = base64ToBytes(env.iv);
  const ct = base64ToBytes(env.ct);
  const key = await deriveKey(passphrase, salt, iterations);
  const ptBuf = await cryptoRef.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return JSON.parse(decoder.decode(ptBuf));
}

function validateHttpUrl(rawUrl, context) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch (_) {
    throw new Error(`${context}: invalid URL`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`${context}: only http/https URLs are supported`);
  }
  return parsed.href;
}

async function httpRequest(url, opts = {}) {
  if (typeof fetch !== 'function') {
    throw new Error('sync-adapters: global fetch is required (Node >= 18 / Chrome MV3)');
  }
  const {
    method = 'GET',
    headers = {},
    body,
    timeout = DEFAULT_TIMEOUT_MS,
    expect = 'json',
    acceptStatus = [],
  } = opts;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let res;
  try {
    res = await fetch(url, { method, headers, body, signal: controller.signal });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`sync-adapters: timeout ${method} ${url}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok && !acceptStatus.includes(res.status)) {
    const text = await res.text().catch(() => '');
    const snippet = text ? ` — ${text.slice(0, 200)}` : '';
    throw new Error(`sync-adapters: HTTP ${res.status} ${res.statusText}${snippet}`);
  }

  if (expect === 'none' || expect === 'text') return res;
  return res.json();
}

function chunkString(str, size) {
  if (!Number.isInteger(size) || size <= 0) throw new Error('chunkString: size must be a positive int');
  const chars = Array.from(str);
  const out = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''));
  return out;
}

const HTML_ESCAPE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => HTML_ESCAPE[c]);
}
function unescapeHtml(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

class WebDAVAdapter {
  constructor(config = {}) {
    if (!config.url) throw new Error('webdav: config.url is required');
    this.url = validateHttpUrl(config.url, 'webdav');
    this.username = config.username ?? null;
    this.password = config.password ?? '';
    this.timeout = config.timeout ?? DEFAULT_TIMEOUT_MS;
  }

  _headers(extra = {}) {
    const headers = { ...extra };
    if (this.username != null) {
      const cred = `${this.username}:${this.password}`;
      headers.Authorization = 'Basic ' + bytesToBase64(encoder.encode(cred));
    }
    return headers;
  }

  async test() {
    const res = await httpRequest(this.url, {
      method: 'PROPFIND',
      headers: this._headers({ Depth: '0' }),
      body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',
      timeout: this.timeout,
      expect: 'none',
      acceptStatus: [404],
    });
    return { ok: true, status: res.status };
  }

  async push(payload, opts = {}) {
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    await httpRequest(this.url, {
      method: 'PUT',
      headers: this._headers({ 'Content-Type': 'application/json', ...(opts.headers || {}) }),
      body,
      timeout: opts.timeout ?? this.timeout,
      expect: 'none',
    });
    return { ok: true };
  }

  async pull(opts = {}) {
    const res = await httpRequest(this.url, {
      method: 'GET',
      headers: this._headers(),
      timeout: opts.timeout ?? this.timeout,
      expect: 'text',
      acceptStatus: opts.allowMissing ? [404] : [],
    });
    if (res.status === 404) return null;
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }
}

class GistAdapter {
  constructor(config = {}) {
    if (!config.token) throw new Error('gist: config.token is required');
    this.token = config.token;
    this.gistId = config.gistId || null;
    this.filename = config.filename || 'sync-envelope.json';
    this.description = config.description || 'sync-adapters envelope';
    this.isPublic = !!config.public;
    this.timeout = config.timeout ?? DEFAULT_TIMEOUT_MS;
  }

  _headers(extra = {}) {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...extra,
    };
  }

  async test() {
    if (this.gistId) {
      const data = await httpRequest(`https://api.github.com/gists/${this.gistId}`, {
        headers: this._headers(),
        timeout: this.timeout,
      });
      return { ok: true, gistId: data.id, files: Object.keys(data.files || {}) };
    }
    const user = await httpRequest('https://api.github.com/user', {
      headers: this._headers(),
      timeout: this.timeout,
    });
    return { ok: true, user: user.login };
  }

  async push(payload, opts = {}) {
    const content = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const files = { [opts.filename || this.filename]: { content } };

    if (this.gistId) {
      await httpRequest(`https://api.github.com/gists/${this.gistId}`, {
        method: 'PATCH',
        headers: this._headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ files, description: opts.description || this.description }),
        timeout: opts.timeout ?? this.timeout,
      });
      return { ok: true, gistId: this.gistId };
    }

    const data = await httpRequest('https://api.github.com/gists', {
      method: 'POST',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        files,
        description: opts.description || this.description,
        public: opts.public ?? this.isPublic,
      }),
      timeout: opts.timeout ?? this.timeout,
    });
    this.gistId = data.id;
    return { ok: true, gistId: data.id };
  }

  async pull(opts = {}) {
    if (!this.gistId) throw new Error('gist: gistId is required for pull()');
    const data = await httpRequest(`https://api.github.com/gists/${this.gistId}`, {
      headers: this._headers(),
      timeout: opts.timeout ?? this.timeout,
    });
    const file = data.files?.[opts.filename || this.filename];
    if (!file) return null;
    const text = file.truncated
      ? await httpRequest(file.raw_url, {
          headers: this._headers(),
          expect: 'text',
          timeout: opts.timeout ?? this.timeout,
        }).then((r) => r.text())
      : file.content;
    return text ? JSON.parse(text) : null;
  }
}

class NotionAdapter {
  constructor(config = {}) {
    if (!config.token) throw new Error('notion: config.token is required');
    if (!config.pageId) throw new Error('notion: config.pageId is required');
    this.token = config.token;
    this.pageId = config.pageId;
    this.language = config.language || 'json';
    this.timeout = config.timeout ?? DEFAULT_TIMEOUT_MS;
    this.maxChunk = 1900;
  }

  _headers(extra = {}) {
    return {
      Authorization: `Bearer ${this.token}`,
      'Notion-Version': '2022-06-28',
      'Content-Type': 'application/json',
      ...extra,
    };
  }

  async _listManagedBlocks() {
    const blocks = [];
    let cursor;
    do {
      const url = new URL(`https://api.notion.com/v1/blocks/${this.pageId}/children`);
      url.searchParams.set('page_size', '100');
      if (cursor) url.searchParams.set('start_cursor', cursor);
      const data = await httpRequest(url.toString(), {
        headers: this._headers(),
        timeout: this.timeout,
      });
      for (const b of data.results || []) {
        if (b.type === 'code' && b.code?.language === this.language) blocks.push(b);
      }
      cursor = data.has_more ? data.next_cursor : null;
    } while (cursor);
    return blocks;
  }

  async test() {
    const page = await httpRequest(`https://api.notion.com/v1/pages/${this.pageId}`, {
      headers: this._headers(),
      timeout: this.timeout,
    });
    return { ok: true, pageId: page.id };
  }

  async push(payload, opts = {}) {
    const content = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const existing = await this._listManagedBlocks();
    for (const b of existing) {
      await httpRequest(`https://api.notion.com/v1/blocks/${b.id}`, {
        method: 'DELETE',
        headers: this._headers(),
        timeout: this.timeout,
        expect: 'none',
      });
    }

    const chunks = chunkString(content, opts.chunkSize || this.maxChunk);
    const children = chunks.map((chunk) => ({
      object: 'block',
      type: 'code',
      code: {
        language: this.language,
        rich_text: [{ type: 'text', text: { content: chunk } }],
      },
    }));

    for (let i = 0; i < children.length; i += 100) {
      await httpRequest(`https://api.notion.com/v1/blocks/${this.pageId}/children`, {
        method: 'PATCH',
        headers: this._headers(),
        body: JSON.stringify({ children: children.slice(i, i + 100) }),
        timeout: this.timeout,
        expect: 'none',
      });
    }
    return { ok: true, chunks: chunks.length };
  }

  async pull() {
    const blocks = await this._listManagedBlocks();
    if (blocks.length === 0) return null;
    const text = blocks
      .map((b) => (b.code.rich_text || []).map((rt) => rt.plain_text || rt.text?.content || '').join(''))
      .join('');
    return text ? JSON.parse(text) : null;
  }
}

class ReadwiseAdapter {
  constructor(config = {}) {
    if (!config.token) throw new Error('readwise: config.token is required');
    this.token = config.token;
    this.baseUrl = validateHttpUrl(config.baseUrl || 'https://readwise.io/api', 'readwise').replace(/\/$/, '');
    this.tag = config.tag || 'sync-adapters';
    this.title = config.title || 'sync-envelope';
    this.timeout = config.timeout ?? DEFAULT_TIMEOUT_MS;
  }

  _headers(extra = {}) {
    return {
      Authorization: `Token ${this.token}`,
      'Content-Type': 'application/json',
      ...extra,
    };
  }

  async test() {
    const res = await httpRequest(`${this.baseUrl}/v2/auth/`, {
      headers: this._headers(),
      timeout: this.timeout,
      expect: 'none',
      acceptStatus: [204],
    });
    return { ok: true, status: res.status };
  }

  async push(payload, opts = {}) {
    const content = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const body = {
      url: opts.url || `https://sync.invalid/${computeChecksum(content)}`,
      title: opts.title || this.title,
      html: `<pre>${escapeHtml(content)}</pre>`,
      should_clean_html: false,
      tags: [opts.tag || this.tag],
    };
    const data = await httpRequest(`${this.baseUrl}/v3/save/`, {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify(body),
      timeout: opts.timeout ?? this.timeout,
    });
    return { ok: true, id: data.id || null };
  }

  async pull(opts = {}) {
    const url = new URL(`${this.baseUrl}/v3/list/`);
    url.searchParams.set('tag', opts.tag || this.tag);
    url.searchParams.set('limit', String(opts.limit || 1));
    const data = await httpRequest(url.toString(), {
      headers: this._headers(),
      timeout: opts.timeout ?? this.timeout,
    });
    const doc = (data.results || [])[0];
    if (!doc) return null;
    const html = doc.html_content || '';
    const match = html.match(/<pre[^>]*>([\s\S]*?)<\/pre>/);
    const text = match ? unescapeHtml(match[1]) : html;
    return text ? JSON.parse(text) : null;
  }
}

const ADAPTER_CTORS = {
  webdav: WebDAVAdapter,
  gist: GistAdapter,
  notion: NotionAdapter,
  readwise: ReadwiseAdapter,
};

/**
 * 创建指定类型的云端同步适配器实例。
 * @param {'webdav'|'gist'|'notion'|'readwise'} type
 * @param {object} config
 */
export function createSyncAdapter(type, config) {
  const Ctor = ADAPTER_CTORS[type];
  if (!Ctor) {
    throw new Error(
      `createSyncAdapter: unknown type "${type}" (expected one of ${ADAPTER_TYPES.join(', ')})`,
    );
  }
  return new Ctor(config);
}
