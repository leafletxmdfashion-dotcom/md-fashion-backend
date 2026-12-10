# VPS deployment

How to deploy the API (`md-fashion-backend`) and the web app (`md-fashion-frontend`) on one Ubuntu VPS
with PostgreSQL, Nginx and HTTPS.

```
Browser ──HTTPS──▶ Nginx :443 ──▶ Next.js 127.0.0.1:3001 ──/api/v1/*──▶ Express 127.0.0.1:5000 ──▶ PostgreSQL 127.0.0.1:5432
```

The browser only ever talks to **one origin** (`https://app.yourdomain.com`). Next.js proxies `/api/v1/*` to
Express (`next.config.ts` rewrite), so the session cookie stays first-party and `__Host-` cookies work.
Only ports 22, 80 and 443 are open to the internet.

Replace these placeholders everywhere below:

| Placeholder | Example |
| --- | --- |
| `app.yourdomain.com` | the hostname staff will open |
| `YOUR_VPS_IP` | the server's public IPv4 |
| `you@yourdomain.com` | your email (Let's Encrypt notices, first owner account) |

---

## 0. What you need

- A VPS running **Ubuntu 24.04 LTS**, at least **2 GB RAM / 1 vCPU / 25 GB disk** (`next build` is the memory
  peak; step 2 adds swap). A region close to the factory (e.g. Mumbai/Singapore) keeps the app snappy.
- A domain where you can add DNS records.
- A **Resend** account with your sending domain verified (production refuses the dev `outbox` mailer;
  invitations and password resets are sent by email).
- SSH access to both GitHub repositories (the server pulls the code with read-only deploy keys).

## 1. DNS

Point `app.yourdomain.com` (production) and `dev.yourdomain.com` (testing) at the VPS. Do this first;
certificates in step 10 only work once the names resolve.

### GoDaddy

1. Sign in at godaddy.com → profile menu → **My Products** (or **Domain Portfolio**).
2. Click your domain → **DNS** tab (**Manage DNS**).
3. If the page says the domain uses **nameservers from another provider** (e.g. Cloudflare), add the
   records there instead; records added at GoDaddy would be ignored.
4. Look for existing records named `app` or `dev`. A **CNAME** with the same name blocks a new A record:
   delete it first. Leave `@`, `www`, `MX` and `TXT` records alone (website and email).
5. **Add New Record**:

   | Type | Name | Value | TTL |
   | --- | --- | --- | --- |
   | A | `app` | `YOUR_VPS_IP` | 600 seconds (or the lowest offered) |
   | A | `dev` | `YOUR_VPS_IP` | 600 seconds |

   **Name** is only the subdomain part (`app`, not `app.yourdomain.com`). **Save** after each one.
6. Add **AAAA** records only if the VPS has an IPv6 address; a wrong AAAA record breaks HTTPS setup.
7. Do not use GoDaddy **Forwarding** for these names; it overrides the A record.

### Check

Usually live within 5–30 minutes (up to a few hours). From Windows PowerShell:

```powershell
nslookup app.yourdomain.com 8.8.8.8
nslookup dev.yourdomain.com 8.8.8.8
```

Both must answer with `YOUR_VPS_IP`. On the server: `dig +short app.yourdomain.com`.

`dev.yourdomain.com` only gets a site once a second copy of the app (own database, ports, `.env`,
services and Nginx block) is deployed for it; until then it just needs the DNS record.

## 2. First login and server hardening

Log in with the `ubuntu` user your VPS provider created. Do everything in this guide as `ubuntu`, using
`sudo` for admin commands. Ubuntu cloud images block direct `root` login (`ssh root@...` gives
`Permission denied` even with the right password), so you never need root, and you don't need to create
another admin user.

From your computer:

```bash
ssh ubuntu@YOUR_VPS_IP
```

On the server:

```bash
sudo apt update && sudo apt -y full-upgrade
sudo timedatectl set-timezone Asia/Kathmandu   # factory time; makes cron and log times readable

# Firewall: SSH + HTTP/HTTPS only
sudo apt -y install ufw fail2ban unattended-upgrades
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw --force enable

# 2 GB swap so `next build` cannot run out of memory (skip if `swapon --show` already lists one)
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

### Optional: switch SSH to key-only login

Recommended, but only do it **after** key login works, or you lock yourself out. On your Windows machine
(PowerShell), create a key if you don't have one and copy it to the server:

```powershell
ssh-keygen -t ed25519
type $env:USERPROFILE\.ssh\id_ed25519.pub | ssh ubuntu@YOUR_VPS_IP "mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
```

Open a **new** terminal and check `ssh ubuntu@YOUR_VPS_IP` now logs in without asking for the account
password. Only then, on the server:

```bash
sudo tee /etc/ssh/sshd_config.d/99-hardening.conf > /dev/null <<'EOF'
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
EOF
sudo systemctl restart ssh
```

Keep your current session open and test a fresh login once more before closing it. `sudo` still asks for
the `ubuntu` password; keep it somewhere safe.

## 3. Install Node.js, PostgreSQL 18, Nginx

```bash
sudo apt -y install git curl build-essential nginx certbot python3-certbot-nginx

# Node.js 26 (the version used in development)
curl -fsSL https://deb.nodesource.com/setup_26.x | sudo -E bash -
sudo apt -y install nodejs
node -v                                       # v26.x

# PostgreSQL 18 from the official PostgreSQL apt repository
sudo apt -y install postgresql-common
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
sudo apt -y install postgresql-18
sudo systemctl enable --now postgresql
```

PostgreSQL listens on localhost only by default; keep it that way.

## 4. Create the database

Two roles (least privilege): `garment_owner` owns the schema and runs migrations; `garment_app` is what the
running API uses and can only read and write rows.

Generate two passwords and keep them for step 6 (hex, so they are safe inside a URL):

```bash
openssl rand -hex 24      # OWNER_PW
openssl rand -hex 24      # APP_PW
```

**Replace `OWNER_PW` and `APP_PW` below with these generated values**; the literal placeholders are not
passwords.

Create the roles and the database:

```bash
sudo -u postgres psql
```

```sql
CREATE ROLE garment_owner LOGIN PASSWORD 'OWNER_PW';
CREATE ROLE garment_app   LOGIN PASSWORD 'APP_PW';
CREATE DATABASE garment OWNER garment_owner;
\q
```

Then connect straight to the new database (no `\c`: pasted after other lines, it can swallow the next
line as connection options) and grant the app role its access:

```bash
sudo -u postgres psql -d garment
```

```sql
REVOKE ALL ON DATABASE garment FROM PUBLIC;
GRANT CONNECT ON DATABASE garment TO garment_app;
GRANT USAGE ON SCHEMA public TO garment_app;
ALTER DEFAULT PRIVILEGES FOR ROLE garment_owner IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO garment_app;
ALTER DEFAULT PRIVILEGES FOR ROLE garment_owner IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO garment_app;
\ddp
\q
```

`\ddp` must list two rows owned by `garment_owner` (`table` and `sequence`) granting to `garment_app`.
The default privileges make every table the migrations create (as `garment_owner`) usable by the app.

The migrations create the `pg_trgm` extension; it is a trusted extension, so the database owner may
create it without superuser rights.

## 5. App user and code

The app runs as its own unprivileged system user `garment`, with everything under `/srv/garment`.

```bash
sudo adduser --system --group --home /srv/garment --shell /bin/bash garment
sudo -iu garment          # you are now "garment" in /srv/garment
```

GitHub allows a deploy key on only one repository, so create one key per repo:

```bash
mkdir -p ~/.ssh && chmod 700 ~/.ssh
ssh-keygen -t ed25519 -N "" -C "vps-backend"  -f ~/.ssh/gh_backend
ssh-keygen -t ed25519 -N "" -C "vps-frontend" -f ~/.ssh/gh_frontend
cat > ~/.ssh/config <<'EOF'
Host gh-backend
  HostName github.com
  User git
  IdentityFile ~/.ssh/gh_backend
  IdentitiesOnly yes
Host gh-frontend
  HostName github.com
  User git
  IdentityFile ~/.ssh/gh_frontend
  IdentitiesOnly yes
EOF
cat ~/.ssh/gh_backend.pub ~/.ssh/gh_frontend.pub
```

On GitHub, open each repository → **Settings → Deploy keys → Add deploy key**, paste the matching `.pub`
line, leave **Allow write access** unchecked. Then:

```bash
git clone gh-backend:leafletxmdfashion-dotcom/md-fashion-backend.git
git clone gh-frontend:leafletxmdfashion-dotcom/md-fashion-frontend.git
```

(Answer `yes` to GitHub's host-key prompt the first time.)

## 6. Configure and build the API

**Shared server?** If other apps run on this VPS, check that ports 5000 and 3001 are free first:
`sudo ss -tlnp | grep -E ':(5000|3001) '` must print nothing. If one is taken, pick a free port (e.g.
`PORT=5100`) and use the same port everywhere this guide says 5000: `API_URL` in step 7, the health
checks in steps 8 and 14. On the production VPS, port 5000 belongs to another app's Docker container,
so garment's API runs on **5100** there.

Still as `garment`:

```bash
cd ~/md-fashion-backend
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"   # CSRF_SECRET
nano .env
```

```dotenv
NODE_ENV=production
PORT=5000
LOG_LEVEL=info

# Exact public origin: https, no trailing slash, same spelling users type (www vs no-www matters)
CLIENT_URL=https://app.yourdomain.com

# Runtime connection (row access only)
DATABASE_URL=postgresql://garment_app:APP_PW@127.0.0.1:5432/garment
# Used only by Prisma CLI (migrations)
DIRECT_URL=postgresql://garment_owner:OWNER_PW@127.0.0.1:5432/garment

CSRF_SECRET=paste-the-generated-value

# Express sees requests from Next.js on loopback; Nginx sets the real client IP
TRUST_PROXY=loopback

SESSION_IDLE_TIMEOUT_MINUTES=120
SESSION_ABSOLUTE_TIMEOUT_HOURS=12
# Per client IP. If all staff share one office internet connection they share this budget: raise it (e.g. 2000).
API_RATE_LIMIT_PER_MINUTE=300

MAIL_TRANSPORT=resend
MAIL_FROM=MD Fashion <no-reply@yourdomain.com>
RESEND_API_KEY=re_xxxxxxxxxxxxxxxx
```

```bash
chmod 600 .env
npm ci                    # full install: the build and migrations need the prisma CLI
npm run build             # -> dist/server.js, dist/scripts/bootstrap-owner.js
npm run db:migrate        # applies prisma/migrations as garment_owner
npm run db:status         # "Database schema is up to date!"
```

Create the first owner account (runs once; it refuses when an owner already exists). `read -s` keeps the
password out of shell history:

```bash
read -rsp "Owner password: " PW; echo
BOOTSTRAP_OWNER_EMAIL=you@yourdomain.com BOOTSTRAP_OWNER_NAME="Your Name" \
BOOTSTRAP_OWNER_PASSWORD="$PW" npm run bootstrap:owner:prod
unset PW
```

## 7. Build the web app

```bash
cd ~/md-fashion-frontend
echo "API_URL=http://127.0.0.1:5000" > .env.production     # read at build time by the rewrite
npm ci
npm run build
exit                                                        # back to the ubuntu user
```

## 8. Run both apps with systemd

They start on boot, restart on crash, and log to the journal.

```bash
sudo tee /etc/systemd/system/garment-api.service > /dev/null <<'EOF'
[Unit]
Description=Garment Manager API
After=network.target postgresql.service
Wants=postgresql.service

[Service]
User=garment
Group=garment
WorkingDirectory=/srv/garment/md-fashion-backend
Environment=NODE_ENV=production
ExecStart=/usr/bin/node --enable-source-maps dist/server.js
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
EOF

sudo tee /etc/systemd/system/garment-web.service > /dev/null <<'EOF'
[Unit]
Description=Garment Manager web app
After=network.target garment-api.service

[Service]
User=garment
Group=garment
WorkingDirectory=/srv/garment/md-fashion-frontend
Environment=NODE_ENV=production
ExecStart=/srv/garment/md-fashion-frontend/node_modules/.bin/next start -H 127.0.0.1 -p 3001
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now garment-api garment-web
systemctl status garment-api garment-web --no-pager
curl -s http://127.0.0.1:5000/health          # {"success":true,"data":{"status":"ok"}}
curl -sI http://127.0.0.1:3001/login | head -1 # HTTP/1.1 200 OK
```

If the API exits immediately, `journalctl -u garment-api -n 50` shows `Invalid environment configuration`
with the exact variable to fix.

## 9. Nginx reverse proxy

```bash
sudo rm -f /etc/nginx/sites-enabled/default
sudo tee /etc/nginx/sites-available/garment > /dev/null <<'EOF'
server {
    listen 80;
    listen [::]:80;
    server_name app.yourdomain.com;

    server_tokens off;
    client_max_body_size 2m;

    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        # Overwrite (never append) so clients cannot spoof their IP for rate limits
        proxy_set_header X-Forwarded-For   $remote_addr;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host  $host;
        proxy_read_timeout 60s;
    }
}
EOF
sudo ln -s /etc/nginx/sites-available/garment /etc/nginx/sites-enabled/garment
sudo nginx -t && sudo systemctl reload nginx
```

## 10. HTTPS (Let's Encrypt)

```bash
sudo certbot --nginx -d app.yourdomain.com -m you@yourdomain.com --agree-tos --redirect --no-eff-email
sudo certbot renew --dry-run          # auto-renewal is installed as a systemd timer
```

Certbot adds the `listen 443 ssl` block and the HTTP→HTTPS redirect to the Nginx site.

## 11. Smoke test

1. Open `https://app.yourdomain.com` → you land on `/login`.
2. Sign in with the owner from step 6.
3. DevTools → Application → Cookies: `__Host-gm_session` is present, `Secure` and `HttpOnly`.
4. Members → **Invite member** to an address you control → the email arrives (proves Resend works).
5. `curl -sI https://app.yourdomain.com | grep -i strict-transport` → HSTS header present.

