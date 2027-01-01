# Workspaces, Caddy Routing & LAN Previews

`cuddy` isolates every parallel branch in its own git worktree with non-overlapping allocated ports (`30000..30999`), optional local HTTPS (HyperText Transfer Protocol Secure) hostnames via Caddy, and optional Local Area Network (LAN) previews for testing from a laptop or phone on your private network.

## 1. Local `*.dev.localhost` Routing (Caddy)

When a service in `cuddy.yaml` sets `addressable: true`, `cuddy` allocates a dedicated port per workspace and renders a reverse-proxy entry in `~/.cuddy/Caddyfile`:

```
https://<service>.<workspace-slug>.dev.localhost  →  127.0.0.1:<allocated-port>
```

Because `*.localhost` resolves to loopback automatically in modern browsers and operating systems (RFC 6761), zero `/etc/hosts` edits are required:

```bash
cuddy daemon start    # start Caddy with ~/.cuddy/Caddyfile
cuddy svc start       # boot services and reload routes
cuddy svc urls        # print local HTTPS URLs for this workspace
```

Caddy is completely optional: `cuddy svc urls` prints both the HTTPS Caddy hostname and the direct upstream address (`127.0.0.1:<allocated-port>`). Without Caddy running, open `http://127.0.0.1:<allocated-port>` directly in your browser (the Ticket page `/t/:slug` automatically links to the direct `http://127.0.0.1:<allocated-port>` URL when Caddy is not running, whereas `cuddy svc open` opens the Caddy HTTPS URL).

## 2. Optional LAN Previews

LAN previews expose each ticket's running services exclusively on your machine's private RFC 1918 LAN IPv4 address (never on public interfaces). Because enabling previews puts dev services on your local network, `previews: true` can **only** be enabled by editing `~/.cuddy/config.yaml` directly on disk.

### Mode A: Zero-Config `sslip.io` (Plain HTTP on Port `8580`)

Add to `~/.cuddy/config.yaml`:

```yaml
previews: true
# Optional: override default port 8580
# preview_port: 8580
```

Then reload Caddy:

```bash
cuddy daemon reload
cuddy doctor
```

Services become reachable on your private LAN at:

```
http://<ticket>--<service>.192-168-0-10.sslip.io:8580
```

### Mode B: Wildcard HTTPS with Cloudflare DNS (Domain Name System) Challenge

If you own a domain and want trusted HTTPS certificates (no port number, real Let's Encrypt wildcard Transport Layer Security (TLS) without exposing any port to the internet):

1. Create a DNS `A` record at Cloudflare pointing `*.dev.example.com` to your machine's private LAN IP address (for example `192.168.0.10`), **DNS only (not proxied)**.
2. Create a scoped Cloudflare API (Application Programming Interface) token with `Zone → DNS → Edit` on that zone.
3. Save the token to `~/.cuddy/caddy.env` (see [examples/caddy.env.example](examples/caddy.env.example)) and lock permissions:
   ```bash
   chmod 600 ~/.cuddy/caddy.env
   ```
4. Install Caddy with the Cloudflare DNS module (`caddy add-package github.com/caddy-dns/cloudflare`).
5. Enable domain mode in `~/.cuddy/config.yaml`:
   ```yaml
   previews: true
   preview_domain: dev.example.com
   ```
6. Restart Caddy and verify with `cuddy doctor`:
   ```bash
   cuddy daemon stop && cuddy daemon start
   cuddy doctor
   ```

### Rewriting Frontend API URLs (`browser_env`)

If a frontend service talks to an API service via an environment variable (such as `VITE_API_URL=http://127.0.0.1:{{api.port}}`), list that key under `browser_env` in `cuddy.yaml`:

```yaml
services:
  web:
    path: ./web
    port: 3000
    addressable: true
    browser_env:
      - VITE_API_URL
    env:
      VITE_API_URL: "http://127.0.0.1:{{api.port}}"
```

When LAN previews are enabled, `cuddy` rewrites loopback origins inside `browser_env` keys to the API's preview origin so a phone or laptop browser calls the preview API instead of its own `127.0.0.1`. Server-to-server variables stay untouched.

## 3. Accessing the Web Deck from Another LAN Device

By default, `cuddy serve` binds `127.0.0.1:8558`. To open the Deck from a laptop or phone on your trusted home network or Virtual Private Network (VPN):

1. Set `serve_host: "0.0.0.0"` in `~/.cuddy/config.yaml` and restart `cuddy serve`.
2. (Recommended on shared LANs) Enable `require_pairing: true` in `~/.cuddy/config.yaml`, restart `cuddy serve`, and pair each device via QR code:
   ```bash
   cuddy pair --name "laptop"
   cuddy pair --list
   cuddy pair --revoke <id>
   ```
