# 最小备份与恢复操作（R2 迭代一）

> 这是面向本地/单机 Docker Compose 的最小恢复流程，不替代生产级备份系统。恢复会覆盖当前数据库与对象存储，执行前必须确认备份完整性并停止写入。

## 1. 创建备份

```bash
cd <项目根目录>
./scripts/backup.sh
```

产物：`backups/<时间戳>/qiyin.dump`（PostgreSQL custom format）、`minio-data/`（MinIO `/data` 目录副本）、`SHA256SUMS`。

- 默认保留在项目目录；生产应复制到独立加密介质/异地存储，并设置保留周期。
- 建议在低峰期执行；`pg_dump` 为一致性逻辑备份，MinIO 复制期间尽量避免大量上传。

## 2. 校验备份

```bash
cd backups/<时间戳>
sha256sum -c SHA256SUMS   # macOS 使用: shasum -a 256 -c SHA256SUMS
```

## 3. 恢复（需人工确认）

1. 停止 API/Worker，防止写入：

```bash
docker compose stop api worker web
```

2. 恢复数据库：

```bash
docker compose up -d db
docker compose exec -T db dropdb -U qiyin --if-exists qiyin
docker compose exec -T db createdb -U qiyin qiyin
docker compose exec -T db pg_restore -U qiyin -d qiyin --clean --if-exists --no-owner < backups/<时间戳>/qiyin.dump
docker compose exec -T db psql -U qiyin -d qiyin -c "select version_num from alembic_version;"
```

3. 恢复对象存储：

```bash
docker compose stop minio
docker run --rm -v wkbd10-esign-minio:/data -v "$PWD/backups/<时间戳>/minio-data:/backup:ro" alpine \
  sh -c "rm -rf /data/* && cp -a /backup/. /data/"
docker compose start minio
```

4. 启动并验证：

```bash
docker compose up -d api worker web
curl -fsS http://localhost:38080/readyz
```

在浏览器抽查：登录、信封列表、已完成信封下载合并 PDF 与完成证书、`/verify` 校验。

## 4. 注意

- 恢复前可用 `docker run --rm -v wkbd10-esign-minio:/data alpine ls /data` 确认卷名。
- 生产环境应使用数据库 PITR、对象存储版本化/跨区复制与定期恢复演练；本脚本仅满足 R2 最小运行与应急。
- 迁移版本不一致时先执行 `docker compose run --rm api alembic -c /app/alembic.ini upgrade head`。
