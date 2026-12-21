import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';

/*
 * A local certificate authority. It is created once in the data folder and then signs a
 * certificate for every name on the fly, so https://name.local is trusted wherever the
 * root certificate is installed.
 *
 * The root is name-constrained: it can only vouch for names under the served domains and
 * for private IP addresses. Even with the key stolen, it cannot impersonate a public site.
 * Node can read certificates but not write them, hence the small DER encoder below.
 */

// ---- DER ----

function len(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (; n > 0; n >>= 8) bytes.unshift(n & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p))));
  return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
};
const seq = (...parts) => tlv(0x30, ...parts);
const set = (...parts) => tlv(0x31, ...parts);
const ctx = (n, ...parts) => tlv(0xa0 | n, ...parts); // [n] constructed
const bool = (v) => tlv(0x01, [v ? 0xff : 0]);
const octets = (b) => tlv(0x04, b);
const bits = (b, unused = 0) => tlv(0x03, [unused], b);
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));

function int(b) {
  if (typeof b === 'number') b = Buffer.from([b]);
  let i = 0;
  while (i < b.length - 1 && b[i] === 0 && !(b[i + 1] & 0x80)) i++;
  b = b.subarray(i);
  return tlv(0x02, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
}

function oid(s) {
  const [a, b, ...rest] = s.split('.').map(Number);
  const out = [40 * a + b];
  for (let n of rest) {
    const chunk = [n & 0x7f];
    for (n >>= 7; n > 0; n >>= 7) chunk.unshift(0x80 | (n & 0x7f));
    out.push(...chunk);
  }
  return tlv(0x06, out);
}

function time(d) {
  const p = (n) => String(n).padStart(2, '0');
  const s = `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  const y = d.getUTCFullYear();
  return y < 2050 ? tlv(0x17, Buffer.from(`${p(y % 100)}${s}`)) : tlv(0x18, Buffer.from(`${y}${s}`));
}

const OID = {
  cn: '2.5.4.3', org: '2.5.4.10', ecdsaSha256: '1.2.840.10045.4.3.2',
  basic: '2.5.29.19', keyUsage: '2.5.29.15', extKeyUsage: '2.5.29.37', san: '2.5.29.17',
  ski: '2.5.29.14', aki: '2.5.29.35', nameConstraints: '2.5.29.30', serverAuth: '1.3.6.1.5.5.7.3.1',
};

const name = (cn) => seq(set(seq(oid(OID.org), utf8('everylocal-dns'))), set(seq(oid(OID.cn), utf8(cn))));
const ext = (id, critical, value) => seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));
const dnsName = (s) => tlv(0x82, Buffer.from(s, 'ascii'));
const ipAddr = (ip) => tlv(0x87, Buffer.from(ip.split('.').map(Number)));
const keyId = (spki) => createHash('sha1').update(spki).digest();

// Private ranges the root may vouch for; Tailscale addresses (100.64/10) included.
const PRIVATE = [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10], ['127.0.0.0', 8]];
const mask = (bitsN) => [24, 16, 8, 0].map((s) => ((0xffffffff << (32 - bitsN)) >>> s) & 255);

function certificate({ subject, issuer, spki, signer, issuerSpki, days, ca, sans = [], domains = [] }) {
  const now = Date.now();
  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  const exts = [
    ext(OID.basic, true, ca ? seq(bool(true), int(0)) : seq()),
    // CA: keyCertSign + cRLSign; leaf: digitalSignature.
    ext(OID.keyUsage, true, ca ? bits(Buffer.from([0x06]), 1) : bits(Buffer.from([0x80]), 7)),
    ext(OID.ski, false, octets(keyId(spki))),
    ext(OID.aki, false, seq(tlv(0x80, keyId(issuerSpki)))),
  ];
  if (ca) {
    const subtree = (base) => seq(base);
    const ips = PRIVATE.map(([ip, n]) => tlv(0x87, Buffer.from([...ip.split('.').map(Number), ...mask(n)])));
    exts.push(ext(OID.nameConstraints, true, seq(ctx(0, ...domains.map((d) => subtree(dnsName(d))), ...ips.map(subtree)))));
  } else {
    exts.push(ext(OID.extKeyUsage, false, seq(oid(OID.serverAuth))));
    exts.push(ext(OID.san, false, seq(...sans.map((s) => (net.isIPv4(s) ? ipAddr(s) : dnsName(s))))));
  }
  const algorithm = seq(oid(OID.ecdsaSha256));
  const tbs = seq(
    ctx(0, int(2)), int(serial), algorithm, name(issuer),
    seq(time(new Date(now - 3600_000)), time(new Date(now + days * 86400_000))),
    name(subject), spki, ctx(3, seq(...exts)),
  );
  const der = seq(tbs, algorithm, bits(sign('sha256', tbs, signer)));
  return `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
}

const newKey = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
const spkiOf = (key) => createPublicKey(key).export({ type: 'spki', format: 'der' });

const LEAF_DAYS = 397; // within both Apple's 825-day rule for private roots and the 398-day public one
const CA_DAYS = 3650;

export class CA {
  #leafKey = newKey();
  #cache = new Map();

  /** Loads the root from `dir`, creating it on first start. `domains`: e.g. ['local', 'lan']. */
  constructor({ dir, domains, label }) {
    const keyFile = path.join(dir, 'ca.key');
    const certFile = path.join(dir, 'ca.crt');
    if (fs.existsSync(keyFile) && fs.existsSync(certFile)) {
      this.key = createPrivateKey(fs.readFileSync(keyFile));
      this.pem = fs.readFileSync(certFile, 'utf8');
    } else {
      this.key = newKey();
      const spki = spkiOf(this.key);
      const cn = `everylocal-dns CA ${label} ${new Date().toISOString().slice(0, 10)}`;
      this.pem = certificate({ subject: cn, issuer: cn, spki, issuerSpki: spki, signer: this.key, days: CA_DAYS, ca: true, domains });
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(keyFile, this.key.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
      fs.writeFileSync(certFile, this.pem);
    }
    this.cert = new X509Certificate(this.pem);
    this.subject = this.cert.subject.match(/CN=(.*)/)?.[1] ?? '';
    this.fingerprint = this.cert.fingerprint256;
    this.sha1 = this.cert.fingerprint; // what Windows shows as the thumbprint
  }

  /** PEM key and certificate for these names (DNS names and IPv4), cached until close to expiry. */
  leaf(sans) {
    const id = sans.join(',');
    const hit = this.#cache.get(id);
    if (hit && hit.until > Date.now()) return hit;
    const cert = certificate({
      subject: sans[0], issuer: this.subject, spki: spkiOf(this.#leafKey), issuerSpki: spkiOf(this.key),
      signer: this.key, days: LEAF_DAYS, ca: false, sans,
    });
    const entry = { key: this.#leafKey.export({ type: 'pkcs8', format: 'pem' }), cert: cert + this.pem, until: Date.now() + (LEAF_DAYS - 30) * 86400_000 };
    this.#cache.set(id, entry);
    return entry;
  }
}
