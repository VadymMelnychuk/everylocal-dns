import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import net from 'node:net';
import fs from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { UserError } from './store.js';

const PAGE = fs.readFileSync(new URL('./ui.html', import.meta.url), 'utf8');
const HOP = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer'];
const sha = (s) => createHash('sha256').update(s).digest();
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** 'uk' when the client prefers Ukrainian (the UI sends its choice), otherwise 'en'. */
const langOf = (req) => (/^\s*uk\b/i.test(req.headers['accept-language'] ?? '') ? 'uk' : 'en');

const message = (lang, title, text, link) => `<!doctype html><html lang="${lang}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light dark">
<title>${esc(title)}</title><body style="font:17px/1.5 system-ui;max-width:34rem;margin:18vh auto;padding:0 1.25rem">
<h1 style="font-size:1.5rem">${esc(title)}</h1><p>${esc(text)}</p>
<p><a href="${esc(link)}">${lang === 'uk' ? 'Відкрити список імен' : 'Open the list of names'}</a></p>`;

export class Http {
  #contexts = new Map();

  constructor(cfg, store, mdns, ca = null) {
    Object.assign(this, { cfg, store, mdns, ca });
    this.port = cfg.httpPort === 80 ? '' : `:${cfg.httpPort}`;
    this.httpsPortSuffix = cfg.httpsPort === 443 ? '' : `:${cfg.httpsPort}`;
    this.uiUrl = `http://${cfg.uiName}.local${this.port}/`;
    this.https = false;
  }

