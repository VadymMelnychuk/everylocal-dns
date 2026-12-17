import dgram from 'node:dgram';
import net from 'node:net';
import packet from 'dns-packet';

const AA = packet.AUTHORITATIVE_ANSWER;
const NXDOMAIN = 3, SERVFAIL = 2, REFUSED = 5;
const TTL = 30;

/**
 * Ordinary DNS for Tailscale split DNS. Authoritative for "local" and the alternative domain,
 * refuses everything else, so it is never an open resolver.
 *
 * The SOA for "local" is essential: for <name>.local Apple devices first ask the DNS server for
 * it, and only if it exists do they send the real query there as well as to mDNS.
 * nss-mdns on Linux applies a similar check.
 */
export class Dns {
  constructor(cfg, store, mdns) {
    Object.assign(this, { cfg, store, mdns });
    this.zones = ['local', cfg.altDomain].filter(Boolean);
  }

  async start() {
    const { ip, dnsPort } = this.cfg;
    const udp = dgram.createSocket('udp4');
    udp.on('message', async (buf, from) => {
      const reply = await this.#handle(buf);
      if (reply) udp.send(packet.encode(reply), from.port, from.address, () => {});
    });
    const tcp = net.createServer((c) => {
      let acc = Buffer.alloc(0);
      c.setTimeout(5000, () => c.destroy());
      c.on('error', () => {});
      c.on('data', async (d) => {
        acc = Buffer.concat([acc, d]);
        while (acc.length >= 2 && acc.length >= 2 + acc.readUInt16BE(0)) {
          const end = 2 + acc.readUInt16BE(0);
          const body = acc.subarray(2, end);
          acc = acc.subarray(end);
          const reply = await this.#handle(body);
          if (reply && !c.destroyed) c.write(packet.streamEncode(reply));
        }
      });
    });
    await Promise.all([
      new Promise((ok, fail) => { udp.once('error', fail); udp.bind(dnsPort, ip, ok); }),
      new Promise((ok, fail) => { tcp.once('error', fail); tcp.listen(dnsPort, ip, ok); }),
    ]);
    for (const s of [udp, tcp]) {
      s.removeAllListeners('error');
      s.on('error', (e) => console.error('DNS:', e.message));
    }
  }

  async #handle(buf) {
    let msg;
    try { msg = packet.decode(buf); } catch { return null; }
    const q = msg.questions[0];
    if (msg.type !== 'query' || !q) return null;
    const reply = (rcode, extra = {}) => ({
      type: 'response', id: msg.id, questions: [q],
      flags: rcode | (rcode === REFUSED ? 0 : AA) | (msg.flags & packet.RECURSION_DESIRED),
      additionals: msg.additionals.some((r) => r.type === 'OPT')
        ? [{ type: 'OPT', name: '.', udpPayloadSize: 1232, flags: 0, options: [] }] : [],
      ...extra,
    });
    try { return await this.#answer(q, reply); } catch (e) {
      console.error('DNS:', q.name, e.message);
      return reply(SERVFAIL);
    }
  }

  async #answer(q, reply) {
    const qname = q.name.toLowerCase().replace(/\.$/, '');
    const zone = this.zones.find((z) => qname === z || qname.endsWith(`.${z}`));
    if (!zone) return reply(REFUSED);

    const soa = {
      name: zone, type: 'SOA', ttl: TTL,
      data: { mname: `ns.${zone}`, rname: `admin.${zone}`, serial: 1, refresh: 3600, retry: 600, expire: 86400, minimum: 5 },
    };
    const none = { authorities: [soa] };
    if (qname === zone) {
      if (q.type === 'SOA') return reply(0, { answers: [soa] });
      if (q.type === 'NS') return reply(0, { answers: [{ name: zone, type: 'NS', ttl: TTL, data: `ns.${zone}` }] });
      return reply(0, none);
    }

    const label = qname.slice(0, -zone.length - 1);
    if (label.includes('.') || label.startsWith('_')) return reply(NXDOMAIN, none);
    const ip = label === 'ns' ? this.cfg.ip : this.store.addressOf(label) ?? await this.mdns.lookup(label);
    if (!ip) return reply(NXDOMAIN, none);
    if (q.type !== 'A' && q.type !== 'ANY') return reply(0, none);
    return reply(0, { answers: [{ name: q.name, type: 'A', ttl: TTL, data: ip }] });
  }
}
