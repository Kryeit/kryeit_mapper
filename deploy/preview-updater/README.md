# Kryeit Mapper Preview Auto-Updater (`hetzner-mc`)

Pull-based systemd updater that keeps the `/preview` container on `hetzner-mc` mirrored to `ghcr.io/kryeit/kryeit_mapper:main` built by GitHub Actions (`.github/workflows/ci.yml`).

## How It Works

1. Every 2 minutes (`kryeit-mapper-preview-update.timer`), systemd runs `/usr/local/bin/kryeit-mapper-preview-update.sh` with `Nice=15` and `IOSchedulingClass=idle`.
2. The script acquires an exclusive `flock` lock at `/run/kryeit-mapper-preview-update.lock` so runs never overlap.
3. It inspects the running `kryeit-mapper-preview` container's image ID and runs `docker compose pull -q kryeit-mapper-preview` in `/root/s3/kryeit-mapper-preview`.
4. If the pulled image ID matches the running container's image ID, it exits `0` immediately without restarting.
5. If a new image was pulled, it recreates only `kryeit-mapper-preview` (`docker compose up -d --no-deps --pull never kryeit-mapper-preview`) and healthchecks `http://<container-ip>:8080/preview/api/config` on the `s3_default` Docker network (retrying for up to 30 seconds).
6. **On healthcheck success:** prunes older `ghcr.io/kryeit/kryeit_mapper` images, keeping only the current image ID and the immediate previous image ID (to protect disk space on `hetzner-mc`).
7. **On healthcheck failure:** re-tags the previous image ID back to `ghcr.io/kryeit/kryeit_mapper:main`, recreates the container with `--pull never`, logs the failure, and exits non-zero.

## Prerequisites: GHCR Package Visibility

After the first `CI` workflow `publish` job succeeds on `main`:

1. Open **GitHub → `Kryeit` org (or `Kryeit/kryeit_mapper` repo) → Packages → `kryeit_mapper` → Package settings**.
2. Confirm the package visibility is **Public** so `hetzner-mc` can pull `ghcr.io/kryeit/kryeit_mapper:main` without storing credentials on the server.
   - Verify from `hetzner-mc`:
     ```bash
     docker pull ghcr.io/kryeit/kryeit_mapper:main
     ```
   - *(If the package must remain private, run `docker login ghcr.io` once on `hetzner-mc` using a fine-grained PAT with `read:packages` scope.)*

## Installation & Cutover on `hetzner-mc`

### 1. Switch `docker-compose.yml` to the GHCR image

In `/root/s3/kryeit-mapper-preview/docker-compose.yml`, change the `image:` line from the local build tag to GHCR:

```yaml
services:
  kryeit-mapper-preview:
    image: ghcr.io/kryeit/kryeit_mapper:main
    container_name: kryeit-mapper-preview
```

Pull and recreate once to verify before enabling the timer:

```bash
cd /root/s3/kryeit-mapper-preview
docker compose pull kryeit-mapper-preview
docker compose up -d --no-deps kryeit-mapper-preview
IP=$(docker inspect -f '{{with index .NetworkSettings.Networks "s3_default"}}{{.IPAddress}}{{end}}' kryeit-mapper-preview)
curl -fsS "http://${IP}:8080/preview/api/config" | head -c 200; echo
```

### 2. Install the updater script and systemd units

Copy the files from `deploy/preview-updater/` onto `hetzner-mc`:

```bash
install -m 0755 update-preview.sh /usr/local/bin/kryeit-mapper-preview-update.sh
install -m 0644 kryeit-mapper-preview-update.service /etc/systemd/system/kryeit-mapper-preview-update.service
install -m 0644 kryeit-mapper-preview-update.timer /etc/systemd/system/kryeit-mapper-preview-update.timer

systemctl daemon-reload
systemctl enable --now kryeit-mapper-preview-update.timer
```

### 3. Verify timer & run a test invocation

```bash
systemctl list-timers kryeit-mapper-preview-update.timer
systemctl start kryeit-mapper-preview-update.service
journalctl -u kryeit-mapper-preview-update.service -n 30 --no-pager
```

## Operations: Logs & Manual Rollback

### Check updater logs and container status

```bash
journalctl -u kryeit-mapper-preview-update.service -n 50 --no-pager
docker ps --filter name=kryeit-mapper-preview
docker image ls --no-trunc ghcr.io/kryeit/kryeit_mapper
```

### Manual rollback to the previous local image

Because the updater always retains the immediate previous image ID locally:

```bash
# 1. List retained images (the untagged <none> entry is the previous build)
docker image ls --no-trunc ghcr.io/kryeit/kryeit_mapper

# 2. Pause the timer so it does not re-pull :main while investigating
systemctl stop kryeit-mapper-preview-update.timer

# 3. Re-tag the previous image ID and recreate the container
docker tag <PREVIOUS_IMAGE_ID> ghcr.io/kryeit/kryeit_mapper:main
cd /root/s3/kryeit-mapper-preview
docker compose up -d --no-deps --pull never kryeit-mapper-preview
```

Alternatively, pin a specific commit tag (`ghcr.io/kryeit/kryeit_mapper:sha-<commit>`) in `/root/s3/kryeit-mapper-preview/docker-compose.yml`. Re-enable the timer once a fixed build is published to `main`:

```bash
systemctl start kryeit-mapper-preview-update.timer
```
