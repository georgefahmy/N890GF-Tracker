#!/usr/bin/env bash
# ==============================================================================
# view_server_logs.sh - Read N890GF Tracker server logs, auth & security stats
# ==============================================================================
set -euo pipefail

DEFAULT_LAN_SERVER="georgefahmy@192.168.68.89"
DEFAULT_WAN_SERVER="georgefahmy@68.189.58.242"
SERVER="${SERVER:-}"
SERVER_OVERRIDE=""
FORCE_REMOTE=false
FORCE_LAN=false

REMOTE_BASE_DIR="/home/georgefahmy/Documents/n890gf_tracker"
REMOTE_DIR="$REMOTE_BASE_DIR/flask-tracker"
REMOTE_ACCESS_LOG="$REMOTE_BASE_DIR/access.log"
REMOTE_ERROR_LOG="$REMOTE_BASE_DIR/error.log"
REMOTE_LOGIN_SUCCESS_LOG="$REMOTE_DIR/logs/login_success.log"
REMOTE_LOGIN_FAILURE_LOG="$REMOTE_DIR/logs/login_failure.log"
REMOTE_LOGIN_SECURITY_LOG="$REMOTE_DIR/logs/login_security.log"
REMOTE_DB="$REMOTE_DIR/instance/maintenance.db"

LOCAL_ACCESS_LOG="./access.log"
LOCAL_ERROR_LOG="./error.log"
LOCAL_LOGIN_SUCCESS_LOG="./logs/login_success.log"
LOCAL_LOGIN_FAILURE_LOG="./logs/login_failure.log"
LOCAL_LOGIN_SECURITY_LOG="./logs/login_security.log"
LOCAL_DB="./instance/maintenance.db"
REMOTE_SERVICE="flask-tracker"

USAGE="Usage: $(basename "$0") [options]

Log Source & Filtering Options:
  --error              View Gunicorn error log (default when no source flag is given)
  --access             View Gunicorn HTTP access log
  --auth, --logins     View authentication logs (success, failure, security)
  --failures           View failed login attempts (login_failure.log)
  --security-log       View app-level login security / rate-limit events
  --journal            Read from systemd journalctl (-u $REMOTE_SERVICE)
  -g, --grep PATTERN   Filter log lines using extended regex (grep -E)
  -f, --follow         Follow/tail live log output
  -n, --lines N        Show last N lines (default: 50)

User, DB & Traffic Monitoring Views:
  -U, --users          List registered users, DB log counts & app-banned IPs
  --user-stats         Summarize login successes/failures per username
  -u, --ips, --stats   Summarize unique IP addresses across auth/security logs

Security & Ban Monitoring Views:
  --banned, --security Complete security report: App DB bans, Fail2ban, Nginx limits
  --jail [NAME]        Fail2ban jail status (default: nginx-limit-req, or 'all', 'sshd', etc.)
  --fail2ban           Fail2ban ban & unban history from log files and SQLite database
  --ratelimit          Nginx rate-limit violations and top offending IP addresses

Connection & Target Options:
  --local              Inspect local logs/DB (./logs, ./instance/maintenance.db) instead of SSH
  -r, --remote, --wan  Connect remotely via public IP ($DEFAULT_WAN_SERVER)
  --lan, --home        Connect via local home network ($DEFAULT_LAN_SERVER)
  -s, --server HOST    Override SSH server target (auto-detects LAN vs WAN by default)
  -h, --help           Show this help message

Examples:
  ./$(basename "$0")                 # Last 50 lines of Gunicorn error.log
  ./$(basename "$0") --access -f     # Live tail Gunicorn access.log
  ./$(basename "$0") --auth -n 30    # Last 30 auth events across success/failure/security
  ./$(basename "$0") --failures      # Recent failed login attempts
  ./$(basename "$0") -u              # Unique IP breakdown across auth logs
  ./$(basename "$0") -U              # Registered users, DB summary & app-level banned IPs
  ./$(basename "$0") --banned        # Full security audit (app DB + Fail2ban + Nginx)
  ./$(basename "$0") --local --auth  # Inspect local ./logs auth files
