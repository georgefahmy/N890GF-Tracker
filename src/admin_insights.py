"""Admin Insights v1 Blueprint for N890GF Tracker."""

from __future__ import annotations

from collections import defaultdict
import datetime
import glob
import hmac
import os
from pathlib import Path
import re
import sqlite3
from typing import Optional

from flask import Blueprint, abort, jsonify, request

_AUTH_LINE_RE = re.compile(
    r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}).*?\|\s*ip=([^|]+?)\s*\|\s*user=([^|]+?)\s*\|\s*status=([^|]+?)\s*\|"
)

VIEWS = [
    {
        "id": "auth",
        "label": "Auth Events",
        "type": "logs",
        "default_lines": 100,
        "supports_follow": False,
        "supports_search": True,
    },
    {
        "id": "failures",
        "label": "Login Failures",
        "type": "logs",
        "default_lines": 100,
        "supports_follow": False,
        "supports_search": True,
    },
    {
        "id": "security",
        "label": "Login Security",
        "type": "logs",
        "default_lines": 100,
        "supports_follow": False,
        "supports_search": True,
    },
    {
        "id": "users",
        "label": "Users & DB",
        "type": "report",
    },
    {
        "id": "user-stats",
        "label": "User Auth Stats",
        "type": "table",
    },
    {
        "id": "ips",
        "label": "IP Stats",
        "type": "table",
    },
]


def _get_proxy_secret() -> str:
    env_val = os.environ.get("PORTAL_PROXY_SECRET", "").strip()
    if env_val:
        return env_val
    for raw_path in (
        os.environ.get("PORTAL_PROXY_SECRET_FILE", "").strip(),
        "/app/.proxy_secret",
        "/app/hub/.proxy_secret",
    ):
        if raw_path and os.path.isfile(raw_path):
            try:
                val = Path(raw_path).read_text(encoding="utf-8").strip()
                if val:
                    return val
            except OSError:
                continue
    return ""


def _connect_ro(db_path: str) -> Optional[sqlite3.Connection]:
    if not db_path or not os.path.exists(db_path):
        return None
    abs_path = os.path.abspath(db_path)
    try:
        return sqlite3.connect(f"file:{abs_path}?mode=ro", uri=True, timeout=5.0)
    except sqlite3.OperationalError:
        return sqlite3.connect(abs_path, timeout=5.0)


def _read_lines(log_dir: str, filenames: list[str], q: str, limit: int) -> tuple[list[str], int]:
    needle = q.strip().lower()
    entries: list[str] = []
    for fname in filenames:
        path = os.path.join(log_dir, fname)
        if not os.path.isfile(path):
            continue
        tag = fname.replace(".log", "").upper()
        with open(path, "r", encoding="utf-8", errors="ignore") as fh:
            for raw in fh:
                line = raw.rstrip("\r\n")
                if not line:
                    continue
                tagged = f"{line} [{tag}]" if len(filenames) > 1 else line
                if needle and needle not in tagged.lower():
                    continue
                entries.append(tagged)
    if len(filenames) > 1:
        entries.sort(key=lambda ln: ln[:19])
    return entries[-limit:], len(entries)


def _auth_log_files(log_dir: str) -> list[str]:
    files: list[str] = []
    for name in ("login_success.log", "login_failure.log", "login_security.log"):
        files.extend(sorted(p for p in glob.glob(os.path.join(log_dir, name + "*")) if os.path.isfile(p)))
    return files