## 12. Backups (do not skip)

Nightly compressed dump, 14 days kept:

```bash
sudo mkdir -p /var/backups/garment && sudo chown postgres:postgres /var/backups/garment
sudo tee /etc/cron.d/garment-backup > /dev/null <<'EOF'
30 2 * * * postgres pg_dump -Fc garment > /var/backups/garment/garment-$(date +\%F).dump && find /var/backups/garment -name '*.dump' -mtime +14 -delete
EOF
```

A backup on the same disk does not survive losing the VPS. Also enable your provider's snapshot backups
and/or copy `/var/backups/garment` off the server regularly (e.g. `rclone` to S3/Backblaze/Google Drive).

Test a restore once, into a scratch database:

```bash
sudo -u postgres createdb garment_restore_test
sudo -u postgres pg_restore -d garment_restore_test /var/backups/garment/garment-YYYY-MM-DD.dump
sudo -u postgres dropdb garment_restore_test
```

## 13. Housekeeping job

Expired sessions and reset tokens are never purged by the app. Weekly cleanup:

```bash
sudo tee /etc/cron.d/garment-cleanup > /dev/null <<'EOF'
0 3 * * 0 postgres psql -d garment -qc "DELETE FROM sessions WHERE expires_at < now() - interval '30 days'; DELETE FROM password_reset_tokens WHERE expires_at < now() - interval '30 days';"
EOF
```

