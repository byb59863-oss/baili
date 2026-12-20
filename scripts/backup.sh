#!/bin/bash
# scripts/backup.sh — Baili 每日备份：MySQL 全库 + baili-data 数据目录（模块F）。
# 此前无任何定时备份（宝塔 cron 只有证书续期），MySQL 单机单盘（DEEP-ANALYSIS 缺失能力 #9）。
#
# 用法：bash scripts/backup.sh [--dry-run]
# cron（协调者/mo 安装，示例每天 04:30，避开夜班高峰）：
#   30 4 * * * /bin/bash /www/wwwroot/baili.bond/src/scripts/backup.sh >> /www/backup/baili/backup.log 2>&1
#
# 安全：备份含 .key/userkeys/cookies 等密钥材料 —— 目录 700、文件 600，绝不进 git、不放 web 根目录。
# 密码只经环境变量 MYSQL_PWD 传给 mysqldump，不出现在命令行/日志里。
set -u
umask 077

SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DATA_DIR="${BAILI_DATA_DIR:-/www/wwwroot/baili-data}"
BACKUP_DIR="${BAILI_BACKUP_DIR:-/www/backup/baili}"
KEEP="${BAILI_BACKUP_KEEP:-4}" # 实测一份约 712MB，磁盘剩约 12GB，4 份约 2.8GB
DRY=0; [ "${1:-}" = "--dry-run" ] && DRY=1
STAMP="$(date +%Y%m%d-%H%M%S)"

log() { echo "[backup $(date '+%F %T')] $*"; }
fail() { log "失败：$*"; exit 1; }

# 从 src/.env 读 DB 连接（只取值，不打印）
env_get() { grep -E "^$1=" "$SRC_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r' | sed -e 's/^"//' -e 's/"$//'; }
DB_HOST="$(env_get DB_HOST)"; DB_PORT="$(env_get DB_PORT)"
DB_USER="$(env_get DB_USER)"; DB_NAME="$(env_get DB_NAME)"
DB_PASSWORD="$(env_get DB_PASSWORD)"
[ -n "$DB_NAME" ] || fail "src/.env 里没有 DB_NAME"
[ -d "$DATA_DIR" ] || fail "数据目录不存在：$DATA_DIR"

if [ "$DRY" = 1 ]; then
  log "dry-run：mysqldump ${DB_NAME}@${DB_HOST:-127.0.0.1}:${DB_PORT:-3306} + tar $DATA_DIR -> $BACKUP_DIR/baili-$STAMP/，保留 $KEEP 份"
  exit 0
fi

mkdir -p "$BACKUP_DIR" || fail "建不了备份目录 $BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
# 防并发（cron 撞车/手动重复跑）
exec 9>"$BACKUP_DIR/.lock"; flock -n 9 || fail "已有备份在跑，退出"

OUT="$BACKUP_DIR/baili-$STAMP"; mkdir -p "$OUT" || fail "建不了 $OUT"

# 1) MySQL：single-transaction 不锁表；routines/triggers 一并带走
log "mysqldump $DB_NAME ..."
MYSQL_PWD="$DB_PASSWORD" mysqldump -h "${DB_HOST:-127.0.0.1}" -P "${DB_PORT:-3306}" -u "$DB_USER" \
  --single-transaction --routines --triggers --events --no-tablespaces \
  "$DB_NAME" 2>"$OUT/mysqldump.err" | gzip > "$OUT/db.sql.gz"
[ "${PIPESTATUS[0]}" = 0 ] || fail "mysqldump 失败，见 $OUT/mysqldump.err"
gzip -t "$OUT/db.sql.gz" || fail "db.sql.gz 校验失败"
rm -f "$OUT/mysqldump.err"

# 2) 数据目录：排除可再生缓存（缩略图/资产缓存），其余全带（含密钥文件，故 600）
log "tar $DATA_DIR ..."
tar --warning=no-file-changed --exclude='baili-data/thumbs' --exclude='baili-data/asset-cache' \
    -czf "$OUT/data.tar.gz" -C "$(dirname "$DATA_DIR")" "$(basename "$DATA_DIR")" \
    2>"$OUT/tar.err"; TAR_RC=$?
# 运行中数据目录有文件边写边打，tar 返回 1（file changed）属正常，归档仍可用；>=2 才是真失败
[ "$TAR_RC" -le 1 ] || fail "tar 失败（rc=$TAR_RC），见 $OUT/tar.err"
gzip -t "$OUT/data.tar.gz" || fail "data.tar.gz 校验失败"
rm -f "$OUT/tar.err"

# 3) 校验和 + 清单
(cd "$OUT" && sha256sum db.sql.gz data.tar.gz > SHA256SUMS)
chmod 600 "$OUT"/*
log "完成：$(du -sh "$OUT" | cut -f1)  $OUT"

# 4) 保留最近 KEEP 份，旧的删掉（只删 baili-YYYYMMDD-HHMMSS 形态的目录）
ls -1d "$BACKUP_DIR"/baili-[0-9]* 2>/dev/null | sort | head -n -"$KEEP" | while read -r old; do
  case "$old" in "$BACKUP_DIR"/baili-[0-9]*) log "删旧备份 $old"; rm -rf "$old" ;; esac
done
log "现有备份 $(ls -1d "$BACKUP_DIR"/baili-[0-9]* 2>/dev/null | wc -l) 份，磁盘剩余 $(df -h "$BACKUP_DIR" | awk 'NR==2{print $4}')"
