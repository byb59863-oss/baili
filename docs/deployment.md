# Production deployment

The application must run as the unprivileged `www` user. `server.js` exits before loading application dependencies when started as root, preventing root-owned runtime data. The HTTP listener is fixed to `127.0.0.1`; expose it only through the existing HTTPS reverse proxy.

## Install and configure

The example unit expects the checkout at `/var/www/baili`, Node at `/usr/bin/node`, and runtime data at `/var/lib/baili`. Adjust those paths in `deploy/baili.service` if your host differs. Create the `www` account if it does not exist, install Node.js 22+, and provision the directories:

```sh
sudo install -d -o www -g www /var/www/baili /var/lib/baili
sudo install -d -o root -g www -m 0750 /etc/baili
sudo install -o root -g www -m 0640 /dev/null /etc/baili/baili.env
```

Put required settings in `/etc/baili/baili.env` (`DB_HOST`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `SESSION_SECRET`, `OWNER_EMAIL`, and provider credentials). Generate independent random secrets; set `COOKIES_KEY` to 64 hexadecimal characters generated from 32 random bytes. Keep this key outside MySQL and back it up separately. If `COOKIES_KEY` is unset, the app uses `aegntcookies.key` in the data directory; legacy database installations may still contain a `master` key row until migrated with `COOKIES_KEY`.

Install the checkout and dependencies as `www`; never run `node server.js` or `npm start` as root:

```sh
sudo -u www -H sh -c 'cd /var/www/baili && npm ci --ignore-scripts'
sudo chown -R www:www /var/www/baili /var/lib/baili
sudo install -o root -g root -m 0644 /var/www/baili/deploy/baili.service /etc/systemd/system/baili.service
sudo systemctl daemon-reload
sudo systemctl enable --now baili
```

The unit sets `User=www`, `Group=www`, `PORT=3000`, `DATA_DIR=/var/lib/baili`, and `Restart=always`; the server itself binds only to `127.0.0.1`. Validate the service and proxy with:

```sh
systemctl status baili
journalctl -u baili -n 100 --no-pager
curl -fsS http://127.0.0.1:3000/healthz
```

Update/restart:

```sh
sudo -u www -H sh -c 'cd /var/www/baili && git pull --ff-only && npm ci --ignore-scripts'
sudo systemctl restart baili
```

`systemctl stop baili` intentionally stops it; systemd does not restart a manually stopped unit. An unexpected process exit is restarted after three seconds. Configure nginx to proxy to `http://127.0.0.1:3000` and preserve the forwarded headers expected by the app.

## Cookie encryption and migration

Cookie records are AES-256-GCM encrypted per user and stored as versioned ciphertext. Existing flat cookie arrays are migrated to account profiles when read; user/account separation remains intact. Set `COOKIES_KEY` before starting with the database to keep the master key outside the database. On startup, existing database rows are re-encrypted with that configured key and the legacy `master` row is removed only after successful migration. Back up `COOKIES_KEY` together with the encrypted data; losing it makes the cookie data unrecoverable. Do not commit the environment file, config, cookies, or data directory.

## Context and browser behavior

Chat history is compressed to a default 90,000-character message budget; `CHAT_CONTEXT_CHARS` can raise it (minimum 60,000). Specialized image and code-execution definitions are loaded only when the prompt/history suggests a need, and can be retrieved through `load_tools` at any time. `[ctx]` reports tool-definition size and exact per-request reduction in characters, plus actual input tokens when the model provider returns usage. Character counts are not token counts.

Automatic final screenshots are now taken after interactions, errors, or detected human-verification challenges, not after every passive wait/read. Set `screenshot: true` for explicit captures. CAPTCHA detection uses challenge-specific text and visible widget attributes; a page merely discussing “CAPTCHA” does not cause a handoff. The browser remains subject to site/network latency, Chrome availability, and human verification.

Run `sudo -u www -H sh -c 'cd /var/www/baili && npm run benchmark:browser'` to compare local Chrome passive-read latency with unconditional screenshots. It prints p50/p95 timings and screenshot bytes for both policies; this isolates screenshot overhead and is not a substitute for testing real websites or network conditions. Increase repetitions with `BENCH_ROUNDS=100`.
