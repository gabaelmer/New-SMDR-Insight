#!/usr/bin/env bash
set -euo pipefail

# SMDR Insight Native Ubuntu / Debian Installer (No Docker Required)
if [[ $EUID -ne 0 ]]; then
  echo "Please run as root: sudo ./scripts/install.sh"
  exit 1
fi

if ! grep -qiE "ubuntu|debian" /etc/os-release; then
  echo "Unsupported OS. Requires Ubuntu Server 24.04/26.04 or Debian 12/13."
  exit 1
fi

APP_DIR="/opt/smdr-insight/app"
ETC_DIR="/etc/smdr-insight"
DATA_DIR="/var/lib/smdr-insight"
LOG_DIR="/var/log/smdr-insight"

apt-get update -y
apt-get install -y curl ca-certificates gnupg nginx sqlite3 build-essential

if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | cut -d. -f1 | tr -d v)" -lt 20 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

if ! id -u smdr-insight >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin smdr-insight
fi

mkdir -p "$APP_DIR" "$ETC_DIR" "$DATA_DIR"/{spool,imports,reports,backups} "$LOG_DIR"
cp -a . "$APP_DIR/"

cd "$APP_DIR"
npm ci
npm run build

if [[ ! -f "$ETC_DIR/secrets.env" ]]; then
  SESSION_KEY="$(openssl rand -hex 32)"
  cat > "$ETC_DIR/secrets.env" <<EOF
SMDR_SESSION_SECRET=${SESSION_KEY}
SMDR_DATA_DIR=${DATA_DIR}
PORT=3000
EOF
  chmod 600 "$ETC_DIR/secrets.env"
fi

chown -R smdr-insight:smdr-insight /opt/smdr-insight "$DATA_DIR" "$LOG_DIR" "$ETC_DIR"

cp packaging/systemd/smdr-insight.service /etc/systemd/system/
cp packaging/systemd/smdr-insight-backup.service /etc/systemd/system/
cp packaging/systemd/smdr-insight-backup.timer /etc/systemd/system/

if [[ ! -f /etc/ssl/certs/smdr-insight.crt ]]; then
  openssl req -x509 -nodes -days 825 -newkey rsa:2048 \
    -keyout /etc/ssl/private/smdr-insight.key \
    -out /etc/ssl/certs/smdr-insight.crt \
    -subj "/CN=$(hostname -f)"
fi

cp packaging/nginx/smdr-insight.conf /etc/nginx/sites-available/smdr-insight
ln -sf /etc/nginx/sites-available/smdr-insight /etc/nginx/sites-enabled/smdr-insight
rm -f /etc/nginx/sites-enabled/default
nginx -t && systemctl reload nginx

systemctl daemon-reload
systemctl enable --now smdr-insight.service smdr-insight-backup.timer

echo "SMDR Insight installed and running. Access via https://$(hostname -I | awk '{print $1}')"
