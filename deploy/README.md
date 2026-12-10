# Deployment: VPS + Docker

Two environments on one VPS, deployed automatically from GitHub:

| Branch    | Environment | URL (example)             | Image tag |
| --------- | ----------- | ------------------------- | --------- |
| `develop` | dev         | `https://dev.example.com` | `dev`     |
| `main`    | live        | `https://app.example.com` | `live`    |

```
Internet ──443──> Caddy (edge, TLS) ──> md-live-web ──/api/v1──> md-live-api ──> md-live-db
                                    └─> md-dev-web  ──/api/v1──> md-dev-api  ──> md-dev-db
```

- **Caddy** is the only container with public ports. It gets and renews Let's Encrypt certificates by itself.
- **web** (Next.js) serves pages and proxies `/api/v1` to its own stack's **api**, so cookies stay first-party.
- **db** (PostgreSQL 18) sits on an internal network: no internet access, unreachable from web or Caddy.
- **migrate** runs `prisma migrate deploy` before every API release. A failed migration leaves the running API untouched.
- GitHub Actions builds the images and pushes them to GHCR. The server never builds; it only pulls.

Files in this folder, copied to the server once:

| File                | Server path                     | Purpose                                       |
| ------------------- | ------------------------------- | --------------------------------------------- |
| `edge/compose.yaml` | `/opt/md/edge/`                 | Caddy                                         |
| `edge/Caddyfile`    | `/opt/md/edge/`                 | Domain → stack routing                        |
| `compose.yaml`      | `/opt/md/live/`, `/opt/md/dev/` | App stack (db, migrate, api, web)             |
| `.env.example`      | → `/opt/md/{live,dev}/.env`     | Per-environment settings and secrets          |
| `deploy.sh`         | `/opt/md/`                      | Called by CI over SSH to roll out one service |
| `backup.sh`         | `/opt/md/`                      | Nightly database dumps                        |

Replace `app.example.com`, `dev.example.com` and `203.0.113.10` (the VPS IP) everywhere below with your own values.

---

## 1. Before you start

