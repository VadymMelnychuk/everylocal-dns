import os from 'node:os';

const VIRTUAL = /^(docker|br-|veth|tailscale|virbr|cni|podman|wg|tun|vethernet)/i;

export const toInt = (ip) => ip.split('.').reduce((n, o) => ((n << 8) | +o) >>> 0, 0);
const toIp = (n) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');

function ipv4List() {
  return Object.entries(os.networkInterfaces()).flatMap(([iface, list]) =>
    list.filter((a) => a.family === 'IPv4' && !a.internal).map((a) => ({ iface, ...a })));
}

/** Returns the interface entry that holds `ip`, or undefined while it is down. */
export const findAddress = (ip) => ipv4List().find((a) => a.address === ip);

export function loadConfig(env = process.env) {
  const lan = env.LAN_IP
    ? findAddress(env.LAN_IP)
    : ipv4List().find((a) => !VIRTUAL.test(a.iface));
  if (!lan) {
    throw new Error(env.LAN_IP
      ? `No interface has the address ${env.LAN_IP}. Check LAN_IP and network_mode: host.`
      : 'No LAN interface found. Set LAN_IP.');
  }
  const mask = toInt(lan.netmask);
  const net = (toInt(lan.address) & mask) >>> 0;
  return {
    ip: lan.address,
    iface: lan.iface,
    subnet: `${toIp(net)}/${toInt(lan.netmask).toString(2).replace(/0/g, '').length}`,
    inLan: (ip) => ((toInt(ip) & mask) >>> 0) === net,
    httpPort: +(env.HTTP_PORT || 80),
    httpsPort: +(env.HTTPS_PORT ?? 443) || 0, // empty or 0 turns HTTPS and the local CA off
    dnsPort: +(env.DNS_PORT || 53),
    uiName: (env.UI_NAME || 'dns').toLowerCase(),
    // Every name is served as <name>.local and, over unicast DNS only, as <name>.<altDomain>.
    altDomain: (env.ALT_DOMAIN ?? 'lan').toLowerCase(),
    uiPassword: env.UI_PASSWORD || '',
    dataFile: env.DATA_FILE || '/data/names.json',
  };
}
