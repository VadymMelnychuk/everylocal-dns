import dgram from 'node:dgram';
import packet from 'dns-packet';

const GROUP = '224.0.0.251';
const PORT = 5353;
const TTL = 120;
const AA = packet.AUTHORITATIVE_ANSWER;

const labelOf = (fqdn) => fqdn.toLowerCase().match(/^([^.]+)\.local$/)?.[1];
const isQU = (cls) => cls === 'UNKNOWN_32769'; // class IN with the "unicast response" bit

/**
 * mDNS responder (RFC 6762) for the names in the store, plus a resolver for everyone else's
 * .local names, which the unicast DNS server uses to carry them through Tailscale.
 * Shares port 5353 with avahi or another mDNS container.
 */
export class Mdns {
  #pending = new Map();
  #cache = new Map();

  constructor(cfg, store) { this.cfg = cfg; this.store = store; }

  async start() {
    const s = this.socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    s.on('message', (buf, from) => this.#onMessage(buf, from));
    // Binding to the group address keeps us from stealing unicast packets meant for avahi.
    await new Promise((ok, fail) => { s.once('error', fail); s.bind(PORT, GROUP, ok); });
    s.removeAllListeners('error');
    s.on('error', (e) => console.error('mDNS:', e.message));
    s.addMembership(GROUP, this.cfg.ip);
    s.setMulticastInterface(this.cfg.ip);
    s.setMulticastTTL(255);
    s.setMulticastLoopback(true);
    this.store.names().forEach((n) => this.announce(n));
  }

  #records(name, ip, { ttl = TTL, flush = true } = {}) {
    const fqdn = `${name}.local`;
    return {
      a: { name: fqdn, type: 'A', ttl, flush, data: ip },
      // "There is only an A record": without it clients wait several seconds for AAAA.
      nsec: { name: fqdn, type: 'NSEC', ttl, flush, data: { nextDomain: fqdn, rrtypes: ['A'] } },
    };
  }

  #send(msg, to = { address: GROUP, port: PORT }) {
    this.socket.send(packet.encode(msg), to.port, to.address, (e) => e && console.error('mDNS send:', e.message));
  }

  announce(name) {
    for (const delay of [0, 1000, 3000]) {
      setTimeout(() => {
        const ip = this.store.addressOf(name);
        if (!ip) return;
        const { a, nsec } = this.#records(name, ip);
        this.#send({ type: 'response', flags: AA, answers: [a], additionals: [nsec] });
      }, delay).unref();
    }
  }

  goodbye(name, ip) {
    this.#send({ type: 'response', flags: AA, answers: [this.#records(name, ip, { ttl: 0 }).a] });
  }

  async stop() {
    for (const n of this.store.names()) this.goodbye(n, this.store.addressOf(n));
    await new Promise((r) => setTimeout(r, 150));
  }

  #onMessage(buf, from) {
    if (!this.cfg.inLan(from.address)) return; // docker bridges and other interfaces
    let msg;
    try { msg = packet.decode(buf); } catch { return; }
    if (msg.type === 'response') this.#onResponse(msg);
    else this.#onQuery(msg, from);
  }

  #onQuery(msg, from) {
    // One-shot resolvers (Android among them) ask from a random port and expect a plain DNS reply.
    const legacy = from.port !== PORT;
    const answers = [], additionals = [], authorities = [];
    let unicast = legacy;

    for (const q of msg.questions) {
      const name = labelOf(q.name);
      const ip = name && this.store.addressOf(name);
      if (!ip) continue;
      const { a, nsec } = this.#records(name, ip, legacy ? { ttl: 10, flush: false } : {});
      if (q.type === 'A' || q.type === 'ANY') {
        const known = msg.answers.some((r) =>
          r.type === 'A' && labelOf(r.name) === name && r.data === ip && r.ttl >= TTL / 2);
        if (!known || legacy) { answers.push(a); additionals.push(nsec); }
      } else {
        (legacy ? authorities : answers).push(nsec);
      }
      if (isQU(q.class)) unicast = true;
    }
    if (!answers.length && !authorities.length) return;

    this.#send({
      type: 'response', flags: AA, answers, additionals, authorities,
      ...(legacy && { id: msg.id, questions: msg.questions.map((q) => ({ ...q, class: 'IN' })) }),
    }, unicast ? from : undefined);
  }

  #onResponse(msg) {
    const found = new Map();
    for (const r of [...msg.answers, ...msg.additionals]) {
      const name = r.type === 'A' && r.ttl > 0 && labelOf(r.name);
      if (!name || !this.#pending.has(name)) continue;
      // Machines with Docker announce bridge addresses too; only the LAN one is useful.
      if (!found.has(name) || this.cfg.inLan(r.data)) found.set(name, r);
    }
    for (const [name, r] of found) this.#pending.get(name).resolve(r.data, Math.min(r.ttl, 60));
  }

  /** Asks the LAN who owns <name>.local. Resolves to an IP or null. */
  lookup(name) {
    const hit = this.#cache.get(name);
    if (hit && hit.until > Date.now()) return Promise.resolve(hit.ip);
    if (this.#pending.has(name)) return this.#pending.get(name).promise;

    const p = {};
    p.promise = new Promise((done) => {
      const ask = () => this.#send({ type: 'query', questions: [{ name: `${name}.local`, type: 'A' }] });
      const timers = [setTimeout(ask, 300), setTimeout(ask, 900), setTimeout(() => p.resolve(null, 5), 1600)];
      p.resolve = (ip, ttl) => {
        timers.forEach(clearTimeout);
        this.#pending.delete(name);
        if (this.#cache.size > 1000) this.#cache.clear();
        this.#cache.set(name, { ip, until: Date.now() + ttl * 1000 });
        done(ip);
      };
      ask();
    });
    this.#pending.set(name, p);
    return p.promise;
  }
}
