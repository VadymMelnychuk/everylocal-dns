import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** An error the user can fix. `text` is { en, uk }; the HTTP layer picks the language. */
export class UserError extends Error {
  constructor(text, status = 400) { super(text.en); this.text = text; this.status = status; }
  in(lang) { return this.text[lang] ?? this.text.en; }
}

/**
 * Names and where they lead. Two kinds:
 *   site: name -> this machine, the proxy forwards to target (the port disappears)
 *   host: name -> target IP directly (ssh, smb, printers)
 */
export class Store {
  #entries = new Map();

  constructor(cfg) {
    this.cfg = cfg;
    if (fs.existsSync(cfg.dataFile)) {
      for (const e of JSON.parse(fs.readFileSync(cfg.dataFile, 'utf8'))) this.#entries.set(e.name, e);
    }
  }

  list() { return [...this.#entries.values()].sort((a, b) => a.name.localeCompare(b.name)); }
  get(name) { return this.#entries.get(name); }
  names() { return [this.cfg.uiName, ...this.#entries.keys()]; }

  /** IP to publish for a bare label, or undefined when the name is not ours. */
  addressOf(name) {
    if (name === this.cfg.uiName) return this.cfg.ip;
    const e = this.#entries.get(name);
    return e && (e.kind === 'host' ? e.target : this.cfg.ip);
  }

  parse({ name, kind, target }) {
    name = String(name ?? '').trim().toLowerCase().replace(/\.(local|lan)\.?$/, '');
    target = String(target ?? '').trim();
    if (!LABEL.test(name)) throw new UserError({ uk: 'Ім’я: латинські літери, цифри й дефіс, без крапок.', en: 'Name: Latin letters, digits and hyphens, no dots.' });
    if (name === this.cfg.uiName) throw new UserError({ uk: `${name}.local зайняте цим інтерфейсом.`, en: `${name}.local is taken by this interface.` });
    if (kind === 'host') {
      if (!net.isIPv4(target)) throw new UserError({ uk: 'Для пристрою потрібна IPv4-адреса без порту.', en: 'A device needs an IPv4 address without a port.' });
      return { name, kind, target };
    }
    return { name, kind: 'site', target: this.#parseUrl(target) };
  }

  #parseUrl(raw) {
    if (/^\d{1,5}$/.test(raw)) raw = `${this.cfg.ip}:${raw}`;
    if (!/^[a-z]+:\/\//i.test(raw)) raw = `http://${raw}`;
    let url;
    try { url = new URL(raw); } catch { throw new UserError({ uk: 'Не розумію адресу. Приклад: 192.168.1.20:8080', en: 'Cannot read this address. Example: 192.168.1.20:8080' }); }
    if (!['http:', 'https:'].includes(url.protocol)) throw new UserError({ uk: 'Підтримуються лише http і https.', en: 'Only http and https are supported.' });
    if (url.pathname !== '/' || url.search || url.username) throw new UserError({ uk: 'Вкажи лише адресу й порт, без шляху.', en: 'Give only the address and port, no path.' });
    if (url.hostname.endsWith('.local')) throw new UserError({ uk: 'Ціль задай IP-адресою, не .local-іменем.', en: 'Use an IP address as the target, not a .local name.' });
    const port = +(url.port || (url.protocol === 'https:' ? 443 : 80));
    const self = [this.cfg.ip, 'localhost', '127.0.0.1'].includes(url.hostname);
    if (self && (port === this.cfg.httpPort || port === this.cfg.httpsPort)) throw new UserError({
      uk: 'Це адреса самого проксі, вийшла б петля. Щоб ім’я просто вело на цю машину, вибери «Пристрій за IP».',
      en: 'This is the proxy itself, it would loop. To point the name at this machine, choose “Device by IP”.',
    });
    return url.origin;
  }

  put(entry) { this.#entries.set(entry.name, entry); this.#save(); }
  delete(name) { const had = this.#entries.delete(name); if (had) this.#save(); return had; }

  #save() {
    const file = this.cfg.dataFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(this.list(), null, 2));
    fs.renameSync(`${file}.tmp`, file);
  }
}
