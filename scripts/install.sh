#!/usr/bin/env bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

# ==============================================================================
# SMDR Insight — One-Command Ubuntu / Debian Native Installer (No Docker)
# Downloads all required OS & Node.js dependencies prior to app installation,
# clones from GitHub (or installs from local checkout), builds the production
# bundle, and configures systemd + Nginx + daily SQLite backups.
# ==============================================================================

DEFAULT_REPO_URL="https://github.com/gabaelmer/New-SMDR-Insight.git"
REPO_URL="${SMDR_REPO_URL:-}"
REPO_BRANCH="${SMDR_BRANCH:-}"
APP_PORT="${PORT:-3000}"
SERVER_DOMAIN="${SMDR_DOMAIN:-}"
ENABLE_NGINX=1
UPGRADE_MODE=0

APP_BASE="/opt/smdr-insight"
APP_DIR="${APP_BASE}/app"
ETC_DIR="/etc/smdr-insight"
DATA_DIR="/var/lib/smdr-insight"
LOG_DIR="/var/log/smdr-insight"

usage() {
  cat <<'EOF'
SMDR Insight Native Ubuntu / Debian Installer

One-command install directly from GitHub:
  curl -fsSL https://raw.githubusercontent.com/gabaelmer/New-SMDR-Insight/main/scripts/install.sh | sudo bash

Or with an explicit repository / branch / SSH URL:
  curl -fsSL https://raw.githubusercontent.com/gabaelmer/New-SMDR-Insight/main/scripts/install.sh | sudo bash -s -- --repo https://github.com/gabaelmer/New-SMDR-Insight.git

Options:
  --repo <url>      GitHub repository URL to clone (HTTPS or SSH)
  --branch <name>   Git branch or tag to install (defaults to repository default branch)
  --port <port>     Internal Node.js port (default: 3000)
  --domain <host>   Server hostname/domain for Nginx & TLS SAN (default: auto-detected)
  --no-nginx        Skip Nginx & TLS setup and expose Node.js directly on --port
  --upgrade         Pull latest code from --repo, rebuild, and restart while keeping DB/secrets
  -h, --help        Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then echo "ERROR: --repo requires a URL." >&2; exit 1; fi
      REPO_URL="$2"
      shift 2
      ;;
    --branch)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then echo "ERROR: --branch requires a name." >&2; exit 1; fi
      REPO_BRANCH="$2"
      shift 2
      ;;
    --port)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then echo "ERROR: --port requires a port number." >&2; exit 1; fi
      APP_PORT="$2"
      shift 2
      ;;
    --domain)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then echo "ERROR: --domain requires a hostname." >&2; exit 1; fi
      SERVER_DOMAIN="$2"
      shift 2
      ;;
    --no-nginx)
      ENABLE_NGINX=0
      shift
      ;;
    --upgrade)
      UPGRADE_MODE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage
      exit 1
      ;;
  esac
done

if [[ "${EUID}" -ne 0 ]]; then
  echo "ERROR: Please run as root (for example, prefix with 'sudo')." >&2
  exit 1
fi

if [[ ! -r /etc/os-release ]]; then
  echo "ERROR: Cannot detect operating system (/etc/os-release missing)." >&2
  exit 1
fi

# shellcheck disable=SC1091
source /etc/os-release
if ! grep -qiE "ubuntu|debian" <<< "${ID:-} ${ID_LIKE:-}"; then
  echo "ERROR: Unsupported OS (${PRETTY_NAME:-unknown}). Requires Ubuntu Server (22.04/24.04/26.04) or Debian (12/13)." >&2
  exit 1
fi

if ! [[ "${APP_PORT}" =~ ^[0-9]+$ ]] || [[ "${APP_PORT}" -lt 1 || "${APP_PORT}" -gt 65535 ]]; then
  echo "ERROR: Invalid port number '${APP_PORT}'." >&2
  exit 1
fi

if [[ -n "${REPO_URL}" && "${REPO_URL}" == -* ]]; then
  echo "ERROR: Invalid repository URL '${REPO_URL}'." >&2
  exit 1
fi

if [[ -n "${REPO_BRANCH}" && ! "${REPO_BRANCH}" =~ ^[A-Za-z0-9._/-]+$ ]] || [[ "${REPO_BRANCH}" == -* ]]; then
  echo "ERROR: Invalid branch or tag name '${REPO_BRANCH}'." >&2
  exit 1
