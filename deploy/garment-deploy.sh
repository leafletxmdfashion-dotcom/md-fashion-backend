#!/usr/bin/env bash
# Garment Manager deploy, installed on the VPS as /usr/local/bin/garment-deploy.
#
# Builds one commit of one app into its own release directory, switches the app's
# "current" symlink to it and restarts the service. If the new release is not healthy
# it switches straight back. The previous release stays on disk for an instant rollback.
#
#   garment-deploy backend|frontend <commit-sha|main>   deploy that commit of main
#   garment-deploy rollback backend|frontend           switch back to the previous release
#   garment-deploy status                              show the live releases
#
# Runs as the garment user. GitHub Actions calls it over SSH with a key whose
# authorized_keys entry forces this command, so that key can do nothing else.
# Setup: docs/deployment.md §14.
set -euo pipefail

ROOT=/srv/garment
KEEP_RELEASES=3
API_HEALTH=http://127.0.0.1:5100/health
WEB_HEALTH=http://127.0.0.1:3001/login

export HOME=$ROOT

log() { printf '\n==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
usage() {
  printf 'usage: garment-deploy backend|frontend <commit-sha|main>\n       garment-deploy rollback backend|frontend\n       garment-deploy status\n' >&2
  exit 64
}

repo_dir() { echo "$ROOT/md-fashion-$1"; }
service_of() { if [[ $1 == backend ]]; then echo garment-api; else echo garment-web; fi; }
health_of() { if [[ $1 == backend ]]; then echo "$API_HEALTH"; else echo "$WEB_HEALTH"; fi; }
env_file_of() { if [[ $1 == backend ]]; then echo .env; else echo .env.production; fi; }

lock() {
  exec 9>"$ROOT/.deploy.lock"
  flock -w 1800 9 || die "another deploy is still running"
}

wait_healthy() {
  for _ in $(seq 1 30); do
    curl -fs -o /dev/null --max-time 5 "$1" && return 0
    sleep 2
  done
  return 1
}

# Atomic switch: a new symlink is renamed over the old one, then the service restarts.
switch_to() {
  ln -sfn "$2" "$ROOT/current/$1.tmp"
  mv -Tf "$ROOT/current/$1.tmp" "$ROOT/current/$1"
  sudo -n /usr/bin/systemctl restart "$(service_of "$1")"
}

backup_database() {
  local url
  url=$(grep -E '^DIRECT_URL=' "$ROOT/shared/backend.env" | cut -d= -f2- | tr -d "\"'")
  [[ -n $url ]] || die "DIRECT_URL is missing in $ROOT/shared/backend.env"
  mkdir -p "$ROOT/backups"
  pg_dump -Fc -f "$ROOT/backups/predeploy-$(date +%Y%m%d-%H%M%S).dump" "$url"
  ls -1t "$ROOT"/backups/predeploy-*.dump | tail -n +11 | xargs -r rm -f
}

prune_releases() {
  local app=$1 live dir
  live=$(readlink -e "$ROOT/current/$app")
  cd "$(repo_dir "$app")"
  ls -1dt "$ROOT/releases/$app"/*/ 2>/dev/null | tail -n +$((KEEP_RELEASES + 1)) | while read -r dir; do
    dir=${dir%/}
    [[ $(readlink -f "$dir") == "$live" ]] && continue
    git worktree remove --force "$dir" 2>/dev/null || rm -rf "$dir"
  done || true
  git worktree prune
}

deploy() {
  local app=$1 ref=$2 sha release previous
  lock
  cd "$(repo_dir "$app")"

  log "Fetching $app"
  git fetch --quiet origin main
  [[ $ref == main ]] && ref=origin/main
  git cat-file -e "$ref^{commit}" 2>/dev/null || die "unknown commit $ref"
  git merge-base --is-ancestor "$ref" origin/main || die "$ref is not on main"
  sha=$(git rev-parse "$ref")
  release="$ROOT/releases/$app/$sha"
  previous=$(readlink -e "$ROOT/current/$app" 2>/dev/null || true)
  if [[ $previous == "$release" ]]; then
    log "$app is already at ${sha:0:12}"
    return 0
  fi

  log "Building $app ${sha:0:12}"
  git worktree remove --force "$release" 2>/dev/null || rm -rf "$release"
  git worktree prune
  mkdir -p "$ROOT/releases/$app"
  git worktree add --quiet --detach "$release" "$sha"
  ln -s "$ROOT/shared/$app.env" "$release/$(env_file_of "$app")"
  cd "$release"
  npm ci --no-audit --no-fund
  if [[ $app == backend ]]; then
    npm run build
    log "Backing up the database"
    backup_database
    log "Migrating the database"
    npm run db:migrate
  else
    # Reusing the build cache keeps `next build` fast in a fresh directory.
    if [[ -n $previous && -d $previous/.next/cache ]]; then
      mkdir -p .next
      cp -a "$previous/.next/cache" .next/
    fi
    npm run build
  fi

  log "Switching $app to ${sha:0:12}"
  switch_to "$app" "$release"
  if ! wait_healthy "$(health_of "$app")"; then
    if [[ -n $previous ]]; then
      log "Health check failed: switching back to ${previous##*/}"
      switch_to "$app" "$previous"
    fi
    die "$app ${sha:0:12} did not become healthy; see: journalctl -u $(service_of "$app") -n 50"
  fi
  if [[ -n $previous ]]; then echo "$previous" > "$ROOT/current/$app.previous"; fi
  prune_releases "$app"
  log "$app ${sha:0:12} is live"
}

rollback() {
  local app=$1 live previous
  lock
  live=$(readlink -e "$ROOT/current/$app")
  previous=$(cat "$ROOT/current/$app.previous" 2>/dev/null || true)
  [[ -n $previous && -d $previous ]] || die "no previous $app release to roll back to"

  log "Rolling $app back to ${previous##*/}"
  switch_to "$app" "$previous"
  wait_healthy "$(health_of "$app")" || die "$app is not healthy after the rollback; see: journalctl -u $(service_of "$app") -n 50"
  echo "$live" > "$ROOT/current/$app.previous"
  log "$app is live at ${previous##*/} (database migrations are not undone)"
}

status() {
  local app
  for app in backend frontend; do
    printf '%-9s live: %s\n          previous: %s\n' "$app" \
      "$(readlink "$ROOT/current/$app" 2>/dev/null || echo none)" \
      "$(cat "$ROOT/current/$app.previous" 2>/dev/null || echo none)"
  done
}

[[ $(id -un) == garment ]] || die "run as garment: sudo -u garment -H garment-deploy ..."

# Over SSH the arguments arrive in SSH_ORIGINAL_COMMAND; run by hand they are "$@".
if [[ -n ${SSH_ORIGINAL_COMMAND:-} ]]; then
  read -r -a args <<< "$SSH_ORIGINAL_COMMAND"
else
  args=("$@")
fi
(( ${#args[@]} <= 2 )) || usage
cmd=${args[0]:-}
arg=${args[1]:-}

case $cmd in
  backend | frontend) [[ $arg =~ ^([0-9a-f]{40}|main)$ ]] || usage; deploy "$cmd" "$arg" ;;
  rollback) [[ $arg == backend || $arg == frontend ]] || usage; rollback "$arg" ;;
  status) [[ -z $arg ]] || usage; status ;;
  *) usage ;;
esac
