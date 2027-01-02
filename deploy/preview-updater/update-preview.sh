#!/usr/bin/env bash
set -euo pipefail

COMPOSE_DIR="${COMPOSE_DIR:-/root/s3/kryeit-mapper-preview}"
SERVICE_NAME="${SERVICE_NAME:-kryeit-mapper-preview}"
CONTAINER_NAME="${CONTAINER_NAME:-kryeit-mapper-preview}"
IMAGE_REPO="${IMAGE_REPO:-ghcr.io/kryeit/kryeit_mapper}"
IMAGE_TAG="${IMAGE_TAG:-main}"
IMAGE_REF="${IMAGE_REPO}:${IMAGE_TAG}"
DOCKER_NETWORK="${DOCKER_NETWORK:-s3_default}"
HEALTH_PORT="${HEALTH_PORT:-8080}"
HEALTH_PATH="${HEALTH_PATH:-/preview/api/config}"
HEALTH_TIMEOUT_SECS="${HEALTH_TIMEOUT_SECS:-30}"
LOCK_FILE="${LOCK_FILE:-/run/kryeit-mapper-preview-update.lock}"

log() {
  printf '[%s] %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$*"
}

get_container_ip() {
  local ip
  ip="$(docker inspect -f "{{with index .NetworkSettings.Networks \"${DOCKER_NETWORK}\"}}{{.IPAddress}}{{end}}" "$CONTAINER_NAME" 2>/dev/null || true)"
  if [[ -z "$ip" ]]; then
    ip="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{if .IPAddress}}{{.IPAddress}}{{break}}{{end}}{{end}}' "$CONTAINER_NAME" 2>/dev/null || true)"
  fi
  printf '%s' "$ip"
}

check_health() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT_SECS))
  local status ip url

  while (( SECONDS < deadline )); do
    status="$(docker inspect -f '{{.State.Status}}' "$CONTAINER_NAME" 2>/dev/null || true)"
    if [[ "$status" == "running" ]]; then
      if [[ -n "${HEALTH_URL:-}" ]]; then
        url="$HEALTH_URL"
      else
        ip="$(get_container_ip)"
        url=""
        if [[ -n "$ip" ]]; then
          url="http://${ip}:${HEALTH_PORT}${HEALTH_PATH}"
        fi
      fi

      if [[ -n "$url" ]] && curl -fsS --max-time 3 "$url" >/dev/null 2>&1; then
        return 0
      fi
    fi
    sleep 2
  done

  return 1
}

prune_old_images() {
  local keep_current="$1"
  local keep_previous="$2"
  local img_id

  while IFS= read -r img_id; do
    [[ -z "$img_id" ]] && continue
    if [[ "$img_id" == "$keep_current" || ( -n "$keep_previous" && "$img_id" == "$keep_previous" ) ]]; then
      continue
    fi
    log "Pruning old image ${img_id}"
    docker image rm -f "$img_id" >/dev/null 2>&1 || true
  done < <(docker image ls --no-trunc --format '{{.ID}}' "$IMAGE_REPO" | sort -u)
}

main() {
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    exit 0
  fi

  cd "$COMPOSE_DIR"

  local prev_image_id new_image_id
  prev_image_id="$(docker inspect -f '{{.Image}}' "$CONTAINER_NAME" 2>/dev/null || true)"

  docker compose pull -q "$SERVICE_NAME"
  new_image_id="$(docker image inspect -f '{{.Id}}' "$IMAGE_REF")"

  if [[ -n "$prev_image_id" && "$prev_image_id" == "$new_image_id" ]]; then
    exit 0
  fi

  log "New image detected for ${IMAGE_REF}: ${prev_image_id:-<none>} -> ${new_image_id}"
  docker compose up -d --no-deps --pull never "$SERVICE_NAME"

  if check_health; then
    log "Healthcheck passed for ${CONTAINER_NAME} (${new_image_id})."
    prune_old_images "$new_image_id" "$prev_image_id"
    exit 0
  fi

  log "ERROR: Healthcheck failed after ${HEALTH_TIMEOUT_SECS}s for ${CONTAINER_NAME} (${new_image_id})."
  if [[ -n "$prev_image_id" ]] && docker image inspect "$prev_image_id" >/dev/null 2>&1; then
    log "Rolling back ${IMAGE_REF} to previous image ${prev_image_id}..."
    docker tag "$prev_image_id" "$IMAGE_REF"
    docker compose up -d --no-deps --pull never "$SERVICE_NAME"
    log "Rollback completed: ${CONTAINER_NAME} restored to ${prev_image_id}."
  else
    log "ERROR: No previous local image available for rollback."
  fi

  exit 1
}

main "$@"
