// DNS, proxy and UI on loopback. mDNS needs a real multicast network, so here it is a stub.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import packet from 'dns-packet';
import { Store } from '../src/store.js';
import { Dns } from '../src/dns.js';
import { Http } from '../src/http.js';
import { CA } from '../src/ca.js';

const ip = '127.0.0.1';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'everylocal-dns-'));
const cfg = {
  ip, httpPort: 18080, httpsPort: 18443, dnsPort: 18053, uiName: 'dns', altDomain: 'lan', uiPassword: '',
  dataFile: path.join(dir, 'names.json'),
};
const mdns = { announce() {}, goodbye() {}, lookup: async (n) => (n === 'homeassistant' ? '192.168.1.30' : null) };
const store = new Store(cfg);
const ca = new CA({ dir, domains: ['local', 'lan'], label: 'test' });
let app, appPort;

function ask(name, type = 'A') {
  return new Promise((ok, fail) => {
    const s = dgram.createSocket('udp4');
    const timer = setTimeout(() => { s.close(); fail(new Error('timeout')); }, 2000);
    s.on('message', (m) => { clearTimeout(timer); s.close(); ok(packet.decode(m)); });
    s.send(packet.encode({ type: 'query', id: 1, questions: [{ name, type }] }), cfg.dnsPort, ip);
  });
}

// fetch() forbids setting Host, so use http.request.
function call(host, method = 'GET', url = '/', body, headers = {}) {
  return new Promise((ok, fail) => {
    const r = http.request({ host: ip, port: cfg.httpPort, method, path: url, headers: { host, ...headers }, agent: false }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; }).on('end', () => ok({ status: res.statusCode, text }));
    });
    r.on('error', fail);
    r.end(body && JSON.stringify(body));
  });
}

before(async () => {
  app = http.createServer((q, r) => r.end(`app ${q.headers.host} ${q.headers['x-forwarded-proto']}`));
  await new Promise((ok) => app.listen(0, ip, ok));
  appPort = app.address().port;
  await new Dns(cfg, store, mdns).start();
  await new Http(cfg, store, mdns, ca).start();
});
after(() => { fs.rmSync(dir, { recursive: true }); setImmediate(() => process.exit()); });

test('a name added in the UI works over DNS and the proxy, and is saved', async () => {
  assert.equal((await call('dns.local', 'PUT', '/api/names/photos', { target: `${ip}:${appPort}` })).status, 200);
  assert.equal((await ask('photos.local')).answers[0].data, ip);
  assert.equal((await ask('photos.lan')).answers[0].data, ip);
  assert.equal((await call('photos.local')).text, 'app photos.local http');
  assert.ok(new Store(cfg).get('photos'));
});

// Real TLS with the root as the only trust anchor: what a device with the certificate installed does.
function secure(servername, url = '/') {
  return new Promise((ok, fail) => {
    const r = https.request({ host: ip, port: cfg.httpsPort, path: url, servername, headers: { host: servername }, ca: ca.pem, agent: false }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; }).on('end', () => ok({ status: res.statusCode, text }));
    });
    r.on('error', fail);
    r.end();
  });
}

test('https://name.local is trusted through the local CA and proxied', async () => {
  assert.equal((await call('dns.local', 'PUT', '/api/names/photos', { target: `${ip}:${appPort}` })).status, 200);
  assert.equal((await secure('photos.local')).text, 'app photos.local https');
  assert.equal((await secure('photos.lan')).text, 'app photos.lan https');
  assert.equal((await secure('dns.local', '/api/names')).status, 200);
});

test('the root certificate is served and stays the same after a restart', async () => {
  const r = await call('dns.local', 'GET', '/ca.crt');
  assert.equal(r.status, 200);
  assert.equal(r.text, ca.pem);
  assert.equal(new CA({ dir, domains: ['local'], label: 'other' }).fingerprint, ca.fingerprint);
});

test('the CA cannot vouch for names outside the local domains', async () => {
  const leaf = ca.leaf(['example.com']);
  const srv = tls.createServer(leaf, (s) => s.end());
  await new Promise((ok) => srv.listen(0, ip, ok));
  const err = await new Promise((done) => {
    const c = tls.connect({ host: ip, port: srv.address().port, servername: 'example.com', ca: ca.pem }, () => { c.end(); done(null); });
    c.on('error', done);
  });
  srv.close();
  assert.match(String(err?.message), /permitted subtree violation/);
});

test('SOA for "local" exists: Apple devices need it to ask DNS about .local', async () => {
  assert.equal((await ask('local', 'SOA')).answers[0].type, 'SOA');
});

test('AAAA is an empty answer, not NXDOMAIN', async () => {
  const r = await ask('dns.local', 'AAAA');
  assert.equal(r.rcode, 'NOERROR');
  assert.equal(r.answers.length, 0);
});

test('names of other LAN devices are bridged, unknown ones are NXDOMAIN, foreign ones refused', async () => {
  assert.equal((await ask('homeassistant.local')).answers[0].data, '192.168.1.30');
  assert.equal((await ask('nope.local')).rcode, 'NXDOMAIN');
  assert.equal((await ask('google.com')).rcode, 'REFUSED');
});

test('bad input is rejected', async () => {
  const put = async (name, body) => (await call('dns.local', 'PUT', `/api/names/${name}`, body)).status;
  assert.equal(await put('a.b', { target: '5555' }), 400);
  assert.equal(await put('dns', { target: '5555' }), 400);
  assert.equal(await put('loop', { target: String(cfg.httpPort) }), 400);
  assert.equal(await put('loop', { target: `https://${ip}:${cfg.httpsPort}` }), 400);
  assert.equal(await put('x', { kind: 'host', target: '1.2.3.4:80' }), 400);
  assert.equal(await put('homeassistant', { target: '5555' }), 409);
});

test('errors come in the language the client asks for, English by default', async () => {
  const err = async (lang) => JSON.parse((await call('dns.local', 'PUT', '/api/names/a.b', { target: '5555' },
    lang ? { 'accept-language': lang } : {})).text).error;
  assert.match(await err(), /^Name: /);
  assert.match(await err('en-US,uk;q=0.8'), /^Name: /);
  assert.match(await err('uk'), /^Ім’я: /);
  assert.match((await call('nope.local', 'GET', '/', null, { 'accept-language': 'uk-UA' })).text, /Такого імені немає/);
  assert.match((await call('nope.local')).text, /No such name/);
});

test('the UI answers only on its own name and IP', async () => {
  assert.equal((await call('evil.com', 'GET', '/api/names')).status, 404);
  assert.equal((await call(ip, 'GET', '/api/names')).status, 200);
});

test('a deleted name stops resolving', async () => {
  assert.equal((await call('dns.local', 'DELETE', '/api/names/photos')).status, 200);
  assert.equal((await ask('photos.local')).rcode, 'NXDOMAIN');
});