def create_admin_insights_blueprint(db_path: str, log_dir: str) -> Blueprint:
    bp = Blueprint("admin_insights", __name__, url_prefix="/api/admin")

    @bp.before_request
    def _require_portal_admin():
        expected = _get_proxy_secret()
        provided = request.headers.get("X-Auth-Proxy-Secret", "")
        role = request.headers.get("X-Auth-User-Role", "")
        if not expected or not hmac.compare_digest(provided, expected) or role != "admin":
            abort(403)

    @bp.get("/views")
    def list_views():
        return jsonify({"views": VIEWS})

    @bp.get("/views/<view_id>")
    def get_view(view_id: str):
        lines = max(1, min(5000, request.args.get("lines", 100, type=int) or 100))
        q = (request.args.get("q") or "").strip()

        if view_id == "auth":
            tail, total = _read_lines(
                log_dir,
                ["login_success.log", "login_failure.log", "login_security.log"],
                q,
                lines,
            )
            return jsonify({"type": "logs", "lines": tail, "total": total})

        if view_id == "failures":
            tail, total = _read_lines(log_dir, ["login_failure.log"], q, lines)
            return jsonify({"type": "logs", "lines": tail, "total": total})

        if view_id == "security":
            tail, total = _read_lines(log_dir, ["login_security.log"], q, lines)
            return jsonify({"type": "logs", "lines": tail, "total": total})

        if view_id == "users":
            conn = _connect_ro(db_path)
            if conn is None:
                return jsonify({"type": "report", "title": "N890GF Tracker Users & DB", "sections": []})
            try:
                cur = conn.cursor()
                users_rows = []
                try:
                    cur.execute("SELECT id, username FROM users ORDER BY id")
                    users_rows = [{"id": uid, "username": uname} for uid, uname in cur.fetchall()]
                except Exception:
                    pass

                counts = []
                for tbl, label in (
                    ("flight_log", "Flights"),
                    ("maintenance_entries", "Mx Entries"),
                    ("fuel_tracker", "Fuel Logs"),
                    ("airspeed_calibration_records", "Airspeed Cals"),
                    ("oil_analysis", "Oil Samples"),
                ):
                    try:
                        cur.execute(f"SELECT COUNT(*) FROM {tbl}")
                        counts.append({"label": label, "value": int(cur.fetchone()[0])})
                    except Exception:
                        pass

                bans = []
                try:
                    cur.execute(
                        "SELECT ip, username, ban_time, count FROM banned_ips ORDER BY ban_time DESC, count DESC"
                    )
                    for ip_addr, uname, btime, cnt in cur.fetchall():
                        t_str = (
                            datetime.datetime.fromtimestamp(btime).strftime("%Y-%m-%d %H:%M:%S")
                            if btime
                            else "-"
                        )
                        bans.append(
                            {
                                "ip": ip_addr or "-",
                                "username": uname or "-",
                                "count": int(cnt or 0),
                                "ban_time": t_str,
                            }
                        )
                except Exception:
                    pass
            finally:
                conn.close()

            return jsonify(
                {
                    "type": "report",
                    "title": "N890GF Tracker Users & Database Summary",
                    "sections": [
                        {
                            "title": "Record Counts",
                            "type": "kv",
                            "items": counts or [{"label": "Status", "value": "No tables found"}],
                        },
                        {
                            "title": f"Registered Users ({len(users_rows)})",
                            "type": "table",
                            "columns": [
                                {"key": "id", "label": "ID"},
                                {"key": "username", "label": "Username"},
                            ],
                            "rows": users_rows,
                        },
                        {
                            "title": f"App-Level Banned / Throttled IPs ({len(bans)})",
                            "type": "table",
                            "columns": [
                                {"key": "ip", "label": "IP Address"},
                                {"key": "username", "label": "Username"},
                                {"key": "count", "label": "Count"},
                                {"key": "ban_time", "label": "Ban Expires / Time"},
                            ],
                            "rows": bans,
                        },
                    ],
                }
            )

        if view_id == "user-stats":
            stats = defaultdict(lambda: {"success": 0, "failure": 0, "security": 0, "ips": set(), "last": "-"})
            for path in _auth_log_files(log_dir):
                fname = os.path.basename(path)
                with open(path, "r", encoding="utf-8", errors="ignore") as fh:
                    for ln in fh:
                        m = _AUTH_LINE_RE.search(ln)
                        if not m:
                            continue
                        ts, ip_addr, user_lbl, status_lbl = [x.strip() for x in m.groups()]
                        if "success" in fname or status_lbl == "success":
                            stats[user_lbl]["success"] += 1
                        elif "failure" in fname or status_lbl == "failure":
                            stats[user_lbl]["failure"] += 1
                        else:
                            stats[user_lbl]["security"] += 1
                        if ip_addr and ip_addr != "-":
                            stats[user_lbl]["ips"].add(ip_addr)
                        if stats[user_lbl]["last"] == "-" or ts > stats[user_lbl]["last"]:
                            stats[user_lbl]["last"] = ts
            rows = [
                {
                    "username": u,
                    "success": s["success"],
                    "failure": s["failure"],
                    "security": s["security"],
                    "unique_ips": len(s["ips"]),
                    "last_seen": s["last"],
                }
                for u, s in sorted(
                    stats.items(),
                    key=lambda item: item[1]["success"] + item[1]["failure"] + item[1]["security"],
                    reverse=True,
                )
            ]
            return jsonify(
                {
                    "type": "table",
                    "columns": [
                        {"key": "username", "label": "Username"},
                        {"key": "success", "label": "Success"},
                        {"key": "failure", "label": "Failure"},
                        {"key": "security", "label": "Security"},
                        {"key": "unique_ips", "label": "Unique IPs"},
                        {"key": "last_seen", "label": "Last Seen"},
                    ],
                    "rows": rows,
                    "summary": f"{len(rows)} user(s)",
                }
            )

        if view_id == "ips":
            ip_data = defaultdict(lambda: {"total": 0, "ok": 0, "fail": 0, "sec": 0, "users": set(), "last": "-"})
            for path in _auth_log_files(log_dir):
                fname = os.path.basename(path)
                with open(path, "r", encoding="utf-8", errors="ignore") as fh:
                    for ln in fh:
                        m = _AUTH_LINE_RE.search(ln)
                        if not m:
                            continue
                        ts, ip_addr, user_lbl, status_lbl = [x.strip() for x in m.groups()]
                        if not ip_addr or ip_addr == "-":
                            continue
                        ip_data[ip_addr]["total"] += 1
                        if "success" in fname or status_lbl == "success":
                            ip_data[ip_addr]["ok"] += 1
                        elif "failure" in fname or status_lbl == "failure":
                            ip_data[ip_addr]["fail"] += 1
                        else:
                            ip_data[ip_addr]["sec"] += 1
                        if user_lbl and user_lbl != "-":
                            ip_data[ip_addr]["users"].add(user_lbl)
                        if ip_data[ip_addr]["last"] == "-" or ts > ip_data[ip_addr]["last"]:
                            ip_data[ip_addr]["last"] = ts
            rows = [
                {
                    "ip": ip_addr,
                    "total": v["total"],
                    "ok": v["ok"],
                    "fail": v["fail"],
                    "sec": v["sec"],
                    "users": ", ".join(sorted(v["users"])) or "-",
                    "last_seen": v["last"],
                }
                for ip_addr, v in sorted(ip_data.items(), key=lambda item: item[1]["total"], reverse=True)
            ]
            return jsonify(
                {
                    "type": "table",
                    "columns": [
                        {"key": "ip", "label": "IP Address"},
                        {"key": "total", "label": "Total"},
                        {"key": "ok", "label": "OK"},
                        {"key": "fail", "label": "Fail"},
                        {"key": "sec", "label": "Security"},
                        {"key": "users", "label": "Users"},
                        {"key": "last_seen", "label": "Last Seen"},
                    ],
                    "rows": rows,
                    "summary": f"{len(rows)} unique IP(s)",
                }
            )

        abort(404)

    return bp