fi

if [[ -n "${SERVER_DOMAIN}" ]]; then
  if [[ "${#SERVER_DOMAIN}" -gt 253 ]] || ! [[ "${SERVER_DOMAIN}" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] || [[ "${SERVER_DOMAIN}" == *..* ]]; then
    echo "ERROR: Invalid domain or hostname '${SERVER_DOMAIN}'." >&2
    exit 1
  fi
fi

# Detect whether the script is running inside an existing local checkout
LOCAL_SRC_DIR=""
SCRIPT_PATH="${BASH_SOURCE[0]:-}"
if [[ -n "${SCRIPT_PATH}" && -f "${SCRIPT_PATH}" ]]; then
  CANDIDATE_DIR="$(cd "$(dirname "${SCRIPT_PATH}")/.." && pwd)"
  if [[ -f "${CANDIDATE_DIR}/package.json" && -f "${CANDIDATE_DIR}/server.ts" ]]; then
    LOCAL_SRC_DIR="${CANDIDATE_DIR}"
  fi
fi
if [[ -z "${LOCAL_SRC_DIR}" && -f "${PWD}/package.json" && -f "${PWD}/server.ts" ]]; then
  LOCAL_SRC_DIR="${PWD}"
fi

# In --upgrade mode (or when no local checkout exists), pull from GitHub unless --repo was set
if [[ -z "${REPO_URL}" && ( "${UPGRADE_MODE}" -eq 1 || -z "${LOCAL_SRC_DIR}" ) ]]; then
  REPO_URL="${DEFAULT_REPO_URL}"
fi

echo "===================================================================="
echo " SMDR Insight Installer"
echo " OS:           ${PRETTY_NAME:-Ubuntu/Debian} ($(dpkg --print-architecture))"
if [[ -n "${REPO_URL}" ]]; then
  echo " Source:       GitHub (${REPO_URL}${REPO_BRANCH:+ @ ${REPO_BRANCH}})"
else
  echo " Source:       Local checkout (${LOCAL_SRC_DIR})"
fi
echo " Install Path: ${APP_DIR}"
echo " Data Path:    ${DATA_DIR}"
echo "===================================================================="

# ------------------------------------------------------------------------------
# Step 1: Download & Install All Required OS Dependencies PRIOR to App Install
# ------------------------------------------------------------------------------
echo "[1/6] Updating APT cache and installing required OS & build dependencies..."
APT_PACKAGES=(
  curl
  ca-certificates
  gnupg
  lsb-release
  git
  build-essential
  python3
  make
  g++
  sqlite3
  libsqlite3-dev
  openssl
)
if [[ "${ENABLE_NGINX}" -eq 1 ]]; then
  APT_PACKAGES+=(nginx)
fi

apt-get update -y
apt-get install -y "${APT_PACKAGES[@]}"

# ------------------------------------------------------------------------------
# Step 2: Download & Install Node.js 22 LTS (Required >= v20)
# ------------------------------------------------------------------------------
NODE_MAJOR=0
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
fi

if [[ "${NODE_MAJOR}" -lt 20 ]]; then
  echo "[2/6] Installing Node.js 22 LTS from NodeSource..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
else
  echo "[2/6] Node.js $(node -v) already meets minimum requirement (>= v20)."
fi

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "ERROR: Node.js or npm failed to install cleanly." >&2
  exit 1
fi
echo "      Using node $(node -v) and npm $(npm -v)"

# ------------------------------------------------------------------------------
# Step 3: Fetch Application Source & Prepare Dedicated System User / Paths
# ------------------------------------------------------------------------------
TMP_CLONE_DIR=""
cleanup() {
  if [[ -n "${TMP_CLONE_DIR}" && -d "${TMP_CLONE_DIR}" ]]; then
    rm -rf "${TMP_CLONE_DIR}"
  fi
}
trap cleanup EXIT

if [[ -n "${REPO_URL}" ]]; then
  echo "[3/6] Cloning SMDR Insight from ${REPO_URL}..."
  TMP_CLONE_DIR="$(mktemp -d /tmp/smdr-insight-src.XXXXXX)"
  if [[ -n "${REPO_BRANCH}" ]]; then
    git clone --depth 1 --branch "${REPO_BRANCH}" -- "${REPO_URL}" "${TMP_CLONE_DIR}"
  else
    git clone --depth 1 -- "${REPO_URL}" "${TMP_CLONE_DIR}"
  fi
  SRC_DIR="${TMP_CLONE_DIR}"
else
  echo "[3/6] Staging SMDR Insight from local directory ${LOCAL_SRC_DIR}..."
  SRC_DIR="${LOCAL_SRC_DIR}"
fi

if [[ ! -f "${SRC_DIR}/package.json" || ! -f "${SRC_DIR}/server.ts" ]]; then
  echo "ERROR: '${SRC_DIR}' does not appear to be a valid SMDR Insight repository." >&2
  exit 1
fi

if ! id -u smdr-insight >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin smdr-insight
fi

if systemctl is-active --quiet smdr-insight.service 2>/dev/null; then
  echo "      Stopping running smdr-insight.service for clean upgrade..."
  systemctl stop smdr-insight.service
fi

mkdir -p "${APP_BASE}" "${ETC_DIR}" "${DATA_DIR}"/{spool,imports,reports,backups,archives} "${LOG_DIR}"

if [[ "$(realpath "${SRC_DIR}")" != "$(realpath "${APP_DIR}" 2>/dev/null || echo "${APP_DIR}")" ]]; then
  rm -rf "${APP_DIR}"
  mkdir -p "${APP_DIR}"
  tar \
    --exclude='.git' \
    --exclude='node_modules' \
    --exclude='dist' \
    --exclude='data' \
    --exclude='spool' \
    --exclude='backups' \
    --exclude='archives' \
    --exclude='imports' \
    --exclude='reports' \
    --exclude='*.db' \
    --exclude='*.db-wal' \
    --exclude='*.db-shm' \
    --exclude='*.db-journal' \
    --exclude='*.sqlite*' \
    --exclude='.env*' \
    -C "${SRC_DIR}" -cf - . | tar -C "${APP_DIR}" -xf -
fi

# ------------------------------------------------------------------------------
# Step 4: Install Node Application Dependencies & Build Production Bundle
# ------------------------------------------------------------------------------
echo "[4/6] Installing Node.js application dependencies and building production bundle..."
cd "${APP_DIR}"
chmod +x scripts/*.sh

if [[ ! -f package-lock.json ]]; then
  echo "ERROR: package-lock.json is missing. Refusing to run unpinned npm install." >&2
  exit 1
fi
NODE_ENV=development npm ci --include=dev --no-audit --no-fund

npm run build

# ------------------------------------------------------------------------------
# Step 5: Configure Secrets, systemd Services & Nginx Reverse Proxy
# ------------------------------------------------------------------------------
echo "[5/6] Configuring environment secrets, systemd units, and reverse proxy..."
if [[ ! -f "${ETC_DIR}/secrets.env" ]]; then
  SESSION_KEY="$(openssl rand -hex 32)"
  cat > "${ETC_DIR}/secrets.env" <<EOF
NODE_ENV=production
SMDR_SESSION_SECRET=${SESSION_KEY}
SMDR_DATA_DIR=${DATA_DIR}
SMDR_CLEAN_INSTALL=true
SMDR_ENABLE_SIMULATOR=false
PORT=${APP_PORT}
EOF
  chmod 600 "${ETC_DIR}/secrets.env"
else
  if grep -q '^PORT=' "${ETC_DIR}/secrets.env"; then
    sed -i "s/^PORT=.*/PORT=${APP_PORT}/" "${ETC_DIR}/secrets.env"
  else
    echo "PORT=${APP_PORT}" >> "${ETC_DIR}/secrets.env"
  fi
fi

chown -R smdr-insight:smdr-insight "${APP_BASE}" "${DATA_DIR}" "${LOG_DIR}" "${ETC_DIR}"

NODE_BIN="$(command -v node)"
cp packaging/systemd/smdr-insight.service /etc/systemd/system/smdr-insight.service
if [[ -n "${NODE_BIN}" && "${NODE_BIN}" != "/usr/bin/node" ]]; then
  sed -i "s|^ExecStart=/usr/bin/node |ExecStart=${NODE_BIN} |" /etc/systemd/system/smdr-insight.service
fi
cp packaging/systemd/smdr-insight-backup.service /etc/systemd/system/smdr-insight-backup.service
cp packaging/systemd/smdr-insight-backup.timer /etc/systemd/system/smdr-insight-backup.timer

if [[ "${ENABLE_NGINX}" -eq 1 ]]; then
  PRIMARY_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || echo '127.0.0.1')"
  CERT_CN="${SERVER_DOMAIN:-$(hostname -f 2>/dev/null || hostname)}"
  if [[ -z "${CERT_CN}" || ! "${CERT_CN}" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]]; then
    CERT_CN="localhost"
  fi

  if [[ ! -f /etc/ssl/certs/smdr-insight.crt || ! -f /etc/ssl/private/smdr-insight.key ]]; then
    mkdir -p /etc/ssl/certs /etc/ssl/private
    SAN_EXT="DNS:${CERT_CN}"
    if [[ -n "${PRIMARY_IP}" && "${PRIMARY_IP}" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      SAN_EXT="${SAN_EXT},IP:${PRIMARY_IP}"
    fi
    if ! openssl req -x509 -nodes -days 825 -newkey rsa:2048 \
      -keyout /etc/ssl/private/smdr-insight.key \
      -out /etc/ssl/certs/smdr-insight.crt \
      -subj "/CN=${CERT_CN}" \
      -addext "subjectAltName=${SAN_EXT}" 2>/dev/null; then
      openssl req -x509 -nodes -days 825 -newkey rsa:2048 \
        -keyout /etc/ssl/private/smdr-insight.key \
        -out /etc/ssl/certs/smdr-insight.crt \
        -subj "/CN=${CERT_CN}"
    fi
    chmod 600 /etc/ssl/private/smdr-insight.key
  fi

  cp packaging/nginx/smdr-insight.conf /etc/nginx/sites-available/smdr-insight
  if [[ "${APP_PORT}" -ne 3000 ]]; then
    sed -i "s|http://127.0.0.1:3000|http://127.0.0.1:${APP_PORT}|g" /etc/nginx/sites-available/smdr-insight
  fi
  if [[ -n "${SERVER_DOMAIN}" ]]; then
    sed -i "s|server_name _;|server_name ${SERVER_DOMAIN};|g" /etc/nginx/sites-available/smdr-insight
  fi
  ln -sf /etc/nginx/sites-available/smdr-insight /etc/nginx/sites-enabled/smdr-insight
  rm -f /etc/nginx/sites-enabled/default
  nginx -t
  systemctl enable nginx
  systemctl restart nginx
fi

if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  if [[ "${ENABLE_NGINX}" -eq 1 ]]; then
    ufw allow 80/tcp >/dev/null || true
    ufw allow 443/tcp >/dev/null || true
  else
    ufw allow "${APP_PORT}/tcp" >/dev/null || true
  fi
fi

# ------------------------------------------------------------------------------
# Step 6: Start Services & Verify Health
# ------------------------------------------------------------------------------
echo "[6/6] Enabling and starting smdr-insight.service..."
systemctl daemon-reload
systemctl enable --now smdr-insight.service smdr-insight-backup.timer

HEALTH_OK=0
for _ in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:${APP_PORT}/api/v1/auth/status" >/dev/null 2>&1; then
    HEALTH_OK=1
    break
  fi
  sleep 1
done

PRIMARY_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || echo '127.0.0.1')"
DISPLAY_HOST="${SERVER_DOMAIN:-${PRIMARY_IP}}"

echo ""
echo "===================================================================="
if [[ "${HEALTH_OK}" -eq 1 ]]; then
  echo " SMDR Insight is installed and running!"
else
  echo " SMDR Insight service started (check logs if still initializing)."
fi
if [[ "${ENABLE_NGINX}" -eq 1 ]]; then
  echo " Web UI URL:    https://${DISPLAY_HOST}"
else
  echo " Web UI URL:    http://${DISPLAY_HOST}:${APP_PORT}"
fi
echo " Service logs:  sudo journalctl -u smdr-insight -f"
echo " Service status: sudo systemctl status smdr-insight"
echo " Config file:   ${ETC_DIR}/secrets.env"
echo " Data dir:      ${DATA_DIR}"
echo "===================================================================="