  async start() {
    const handle = (req, res) => {
      this.#route(req, res).catch((e) => {
        if (!(e instanceof UserError)) console.error('HTTP:', e);
        const text = e instanceof UserError ? e : new UserError({ uk: 'Внутрішня помилка', en: 'Internal error' }, 500);
        if (!res.headersSent) this.#json(res, text.status, { error: text.in(langOf(req)) });
      });
    };
    const listen = (server, port) => {
      server.requestTimeout = 0; // long uploads through the proxy
      server.on('upgrade', (req, socket, head) => this.#upgrade(req, socket, head));
      return new Promise((ok, fail) => {
        server.once('error', fail);
        server.listen(port, this.cfg.ip, ok);
      });
    };
    await listen(http.createServer(handle), this.cfg.httpPort);
    if (!this.ca) return;
    const secure = https.createServer({
      SNICallback: (servername, done) => done(null, this.#context(servername)),
      ...this.ca.leaf(this.#sans(this.cfg.uiName, true)), // clients that send no SNI, e.g. https://<IP>
    }, handle);
    // HTTPS is a bonus: if its port is taken, names, DNS and plain HTTP still work.
    try {
      await listen(secure, this.cfg.httpsPort);
      this.https = true;
    } catch (e) {
      console.error(`HTTPS off: port ${this.cfg.httpsPort} on ${this.cfg.ip} is taken (${e.code ?? e.message}).`);
    }
  }

  /** Certificate names for a label: name.local, name.<alt>, plus the IP for the UI. */
  #sans(label, withIp = false) {
    return [`${label}.local`, ...(this.cfg.altDomain ? [`${label}.${this.cfg.altDomain}`] : []), ...(withIp ? [this.cfg.ip] : [])];
  }

  /** TLS context for an SNI name: a certificate only for our own names, the UI one otherwise. */
  #context(servername) {
    const label = this.#labelOf(servername ?? '');
    const ours = label && label !== this.cfg.uiName && this.store.get(label);
    const sans = ours ? this.#sans(label) : this.#sans(this.cfg.uiName, true);
    const leaf = this.ca.leaf(sans);
    const id = sans.join(',');
    const hit = this.#contexts.get(id);
    if (hit?.leaf === leaf) return hit.context;
    const context = tls.createSecureContext(leaf);
    this.#contexts.set(id, { leaf, context });
    return context;
  }

  /** Host header -> bare label; '' when the request came to the IP itself. */
  #label(req) { return this.#labelOf(req.headers.host ?? ''); }

  #labelOf(raw) {
    const host = raw.toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
    if (host === this.cfg.ip) return '';
    for (const zone of ['local', this.cfg.altDomain]) {
      if (zone && host.endsWith(`.${zone}`)) return host.slice(0, -zone.length - 1);
    }
    return host;
  }

  async #route(req, res) {
    const name = this.#label(req);
    if (name === '' || name === this.cfg.uiName) return this.#ui(req, res);
    const entry = this.store.get(name);
    if (entry?.kind === 'site') return this.#proxy(entry, req, res);
    const host = req.headers.host ?? '';
    this.#html(res, 404, langOf(req) === 'uk'
      ? message('uk', 'Такого імені немає', `${host} ще не додано.`, this.uiUrl)
      : message('en', 'No such name', `${host} has not been added yet.`, this.uiUrl));
  }

  // ---- proxy ----

  #forward(entry, req, upgrade) {
    const url = new URL(entry.target);
    const headers = { ...req.headers };
    for (const h of HOP) if (!(upgrade && (h === 'connection' || h === 'upgrade')) ) delete headers[h];
    if (req.headers['transfer-encoding']) headers['transfer-encoding'] = 'chunked';
    const from = req.socket.remoteAddress;
    headers['x-forwarded-for'] = [req.headers['x-forwarded-for'], from].filter(Boolean).join(', ');
    headers['x-forwarded-host'] = req.headers.host;
    headers['x-forwarded-proto'] = req.socket.encrypted ? 'https' : 'http';
    const lib = url.protocol === 'https:' ? https : http;
    return lib.request({
      host: url.hostname, port: url.port || undefined, method: req.method, path: req.url, headers,
      agent: false, rejectUnauthorized: false, // LAN devices use self-signed certificates
    });
  }

  #proxy(entry, req, res) {
    const out = this.#forward(entry, req, false);
    out.on('response', (r) => {
      const headers = { ...r.headers };
      for (const h of HOP) delete headers[h];
      res.writeHead(r.statusCode, r.statusMessage, headers);
      r.pipe(res);
      r.on('error', () => res.destroy());
    });
    out.on('error', (e) => {
      if (res.headersSent) return res.destroy();
      const why = `${entry.target}: ${e.code ?? e.message}`;
      this.#html(res, 502, langOf(req) === 'uk'
        ? message('uk', `${entry.name} не відповідає`, why, this.uiUrl)
        : message('en', `${entry.name} is not responding`, why, this.uiUrl));
    });
    res.on('close', () => out.destroy());
    req.pipe(out);
  }

  #upgrade(req, socket, head) {
    socket.on('error', () => {});
    const entry = this.store.get(this.#label(req));
    if (entry?.kind !== 'site') return socket.destroy();
    const out = this.#forward(entry, req, true);
    const writeHead = (r) => {
      const lines = [`HTTP/1.1 ${r.statusCode} ${r.statusMessage}`];
      for (let i = 0; i < r.rawHeaders.length; i += 2) lines.push(`${r.rawHeaders[i]}: ${r.rawHeaders[i + 1]}`);
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    };
    out.on('upgrade', (r, upstream, upHead) => {
      writeHead(r);
      if (upHead.length) socket.write(upHead);
      if (head.length) upstream.write(head);
      socket.setTimeout(0);
      upstream.on('error', () => socket.destroy());
      upstream.on('close', () => socket.destroy());
      socket.on('close', () => upstream.destroy());
      upstream.pipe(socket).pipe(upstream);
    });
    out.on('response', (r) => { // the app refused the upgrade
      socket.end(`HTTP/1.1 ${r.statusCode} ${r.statusMessage}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      r.resume();
    });
    out.on('error', () => socket.destroy());
    out.end();
  }

  // ---- UI ----

  #html(res, status, body) {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
  }

  #json(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  #authorized(req) {
    if (!this.cfg.uiPassword) return true;
    const [, b64 = ''] = (req.headers.authorization ?? '').split(' ');
    const password = Buffer.from(b64, 'base64').toString().replace(/^[^:]*:/, '');
    return timingSafeEqual(sha(password), sha(this.cfg.uiPassword));
  }

  // Changes go only through PUT and DELETE: a foreign site cannot send those without a CORS
  // preflight, which this server never approves.
  async #ui(req, res) {
    const path = new URL(req.url, 'http://x').pathname;
    if (req.method === 'GET' && path === '/ca.crt' && this.ca) { // public by nature, so no password
      res.writeHead(200, {
        'content-type': 'application/x-x509-ca-cert',
        'content-disposition': 'attachment; filename="everylocal-dns-ca.crt"',
        'cache-control': 'no-store',
      });
      return res.end(this.ca.pem);
    }
    if (!this.#authorized(req)) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="everylocal-dns", charset="UTF-8"' });
      return res.end();
    }
    const { pathname } = new URL(req.url, 'http://x');
    if (req.method === 'GET' && pathname === '/') return this.#html(res, 200, PAGE);
    if (req.method === 'GET' && pathname === '/api/names') return this.#json(res, 200, await this.#state());

    const name = pathname.match(/^\/api\/names\/([^/]+)$/)?.[1];
    if (name && req.method === 'PUT') return this.#json(res, 200, await this.#save(decodeURIComponent(name), await readJson(req)));
    if (name && req.method === 'DELETE') {
      const ip = this.store.addressOf(name);
      if (!this.store.delete(name)) throw new UserError({ uk: 'Такого імені немає.', en: 'No such name.' }, 404);
      this.mdns.goodbye(name, ip);
      return this.#json(res, 200, {});
    }
    throw new UserError({ uk: 'Не знайдено.', en: 'Not found.' }, 404);
  }

  async #save(name, body) {
    const entry = this.store.parse({ ...body, name });
    const ip = entry.kind === 'host' ? entry.target : this.cfg.ip;
    if (!this.store.get(entry.name)) {
      const owner = await this.mdns.lookup(entry.name);
      if (owner && owner !== ip) {
        throw new UserError({ uk: `${entry.name}.local уже належить пристрою ${owner}.`, en: `${entry.name}.local already belongs to ${owner}.` }, 409);
      }
    }
    this.store.put(entry);
    this.mdns.announce(entry.name);
    return entry;
  }

  async #state() {
    const names = await Promise.all(this.store.list().map(async (e) =>
      ({ ...e, up: e.kind === 'site' ? await isOpen(e.target) : null })));
    const tlsInfo = this.https ? { port: this.httpsPortSuffix, fingerprint: this.ca.fingerprint, sha1: this.ca.sha1 } : null;
    return { names, ip: this.cfg.ip, subnet: this.cfg.subnet, port: this.port, altDomain: this.cfg.altDomain, https: tlsInfo };
  }
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) throw new UserError({ uk: 'Завеликий запит.', en: 'Request too large.' }, 413);
  }
  try { return JSON.parse(raw); } catch { throw new UserError({ uk: 'Некоректний JSON.', en: 'Invalid JSON.' }); }
}

function isOpen(target) {
  const url = new URL(target);
  return new Promise((done) => {
    const s = net.connect({ host: url.hostname, port: +(url.port || (url.protocol === 'https:' ? 443 : 80)) });
    const end = (ok) => { s.destroy(); done(ok); };
    s.setTimeout(800, () => end(false));
    s.on('connect', () => end(true)).on('error', () => end(false));
  });
}
