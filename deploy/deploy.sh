#!/bin/sh
# Redeploys one service of one environment:  deploy.sh <live|dev> <api|web>
# CI's SSH key is pinned to this script in authorized_keys (command="..."), so the
# arguments arrive in SSH_ORIGINAL_COMMAND and a leaked key can only redeploy.
set -euf
# shellcheck disable=SC2086 # split "live api" into two arguments on purpose
set -- ${SSH_ORIGINAL_COMMAND:-$*}

case "${1:-}" in live | dev) ;; *) echo "usage: deploy.sh <live|dev> <api|web>" >&2; exit 2 ;; esac
cd "/opt/md/$1"

# One deploy at a time (the backend and frontend pipelines can finish together).
exec 9>/opt/md/.deploy.lock
flock 9

case "${2:-}" in
  api)
    docker compose pull migrate api
    # Migrations first; if they fail, the running API is left untouched.
    docker compose run --rm migrate
    docker compose up -d --no-deps --wait api
    ;;
  web)
    docker compose pull web
    docker compose up -d --no-deps --wait web
    ;;
  *) echo "usage: deploy.sh <live|dev> <api|web>" >&2; exit 2 ;;
esac

docker image prune -f >/dev/null
echo "deployed $1 $2"