"

FOLLOW=false
LINES=50
FILTER=""
LOG_SOURCE="error"
USE_JOURNAL=false
SHOW_IPS=false
USE_LOCAL=false
SECURITY_VIEW=""
JAIL_TARGET="nginx-limit-req"
USER_ACTION=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    -U|--users|--accounts)
      USER_ACTION="list"
      shift
      ;;
    --user-stats)
      USER_ACTION="stats"
      shift
      ;;
    --error)
      LOG_SOURCE="error"
      shift
      ;;
    --access)
      LOG_SOURCE="access"
      shift
      ;;
    --auth|--logins)
      LOG_SOURCE="auth"
      shift
      ;;
    --failures)
      LOG_SOURCE="failures"
      shift
      ;;
    --security-log)
      LOG_SOURCE="security"
      shift
      ;;
    -g|--grep)
      if [[ $# -ge 2 ]]; then
        FILTER="$2"
        shift 2
      else
        echo "Error: --grep requires a pattern."
        exit 1
      fi
      ;;
    -u|--ips|--unique-ips|--stats)
      SHOW_IPS=true
      shift
      ;;
    --banned|--security)
      SECURITY_VIEW="all"
      shift
      ;;
    --jail)
      SECURITY_VIEW="jail"
      if [[ $# -ge 2 && ! "$2" =~ ^- ]]; then
        JAIL_TARGET="$2"
        shift 2
      else
        JAIL_TARGET="nginx-limit-req"
        shift
      fi
      ;;
    --fail2ban)
      SECURITY_VIEW="fail2ban"
      shift
      ;;
    --ratelimit)
      SECURITY_VIEW="ratelimit"
      shift
      ;;
    -f|--follow)
      FOLLOW=true
      shift
      ;;
    -n|--lines)
      if [[ $# -ge 2 ]]; then
        LINES="$2"
        shift 2
      else
        echo "Error: -n/--lines requires a number."
        exit 1
      fi
      ;;
    --local)
      USE_LOCAL=true
      shift
      ;;
    -r|--remote|--wan)
      FORCE_REMOTE=true
      shift
      ;;
    --lan|--home)
      FORCE_LAN=true
      shift
      ;;
    -s|--server)
      if [[ $# -ge 2 ]]; then
        SERVER_OVERRIDE="$2"
        shift 2
      else
        echo "Error: -s/--server requires a host."
        exit 1
      fi
      ;;
    --journal)
      USE_JOURNAL=true
      shift
      ;;
    -h|--help)
      echo "$USAGE"
      exit 0
      ;;
    *)
      echo "Unknown option: $1"
      echo "$USAGE"
      exit 1
      ;;
  esac
done

# --- Resolve Target Server (Smart Auto-Detection LAN vs WAN) ---
resolve_target_server() {
  if [ "$USE_LOCAL" = true ]; then
    return 0
  fi
  if [ -n "$SERVER_OVERRIDE" ]; then
    SERVER="$SERVER_OVERRIDE"
    echo "📡 Target Server: $SERVER (explicit override)"
    return 0
  fi
  if [ -n "$SERVER" ]; then
    echo "📡 Target Server: $SERVER (environment variable)"
    return 0
  fi
  if [ "$FORCE_REMOTE" = true ]; then
    SERVER="$DEFAULT_WAN_SERVER"
    echo "📡 Target Server: $SERVER (Remote WAN forced)"
    return 0
  fi
  if [ "$FORCE_LAN" = true ]; then
    SERVER="$DEFAULT_LAN_SERVER"
    echo "📡 Target Server: $SERVER (Local LAN forced)"
    return 0
  fi

  # Smart auto-detection: probe local LAN (0.8s timeout)
  if python3 -c "import socket; s=socket.socket(); s.settimeout(0.8); exit(0 if s.connect_ex(('192.168.68.89', 22))==0 else 1)" 2>/dev/null; then
    SERVER="$DEFAULT_LAN_SERVER"
    echo "📡 Target Server: $SERVER (Local Home Network auto-detected)"
  else
    SERVER="$DEFAULT_WAN_SERVER"
    echo "📡 Target Server: $SERVER (Remote Network auto-detected)"
  fi
}
resolve_target_server