## 14. Deploying updates (GitHub Actions)

Every pull request runs the checks (typecheck, lint, tests, build). Every merge to `main` runs them again
and, if they pass, deploys that exact commit:

```
GitHub Actions ──ssh (deploy key, forced command)──▶ garment-deploy backend|frontend <sha>
  1. git worktree of <sha> in /srv/garment/releases/<app>/<sha>
  2. npm ci + build            (backend: database backup, then migrations)
  3. /srv/garment/current/<app> → new release, restart the service
  4. health check fails → switch straight back to the previous release
```

The live site keeps running the old release until step 3, so the only interruption is the restart (a few
seconds). The last 3 releases stay on disk, so a rollback is one command and takes seconds.

```
/srv/garment/
  md-fashion-backend/  md-fashion-frontend/    git clones (source for releases)
  shared/backend.env   shared/frontend.env     the only copies of the secrets
  releases/backend/<sha>/  releases/frontend/<sha>/
  current/backend → releases/backend/<sha>     what systemd runs
  current/frontend → releases/frontend/<sha>
  backups/predeploy-*.dump                     last 10 pre-migration backups
```

The deploy script is [`deploy/garment-deploy.sh`](../deploy/garment-deploy.sh). It assumes the API on
port **5100** and the web app on **3001**; change `API_HEALTH` / `WEB_HEALTH` at its top if yours differ.

