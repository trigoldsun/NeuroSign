#!/usr/bin/env bash
# Minimal backup for the Qiyin Docker Compose stack (database + object storage).
# Usage: ./scripts/backup.sh
set -euo pipefail

cd "$(dirname "$0")/.."
ts="$(date +%Y%m%d-%H%M%S)"
backup_root="${BACKUP_ROOT:-backups}"
dest="${backup_root}/${ts}"
mkdir -p "${dest}"

echo "[1/3] Dumping PostgreSQL..."
docker compose exec -T db pg_dump -U qiyin -d qiyin --format=custom > "${dest}/qiyin.dump"

echo "[2/3] Copying MinIO data directory..."
docker cp wkbd10-esign-minio:/data "${dest}/minio-data"

echo "[3/3] Writing checksums..."
(
  cd "${dest}"
  if command -v sha256sum >/dev/null 2>&1; then
    find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS
  else
    find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 shasum -a 256 > SHA256SUMS
  fi
)

du -sh "${dest}"
echo "Backup created at ${dest}"
echo "Keep backups encrypted and off-host in production. Restore steps: scripts/restore.md"