# --- User & Account Views ---
if [ -n "$USER_ACTION" ]; then
  case "$USER_ACTION" in
    list)
      PY_LIST='
import sqlite3, os, sys, datetime

db_path = sys.argv[1]
if not os.path.exists(db_path):
    print("❌ Database not found at:", db_path)
    sys.exit(1)

conn = sqlite3.connect(db_path)
c = conn.cursor()

print("=" * 80)
print("  N890GF Tracker Users & Database Summary")
print("=" * 80)

c.execute("SELECT id, username FROM users ORDER BY id")
users = c.fetchall()
print(f"  Registered Users ({len(users)}):")
for uid, uname in users:
    print(f"    - ID {uid}: {uname}")

counts = []
for tbl, label in [
    ("flight_log", "Flights"),
    ("maintenance_entries", "Mx Entries"),
    ("fuel_tracker", "Fuel Logs"),
    ("airspeed_calibration_records", "Airspeed Cals"),
    ("oil_analysis", "Oil Samples"),
]:
    try:
        c.execute(f"SELECT COUNT(*) FROM {tbl}")
        counts.append(f"{label}: {c.fetchone()[0]}")
    except Exception:
        pass
if counts:
    print("\n  Records: " + " | ".join(counts))

print("\n  App-Level Banned / Throttled IPs (banned_ips table):")
print("  " + "-" * 76)
try:
    c.execute("SELECT ip, username, ban_time, count FROM banned_ips ORDER BY ban_time DESC, count DESC")
    bans = c.fetchall()
    if not bans:
        print("  None.")
    else:
        print("  {:<22} {:<16} {:<8} {:<24}".format("IP ADDRESS", "USERNAME", "COUNT", "BAN EXPIRES / TIME"))
        for ip, uname, btime, cnt in bans:
            t_str = datetime.datetime.fromtimestamp(btime).strftime("%Y-%m-%d %H:%M:%S") if btime else "-"
            print("  {:<22} {:<16} {:<8} {:<24}".format(ip or "-", uname or "-", str(cnt or 0), t_str))
except Exception as e:
    print("  Unable to read banned_ips:", e)

print("=" * 80)
'
      if [ "$USE_LOCAL" = true ]; then
        echo "👤 Inspecting local database ($LOCAL_DB)..."
        python3 -c "$PY_LIST" "$LOCAL_DB"
      else
        echo "📡 Querying users & DB summary from server ($SERVER)..."
        ENCODED=$(echo "$PY_LIST" | base64)
        ssh "$SERVER" "python3 -c \"\$(echo '$ENCODED' | base64 -d)\" '$REMOTE_DB'"
      fi
      exit 0
      ;;

    stats)
      PY_USER_STATS='
import re, os, sys, glob
from collections import defaultdict

log_dir = sys.argv[1]
files = []
for name in ["login_success.log", "login_failure.log", "login_security.log"]:
    files.extend(sorted(glob.glob(os.path.join(log_dir, name + "*"))))

if not files:
    print("❌ No login logs found in:", log_dir)
    sys.exit(1)

stats = defaultdict(lambda: {"success": 0, "failure": 0, "security": 0, "ips": set(), "last": "-"})
line_re = re.compile(r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}).*?\|\s*ip=([^|]+?)\s*\|\s*user=([^|]+?)\s*\|\s*status=([^|]+?)\s*\|")