Do the steps below once, in order, as `ubuntu` unless a step says otherwise.

### 14.1 Free disk space

```bash
df -h /
```

Each release holds its own `node_modules` (backend ~300 MB, frontend ~600 MB); 3 of each need about
**3 GB free**.

### 14.2 Move the secrets to `shared/` and create the `current` links

```bash
sudo -u garment -H bash -c 'set -e; cd /srv/garment
mkdir -p shared releases/backend releases/frontend current backups
mv md-fashion-backend/.env shared/backend.env
ln -s ../shared/backend.env md-fashion-backend/.env
mv md-fashion-frontend/.env.production shared/frontend.env
ln -s ../shared/frontend.env md-fashion-frontend/.env.production
chmod 600 shared/*.env
ln -sfn /srv/garment/md-fashion-backend current/backend
ln -sfn /srv/garment/md-fashion-frontend current/frontend'
ls -l /srv/garment/current /srv/garment/shared
```

`current/` points at the existing clones for now, so nothing changes yet.

### 14.3 Make systemd run whatever `current` points to

```bash
sudo sed -i 's#/srv/garment/md-fashion-backend#/srv/garment/current/backend#g' /etc/systemd/system/garment-api.service
sudo sed -i 's#/srv/garment/md-fashion-frontend#/srv/garment/current/frontend#g' /etc/systemd/system/garment-web.service
sudo systemctl daemon-reload
sudo systemctl restart garment-api garment-web
grep -h 'WorkingDirectory\|ExecStart' /etc/systemd/system/garment-*.service
curl -s http://127.0.0.1:5100/health
```

