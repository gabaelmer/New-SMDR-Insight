# SMDR Insight — Mitel MiVoice Business Call Accounting

SMDR Insight is an enterprise call accounting, real-time SMDR collection, Philippine dialing classification, and carrier-neutral tariff rating platform for **Mitel MiVoice Business (MiVB)** systems, built to run natively on **Ubuntu Server (22.04 / 24.04 / 26.04 LTS)** and **Debian (12 / 13)** without Docker.

---

## Web UI Overview

| Executive Telemetry Dashboard | Call Records & Inbound / Outbound / Internal Summary |
| :---: | :---: |
| ![Executive Telemetry Dashboard](docs/screenshots/dashboard-overview.jpg) | ![Call Records Summary](docs/screenshots/call-records.jpg) |
| **Real-time KPIs, hourly volume/cost trends, destination mix, and MiVB collector status** | **Interactive Inbound, Outbound & Internal summary cards with multi-field search and leg inspection** |

| Tariff Plans & Philippine Rate Matrix | Administration, Backups & Automated Data Retention |
| :---: | :---: |
| ![Tariff Plans & Rate Matrix](docs/screenshots/accounting-tariffs.jpg) | ![Administration & Automated Retention](docs/screenshots/admin-retention.jpg) |
| **Carrier-neutral tariff plans, effective-dated rate versions, VAT modeling & costing simulator** | **Live System Doctor, verified `.db` backup/restore, `.json.gz` retention archival & RBAC controls** |

### Key Enterprise Capabilities

- **Mitel MiVoice Business SMDR Engine:** Auto-detects all 8 fixed-width formats (`90–207` chars), stitches multi-leg transfers via Call ID / Associated Call ID, buffers raw captures on disk, and quarantines malformed records for inspection.
- **Philippine NTC Classification & Carrier-Neutral Rating:** Classifies `LOCAL`, `NDD`, `MOBILE`, `IDD`, `TOLL_FREE`, and `PRIVATE` tie-trunks, calculates base carrier cost, subscriber markup, fixed fees, and VAT, and enforces locked monthly billing periods.
- **Automated Data Retention & Archival:** Configurable daily lifecycle scheduler for raw SMDR lines, closed-period call records, alerts/events, audit logs, and `.db` backup rotation — writing downloadable `.json.gz` archive bundles before purging while automatically protecting open billing periods.
- **Account Security & RBAC:** 8 granular operator roles with fail-closed department scoping, `HttpOnly` session cookies, self-service password change for all operators, Super Administrator password resets with instant session revocation, and full peer-change Audit Logs.
- **25 Built-in Reports & Fraud Alerts:** Preview, schedule, and export CSV / Excel (`.xlsx`) / PDF reports plus automated alerts for high-cost calls, long duration, IDD, after-hours activity, repeated destinations, and department spend limits.

---

## One-Command Linux Installation (Ubuntu / Debian)

Run this single command on a fresh Ubuntu or Debian server:

```bash
curl -fsSL https://raw.githubusercontent.com/gabaelmer/New-SMDR-Insight/main/scripts/install.sh | sudo bash
```

If the repository is **private**, pass a GitHub Personal Access Token (`<GITHUB_PAT>`) or clone via SSH:

```bash
# Private repo via HTTPS + Personal Access Token
curl -fsSL -H "Authorization: token <GITHUB_PAT>" https://raw.githubusercontent.com/gabaelmer/New-SMDR-Insight/main/scripts/install.sh | sudo bash -s -- --repo https://<GITHUB_PAT>@github.com/gabaelmer/New-SMDR-Insight.git
```

### What the installer automatically downloads and configures (in order):

1. **System & Build Dependencies (prior to application install)**:
   - `curl`, `ca-certificates`, `gnupg`, `lsb-release`
   - `git` (for cloning `gabaelmer/New-SMDR-Insight`)
   - `build-essential`, `python3`, `make`, `g++` (native toolchain for compiling `better-sqlite3`)
   - `sqlite3`, `libsqlite3-dev` (database runtime and snapshot backup CLI)
   - `openssl` (session secret & self-signed HTTPS certificate generation)
   - `nginx` (HTTPS reverse proxy on ports 80/443)
   - **Node.js 22 LTS** + `npm` via NodeSource APT repository (if Node.js `< 20` or absent)
2. **Application Staging & Build**:
   - Clones `https://github.com/gabaelmer/New-SMDR-Insight.git` cleanly into `/opt/smdr-insight/app`
   - Installs Node packages (`npm ci` / `npm install`) and builds the production frontend (`npm run build`)
3. **Hardened System Service, Backups & Proxy**:
   - Creates a dedicated non-login `smdr-insight` system user
   - Generates `/etc/smdr-insight/secrets.env` with a 256-bit `SMDR_SESSION_SECRET` and persistent `/var/lib/smdr-insight` data directory
   - Installs & enables `smdr-insight.service` and daily `smdr-insight-backup.timer` (`systemd`)
   - Configures Nginx HTTPS reverse proxy (`/etc/nginx/sites-available/smdr-insight`) and UFW firewall rules (if active)
   - Verifies `/api/v1/auth/status` health before printing your server URL

### Installer Options

| Flag | Description |
| :--- | :--- |
| `--repo <url>` | Custom repository URL (defaults to `https://github.com/gabaelmer/New-SMDR-Insight.git`) |
| `--branch <name>` | Branch or tag to install (defaults to the repository default branch) |
| `--port <port>` | Internal Node.js listening port (default: `3000`) |
| `--domain <host>` | Hostname/FQDN for Nginx `server_name` and TLS certificate SAN |
| `--no-nginx` | Skip Nginx/TLS setup and expose Node.js directly on `--port` |
| `--upgrade` | Pull latest code, rebuild, and restart while preserving `/var/lib/smdr-insight` and `/etc/smdr-insight/secrets.env` |

### Local Clone Install (Alternative)

If you already cloned the repository manually:

```bash
git clone https://github.com/gabaelmer/New-SMDR-Insight.git
cd New-SMDR-Insight
sudo bash scripts/install.sh
```

---

## First-Time Setup

After installation finishes, open `https://<your-server-ip>` in a browser to complete the one-time setup wizard:
1. Create the **Super Administrator** account
2. Enter your **Company Name**
3. Enter your **MiVoice Business Location** and **IP Address** (default SMDR port `1752`)

---

## Service Management & Operations

- **Check service status:** `sudo systemctl status smdr-insight`
- **Follow live logs:** `sudo journalctl -u smdr-insight -f`
- **Restart service:** `sudo systemctl restart smdr-insight`
- **Run manual DB backup:** `sudo systemctl start smdr-insight-backup.service`
- **Upgrade to latest GitHub commit:** Re-run the same one-line install command with `--upgrade` — your SQLite database in `/var/lib/smdr-insight` and secrets in `/etc/smdr-insight/secrets.env` are preserved.