for path in files:
    fname = os.path.basename(path)
    with open(path, "r", encoding="utf-8", errors="ignore") as f:
        for line in f:
            m = line_re.search(line)
            if not m:
                continue
            ts, ip, user, status = [x.strip() for x in m.groups()]
            if "success" in fname or status == "success":
                stats[user]["success"] += 1
            elif "failure" in fname or status == "failure":
                stats[user]["failure"] += 1
            else:
                stats[user]["security"] += 1
            if ip and ip != "-":
                stats[user]["ips"].add(ip)
            if stats[user]["last"] == "-" or ts > stats[user]["last"]:
                stats[user]["last"] = ts

print("=" * 92)
print("  N890GF Tracker Auth Activity by Username")
print("=" * 92)
if not stats:
    print("  No structured login log entries found.")
else:
    print("  {:<24} {:<10} {:<10} {:<10} {:<10} {:<19}".format("USERNAME", "SUCCESS", "FAILURE", "SECURITY", "IPS", "LAST SEEN"))
    print("  " + "-" * 88)
    for user, s in sorted(stats.items(), key=lambda x: x[1]["success"] + x[1]["failure"] + x[1]["security"], reverse=True):
        u_str = (user[:21] + "..") if len(user) > 23 else user
        print("  {:<24} {:<10} {:<10} {:<10} {:<10} {:<19}".format(
            u_str, s["success"], s["failure"], s["security"], len(s["ips"]), s["last"]
        ))
print("=" * 92)
'
      if [ "$USE_LOCAL" = true ]; then
        echo "📊 Analyzing auth stats from local logs (./logs)..."
        python3 -c "$PY_USER_STATS" "./logs"
      else
        echo "📡 Analyzing auth stats on server ($SERVER)..."
        ENCODED=$(echo "$PY_USER_STATS" | base64)
        ssh "$SERVER" "python3 -c \"\$(echo '$ENCODED' | base64 -d)\" '$REMOTE_DIR/logs'"
      fi
      exit 0
      ;;
  esac
fi