Both units must now mention `/srv/garment/current/...`, and the health check must print
`{"success":true,...}`.

### 14.4 Install the deploy script

From your Windows machine, in the folder that holds `md-fashion-backend` (PowerShell):

```powershell
scp md-fashion-backend\deploy\garment-deploy.sh ubuntu@YOUR_VPS_IP:/tmp/
```

On the server:

```bash
sed -i 's/\r$//' /tmp/garment-deploy.sh
sudo install -o root -g root -m 755 /tmp/garment-deploy.sh /usr/local/bin/garment-deploy
rm /tmp/garment-deploy.sh
sudo -u garment -H garment-deploy status
```

It belongs to root, so the `garment` user (and therefore GitHub) can run it but never change it. Repeat
this step whenever `deploy/garment-deploy.sh` changes.

### 14.5 Let `garment` restart its two services (and nothing else)

```bash
echo 'garment ALL=(root) NOPASSWD: /usr/bin/systemctl restart garment-api, /usr/bin/systemctl restart garment-web' | sudo tee /etc/sudoers.d/garment-deploy
sudo chmod 440 /etc/sudoers.d/garment-deploy
sudo visudo -c
```

`visudo -c` must end with `parsed OK` for every file. If it reports an error, run
`sudo rm /etc/sudoers.d/garment-deploy` and redo the step.

### 14.6 First deploy by hand

```bash
sudo -u garment -H garment-deploy backend main
sudo -u garment -H garment-deploy frontend main
sudo -u garment -H garment-deploy status
```

Each ends with `==> backend <sha> is live` / `==> frontend <sha> is live`. `status` now shows releases
under `/srv/garment/releases/`, with the old clones as `previous`. Open the site and log in.

### 14.7 A deploy key for GitHub Actions

Create a key pair whose only power is running `garment-deploy`:

```bash
ssh-keygen -t ed25519 -N "" -C "github-actions-deploy" -f /tmp/gh_actions
echo "restrict,command=\"/usr/local/bin/garment-deploy\" $(cat /tmp/gh_actions.pub)" | sudo -u garment tee -a /srv/garment/.ssh/authorized_keys
sudo chmod 600 /srv/garment/.ssh/authorized_keys
ssh -i /tmp/gh_actions -o IdentitiesOnly=yes garment@YOUR_VPS_IP status
```

The last command must print the `status` table (accept the host key with `yes` if asked). That proves
GitHub will get in and can only run the deploy script.

Collect the three values for GitHub:

```bash
cat /tmp/gh_actions                                  # DEPLOY_SSH_KEY (the whole block, BEGIN to END lines)
ssh-keyscan -t ed25519 YOUR_VPS_IP 2>/dev/null       # DEPLOY_KNOWN_HOSTS (one line)
```

`DEPLOY_HOST` is `YOUR_VPS_IP`.

### 14.8 Add the secrets on GitHub

In **each** repository (`md-fashion-backend` and `md-fashion-frontend`): **Settings → Secrets and
variables → Actions → New repository secret**, three times:

