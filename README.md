# everylocal-dns

[Українською](README.uk.md)

Local names like `photos.local` that work the same at home and away from home over Tailscale, managed from one web page.

One container on a small always-on machine (a Raspberry Pi, an Orange Pi, a NAS) does three things:

| Where you are | Who answers `photos.local` |
|---|---|
| At home | mDNS on port 5353. No changes on the router or on the devices |
| Away, with Tailscale on | a regular DNS server on port 53, through Tailscale split DNS |
| Both | a reverse proxy on ports 80 and 443 picks the right app by name, so no port in the address |

Names of other devices on the home network, such as `homeassistant.local`, also work over Tailscale: the service looks them up over mDNS for you.

It is also a local certificate authority: install its root certificate once per device, and every `https://name.local` is trusted.

The web UI is in English and Ukrainian and has a built-in help page.

## Requirements

- Linux with Docker and Docker Compose. Host networking is required, so Docker Desktop on Windows or macOS will not reach the LAN with mDNS.
- Free ports on the machine's LAN address: 53 (DNS, UDP and TCP), 80 and 443 (proxy). Port 5353 is shared with avahi if it runs.
- For access away from home: Tailscale on this machine, set up as a subnet router.

## Setup

1. Get the code and set the machine's LAN address:

   ```bash
   git clone https://github.com/VadymMelnychuk/everylocal-dns.git
   cd everylocal-dns
   cp .env.example .env    # set LAN_IP, for example 192.168.1.2
   ```

   Without `LAN_IP` the service takes the first non-virtual interface.

2. Make sure ports 53, 80 and 443 are free:

   ```bash
   sudo ss -lntup '( sport = :53 or sport = :80 or sport = :443 )'
   ```

   `127.0.0.53:53` from systemd-resolved does not get in the way. Anything on `0.0.0.0` on those ports does. On many single-board computer images that is `dnsmasq`; if nothing on the machine uses it, turn it off with `sudo systemctl disable --now dnsmasq`.
   If port 80 or 443 is taken and cannot be freed, set another `HTTP_PORT` or `HTTPS_PORT`; names will then open with that port. If 443 is taken at start, the service runs without HTTPS and says so in the log.

3. Start it:

   ```bash
   docker compose up -d --build
   docker compose logs
   ```

4. If UFW is on (the container uses the host network, so its rules apply):

   ```bash
   sudo ufw allow from 192.168.1.0/24 to any port 80 proto tcp
   sudo ufw allow from 192.168.1.0/24 to any port 443 proto tcp
   sudo ufw allow from 192.168.1.0/24 to any port 53
   sudo ufw allow from 192.168.1.0/24 to any port 5353 proto udp
   ```

5. Open <http://dns.local> (or `http://<LAN_IP>`) and add a name.

## Website or device

Every name has one of two types:

- **Website via proxy.** The name points to this machine, and the proxy forwards to the address and port you give. `photos` → `192.168.1.20:8080` opens as `http://photos.local` and `https://photos.local`. The target may speak HTTPS itself: `https://192.168.1.20:8443`; its self-signed certificate is accepted.
- **Device by IP.** The name points straight to an IP, like a hosts file entry. The proxy is not involved, so HTTPS, SSH, SMB and anything else work. Add a non-standard port yourself: `https://nas.local:8443`.

Use a device for anything that is not HTTP: SSH, SMB, printers.

## HTTPS

On first start the service creates a root certificate in the `data` volume and then signs a certificate for every name on the fly. Install the root once on each device:

1. Open the Help tab in the UI and press Download the root certificate (or fetch `http://dns.local/ca.crt`).
2. Install it as a trusted root. The Help tab has steps for Windows, macOS, iPhone and iPad, Android, Linux and Firefox.
3. Compare the fingerprint shown on the Help tab with the one the system shows: SHA-1 on Windows, SHA-256 elsewhere.

The root is name-constrained: it can only vouch for names under `.local` (and `ALT_DOMAIN`) and for private IP ranges, so even a stolen key cannot impersonate an outside site. Removing `ca.key` and `ca.crt` from the volume makes a new root that has to be installed again.

Set `HTTPS_PORT=` (empty) to turn HTTPS and the CA off.

## Tailscale, once

mDNS does not travel over Tailscale, so clients away from home ask the DNS server on `LAN_IP` instead.

1. Share the home subnet with the tailnet on this machine and approve the route in the admin console (Machines → Edit route settings):

   ```bash
   sudo tailscale set --advertise-routes=192.168.1.0/24
   ```

2. Admin console → DNS → Nameservers → Add nameserver → Custom:
   - address: your `LAN_IP`
   - Restrict to domain: on
   - domain: `local`

3. On Linux clients: `sudo tailscale set --accept-routes`. Other systems accept routes on their own.

4. Turn Tailscale off and on again on the client.

Fallback: add the domain `lan` the same way. Every name then also works as `photos.lan`, over Tailscale only.

## Checks

```bash
dig @192.168.1.2 photos.local        # the DNS server is up
dig @192.168.1.2 local SOA           # must answer: without it Apple devices never ask DNS about .local
avahi-resolve -4 -n photos.local     # mDNS at home
```

Over Tailscale on macOS: `dscacheutil -q host -a name photos.local`; on Windows: `Resolve-DnsName photos.local`.

## Configuration

Set in `.env` next to `docker-compose.yml`:

| Variable | Default | Meaning |
|---|---|---|
| `LAN_IP` | first non-virtual interface | the machine's address on the home network |
| `HTTP_PORT` | `80` | proxy and UI port |
| `HTTPS_PORT` | `443` | HTTPS proxy port; empty turns HTTPS and the local CA off |
| `UI_NAME` | `dns` | the UI opens at `http://<UI_NAME>.local` |
| `ALT_DOMAIN` | `lan` | extra domain for unicast DNS only; empty turns it off |
| `UI_PASSWORD` | empty | password for the UI (HTTP Basic, any user name) |

## Limitations

- HTTPS is trusted only on devices with the root certificate installed. Android apps other than Chrome usually ignore user-installed roots.
- If the network you connect from uses the same subnet as home, routes overlap and home addresses may not open.
- Without `UI_PASSWORD`, anyone on the home network or in the tailnet can change names.
- Tested on Linux (Orange Pi) with Docker. Client devices are only partly tested so far.

## Data

Names are stored in the `data` volume, file `names.json`:

```bash
docker compose cp everylocal-dns:/data/names.json .
```

## Development

```bash
npm ci && npm test
```

The tests run DNS, the proxy and the UI API on loopback; mDNS is a stub there. Node 22, ES modules, no build step, one dependency: `dns-packet`.

## License

[The Unlicense](LICENSE): public domain.