# --- Security & Ban Views ---
if [ -n "$SECURITY_VIEW" ]; then
  if [ "$USE_LOCAL" = true ]; then
    echo "❌ Security / Fail2ban / Nginx views require SSH to the server (remove --local)."
    exit 1
  fi
  case "$SECURITY_VIEW" in
    jail)
      echo "🛡️  Querying Fail2ban jail status ('$JAIL_TARGET') on $SERVER..."
      if [ "$JAIL_TARGET" = "all" ]; then
        REMOTE_CMD='sudo fail2ban-client status'
      else
        REMOTE_CMD="sudo fail2ban-client status '$JAIL_TARGET'"
      fi
      ssh -t "$SERVER" "$REMOTE_CMD"
      exit 0
      ;;

    fail2ban)
      echo "📋 Fetching Fail2ban ban history & database archive from $SERVER..."
      REMOTE_CMD='
        echo "=================================================================="
        echo "  Fail2ban Ban / Unban Log Events (/var/log/fail2ban.log*)"
        echo "=================================================================="
        if sudo ls /var/log/fail2ban.log* >/dev/null 2>&1; then
          sudo grep -h -E "(Ban|Unban) " /var/log/fail2ban.log* 2>/dev/null | tail -n 30 || echo "  No ban records found in fail2ban logs."
        else
          echo "  /var/log/fail2ban.log not accessible."
        fi

        echo ""
        echo "=================================================================="
        echo "  Fail2ban SQLite Ban Database Archive (/var/lib/fail2ban)"
        echo "=================================================================="
        if command -v sqlite3 >/dev/null 2>&1 && sudo test -f /var/lib/fail2ban/fail2ban.sqlite3; then
          sudo sqlite3 -header -column /var/lib/fail2ban/fail2ban.sqlite3 \
            "SELECT datetime(timeofban, '\''unixepoch'\'', '\''localtime'\'') AS '\''BAN TIME'\'', jail AS '\''JAIL'\'', ip AS '\''BANNED IP'\'' FROM bans ORDER BY timeofban DESC LIMIT 30;" 2>/dev/null || echo "  No database records."
        else
          echo "  sqlite3 or fail2ban.sqlite3 database not found."
        fi
        echo "=================================================================="
      '
      ssh -t "$SERVER" "$REMOTE_CMD"
      exit 0
      ;;

    ratelimit)
      echo "⚡ Inspecting Nginx rate limit violations on $SERVER..."
      REMOTE_CMD='
        echo "=================================================================="
        echo "  Top Offending IPs - Nginx Rate Limiting (/var/log/nginx/error.log)"
        echo "=================================================================="
        if sudo test -f /var/log/nginx/error.log; then
          echo "  REQUESTS  CLIENT IP"
          echo "  --------  ------------------------"
          sudo grep "limiting requests" /var/log/nginx/error.log 2>/dev/null | \
            awk -F "client: " '\''{split($2, a, ","); print a[1]}'\'' | sort | uniq -c | sort -nr | head -n 15 | \
            awk '\''{printf "  %-8s  %-24s\n", $1, $2}'\'' || echo "  No rate limit records found."
          echo ""
          echo "=================================================================="
          echo "  Recent Violations (Last 10 Log Entries)"
          echo "=================================================================="
          sudo grep "limiting requests" /var/log/nginx/error.log 2>/dev/null | tail -n 10 || echo "  No recent rate limit errors."
        else
          echo "  /var/log/nginx/error.log not found."
        fi
        echo "=================================================================="
      '
      ssh -t "$SERVER" "$REMOTE_CMD"
      exit 0
      ;;

    all)
      echo "🛡️  Running Full Security & Ban Audit on $SERVER..."
      REMOTE_CMD="
        echo '=================================================================='
        echo ' [1/4] APP DATABASE BANNED IPS (instance/maintenance.db)'
        echo '=================================================================='
        if command -v sqlite3 >/dev/null 2>&1 && [ -f '$REMOTE_DB' ]; then
          sqlite3 -header -column '$REMOTE_DB' \"SELECT ip AS 'IP', username AS 'USER', count AS 'COUNT', datetime(ban_time, 'unixepoch', 'localtime') AS 'BAN TIME' FROM banned_ips ORDER BY ban_time DESC LIMIT 20;\" 2>/dev/null || echo '  No records.'
        else
          echo '  sqlite3 or $REMOTE_DB not found.'
        fi

        echo ''
        echo '=================================================================='
        echo ' [2/4] FAIL2BAN ACTIVE JAILS & STATUS'
        echo '=================================================================='
        sudo fail2ban-client status 2>/dev/null || echo 'fail2ban-client not accessible.'
        echo ''
        sudo fail2ban-client status nginx-limit-req 2>/dev/null || true

        echo ''
        echo '=================================================================='
        echo ' [3/4] FAIL2BAN BAN & UNBAN LOG HISTORY (/var/log/fail2ban.log*)'
        echo '=================================================================='
        if sudo ls /var/log/fail2ban.log* >/dev/null 2>&1; then
          sudo grep -h -E '(Ban|Unban) ' /var/log/fail2ban.log* 2>/dev/null | tail -n 20 || echo '  No ban records found in fail2ban logs.'
        else
          echo '  /var/log/fail2ban.log not accessible.'
        fi

        echo ''
        echo '=================================================================='
        echo ' [4/4] NGINX RATE LIMIT VIOLATIONS (/var/log/nginx/error.log)'
        echo '=================================================================='
        if sudo test -f /var/log/nginx/error.log; then
          echo '  REQUESTS  CLIENT IP'
          echo '  --------  ------------------------'
          sudo grep 'limiting requests' /var/log/nginx/error.log 2>/dev/null | \
            awk -F 'client: ' '{split(\$2, a, \",\"); print a[1]}' | sort | uniq -c | sort -nr | head -n 10 | \
            awk '{printf \"  %-8s  %-24s\n\", \$1, \$2}' || echo '  No rate limit records found.'
          echo ''
          echo '--- Recent Violations (Last 5 Entries) ---'
          sudo grep 'limiting requests' /var/log/nginx/error.log 2>/dev/null | tail -n 5 || echo '  No recent rate limit errors.'
        else
          echo '  /var/log/nginx/error.log not found.'
        fi
        echo '=================================================================='
      "
      ssh -t "$SERVER" "$REMOTE_CMD"
      exit 0
      ;;
  esac