- A VPS running **Ubuntu 24.04 LTS** with at least **2 vCPU / 4 GB RAM** (two full stacks; 2 GB works with the swap file from step 3).
- A domain whose DNS you control.
- A [Resend](https://resend.com) account with your sending domain verified, and an API key. The API refuses to start in production without one (password reset and invitation mail).
- Admin access to both GitHub repositories (`md-fashion-backend`, `md-fashion-frontend`).
- An SSH key on your computer (`ssh-keygen -t ed25519` if you have none), added to the VPS for `root` when you created it.

## 2. DNS

At your DNS provider, create:

| Type | Name  | Value          |
| ---- | ----- | -------------- |
| A    | `app` | `203.0.113.10` |
| A    | `dev` | `203.0.113.10` |

Add matching `AAAA` records if the VPS has IPv6. Confirm with `nslookup app.example.com` before step 5; Caddy cannot get certificates until DNS points at the server.

## 3. Server setup (once, as root)

```bash
ssh root@203.0.113.10

apt update && apt full-upgrade -y
apt install -y ufw fail2ban unattended-upgrades
dpkg-reconfigure -plow unattended-upgrades          # answer "Yes": automatic security updates

# The account you use from now on (admin + deployments)
adduser deploy                                       # set a strong password; sudo asks for it
usermod -aG sudo deploy
install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
install -m 600 -o deploy -g deploy /root/.ssh/authorized_keys /home/deploy/.ssh/authorized_keys

# Firewall: SSH, HTTP, HTTPS (+ HTTP/3)
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 443/udp
ufw enable

# Swap (skip with 4 GB RAM or more)
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
```

**SSH hardening.** Open a *second* terminal and confirm that `ssh deploy@203.0.113.10` works and that `sudo -v` accepts the password. Only then, back in the root session:

```bash
cat > /etc/ssh/sshd_config.d/10-hardening.conf <<'EOF'
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
EOF
sshd -t && systemctl restart ssh
```

> **Warning:** restarting SSH before key login as `deploy` works can lock you out of the server. Keep the root session open until the new login is confirmed.

## 4. Docker

Still as root:

```bash
curl -fsSL https://get.docker.com | sh
usermod -aG docker deploy

# Container logs: compact format, rotated automatically
echo '{ "log-driver": "local" }' > /etc/docker/daemon.json
systemctl restart docker
exit                                                 # done with root
```

Membership of the `docker` group equals root on this host; give the `deploy` login only to trusted people.

Docker-published ports bypass `ufw`. That is fine here: only Caddy publishes ports (80/443); the databases publish none.

## 5. Project files

On **your computer**, from the folder that contains `md_backend`:

```bash
ssh deploy@203.0.113.10 'sudo install -d -o deploy -g deploy /opt/md'
cd md_backend/deploy
scp -r edge compose.yaml .env.example deploy.sh backup.sh deploy@203.0.113.10:/opt/md/
```

On the **server** (`ssh deploy@203.0.113.10`):

```bash
cd /opt/md
chmod +x deploy.sh backup.sh
mkdir -p live dev backups
cp compose.yaml live/ && cp compose.yaml dev/

# Edge (Caddy) settings
cp edge/.env.example edge/.env
nano edge/.env              # ACME_EMAIL, LIVE_DOMAIN=app.example.com, DEV_DOMAIN=dev.example.com

# One .env per environment, each with fresh random secrets
for env in live dev; do
  cp .env.example $env/.env && chmod 600 $env/.env
  sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 32)/; s/^CSRF_SECRET=.*/CSRF_SECRET=$(openssl rand -hex 32)/" $env/.env
done
sed -i 's/^COMPOSE_PROJECT_NAME=.*/COMPOSE_PROJECT_NAME=md-dev/; s/^TAG=.*/TAG=dev/' dev/.env

nano live/.env              # DOMAIN=app.example.com, MAIL_FROM, RESEND_API_KEY
nano dev/.env               # DOMAIN=dev.example.com, MAIL_FROM, RESEND_API_KEY
```

Rules for `.env`:

- `DOMAIN` must be exactly the hostname people type in the browser. A mismatch fails every form with `CSRF_INVALID`.
- `POSTGRES_PASSWORD` takes effect only when the database is first created. Changing it later also needs `ALTER USER` inside Postgres.
- Each environment has its own secrets. Never copy live secrets into dev.

Start the edge proxy. It also creates the shared `edge` network that both app stacks join:

```bash
cd /opt/md/edge && docker compose up -d
```

## 6. Registry access (server → GHCR)

The images are private. Give the server read-only access:

1. GitHub → *Settings → Developer settings → Personal access tokens → Tokens (classic) → Generate new token (classic)*.
   Scope: **`read:packages` only**. Name: `md-vps-pull`.
2. On the server:

```bash
read -rsp "GHCR token: " T; echo
echo "$T" | docker login ghcr.io -u <your-github-username> --password-stdin
unset T
```

## 7. CI access (GitHub → server)

CI gets its own SSH key, locked to `deploy.sh`: a leaked key can only redeploy, never open a shell.

On **your computer**:

```bash
ssh-keygen -t ed25519 -N "" -C github-actions -f md-ci       # creates md-ci and md-ci.pub
ssh-keyscan -t ed25519 203.0.113.10 > md-ci.known_hosts
ssh-keygen -lf md-ci.known_hosts                              # note the fingerprint
```

On the **server**, compare with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`; the fingerprints must match. Then `nano ~/.ssh/authorized_keys` and add **one** new line: the `command=` prefix followed by the contents of `md-ci.pub`:

```
command="/opt/md/deploy.sh",restrict ssh-ed25519 AAAA...rest-of-md-ci.pub... github-actions
```

Test from your computer; it must print the usage message, not open a shell:

```bash
ssh -i md-ci deploy@203.0.113.10 hello        # → usage: deploy.sh <live|dev> <api|web>
```

In **each** repository (`md-fashion-backend` and `md-fashion-frontend`), *Settings → Secrets and variables → Actions*:

| Kind     | Name              | Value                                         |
| -------- | ----------------- | --------------------------------------------- |
| Secret   | `VPS_SSH_KEY`     | full contents of `md-ci` (the private key)    |
| Secret   | `VPS_KNOWN_HOSTS` | contents of `md-ci.known_hosts`               |
| Variable | `VPS_HOST`        | `203.0.113.10` (same host as in known_hosts)  |

Then delete `md-ci` from your computer.

## 8. First deploy: dev

1. Commit the Docker and workflow files in both repos, open a PR into `develop`, merge it.
2. In each repo's *Actions* tab the run goes **check → image → deploy**. The first deploy creates the database, runs every migration and starts the service.
3. On the server:

```bash
cd /opt/md/dev && docker compose ps          # db, api, web "healthy"; migrate "Exited (0)"
```

4. Create the first owner account (the prompts keep the password out of shell history):

```bash
cd /opt/md/dev
read -rp "Owner email: " E; read -rp "Owner name: " N; read -rsp "Password: " P; echo
docker compose run --rm -e BOOTSTRAP_OWNER_EMAIL="$E" -e BOOTSTRAP_OWNER_NAME="$N" \
  -e BOOTSTRAP_OWNER_PASSWORD="$P" api node dist/scripts/bootstrap-owner.js
unset P
```

5. Open `https://dev.example.com`, sign in, and click through the main pages.

## 9. Go live

### 9a. Move existing data from Neon (skip for a fresh start)

Stop all writes on the old system first (sign everyone out or stop the old API), so nothing is lost between dump and restore.

```bash
cd /opt/md/live
docker compose up -d --wait db

# Neon console → Connection details → the *unpooled* connection string
read -rsp "Neon URL: " NEON; echo
docker run --rm postgres:18-alpine pg_dump "$NEON" -Fc --no-owner --no-acl > /opt/md/backups/neon-import.dump
unset NEON

docker compose exec -T db pg_restore -U garment -d garment --no-owner --no-acl --single-transaction \
  < /opt/md/backups/neon-import.dump
```

`--single-transaction` makes the restore all-or-nothing: on any error nothing is imported; fix the cause and rerun. The Neon data carries its migration history, so the first live deploy applies only newer migrations. Keep the Neon project (paused) for a few weeks as a fallback.

### 9b. Release

1. In **backend**, open a PR `develop → main`, merge, and wait for its deploy to finish. Then the same in **frontend**.
2. `cd /opt/md/live && docker compose ps`: everything healthy.
3. Fresh start only: create the owner as in step 8.4, inside `/opt/md/live`.
4. Open `https://app.example.com` and sign in.

## 10. Backups

```bash
crontab -e
# add this line:
30 2 * * * /opt/md/backup.sh >> /opt/md/backups/backup.log 2>&1
```

Run `/opt/md/backup.sh` once by hand, then check `ls -lh /opt/md/backups`.

> **Warning:** these dumps sit on the same disk as the database; if the VPS is lost, they go with it. Copy `/opt/md/backups` off the server daily (for example `rclone` to Backblaze B2, S3 or Google Drive) and turn on your provider's snapshots.

**Restore** a dump. This replaces all data of that environment:

```bash
cd /opt/md/live
docker compose stop api web
docker compose exec -T db sh -c 'dropdb -U garment --force garment && createdb -U garment garment'
docker compose exec -T db pg_restore -U garment -d garment --no-owner --single-transaction \
  < /opt/md/backups/live-YYYY-MM-DD-HHMM.dump
docker compose up -d --wait
```

Practise this on **dev** with a live dump from time to time. Dev then holds real data and real email addresses, so treat it accordingly.

## 11. Day-to-day workflow

1. Branch from `develop` → work → PR into `develop`. The PR runs the checks (lint, types, tests).
2. Merge → dev updates itself within minutes. Test on `https://dev.example.com`.
3. PR `develop → main` → merge → live updates itself.
4. A change spanning both repos: release **backend first** (keep migrations additive so the running frontend keeps working), then frontend.
5. Hotfix: branch from `main` → PR into `main` → afterwards merge `main` back into `develop`.

Recommended for both repos (*Settings → Branches → Add rule*, for `main` and `develop`): require a pull request and require the **check** job to pass.

## 12. Operations

```bash
cd /opt/md/live                                  # or /opt/md/dev
docker compose ps                                # state and health
docker compose logs -f api                       # follow logs (also: web, db, migrate)
docker compose logs --since 1h web
docker compose restart api
docker compose exec db psql -U garment garment   # SQL console
docker stats                                     # CPU / memory per container
/opt/md/deploy.sh live web                       # redeploy by hand, same as CI
```

**Roll back** one service to an earlier build (every build is also tagged `sha-<commit>`):

```bash
cd /opt/md/live
IMG=ghcr.io/leafletxmdfashion-dotcom/md-fashion-frontend    # or md-fashion-backend
docker pull $IMG:sha-<good-commit> && docker tag $IMG:sha-<good-commit> $IMG:live
docker compose up -d --no-deps --wait web                   # or: api
```

Migrations are never rolled back, so roll the API back only to a build that works with the current schema. For a lasting rollback, `git revert` on `main` and let CI deploy.

**Change settings or deploy files:** edit `.env` (or `scp` the new `compose.yaml` / `Caddyfile` up), then run `docker compose up -d` in that folder. Rotating `CSRF_SECRET` signs nobody out; it only invalidates forms that are open at that moment.

## 13. Troubleshooting

| Symptom                                       | Check                                                                                                     |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Certificate error / no HTTPS                  | DNS points at the VPS; ports 80/443 open; `cd /opt/md/edge && docker compose logs caddy`                  |
| `502 Bad Gateway`                             | `docker compose ps` in that environment: is `web` healthy? `docker network inspect edge` lists `md-*-web` |
| api restarts in a loop                        | `docker compose logs api`: `Invalid environment configuration` names the missing or wrong `.env` value    |
| `migrate` exited with an error                | `docker compose logs migrate`; the old API is still serving. Fix, then rerun the deploy                   |
| Every form fails with `CSRF_INVALID`          | `DOMAIN` in `.env` differs from the address in the browser                                                |
| CI: `Host key verification failed`            | `VPS_KNOWN_HOSTS` was made for a different host than `VPS_HOST`                                           |
| CI: `Permission denied (publickey)`           | the `command=...` line in `~/.ssh/authorized_keys` is broken or holds another key                         |
| Server: `pull access denied` / `unauthorized` | redo step 6 (`docker login ghcr.io`); the token needs `read:packages`                                     |
| Disk filling up                               | `docker system df`; `docker image prune -a` removes images no container uses                              |
