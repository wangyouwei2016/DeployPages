# nginx route helper

Root-owned helper that owns `/etc/nginx/conf.d/deploypages-backends.conf`.
The platform (no sudo, no write access to `/etc/nginx`) sends a fixed-schema
route snapshot over the Unix socket; the helper renders a fixed template,
runs `nginx -t`, reloads, and restores the previous file on failure.

## Install

```bash
sudo groupadd --system deploypages            # if missing
sudo usermod -aG deploypages <platform-user>  # user running the Node process

sudo mkdir -p /opt/deploypages/nginx-router
sudo install -m 0755 server.mjs /opt/deploypages/nginx-router/server.mjs
sudo install -m 0644 deploypages-nginx-router.service /etc/systemd/system/
sudo mkdir -p /etc/deploypages

# Optional overrides (SITE_DOMAIN, SITE_TLS_CERT, SITE_TLS_KEY, NGINX_BIN)
sudo tee /etc/deploypages/nginx-router.env >/dev/null <<'EOF'
SITE_DOMAIN=agentic-ai.ali.bba.cloud.bmw
SITE_TLS_CERT=/etc/nginx/ssl/agentic-ai.ali.bba.cloud.bmw.crt
SITE_TLS_KEY=/etc/nginx/ssl/agentic-ai.ali.bba.cloud.bmw.key
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now deploypages-nginx-router
sudo systemctl status deploypages-nginx-router
```

## nginx requirements

The main nginx config must define the upgrade map and include `conf.d`:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

include /etc/nginx/conf.d/*.conf;
```

## Verify

```bash
curl --unix-socket /run/deploypages/nginx-router.sock http://localhost/health
```

The platform sets `NGINX_ROUTER_SOCKET` to point at the same path. The socket
is `root:deploypages` mode `0660`; the platform user must be in group
`deploypages`. Restarting the helper removes and recreates the socket.