fi

# --- Unique IP Statistics Across Auth Logs ---
if [ "$SHOW_IPS" = true ]; then
  PY_IP_STATS='
import re, os, sys, glob
from collections import defaultdict

log_dir = sys.argv[1]
files = []
for name in ["login_success.log", "login_failure.log", "login_security.log"]:
    files.extend(sorted(glob.glob(os.path.join(log_dir, name + "*"))))

if not files:
    print("❌ No auth log files found in:", log_dir)
    sys.exit(1)

ip_data = defaultdict(lambda: {"total": 0, "ok": 0, "fail": 0, "sec": 0, "users": set(), "last": "-"})
line_re = re.compile(r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}).*?\|\s*ip=([^|]+?)\s*\|\s*user=([^|]+?)\s*\|\s*status=([^|]+?)\s*\|")

for path in files:
    fname = os.path.basename(path)
    with open(path, "r", encoding="utf-8", errors="ignore") as f:
        for line in f:
            m = line_re.search(line)
            if not m:
                continue
            ts, ip, user, status = [x.strip() for x in m.groups()]
            if not ip or ip == "-":
                continue
            ip_data[ip]["total"] += 1
            if "success" in fname or status == "success":
                ip_data[ip]["ok"] += 1
            elif "failure" in fname or status == "failure":
                ip_data[ip]["fail"] += 1
            else:
                ip_data[ip]["sec"] += 1
            if user and user != "-":
                ip_data[ip]["users"].add(user)
            if ip_data[ip]["last"] == "-" or ts > ip_data[ip]["last"]:
                ip_data[ip]["last"] = ts

print("=" * 100)
print("  Unique IPs Across N890GF Tracker Auth & Security Logs")
print("=" * 100)
if not ip_data:
    print("  No IP records found.")
else:
    print("  {:<18} {:<7} {:<6} {:<6} {:<6} {:<20} {:<19}".format("IP ADDRESS", "TOTAL", "OK", "FAIL", "SEC", "USERS", "LAST SEEN"))
    print("  " + "-" * 96)
    total_events = sum(v["total"] for v in ip_data.values())
    for ip, v in sorted(ip_data.items(), key=lambda x: x[1]["total"], reverse=True)[:40]:
        u_str = ",".join(sorted(v["users"])) or "-"
        if len(u_str) > 18:
            u_str = u_str[:16] + ".."
        print("  {:<18} {:<7} {:<6} {:<6} {:<6} {:<20} {:<19}".format(
            ip, v["total"], v["ok"], v["fail"], v["sec"], u_str, v["last"]
        ))
    print("-" * 100)
    print(f"  Total Unique IPs: {len(ip_data)} | Total Auth Events: {total_events}")
print("=" * 100)
'
  if [ "$USE_LOCAL" = true ]; then
    echo "📊 Analyzing IPs from local auth logs (./logs)..."
    python3 -c "$PY_IP_STATS" "./logs"
  else
    echo "📡 Analyzing IPs on server ($SERVER)..."
    ENCODED=$(echo "$PY_IP_STATS" | base64)
    ssh "$SERVER" "python3 -c \"\$(echo '$ENCODED' | base64 -d)\" '$REMOTE_DIR/logs'"
  fi
  exit 0
fi