| Name | Value |
| --- | --- |
| `DEPLOY_HOST` | `YOUR_VPS_IP` |
| `DEPLOY_SSH_KEY` | the private key from 14.7, including the `-----BEGIN ...-----` and `-----END ...-----` lines |
| `DEPLOY_KNOWN_HOSTS` | the `ssh-keyscan` line from 14.7 |

Then delete the private key from the server; GitHub now holds the only copy:

```bash
shred -u /tmp/gh_actions /tmp/gh_actions.pub
```

### 14.9 Push the workflows

The workflows are `.github/workflows/ci-deploy.yml` in both repositories. Commit and push them to `main`
(or merge a pull request that contains them). In GitHub → **Actions** you see `check`, then `deploy`
with the server's build log streamed live. A green `deploy` means the new commit is live.

### 14.10 Everyday use

| Want to | Do |
| --- | --- |
| Ship a change | Merge the pull request into `main`. Pushes that only touch docs / `*.md` do not deploy. |
| Re-deploy the current `main` | GitHub → Actions → **CI / Deploy** → **Run workflow** |
| See what is live | `sudo -u garment -H garment-deploy status` |
| Roll back | `sudo -u garment -H garment-deploy rollback backend` (or `frontend`). Code only: migrations are not undone. |
| Deploy by hand | `sudo -u garment -H garment-deploy backend main` |
| Restore the database from before a deploy | `ls /srv/garment/backups/`, then `pg_restore` (see §12) |
| Replace the GitHub deploy key (lost, leaked, new repo) | See below. The old key stops working at once. |

Replacing the deploy key. There is no way to read the old one back, and no need to:

```bash
sudo -u garment sed -i '/github-actions-deploy/d' /srv/garment/.ssh/authorized_keys
ssh-keygen -t ed25519 -N "" -C "github-actions-deploy" -f /tmp/gh_actions
echo "restrict,command=\"/usr/local/bin/garment-deploy\" $(cat /tmp/gh_actions.pub)" | sudo -u garment tee -a /srv/garment/.ssh/authorized_keys > /dev/null
cat /tmp/gh_actions        # paste into DEPLOY_SSH_KEY → Update, in both repositories
shred -u /tmp/gh_actions /tmp/gh_actions.pub
```

Rules that keep deploys safe:
- Migrations run **before** the new API starts while the old one still serves requests. Keep them
  backward compatible: add columns or tables first, remove old ones in a later release.
- Only commits on `main` can be deployed; the script refuses anything else.
- Deploys run one at a time (a server-side lock plus a GitHub concurrency group).
- Revoke GitHub's access at any time by deleting its line from `/srv/garment/.ssh/authorized_keys`.

## 15. Day-to-day operations

```bash
journalctl -u garment-api -f                 # live API logs (JSON, one line per request)
journalctl -u garment-web -f
sudo systemctl restart garment-api garment-web
sudo tail -f /var/log/nginx/error.log
sudo -iu garment bash -c "cd ~/md-fashion-backend && npm run db:status"
```

Emergency "sign everyone out": see `authentication.md` §14.

## 16. Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| API service keeps restarting | `journalctl -u garment-api -n 50`. Usually `Invalid environment configuration`: `CLIENT_URL` not `https://`, placeholder `CSRF_SECRET`, `MAIL_TRANSPORT=outbox`, or missing `RESEND_API_KEY`. |
| `502 Bad Gateway` | `garment-web` not running or not on 3001: `systemctl status garment-web`. |
| Login succeeds but you are bounced back to `/login` | Site opened over plain `http`, or on a hostname other than `CLIENT_URL` (www vs non-www). `__Host-` cookies need HTTPS. |
| `CSRF_INVALID` / 403 on every save | `CLIENT_URL` does not exactly match the address in the browser bar. Fix it, `sudo systemctl restart garment-api`. |
| `RATE_LIMITED` for the whole office | Everyone shares one public IP. Raise `API_RATE_LIMIT_PER_MINUTE`, restart the API. |
| `permission denied for table ...` | A table was created by a role other than `garment_owner`. As postgres: `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO garment_app; GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO garment_app;` |
| `next build` killed | Out of memory: check swap is on (`swapon --show`). |
| Invitation emails never arrive | Resend dashboard → Logs. `MAIL_FROM` must use the verified domain. |
| Certificate errors | DNS not pointing at the VPS yet, or port 80 blocked. `sudo certbot renew --dry-run`. |
