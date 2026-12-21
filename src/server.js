import { loadConfig, findAddress } from './config.js';
import { Store } from './store.js';
import { Mdns } from './mdns.js';
import { Dns } from './dns.js';
import { Http } from './http.js';
import { CA } from './ca.js';
import path from 'node:path';

function fail(e) {
  const hint = e.code === 'EADDRINUSE'
    ? `port ${e.port ?? ''} on ${e.address ?? 'this address'} is taken. See who holds it: sudo ss -lntup 'sport = :${e.port}'`
    : e.message;
  console.error(`Failed to start: ${hint}`);
  process.exit(1);
}

try {
  const cfg = loadConfig();
  const store = new Store(cfg);
  const mdns = new Mdns(cfg, store);
  const dns = new Dns(cfg, store, mdns);
  const ca = cfg.httpsPort
    ? new CA({ dir: path.dirname(cfg.dataFile), domains: ['local', cfg.altDomain].filter(Boolean), label: cfg.ip })
    : null;
  const web = new Http(cfg, store, mdns, ca);
  await web.start();
  await dns.start();
  await mdns.start();
  console.log(`Ready: ${web.uiUrl} (${cfg.iface}, ${cfg.ip}), DNS ${cfg.ip}:${cfg.dnsPort}, names: ${store.list().length}`);
  if (web.https) console.log(`HTTPS on ${cfg.ip}:${cfg.httpsPort}, root certificate ${ca.fingerprint}`);

  // Multicast membership dies with the interface; let Docker restart us when the address is gone.
  setInterval(() => {
    if (!findAddress(cfg.ip)) fail(new Error(`address ${cfg.ip} is gone from the interface`));
  }, 15_000).unref();

  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, async () => { await mdns.stop(); process.exit(0); });
  }
} catch (e) { fail(e); }