# --- Standard Log Viewing / Tailing ---
build_tail_cmd() {
  local targets=("$@")
  local existing=()
  for f in "${targets[@]}"; do
    existing+=("'$f'")
  done
  local files_arg="${existing[*]}"
  if [ "$FOLLOW" = true ]; then
    if [ -n "$FILTER" ]; then
      echo "tail -n $LINES -f $files_arg | grep -E --line-buffered '$FILTER'"
    else
      echo "tail -n $LINES -f $files_arg"
    fi
  else
    if [ -n "$FILTER" ]; then
      echo "tail -n $LINES $files_arg | grep -E '$FILTER' || echo '  (No matching entries found for filter: $FILTER)'"
    else
      echo "tail -n $LINES $files_arg"
    fi
  fi
}

if [ "$USE_LOCAL" = true ]; then
  case "$LOG_SOURCE" in
    error)
      LOCAL_TARGETS=("$LOCAL_ERROR_LOG")
      ;;
    access)
      LOCAL_TARGETS=("$LOCAL_ACCESS_LOG")
      ;;
    auth)
      LOCAL_TARGETS=("$LOCAL_LOGIN_SUCCESS_LOG" "$LOCAL_LOGIN_FAILURE_LOG" "$LOCAL_LOGIN_SECURITY_LOG")
      ;;
    failures)
      LOCAL_TARGETS=("$LOCAL_LOGIN_FAILURE_LOG")
      ;;
    security)
      LOCAL_TARGETS=("$LOCAL_LOGIN_SECURITY_LOG")
      ;;
  esac

  FOUND_TARGETS=()
  for f in "${LOCAL_TARGETS[@]}"; do
    if [ -f "$f" ]; then
      FOUND_TARGETS+=("$f")
    fi
  done

  if [ ${#FOUND_TARGETS[@]} -eq 0 ]; then
    echo "❌ No matching local log files found for source '$LOG_SOURCE' (${LOCAL_TARGETS[*]})."
    exit 1
  fi

  echo "📄 Reading local log (${FOUND_TARGETS[*]})..."
  CMD=$(build_tail_cmd "${FOUND_TARGETS[@]}")
  eval "$CMD"
  exit 0
fi

echo "📡 Connecting to server ($SERVER)..."

if [ "$USE_JOURNAL" = true ]; then
  CMD="journalctl -u $REMOTE_SERVICE -n $LINES --no-pager"
  if [ "$FOLLOW" = true ]; then
    CMD="journalctl -u $REMOTE_SERVICE -n $LINES -f"
  fi
  if [ -n "$FILTER" ]; then
    if [ "$FOLLOW" = true ]; then
      CMD="$CMD | grep -E --line-buffered '$FILTER'"
    else
      CMD="$CMD | grep -E '$FILTER' || echo '  (No matching entries found for filter: $FILTER)'"
    fi
  fi
else
  case "$LOG_SOURCE" in
    error)
      REMOTE_TARGETS=("$REMOTE_ERROR_LOG")
      ;;
    access)
      REMOTE_TARGETS=("$REMOTE_ACCESS_LOG")
      ;;
    auth)
      REMOTE_TARGETS=("$REMOTE_LOGIN_SUCCESS_LOG" "$REMOTE_LOGIN_FAILURE_LOG" "$REMOTE_LOGIN_SECURITY_LOG")
      ;;
    failures)
      REMOTE_TARGETS=("$REMOTE_LOGIN_FAILURE_LOG")
      ;;
    security)
      REMOTE_TARGETS=("$REMOTE_LOGIN_SECURITY_LOG")
      ;;
  esac

  TAIL_PART=$(build_tail_cmd "${REMOTE_TARGETS[@]}")
  CMD="if ls ${REMOTE_TARGETS[*]} >/dev/null 2>&1; then $TAIL_PART; else echo 'Log file(s) not found on server: ${REMOTE_TARGETS[*]}'; fi"
fi

ssh "$SERVER" "$CMD"
