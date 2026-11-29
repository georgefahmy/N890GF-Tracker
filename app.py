import calendar
import csv
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from datetime import date, datetime, timedelta, timezone
from io import StringIO
from logging.handlers import RotatingFileHandler

import numpy as np
import pandas as pd
import requests
from bs4 import BeautifulSoup
from flask import (
    Flask,
    flash,
    jsonify,
    make_response,
    redirect,
    render_template,
    request,
    send_file,
    session,
    url_for,
)
from flask_login import (
    LoginManager,
    UserMixin,
    current_user,
    login_required,
    login_user,
    logout_user,
)
from flask_sqlalchemy import SQLAlchemy
from sqlalchemy import func
from werkzeug.exceptions import RequestEntityTooLarge
from werkzeug.security import check_password_hash
from werkzeug.utils import secure_filename

from src.aerofuel.routes import aerofuel_bp
from src.airspeed_calibration import analyze_flight_data
from src.flight_analytics import extract_comprehensive_flight_stats
from src.fuel_estimate_simple import (
    calculate_endurance,
    calculate_fuel_fast,
    calculate_usable_fuel,
)
from src.fuel_prices import scrape_airnav_to_json
from src.fuel_reconciliation import reconcile_fuel_burn
from src.oil_analysis import parse_oil_report
from src.process_telemetry import process_flights
from src.sw_db_updates import download_dynon_databases_only
from src.tool_functions import (
    calc_total_air_time,
    calc_total_distance,
    calc_total_duration,
    calc_total_gallons,
    load_fleet_summary,
    load_stats_file,
)

BASE_DIR = os.path.abspath(os.path.dirname(__file__))
INSTANCE_DIR = os.path.join(BASE_DIR, "instance")
os.makedirs(INSTANCE_DIR, exist_ok=True)

app = Flask(__name__, instance_path=INSTANCE_DIR)
app.secret_key = os.environ.get(
    "SECRET_KEY", "827311a9a172036c2f5ebaa0cb68c0ed90b037d30cccf15097627ec1759eee61"
)
app.config["MAX_CONTENT_LENGTH"] = 50 * 1024 * 1024
app.register_blueprint(aerofuel_bp)

db_path = os.path.join(app.instance_path, "maintenance.db")

# Fallback auto-migration: If instance/maintenance.db is missing, empty, or missing core tables, copy from legacy paths if present
old_parent_db = os.path.abspath(os.path.join(BASE_DIR, "..", "maintenance.db"))
old_src_db = os.path.abspath(os.path.join(BASE_DIR, "src", "maintenance.db"))


def _is_db_missing_core_tables(path):
    if not os.path.exists(path) or os.path.getsize(path) == 0:
        return True
    try:
        import sqlite3
        conn = sqlite3.connect(path)
        c = conn.cursor()
        c.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='flight_log'")
        missing = c.fetchone() is None
        conn.close()
        return missing
    except Exception:
        return True


if _is_db_missing_core_tables(db_path):
    if os.path.exists(old_src_db) and not _is_db_missing_core_tables(old_src_db):
        shutil.copy2(old_src_db, db_path)
    elif os.path.exists(old_parent_db) and not _is_db_missing_core_tables(old_parent_db):
        shutil.copy2(old_parent_db, db_path)

env_db_uri = os.getenv("DATABASE_URL") or os.getenv("DB_PATH")
if env_db_uri:
    if not env_db_uri.startswith("sqlite://") and not env_db_uri.startswith(
        "postgresql://"
    ):
        env_db_uri = f"sqlite:///{env_db_uri}"
    app.config["SQLALCHEMY_DATABASE_URI"] = env_db_uri
else:
    app.config["SQLALCHEMY_DATABASE_URI"] = f"sqlite:///{db_path}"

app.config["SQLALCHEMY_TRACK_MODIFICATIONS"] = False

db = SQLAlchemy(app)
login_manager = LoginManager(app)
login_manager.login_view = "login"

# --- Login attempt logging (split logs) ---
LOG_DIR = os.path.join(BASE_DIR, "logs")
os.makedirs(LOG_DIR, exist_ok=True)

log_formatter = logging.Formatter(
    "%(asctime)s | %(levelname)s | ip=%(ip)s | user=%(user)s | status=%(status)s | ua=%(ua)s | msg=%(message)s"
)


def _create_logger(name, filename):
    logger = logging.getLogger(name)
    logger.setLevel(logging.INFO)
    logger.propagate = False

    if not logger.handlers:
        handler = RotatingFileHandler(
            os.path.join(LOG_DIR, filename), maxBytes=5 * 1024 * 1024, backupCount=5
        )
        handler.setFormatter(log_formatter)
        logger.addHandler(handler)

    return logger


login_success_logger = _create_logger("login_success", "login_success.log")
login_failure_logger = _create_logger("login_failure", "login_failure.log")
login_security_logger = _create_logger("login_security", "login_security.log")


app.config["SESSION_PERMANENT"] = False
app.config["PERMANENT_SESSION_LIFETIME"] = timedelta(days=30)
app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0

DB_PATH = db_path
DEBUG = os.environ.get("FLASK_DEBUG", "false").lower() in ("1", "true", "yes")
# --- Directory for saving processed dataframes ---
SAVE_DIR = "clean_flights"
CACHE_DIR = os.path.join(SAVE_DIR, ".cache")
os.makedirs(SAVE_DIR, exist_ok=True)
os.makedirs(CACHE_DIR, exist_ok=True)


def save_flight_df_cache(saved_filename, df):
    """Saves a flight DataFrame to compressed pickle cache."""
    try:
        import gzip
        import pickle

        cache_path = os.path.join(CACHE_DIR, f"{saved_filename}.pkl.gz")
        with gzip.open(cache_path, "wb") as f:
            pickle.dump(df, f, protocol=pickle.HIGHEST_PROTOCOL)
    except Exception as e:
        print(f"Cache save failed for {saved_filename}: {e}")


def load_cached_flight_df(saved_filename):
    """
    Loads a flight DataFrame from a compressed pickle cache.
    If the cache doesn't exist or is older than the CSV file, reads the CSV and updates the cache.
    """
    csv_path = os.path.join(SAVE_DIR, saved_filename)
    if not os.path.exists(csv_path):
        return None

    cache_path = os.path.join(CACHE_DIR, f"{saved_filename}.pkl.gz")

    if os.path.exists(cache_path):
        try:
            csv_mtime = os.path.getmtime(csv_path)
            cache_mtime = os.path.getmtime(cache_path)
            if cache_mtime >= csv_mtime:
                import gzip
                import pickle

                with gzip.open(cache_path, "rb") as f:
                    df = pickle.load(f)
                    deg_c = [c for c in df.columns if "(deg C)" in c]
                    if deg_c:
                        for c in deg_c:
                            f_col = c.replace("(deg C)", "(deg F)")
                            if f_col not in df.columns:
                                df[f_col] = pd.to_numeric(df[c], errors="coerce") * 9.0 / 5.0 + 32.0
                            df.drop(columns=[c], inplace=True)
                        save_flight_df_cache(saved_filename, df)
                    return df
        except Exception as e:
            print(f"Cache load failed for {saved_filename}: {e}")

    # Fallback to reading CSV and updating cache
    df = pd.read_csv(csv_path, low_memory=False)
    deg_c = [c for c in df.columns if "(deg C)" in c]
    if deg_c:
        for c in deg_c:
            f_col = c.replace("(deg C)", "(deg F)")
            if f_col not in df.columns:
                df[f_col] = pd.to_numeric(df[c], errors="coerce") * 9.0 / 5.0 + 32.0
            df.drop(columns=[c], inplace=True)
    save_flight_df_cache(saved_filename, df)
    return df


# Constants
OIL_CHANGE_INTERVAL_HOURS = 50
MAINTENANCE_RULES = {
    "Condition Inspection": {"type": "date", "days": 365},
    "ELT Test": {"type": "date", "days": 90},
    "ELT Batteries": {"type": "date", "days": 365 * 7},
    "ELT Registration": {"type": "date", "days": 365 * 2},
    "Nav Data Update": {"type": "date", "days": 28},
    "Transponder Check": {"type": "date", "days": 365 * 2},
    "Oil Change": {"type": "tach", "hours": OIL_CHANGE_INTERVAL_HOURS},
}

# In-Memory Cache for Nav Data
NAV_CACHE = {"data": None, "timestamp": 0}
NAV_CACHE_TTL = 6 * 60 * 60
NAV_CACHE_LOCK = threading.Lock()

# --- Login Rate Limiting (simple in-memory) ---
LOGIN_ATTEMPTS = {}
LOGIN_LOCK = threading.Lock()
MAX_ATTEMPTS = 3
BLOCK_WINDOW_SECONDS = 300  # 5 minutes
BAN_THRESHOLD = 3  # number of times hitting rate limit before ban
BAN_DURATION_SECONDS = 3600  # 1 hour


class Users(UserMixin, db.Model):
    __tablename__ = "users"
    id = db.Column(db.Integer, primary_key=True)
    username = db.Column(db.Text, nullable=False)
    password_hash = db.Column(db.Text, nullable=False)


class FlightLog(db.Model):
    __tablename__ = "flight_log"
    id = db.Column(db.Integer, primary_key=True)
    date = db.Column(db.DateTime, nullable=False)
    takeoff_airport = db.Column(db.Text)
    landing_airport = db.Column(db.Text)
    hobbs = db.Column(db.Float)
    tach = db.Column(db.Float)
    hobbs_delta = db.Column(db.Float, default=0.0)
    tach_delta = db.Column(db.Float, default=0.0)
    landings = db.Column(db.Integer)
    notes = db.Column(db.Text)
    associated_csv = db.Column(db.Text, nullable=True)


class MaintenanceLog(db.Model):
    __tablename__ = (
        "maintenance_entries"  # Kept original name for migration compatibility
    )
    id = db.Column(db.Integer, primary_key=True)
    date = db.Column(db.DateTime, nullable=False)
    tach_time = db.Column(db.Float)
    airframe_time = db.Column(db.Float)
    recurrent_item = db.Column(db.Text)
    category = db.Column(db.Text)
    notes = db.Column(db.Text)


class FuelLog(db.Model):
    __tablename__ = "fuel_tracker"
    id = db.Column(db.Integer, primary_key=True)
    date = db.Column(db.DateTime, nullable=False)
    hobbs = db.Column(db.Float)
    gallons = db.Column(db.Float)
    price_per_gallon = db.Column(db.Float)
    total_cost = db.Column(db.Float)
    gal_per_hour = db.Column(db.Float)


class OilAnalysis(db.Model):
    __tablename__ = "oil_analysis"
    id = db.Column(db.Integer, primary_key=True)
    tail_number = db.Column(db.String(20), default="N890GF")
    date_sampled = db.Column(db.Date, nullable=False)
    sample_no = db.Column(db.Float)
    oil_hrs = db.Column(db.Float)
    engine_hrs = db.Column(db.Float)

    # Wear Metals (ppm)
    iron = db.Column(db.Float)
    copper = db.Column(db.Float)
    chromium = db.Column(db.Float)
    aluminum = db.Column(db.Float)
    nickel = db.Column(db.Float)
    lead = db.Column(db.Float)

    diagnosis = db.Column(db.Text)
    report_path = db.Column(db.String(255))
    created_at = db.Column(db.DateTime, default=datetime.utcnow)


class BannedIPs(db.Model):
    __tablename__ = "banned_ips"
    id = db.Column(db.Integer, primary_key=True)
    ip = db.Column(db.String(50))
    username = db.Column(db.String(100))
    ban_time = db.Column(db.Float, default=0.0)
    count = db.Column(db.Integer, default=0)


class AirspeedCalibration(db.Model):
    __tablename__ = "airspeed_calibration_records"

    id = db.Column(db.Integer, primary_key=True)
    filename = db.Column(db.String(255), index=True, nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow)

    start_time = db.Column(db.Float, nullable=False)
    end_time = db.Column(db.Float, nullable=False)

    # Airspeed metrics
    airspeed_error_kts = db.Column(db.Float)
    cas_correction_kts = db.Column(db.Float)
    avg_ias_kts = db.Column(db.Float)
    avg_cas_kts = db.Column(db.Float)
    uncorrected_tas_kts = db.Column(db.Float)
    corrected_tas_kts = db.Column(db.Float)

    # Altitude & Atmosphere metrics
    pressure_altitude_ft = db.Column(db.Float)
    density_altitude_ft = db.Column(db.Float)

    # Heading & Wind metrics
    compass_hdg_bias_deg = db.Column(db.Float)
    mag_variation_deg = db.Column(db.Float)
    wind_direction_deg = db.Column(db.Float)
    wind_speed_kts = db.Column(db.Float)
    heading_span_deg = db.Column(db.Float)
    data_points = db.Column(db.Integer)

    # Engine Settings during maneuver segment
    manifold_pressure_inhg = db.Column(db.Float)
    rpm = db.Column(db.Float)
    fuel_flow_gph = db.Column(db.Float)
    percent_power = db.Column(db.Float)

    def to_dict(self):
        return {
            "id": self.id,
            "filename": self.filename,
            "created_at": self.created_at.isoformat() if self.created_at else None,
            "start_time": round(float(self.start_time), 1),
            "end_time": round(float(self.end_time), 1),
            "results": {
                "airspeed_error_kts": self.airspeed_error_kts,
                "calibrated_airspeed_correction_kts": self.cas_correction_kts,
                "average_indicated_airspeed_kts": self.avg_ias_kts,
                "average_calibrated_airspeed_kts": self.avg_cas_kts,
                "uncorrected_average_true_airspeed_kts": self.uncorrected_tas_kts,
                "corrected_average_true_airspeed_kts": self.corrected_tas_kts,
                "pressure_altitude_ft": self.pressure_altitude_ft,
                "density_altitude_ft": self.density_altitude_ft,
                "calibrated_heading_correction_deg": self.compass_hdg_bias_deg,
                "magnetic_variation_deg": self.mag_variation_deg,
                "wind_direction_deg": self.wind_direction_deg,
                "wind_speed_kts": self.wind_speed_kts,
                "heading_span_deg": self.heading_span_deg,
                "analyzed_data_points": self.data_points,
            },
            "engine_settings": {
                "manifold_pressure_inhg": self.manifold_pressure_inhg,
                "rpm": self.rpm,
                "fuel_flow_gph": self.fuel_flow_gph,
                "percent_power": self.percent_power,
            },
        }


class AppSettings(db.Model):
    __tablename__ = "app_settings"

    id = db.Column(db.Integer, primary_key=True)
    key = db.Column(db.String(100), unique=True, index=True, nullable=False)
    value = db.Column(db.String(255), nullable=False)


# Create the tables in the DB if they don't exist and auto-migrate missing columns
with app.app_context():
    db.create_all()
    try:
        engine = db.engine
        inspector = db.inspect(engine)
        if "airspeed_calibration_records" in inspector.get_table_names():
            existing_cols = [
                c["name"] for c in inspector.get_columns("airspeed_calibration_records")
            ]
            new_cols = {
                "pressure_altitude_ft": "FLOAT",
                "density_altitude_ft": "FLOAT",
            }
            with engine.connect() as conn:
                for col_name, col_type in new_cols.items():
                    if col_name not in existing_cols:
                        conn.execute(
                            db.text(
                                f"ALTER TABLE airspeed_calibration_records ADD COLUMN {col_name} {col_type}"
                            )
                        )
                conn.commit()
        if "flight_log" in inspector.get_table_names():
            flight_log_cols = [c["name"] for c in inspector.get_columns("flight_log")]
            if "associated_csv" not in flight_log_cols:
                with engine.connect() as conn:
                    conn.execute(
                        db.text("ALTER TABLE flight_log ADD COLUMN associated_csv TEXT")
                    )
                    conn.commit()
    except Exception as mig_err:
        print("Auto-migration notice:", mig_err)


def validate_float(value, default=0.0):
    if value is None:
        return default
    try:
        return round(float(value), 2)
    except (ValueError, TypeError):
        return default


def convection(dew_point, outside_air_temp):
    return float((outside_air_temp - dew_point) / 4.4 * 1000)


def git_push_data():
    script_path = os.path.join(BASE_DIR, "push.sh")
    if not os.path.exists(script_path):
        script_path = "/home/georgefahmy/Documents/n890gf_tracker/push.sh"
    if not os.path.exists(script_path):
        return "Push script not found (skipped)", 200
    try:
        result = subprocess.Popen(["/bin/bash", script_path], start_new_session=True)
        if result.returncode in (0, None):
            return f"Push started - {result.stdout}", 200
        else:
            return f"Error - {result.stderr}", 500
    except Exception as e:
        return f"Server Error: {str(e)}", 500


def parse_date_obj(value):
    """Returns a datetime object."""
    if not value:
        return datetime.today()
    for fmt in ("%Y-%m-%d", "%m/%d/%Y", "%m-%d-%Y"):
        try:
            return datetime.combine(
                datetime.strptime(value, fmt).date(), datetime.now().time()
            )
        except ValueError:
            continue
    return datetime.now()


def parse_date_safe(value):
    if not value:
        return datetime.today().strftime("%Y-%m-%d")
    for fmt in ("%Y-%m-%d", "%m/%d/%Y", "%m-%d-%Y"):
        try:
            return datetime.combine(
                datetime.strptime(value, fmt).strftime("%Y-%m-%d"),
                datetime.now().time(),
            )
            return datetime.strptime(value, fmt).strftime("%Y-%m-%d")
        except ValueError:
            continue
    return datetime.combine(
        datetime.today().strftime("%Y-%m-%d"), datetime.now().time()
    )


def sanitize_for_json(obj):
    """
    Recursively replace NaN / inf / None values with 0 for safe JSON serialization,
    and convert numpy arrays, numpy scalars, and pandas series to standard Python types.
    """
    import math

    if hasattr(obj, "tolist") and callable(getattr(obj, "tolist")):
        obj = obj.tolist()

    if isinstance(obj, np.generic):
        obj = obj.item()

    if isinstance(obj, dict):
        return {k: sanitize_for_json(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [sanitize_for_json(v) for v in obj]
    if isinstance(obj, (float, np.floating)):
        val = float(obj)
        if math.isnan(val) or math.isinf(val):
            return 0
        return val
    if isinstance(obj, (int, np.integer)):
        return int(obj)
    if isinstance(obj, (datetime, date, pd.Timestamp)):
        return str(obj)
    if obj is None:
        return 0
    return obj


def recompute_flight_history():
    flights = FlightLog.query.order_by(FlightLog.date.asc(), FlightLog.id.asc()).all()
    prev_hobbs, prev_tach = None, None
    for f in flights:
        h_val = validate_float(f.hobbs)
        t_val = validate_float(f.tach)
        f.hobbs_delta = (
            round(max(0.0, h_val - prev_hobbs), 1) if prev_hobbs is not None else 0.0
        )
        f.tach_delta = (
            round(max(0.0, t_val - prev_tach), 1) if prev_tach is not None else 0.0
        )
        prev_hobbs, prev_tach = h_val, t_val
    db.session.commit()


def recompute_fuel_history():
    """Recomputes gal_per_hour across all FuelLog entries using Hobbs delta between fill-ups."""
    fuel_entries = FuelLog.query.order_by(
        FuelLog.hobbs.asc(), FuelLog.date.asc(), FuelLog.id.asc()
    ).all()
    prev_hobbs = None
    for entry in fuel_entries:
        h_val = validate_float(entry.hobbs)
        gal_val = validate_float(entry.gallons)
        if prev_hobbs is not None and h_val > prev_hobbs:
            delta = round(h_val - prev_hobbs, 1)
            entry.gal_per_hour = round(gal_val / delta, 2) if delta > 0 else 0.0
        else:
            entry.gal_per_hour = 0.0
        if h_val > 0:
            prev_hobbs = h_val
    db.session.commit()


def get_oil_change_interval():
    """Retrieve the configurable oil change interval in hours, defaulting to 50."""
    try:
        setting = AppSettings.query.filter_by(key="oil_change_interval_hours").first()
        if setting and setting.value:
            val = float(setting.value)
            if val > 0:
                MAINTENANCE_RULES["Oil Change"]["hours"] = val
                return val
    except Exception:
        pass
    MAINTENANCE_RULES["Oil Change"]["hours"] = float(OIL_CHANGE_INTERVAL_HOURS)
    return float(OIL_CHANGE_INTERVAL_HOURS)


def set_oil_change_interval(hours):
    """Save the configurable oil change interval in hours."""
    hours = float(hours)
    try:
        setting = AppSettings.query.filter_by(key="oil_change_interval_hours").first()
        if not setting:
            setting = AppSettings(key="oil_change_interval_hours", value=str(hours))
            db.session.add(setting)
        else:
            setting.value = str(hours)
        db.session.commit()
        MAINTENANCE_RULES["Oil Change"]["hours"] = hours
        return True
    except Exception as e:
        db.session.rollback()
        try:
            db.create_all()
            setting = AppSettings.query.filter_by(key="oil_change_interval_hours").first()
            if not setting:
                setting = AppSettings(key="oil_change_interval_hours", value=str(hours))
                db.session.add(setting)
            else:
                setting.value = str(hours)
            db.session.commit()
            MAINTENANCE_RULES["Oil Change"]["hours"] = hours
            return True
        except Exception as e2:
            db.session.rollback()
            print(f"Error saving oil change interval: {e2}")
            return False


def check_auto_maintenance():
    """
    Oil changes are only recorded when manually logged by the user.
    Overdue status is surfaced via calculate_overdue_items() and get_upcoming_maintenance().
    """
    return False


def calculate_overdue_items():
    overdue_items = []
    today = datetime.today().date()
    current_tach = db.session.query(func.max(FlightLog.tach)).scalar() or 0.0

    # Get latest date for each recurrent item
    latest_entries = (
        db.session.query(MaintenanceLog.recurrent_item, func.max(MaintenanceLog.date))
        .group_by(MaintenanceLog.recurrent_item)
        .all()
    )

    for item, last_date in latest_entries:
        if not item or item == "None" or last_date is None:
            continue
        rule = MAINTENANCE_RULES.get(item)
        if not rule:
            continue

        last_date_only = last_date.date()
        if rule["type"] == "date" and today > (
            last_date_only + timedelta(days=rule["days"])
        ):
            overdue_items.append(item)
        elif rule["type"] == "tach":
            last_tach = (
                db.session.query(func.max(MaintenanceLog.tach_time))
                .filter_by(recurrent_item=item)
                .scalar()
                or 0.0
            )
            interval_hours = (
                get_oil_change_interval() if item == "Oil Change" else rule["hours"]
            )
            if current_tach > (last_tach + interval_hours):
                overdue_items.append(item)
    return overdue_items


def compute_nav_status(nav_date, date_aviation, date_obstacle, today):
    """
    Computes aviation and obstacle database status with early update grace window.
    """
    # Aviation cycle
    aviation_cycle_end = date_aviation + timedelta(days=28)
    aviation_grace_start = date_aviation - timedelta(days=3)

    # Obstacle cycle
    obstacle_cycle_end = date_obstacle + timedelta(days=56)
    obstacle_grace_start = date_obstacle - timedelta(days=3)

    aviation_status = (
        "Current"
        if (today < aviation_cycle_end and nav_date >= aviation_grace_start)
        else "Overdue"
    )

    obstacle_status = (
        "Current"
        if (today < obstacle_cycle_end and nav_date >= obstacle_grace_start)
        else "Overdue"
    )

    return aviation_status, obstacle_status


def _get_nav_database_status_live():
    url = "https://dynonavionics.com/us-aviation-obstacle-data.php"
    aviation_status, obstacle_status = "--", "--"
    aviation_days_remaining, obstacle_days_remaining = None, None
    html = None

    try:
        headers = {"User-Agent": "Mozilla/5.0"}
        resp = requests.get(url, headers=headers, timeout=10)
        resp.raise_for_status()
        html = resp.text
    except Exception as e:
        print("Requests fetch failed:", e)

    if html:
        try:
            soup = BeautifulSoup(html, "html.parser")
            spans = soup.find_all(string=lambda t: t and "Valid:" in t)
            if len(spans) >= 2:
                today = datetime.today().date()
                match_aviation = re.search(
                    r"([A-Za-z]+ \d{1,2})", spans[0].split("Valid:")[-1].strip()
                )
                match_obstacle = re.search(
                    r"([A-Za-z]+ \d{1,2})", spans[1].split("Valid:")[-1].strip()
                )

                date_aviation = (
                    datetime.strptime(
                        match_aviation.group(1) + f" {today.year}", "%B %d %Y"
                    ).date()
                    if match_aviation
                    else None
                )
                date_obstacle = (
                    datetime.strptime(
                        match_obstacle.group(1) + f" {today.year}", "%B %d %Y"
                    ).date()
                    if match_obstacle
                    else None
                )

                # --- SQLAlchemy Query Update ---
                nav_entry = (
                    MaintenanceLog.query.filter_by(recurrent_item="Nav Data Update")
                    .order_by(MaintenanceLog.date.desc())
                    .first()
                )

                if nav_entry and nav_entry.date and date_aviation and date_obstacle:
                    # SQLAlchemy returns a datetime object natively
                    nav_date = (
                        nav_entry.date.date()
                        if isinstance(nav_entry.date, datetime)
                        else nav_entry.date
                    )

                    aviation_status, obstacle_status = compute_nav_status(
                        nav_date,
                        date_aviation,
                        date_obstacle,
                        today,
                    )
                else:
                    aviation_status = obstacle_status = "Overdue"

                if date_aviation:
                    aviation_days_remaining = (
                        (date_aviation + timedelta(days=28)) - today
                    ).days
                if date_obstacle:
                    obstacle_days_remaining = (
                        (date_obstacle + timedelta(days=56)) - today
                    ).days
        except Exception as e:
            print("Nav parsing failed:", e)

    return {
        "aviation_status": aviation_status,
        "obstacle_status": obstacle_status,
        "aviation_days_remaining": aviation_days_remaining,
        "obstacle_days_remaining": obstacle_days_remaining,
    }


def get_nav_database_status():
    # global NAV_CACHE
    now = time.time()
    with NAV_CACHE_LOCK:
        if NAV_CACHE["data"] and (now - NAV_CACHE["timestamp"] < NAV_CACHE_TTL):
            return NAV_CACHE["data"]
    live = _get_nav_database_status_live()
    with NAV_CACHE_LOCK:
        NAV_CACHE["data"] = live
        NAV_CACHE["timestamp"] = now
    return live


def get_upcoming_maintenance():
    today = datetime.today().date()

    # Get current tach time using SQLAlchemy func.max
    current_tach = db.session.query(func.max(FlightLog.tach)).scalar() or 0.0

    # --- Condition Inspection Logic ---
    cond_due_str, cond_class = "--", "status-default"

    ci_entry = (
        MaintenanceLog.query.filter_by(recurrent_item="Condition Inspection")
        .order_by(MaintenanceLog.date.desc())
        .first()
    )

    if ci_entry and ci_entry.date:
        try:
            # SQLAlchemy returns a datetime object; ensure we have the date portion
            last_dt = (
                ci_entry.date.date()
                if isinstance(ci_entry.date, datetime)
                else ci_entry.date
            )

            prelim_due = last_dt + timedelta(
                days=MAINTENANCE_RULES["Condition Inspection"]["days"]
            )
            # Find the last day of the month for the due date
            due_date = prelim_due.replace(
                day=calendar.monthrange(prelim_due.year, prelim_due.month)[1]
            )
            days_left = (due_date - today).days
            cond_due_str = f"{due_date.strftime('%m/%d/%Y')} ({days_left} days)"
            cond_class = (
                "status-overdue"
                if days_left < 0
                else "status-warning" if days_left <= 30 else "status-current"
            )
        except Exception as e:
            print(f"Condition inspection calculation failed: {e}")

    # --- Oil Change Logic ---
    oil_due_str, oil_class = "--", "status-default"
    oil_interval = get_oil_change_interval()

    oil_entry = (
        MaintenanceLog.query.filter_by(recurrent_item="Oil Change")
        .order_by(MaintenanceLog.date.desc(), MaintenanceLog.tach_time.desc())
        .first()
    )

    if oil_entry and oil_entry.tach_time is not None:
        last_oil_tach = validate_float(oil_entry.tach_time)
        next_oil_due = last_oil_tach + oil_interval
        hrs_left = round(next_oil_due - current_tach, 1)

        oil_due_str = f"{next_oil_due:.1f} hrs ({hrs_left:.1f} hrs left)"
        oil_class = (
            "status-overdue"
            if hrs_left < 0
            else "status-warning" if hrs_left <= 5.0 else "status-current"
        )

    return {
        "cond_due": cond_due_str,
        "cond_status_class": cond_class,
        "oil_due": oil_due_str,
        "oil_status_class": oil_class,
        "oil_interval": oil_interval,
    }


def append_unique_row(filename, new_row):
    # Read existing rows to check for duplicates
    with open(filename, "r", newline="") as f:
        reader = csv.reader(f)
        for row in reader:
            if row == new_row:
                print("Entry already exists. Skipping...")
                return
    # If loop finishes without returning, append the new row
    with open(filename, "a", newline="") as f:
        csv.writer(f).writerow(new_row)
        print("New entry added successfully.")


@app.route("/login", methods=["GET", "POST"])
def login():
    if current_user.is_authenticated:
        return redirect(url_for("index"))

    if request.method == "POST":
        ip = request.headers.get("X-Forwarded-For", request.remote_addr)
        user_agent = request.headers.get("User-Agent", "")
        now = time.time()
        username = request.form.get("username")
        log_user = username or "-"

        # --- Check ban list (SQLAlchemy) ---
        ban_entry = BannedIPs.query.filter_by(ip=ip, username=username).first()

        if ban_entry:
            if now - ban_entry.ban_time < BAN_DURATION_SECONDS:
                login_security_logger.warning(
                    "banned_ip_attempt",
                    extra={
                        "ip": ip,
                        "user": log_user,
                        "status": "banned",
                        "ua": user_agent,
                    },
                )
                return render_template(
                    "login.html",
                    error="Too many attempts. You are temporarily banned.",
                )
            else:
                # Ban expired, remove it
                db.session.delete(ban_entry)
                db.session.commit()

        # --- Rate limit check ---
        with LOGIN_LOCK:
            attempts = LOGIN_ATTEMPTS.get(ip, [])
            attempts = [t for t in attempts if now - t < BLOCK_WINDOW_SECONDS]
            LOGIN_ATTEMPTS[ip] = attempts

            if len(attempts) >= MAX_ATTEMPTS:
                # Re-fetch ban_entry in case it was deleted above
                ban_entry = BannedIPs.query.filter_by(ip=ip, username=username).first()

                if ban_entry:
                    ban_entry.count += 1
                else:
                    ban_entry = BannedIPs(ip=ip, username=username, ban_time=0, count=1)
                    db.session.add(ban_entry)

                # Check if we should elevate to a timed ban
                if ban_entry.count >= BAN_THRESHOLD:
                    ban_entry.ban_time = now
                    db.session.commit()

                    login_security_logger.warning(
                        "ip_banned",
                        extra={
                            "ip": ip,
                            "user": log_user,
                            "status": "banned",
                            "ua": user_agent,
                        },
                    )
                    return render_template(
                        "login.html",
                        error="Too many attempts. You are temporarily banned.",
                    )

                db.session.commit()

                login_security_logger.warning(
                    "rate_limited",
                    extra={
                        "ip": ip,
                        "user": log_user,
                        "status": "blocked",
                        "ua": user_agent,
                    },
                )
                return render_template(
                    "login.html", error="Too many attempts. Try again later."
                )

        password = request.form.get("password")
        user = Users.query.filter_by(username=username).first()
        if user and check_password_hash(user.password_hash, password):
            # reset attempts on success
            with LOGIN_LOCK:
                LOGIN_ATTEMPTS.pop(ip, None)

            # Clear any ban tracking for this user/ip combo
            BannedIPs.query.filter_by(ip=ip, username=username).delete()
            db.session.commit()

            remember = request.form.get("remember") == "on"
            login_user(user, remember=remember)
            session["user_id"] = user.id
            session.permanent = remember

            login_success_logger.info(
                "login_success",
                extra={
                    "ip": ip,
                    "user": log_user,
                    "status": "success",
                    "ua": user_agent,
                },
            )
            next_page = request.args.get("next")
            if next_page and next_page.startswith("/"):
                return redirect(next_page)
            return redirect(url_for("index"))
        else:
            # record failed attempt
            with LOGIN_LOCK:
                LOGIN_ATTEMPTS.setdefault(ip, []).append(time.time())

            login_failure_logger.info(
                "login_failure",
                extra={
                    "ip": ip,
                    "user": log_user,
                    "status": "failure",
                    "ua": user_agent,
                },
            )
            return render_template("login.html", error="Invalid credentials")

    return render_template("login.html")


@app.route("/logout")
def logout():
    logout_user()
    session.clear()
    return redirect(url_for("login"))


def calc_per_hour_cost(avg_fuel_flow=None):
    total_fuel_cost = db.session.query(func.sum(FuelLog.total_cost)).scalar() or 0.0
    total_fuel_gal = db.session.query(func.sum(FuelLog.gallons)).scalar() or 0.0
    latest_flight = FlightLog.query.order_by(FlightLog.hobbs.desc()).first()
    total_hobbs = validate_float(latest_flight.hobbs) if latest_flight else 0.0

    min_date = db.session.query(func.min(FlightLog.date)).scalar()
    max_date = db.session.query(func.max(FlightLog.date)).scalar()
    if min_date and max_date:
        d_min = min_date.date() if isinstance(min_date, datetime) else min_date
        d_max = max_date.date() if isinstance(max_date, datetime) else max_date
        days_span = max((d_max - d_min).days, 1)
    else:
        days_span = 30
    months_span = max(days_span / 30.4375, 1.0)
    hours_per_month = total_hobbs / months_span if months_span > 0 else 0.0
    hours_per_year_est = hours_per_month * 12

    engine_overhaul = 25000
    engine_overhaul_per_hour = engine_overhaul / 2000
    prop_overhaul = 3500
    prop_overhaul_per_hour = (
        prop_overhaul / (hours_per_year_est * 6)
        if (hours_per_year_est > 0 and 1800 > (hours_per_year_est * 6))
        else prop_overhaul / 1800
    )
    oil_change_interval = get_oil_change_interval()
    oil_change_qty = 7
    oil_change_price = 63.75 / 6 * oil_change_qty / oil_change_interval
    mx_costs_per_hour = (
        prop_overhaul_per_hour + engine_overhaul_per_hour + oil_change_price
    )

    avg_price_per_gal = (
        (total_fuel_cost / total_fuel_gal)
        if total_fuel_gal > 0
        else (db.session.query(func.avg(FuelLog.price_per_gallon)).scalar() or 0.0)
    )

    if avg_fuel_flow and avg_fuel_flow > 0 and avg_price_per_gal > 0:
        avg_fuel_cost_per_hour = round(avg_price_per_gal * avg_fuel_flow, 2)
    elif total_hobbs > 0 and total_fuel_cost > 0:
        avg_fuel_cost_per_hour = round(total_fuel_cost / total_hobbs, 2)
    else:
        avg_fuel_cost_per_hour = 0.0

    per_hour_cost = avg_fuel_cost_per_hour + mx_costs_per_hour
    return per_hour_cost, mx_costs_per_hour, avg_fuel_cost_per_hour


def find_matching_csv_map(flight_logs_raw):
    """
    Maps each FlightLog dictionary (by 'id') to a matching CSV filename in clean_flights/.
    Honors explicit associations via 'associated_csv' (or 'none'), falling back to
    date/time auto-matching for unassigned flight logs.
    """
    if not os.path.exists(SAVE_DIR):
        return {}

    csv_files = [f for f in os.listdir(SAVE_DIR) if f.endswith(".csv")]
    if not csv_files:
        return {}

    result = {}
    assigned_csvs = set()
    unassigned_logs = []

    # Step 1: Process explicit associations
    for log in flight_logs_raw:
        log_id = log.get("id")
        assoc = log.get("associated_csv")
        if assoc in ("none", "__none__"):
            result[log_id] = None
        elif assoc and assoc in csv_files:
            result[log_id] = assoc
            assigned_csvs.add(assoc)
        elif assoc:
            result[log_id] = assoc
        else:
            unassigned_logs.append(log)

    # Step 2: Auto-match remaining unassigned flight logs by date/time
    remaining_csvs = [f for f in csv_files if f not in assigned_csvs]
    if remaining_csvs and unassigned_logs:
        csv_by_date = {}
        for f in remaining_csvs:
            date_part = f[:10]
            csv_by_date.setdefault(date_part, []).append(f)

        for date_part in csv_by_date:
            csv_by_date[date_part].sort()

        logs_by_date = {}
        for log in unassigned_logs:
            dt_val = log.get("date")
            dt_obj = None
            if isinstance(dt_val, (datetime, date)):
                dt_obj = dt_val
            elif isinstance(dt_val, str):
                for fmt in ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d"):
                    try:
                        dt_obj = datetime.strptime(dt_val, fmt)
                        break
                    except ValueError:
                        pass

            date_key = (
                dt_obj.strftime("%Y-%m-%d")
                if dt_obj
                else (str(dt_val)[:10] if dt_val else "")
            )
            logs_by_date.setdefault(date_key, []).append((dt_obj, log))

        for date_key, log_list in logs_by_date.items():
            matching_csvs = csv_by_date.get(date_key, [])
            if not matching_csvs:
                continue

            if len(matching_csvs) == 1 and len(log_list) == 1:
                result[log_list[0][1].get("id")] = matching_csvs[0]
            else:
                sorted_logs = sorted(
                    log_list,
                    key=lambda x: (
                        validate_float(x[1].get("hobbs"), 0.0),
                        x[1].get("id") or 0,
                        x[0] if x[0] else datetime.min,
                    ),
                )
                available_on_date = list(matching_csvs)
                for idx, (log_dt, log) in enumerate(sorted_logs):
                    if not available_on_date:
                        break
                    matched_csv = None
                    # Only use timestamp proximity when the flights on this date have distinct non-zero timestamps
                    distinct_times = {
                        (dt.hour, dt.minute, dt.second)
                        for dt, _ in sorted_logs
                        if dt and (dt.hour != 0 or dt.minute != 0 or dt.second != 0)
                    }
                    if log_dt and len(distinct_times) == len(sorted_logs) and len(sorted_logs) > 1:
                        min_diff = float("inf")
                        for csv_f in available_on_date:
                            try:
                                time_str = csv_f[11:-4].replace("-", ":")
                                csv_dt = datetime.strptime(
                                    f"{date_key} {time_str}", "%Y-%m-%d %H:%M:%S"
                                )
                                diff = abs((log_dt - csv_dt).total_seconds())
                                if diff < min_diff:
                                    min_diff = diff
                                    matched_csv = csv_f
                            except Exception:
                                pass
                    if not matched_csv:
                        matched_csv = available_on_date[0]

                    result[log.get("id")] = matched_csv
                    if matched_csv in available_on_date:
                        available_on_date.remove(matched_csv)

    return result


def compute_fuel_reconciliation(fuel_logs_sorted, flight_logs, fleet_flights):
    """
    Computes fuel totalizer K-factor reconciliation between consecutive fuel fill-ups
    by matching flights (and their associated telemetry CSVs) within each Hobbs interval.
    """
    if not fuel_logs_sorted or len(fuel_logs_sorted) < 2:
        return {"intervals": [], "summary": {}}

    telemetry_by_file = {}
    for ff in fleet_flights or []:
        fname = ff.get("filename")
        if fname:
            telemetry_by_file[fname] = float(ff.get("total_fuel", 0.0) or 0.0)

    intervals = []
    total_pump_matched = 0.0
    total_telem_matched = 0.0

    def _format_kfactor_rec(pump_g, telem_g):
        raw = reconcile_fuel_burn(
            pump_g, 0.0, pd.DataFrame({"Fuel Flow Integral": [telem_g]})
        )
        diff = round(float(telem_g - pump_g), 2)
        pct = round(float((diff / pump_g) * 100.0), 1) if pump_g > 0 else 0.0
        k_ratio = round(float(pump_g / telem_g), 3) if telem_g > 0 else 1.0
        status_map = {
            "EXCELLENT": "OK",
            "ACCEPTABLE": "Check K-Factor",
            "CHECK_TOTALIZER": "Recalibrate K-Factor",
        }
        return {
            "pump_gallons": round(float(pump_g), 2),
            "telemetry_gallons": round(float(telem_g), 2),
            "difference_gal": diff,
            "percent_error": pct,
            "suggested_k_factor_ratio": k_ratio,
            "status": status_map.get(raw.get("status"), "OK"),
        }

    for i in range(1, len(fuel_logs_sorted)):
        prev_fuel = fuel_logs_sorted[i - 1]
        curr_fuel = fuel_logs_sorted[i]
        prev_h = validate_float(prev_fuel.get("hobbs"), 0.0)
        curr_h = validate_float(curr_fuel.get("hobbs"), 0.0)
        pump_gal = validate_float(curr_fuel.get("gallons"), 0.0)
        if curr_h <= prev_h or pump_gal <= 0:
            continue

        # Find flights logged in (prev_h, curr_h]
        flights_in_interval = [
            fl
            for fl in flight_logs
            if prev_h < validate_float(fl.get("hobbs"), 0.0) <= curr_h + 0.05
        ]
        if not flights_in_interval:
            continue

        telem_gal = 0.0
        matched_csv_count = 0
        for fl in flights_in_interval:
            m_csv = fl.get("matching_csv")
            if m_csv and m_csv in telemetry_by_file:
                telem_gal += telemetry_by_file[m_csv]
                matched_csv_count += 1

        if matched_csv_count == 0 or telem_gal <= 0:
            continue

        rec = _format_kfactor_rec(pump_gal, telem_gal)
        rec["date"] = curr_fuel.get("display_date") or curr_fuel.get("date")
        rec["hobbs"] = curr_h
        rec["hobbs_delta"] = round(curr_h - prev_h, 1)
        rec["flight_count"] = len(flights_in_interval)
        rec["csv_count"] = matched_csv_count
        intervals.append(rec)

        # Only include intervals where all flights in the interval had telemetry
        if matched_csv_count == len(flights_in_interval):
            total_pump_matched += pump_gal
            total_telem_matched += telem_gal

    overall = (
        _format_kfactor_rec(total_pump_matched, total_telem_matched)
        if total_pump_matched > 0 and total_telem_matched > 0
        else {}
    )
    overall["matched_intervals"] = len(intervals)
    intervals.reverse()  # Newest first for display
    return {"intervals": intervals, "summary": overall}


def build_csv_association_suggestions(flight_logs, available_csv_files):
    """
    Finds candidate associations between flight logs that lack an explicit DB
    associated_csv and available CSV files (including ±1 day UTC rollover matches).
    """
    explicit_csvs = {
        fl.get("associated_csv")
        for fl in flight_logs
        if fl.get("associated_csv") and fl.get("associated_csv") not in ("none", "__none__")
    }
    unlinked_csvs = [f for f in available_csv_files if f not in explicit_csvs]
    unlinked_flights = [
        fl
        for fl in flight_logs
        if not fl.get("associated_csv")
    ]
    if not unlinked_csvs or not unlinked_flights:
        return []

    suggestions = []
    claimed_csvs = set()

    # Pass 1: Use auto-matched matching_csv if already resolved
    for fl in sorted(unlinked_flights, key=lambda x: (x.get("date", ""), validate_float(x.get("hobbs"), 0.0))):
        m_csv = fl.get("matching_csv")
        if m_csv and m_csv in unlinked_csvs and m_csv not in claimed_csvs:
            suggestions.append(
                {
                    "flight_id": fl.get("id"),
                    "flight_date": fl.get("display_date") or fl.get("date"),
                    "route": f"{fl.get('takeoff_airport') or '?'} → {fl.get('landing_airport') or '?'}",
                    "hobbs": fl.get("hobbs"),
                    "csv_filename": m_csv,
                    "confidence": "Exact Date Match",
                }
            )
            claimed_csvs.add(m_csv)

    # Pass 2: ±1 day proximity for remaining unlinked flights and unlinked CSVs
    remaining_csvs = [f for f in unlinked_csvs if f not in claimed_csvs]
    matched_flight_ids = {s["flight_id"] for s in suggestions}
    for fl in sorted(unlinked_flights, key=lambda x: (x.get("date", ""), validate_float(x.get("hobbs"), 0.0))):
        if fl.get("id") in matched_flight_ids or not remaining_csvs:
            continue
        fl_date_str = str(fl.get("date", ""))[:10]
        try:
            fl_dt = datetime.strptime(fl_date_str, "%Y-%m-%d").date()
        except Exception:
            continue
        best_csv = None
        best_days = 999
        for c_file in remaining_csvs:
            try:
                c_dt = datetime.strptime(c_file[:10], "%Y-%m-%d").date()
                day_diff = abs((fl_dt - c_dt).days)
                if day_diff <= 1 and day_diff < best_days:
                    best_days = day_diff
                    best_csv = c_file
            except Exception:
                continue
        if best_csv:
            suggestions.append(
                {
                    "flight_id": fl.get("id"),
                    "flight_date": fl.get("display_date") or fl.get("date"),
                    "route": f"{fl.get('takeoff_airport') or '?'} → {fl.get('landing_airport') or '?'}",
                    "hobbs": fl.get("hobbs"),
                    "csv_filename": best_csv,
                    "confidence": "Exact Date Match" if best_days == 0 else "±1 Day (UTC Rollover)",
                }
            )
            remaining_csvs.remove(best_csv)

    suggestions.sort(key=lambda s: s["csv_filename"], reverse=True)
    return suggestions


@app.route("/api/batch_associate_flights", methods=["POST"])
@login_required
def api_batch_associate_flights():
    """Saves a batch of flight_id -> csv_filename explicit associations."""
    data = request.get_json(silent=True) or {}
    associations = data.get("associations", [])
    if not isinstance(associations, list) or not associations:
        return jsonify({"error": "No associations provided"}), 400

    updated_count = 0
    for item in associations:
        fid = item.get("flight_id")
        csv_fname = (item.get("csv_filename") or "").strip()
        if not fid or not csv_fname:
            continue
        flight = db.session.get(FlightLog, int(fid))
        if flight:
            flight.associated_csv = csv_fname
            updated_count += 1

    db.session.commit()
    git_push_data()
    return jsonify({"success": True, "updated_count": updated_count})


@app.route("/")
@login_required
def index():
    # Helper to convert SQLAlchemy models to dictionaries so existing template
    # and sorting logic continues to work seamlessly without modifications.
    def model_to_dict(obj):
        if not obj:
            return {}
        return {c.name: getattr(obj, c.name) for c in obj.__table__.columns}

    def sort_and_format_logs(logs_list):
        def parse_to_datetime(d):
            if not d:
                return datetime.min
            # SQLAlchemy natively returns datetime objects
            if isinstance(d, datetime):
                return d

            # Fallback for string representations
            for fmt in (
                "%Y-%m-%d",
                "%m/%d/%Y",
                "%m-%d-%Y",
                "%Y-%m-%d %H:%M:%S",
                "%Y-%m-%d %H:%M:%S.%f",
            ):
                try:
                    return datetime.strptime(str(d), fmt)
                except ValueError:
                    continue
            return datetime.min

        def hobbs_val(x):
            try:
                return float(x.get("hobbs", 0) or 0)
            except Exception:
                return 0.0

        sorted_logs = sorted(
            logs_list,
            key=lambda x: (
                parse_to_datetime(x.get("date")),
                hobbs_val(x),
            ),
            reverse=True,
        )
        for log in sorted_logs:
            dt = parse_to_datetime(log.get("date"))
            if dt != datetime.min:
                log["date"] = dt.strftime("%Y-%m-%d")
                log["display_date"] = dt.strftime("%m/%d/%Y")
            else:
                log["display_date"] = str(log.get("date", ""))
        return sorted_logs

    # --- Fetch and format logs using SQLAlchemy ---
    flight_logs_raw = [model_to_dict(row) for row in FlightLog.query.all()]
    mx_logs_raw = [model_to_dict(row) for row in MaintenanceLog.query.all()]
    fuel_logs_raw = [model_to_dict(row) for row in FuelLog.query.all()]

    flight_logs = sort_and_format_logs(flight_logs_raw)
    mx_logs = sort_and_format_logs(mx_logs_raw)
    fuel_logs = sort_and_format_logs(fuel_logs_raw)

    csv_map = find_matching_csv_map(flight_logs_raw)
    for log in flight_logs:
        log["matching_csv"] = csv_map.get(log.get("id"))

    # Compute available CSV files and unassociated CSV files
    available_csv_files = []
    if os.path.exists(SAVE_DIR):
        available_csv_files = sorted(
            [f for f in os.listdir(SAVE_DIR) if f.endswith(".csv")],
            reverse=True,
        )

    associated_csv_set = {
        log.get("matching_csv") for log in flight_logs if log.get("matching_csv")
    }
    unassociated_csv_files = [
        f for f in available_csv_files if f not in associated_csv_set
    ]
    unassociated_csv_count = len(unassociated_csv_files)

    # --- Compute Hobbs delta between fuel-ups ---
    def safe_hobbs(x):
        try:
            return float(x.get("hobbs", 0) or 0)
        except Exception:
            return 0.0

    # Sort ascending for delta calculation
    fuel_logs_sorted = sorted(fuel_logs, key=lambda x: safe_hobbs(x))

    prev = None
    needs_fuel_recompute = False
    for f in fuel_logs_sorted:
        curr = safe_hobbs(f)
        if prev is None:
            f["delta"] = None
            expected_gph = 0.0
        else:
            delta = round(curr - prev, 1)
            f["delta"] = delta if delta >= 0 else 0.0
            expected_gph = (
                round(validate_float(f.get("gallons"), 0.0) / f["delta"], 2)
                if f["delta"] > 0
                else 0.0
            )
        if abs(validate_float(f.get("gal_per_hour"), 0.0) - expected_gph) > 0.05:
            needs_fuel_recompute = True
        f["gal_per_hour"] = expected_gph
        prev = curr

    if needs_fuel_recompute:
        recompute_fuel_history()

    # --- Get latest Hobbs and Tach ---
    latest_flight = FlightLog.query.order_by(FlightLog.hobbs.desc()).first()

    total_hobbs = validate_float(latest_flight.hobbs) if latest_flight else 0.0
    total_tach = validate_float(latest_flight.tach) if latest_flight else 0.0
    # --- Sum total landings ---
    total_landings = db.session.query(func.sum(FlightLog.landings)).scalar() or 0

    # --- Fuel Cost Metrics ---
    total_fuel_cost = 0.0
    # total_gallons = 0.0
    cost_per_month = 0.0
    insurance_per_year = 2400
    insurance_per_month = insurance_per_year / 12  # $200 per month
    hangar_per_month = 623
    taxes_per_year = 0.01 * 150000
    taxes_per_month = taxes_per_year / 12  # $125 per month
    xpndr_check = 125
    xpndr_check_per_month = xpndr_check / 24  # $5.20 per month
    foreflight_year = 250
    foreflight_month = foreflight_year / 12  # $20.83 per month
    airmate_year = 49
    airmate_month = airmate_year / 12  # $4.03 per month
    atc_year = 89
    atc_month = atc_year / 12  # $7.42 per month

    total_fuel_cost = db.session.query(func.sum(FuelLog.total_cost)).scalar() or 0

    # Load fleet telemetry stats for exact engine runtime, fuel consumption, and distance
    fleet_flights = get_all_flight_stats_cached()
    if fleet_flights:
        total_telemetry_fuel = sum(
            f.get("total_fuel", 0.0) or 0.0 for f in fleet_flights
        )
        total_engine_hours = sum(
            f.get("duration_hours", 0.0) or 0.0 for f in fleet_flights
        )
        total_dist_mi = sum(
            f.get("distance_traveled_mi", 0.0) or 0.0 for f in fleet_flights
        )
        avg_gph = (
            round(total_telemetry_fuel / total_engine_hours, 2)
            if total_engine_hours > 0
            else 0.0
        )
        avg_mpg = (
            round(total_dist_mi / total_telemetry_fuel, 2)
            if total_telemetry_fuel > 0
            else 0.0
        )
        total_gallons_used = total_telemetry_fuel
        total_distance_traveled = total_dist_mi
    else:
        stats_data = load_stats_file()
        total_gallons_used = calc_total_gallons(stats_data)
        total_duration = calc_total_duration(stats_data)
        total_engine_hours = (
            total_duration / 3600.0 if total_duration > 0 else total_hobbs
        )
        total_distance_traveled = calc_total_distance(stats_data)
        avg_gph = (
            round(total_gallons_used / total_engine_hours, 2)
            if total_engine_hours > 0
            else 0.0
        )
        avg_mpg = (
            round(total_distance_traveled / total_gallons_used, 2)
            if total_gallons_used > 0
            else 0.0
        )

    # today = datetime.now()
    first_flight_date = db.session.query(func.min(FlightLog.date)).scalar()
    latest_flight_date = db.session.query(func.max(FlightLog.date)).scalar()
    if first_flight_date and latest_flight_date:
        d_min = (
            first_flight_date.date()
            if isinstance(first_flight_date, datetime)
            else first_flight_date
        )
        d_max = (
            latest_flight_date.date()
            if isinstance(latest_flight_date, datetime)
            else latest_flight_date
        )
        days_span = max((d_max - d_min).days, 1)
    else:
        days_span = 30
    total_months = max(days_span / 30.4375, 1.0)
    hours_per_month = total_hobbs / total_months if total_months > 0 else 0.0

    # average fuel cost per hour and maintenance costs per hour of operation included below
    per_hour_cost, mx_costs_per_hour, hourly_fuel_cost = calc_per_hour_cost(avg_gph)
    avg_fuel_cost_per_hour = per_hour_cost - mx_costs_per_hour

    # monthly/yearly subscriptions. prices per month are $20.83  $4.03  $7.42
    subscriptions = foreflight_month + airmate_month + atc_month

    # per month fixed costs
    fixed_costs = (
        hangar_per_month  # $623
        + insurance_per_month  # $200
        + taxes_per_month  # $125
        + xpndr_check_per_month  # $5.20
        + subscriptions  # 32.28
    )
    # print(fixed_costs)

    cost_per_month = (
        total_fuel_cost / total_months
        + fixed_costs
        + (mx_costs_per_hour * hours_per_month)
    )
    cost_per_hour = cost_per_month / hours_per_month
    # total_hourly_cost = per_hour_cost + cost_per_hour
    # avg_price_per_gallon = (
    #     db.session.query(func.avg(FuelLog.price_per_gallon)).scalar() or 0
    # )
    # total_gallons_qry = db.session.query(func.sum(FuelLog.gallons)).scalar() or 0

    # Note: Passed without 'conn' assuming these helpers have also been refactored
    # to use SQLAlchemy queries directly as requested in prior steps.
    overdue_items = calculate_overdue_items()
    nav_status = get_nav_database_status()
    upcoming_mx = get_upcoming_maintenance()

    if nav_status.get("aviation_status") == "Overdue":
        overdue_items.append("Aviation DB")
    if nav_status.get("obstacle_status") == "Overdue":
        overdue_items.append("Obstacle DB")
    if (
        "Aviation DB" in overdue_items or "Obstacle DB" in overdue_items
    ) and "Nav Data Update" in overdue_items:
        overdue_items.remove("Nav Data Update")

    aviation_text = nav_status.get("aviation_status", "--") + (
        f" ({nav_status['aviation_days_remaining']} days)"
        if nav_status.get("aviation_days_remaining") is not None
        and nav_status.get("aviation_status") != "--"
        else ""
    )
    obstacle_text = nav_status.get("obstacle_status", "--") + (
        f" ({nav_status['obstacle_days_remaining']} days)"
        if nav_status.get("obstacle_days_remaining") is not None
        and nav_status.get("obstacle_status") != "--"
        else ""
    )

    fuel_reconciliation = compute_fuel_reconciliation(
        fuel_logs_sorted, flight_logs, fleet_flights
    )
    csv_suggestions = build_csv_association_suggestions(
        flight_logs, available_csv_files
    )

    template = "index.html"

    return render_template(
        template,
        flight_logs=flight_logs,
        mx_logs=mx_logs,
        fuel_logs=fuel_logs,
        total_hobbs=total_hobbs,
        total_tach=total_tach,
        total_landings=total_landings,
        overdue_items=overdue_items,
        overdue_count=len(overdue_items),
        aviation_db_text=aviation_text,
        aviation_status_class=(
            "status-current"
            if nav_status.get("aviation_status") == "Current"
            else "status-overdue"
        ),
        obstacle_db_text=obstacle_text,
        obstacle_status_class=(
            "status-current"
            if nav_status.get("obstacle_status") == "Current"
            else "status-overdue"
        ),
        cond_due=upcoming_mx["cond_due"],
        cond_status_class=upcoming_mx["cond_status_class"],
        oil_due=upcoming_mx["oil_due"],
        oil_status_class=upcoming_mx["oil_status_class"],
        oil_interval=upcoming_mx.get("oil_interval", 50),
        total_fuel_cost=total_fuel_cost,
        cost_per_month=cost_per_month,
        cost_per_hour=cost_per_hour,
        avg_fuel_cost_per_hour=avg_fuel_cost_per_hour,
        avg_gph=avg_gph,
        avg_mpg=avg_mpg,
        hours_per_month=hours_per_month,
        monthly_fixed_costs=fixed_costs,
        hourly_operating_cost=per_hour_cost,
        hourly_fuel_cost=hourly_fuel_cost,
        total_distance_traveled=total_distance_traveled,
        total_gallons_used=total_gallons_used,
        available_csv_files=available_csv_files,
        unassociated_csv_files=unassociated_csv_files,
        unassociated_csv_count=unassociated_csv_count,
        fuel_reconciliation=fuel_reconciliation,
        csv_suggestions=csv_suggestions,
        oil_results=None,
    )


def process_flight_csv_file(filepath):
    """
    Processes a raw flight CSV file in the background:
    1. Runs process_flights(df) to group into flight segments (handles multi-flight files).
    2. Saves each flight CSV to clean_flights/ (SAVE_DIR).
    3. Appends telemetry stats to static/stats.csv.
    4. Triggers git_push_data() and cleans up the temp file.
    """
    try:
        df = pd.read_csv(filepath, low_memory=False)
        df = process_flights(df)

        if df is None or df.empty:
            return

        flight_ids = [
            fid for fid in df["Flight ID"].unique() if fid not in (None, 0, "", "nan")
        ]

        # stats_file = os.path.join(BASE_DIR, "static", "stats.csv")

        for fid in flight_ids:
            flight_data = df[df["Flight ID"] == fid]
            if flight_data.empty:
                continue

            fid_str = "-".join(str(fid).split("-")[:-1])
            safe_name = fid_str.replace("/", "-").replace(":", "-")

            saved_filename = f"{safe_name}.csv"
            out_filepath = os.path.join(SAVE_DIR, saved_filename)
            flight_data.to_csv(out_filepath, index=False)
            save_flight_df_cache(saved_filename, flight_data)

        generate_fleet_summary_file()
        git_push_data()
    except Exception as e:
        print(f"Error processing flight CSV in background: {e}")
    finally:
        if os.path.exists(filepath) and (
            "tmp" in filepath or "temp" in filepath or "upload_" in filepath
        ):
            try:
                os.remove(filepath)
            except Exception:
                pass


@app.route("/add_flight", methods=["POST"])
@login_required
def add_flight():
    assoc = request.form.get("associated_csv", "").strip()
    if assoc in ("none", "__none__"):
        associated_csv = "none"
    elif assoc and assoc != "__auto__":
        associated_csv = assoc
    else:
        associated_csv = None

    # Create a new FlightLog object using values from the form
    new_flight = FlightLog(
        date=parse_date_obj(request.form.get("date")),
        takeoff_airport=(
            request.form.get("takeoff").upper() if request.form.get("takeoff") else ""
        ),
        landing_airport=(
            request.form.get("landing").upper() if request.form.get("landing") else ""
        ),
        hobbs=validate_float(request.form.get("hobbs")),
        tach=validate_float(request.form.get("tach")),
        landings=int(request.form.get("landings", 0)),
        notes=request.form.get("notes"),
        associated_csv=associated_csv,
    )

    # Add to the session and commit to the database
    db.session.add(new_flight)
    db.session.commit()

    # Call helpers (assuming these have been updated to use the SQLAlchemy session)
    recompute_flight_history()
    check_auto_maintenance()

    # Process optional background flight telemetry CSV
    if "flight_csv" in request.files:
        file = request.files["flight_csv"]
        if file and file.filename and file.filename.endswith(".csv"):
            temp_dir = tempfile.gettempdir()
            temp_filename = (
                f"upload_{int(time.time())}_{secure_filename(file.filename)}"
            )
            temp_path = os.path.join(temp_dir, temp_filename)
            file.save(temp_path)

            thread = threading.Thread(target=process_flight_csv_file, args=(temp_path,))
            thread.daemon = True
            thread.start()

    # Trigger external synchronization
    git_push_data()

    return redirect(url_for("index", _anchor="flight"))


@app.route("/add_mx", methods=["POST"])
@login_required
def add_mx():
    tach_time = validate_float(request.form.get("tach"), default=None)
    airframe_time = validate_float(request.form.get("airframe"), default=None)

    if tach_time is None or airframe_time is None:
        latest_flight = (
            FlightLog.query.filter(FlightLog.hobbs.isnot(None))
            .order_by(FlightLog.hobbs.desc())
            .first()
        )
        if not latest_flight:
            latest_flight = FlightLog.query.order_by(
                FlightLog.date.desc(), FlightLog.id.desc()
            ).first()

        if latest_flight:
            if tach_time is None and latest_flight.tach is not None:
                tach_time = validate_float(latest_flight.tach)
            if airframe_time is None and latest_flight.hobbs is not None:
                airframe_time = validate_float(latest_flight.hobbs)

    tach_time = tach_time if tach_time is not None else 0.0
    airframe_time = airframe_time if airframe_time is not None else 0.0

    # Create a new MaintenanceLog object using values from the form
    new_mx = MaintenanceLog(
        date=parse_date_obj(request.form.get("date")),
        tach_time=tach_time,
        airframe_time=airframe_time,
        recurrent_item=request.form.get("recurrent_item"),
        category=request.form.get("category"),
        notes=request.form.get("notes"),
    )

    # Add to the session and commit
    db.session.add(new_mx)
    db.session.commit()

    # Call the updated helper functions (no connection parameter needed)
    recompute_flight_history()
    check_auto_maintenance()

    # Reset the nav cache
    global NAV_CACHE
    NAV_CACHE = {"data": None, "timestamp": 0}

    # Trigger external synchronization
    git_push_data()

    return redirect(url_for("index", _anchor="mx"))


@app.route("/add_fuel", methods=["POST"])
@login_required
def add_fuel():
    hobbs = validate_float(request.form.get("hobbs"), default=None)
    if hobbs is None:
        latest_flight = (
            FlightLog.query.filter(FlightLog.hobbs.isnot(None))
            .order_by(FlightLog.hobbs.desc())
            .first()
        )
        if not latest_flight:
            latest_flight = FlightLog.query.order_by(
                FlightLog.date.desc(), FlightLog.id.desc()
            ).first()

        if latest_flight and latest_flight.hobbs is not None:
            hobbs = validate_float(latest_flight.hobbs)
        else:
            hobbs = 0.0

    gallons, price = (
        validate_float(request.form.get("gallons")),
        validate_float(request.form.get("price")),
    )
    date_entry = parse_date_obj(request.form.get("date"))

    # Create a new FuelLog object mapping to the fuel_tracker table
    new_fuel = FuelLog(
        date=date_entry,
        hobbs=hobbs,
        gallons=gallons,
        price_per_gallon=price,
        total_cost=round(gallons * price, 2),
        gal_per_hour=0.0,
    )

    # Add to the session and commit
    db.session.add(new_fuel)
    db.session.commit()
    recompute_fuel_history()

    # Trigger external synchronization
    git_push_data()

    return redirect(url_for("index", _anchor="fuel"))


@app.route("/edit_flight/<int:id>", methods=["POST"])
@login_required
def edit_flight(id):
    # Fetch the existing flight record or return a 404 if not found
    flight = FlightLog.query.get_or_404(id)

    # Update the object attributes directly
    flight.date = parse_date_obj(request.form.get("date"))
    flight.takeoff_airport = (
        request.form.get("takeoff").upper() if request.form.get("takeoff") else ""
    )
    flight.landing_airport = (
        request.form.get("landing").upper() if request.form.get("landing") else ""
    )
    flight.hobbs = validate_float(request.form.get("hobbs"))
    flight.tach = validate_float(request.form.get("tach"))
    flight.landings = int(request.form.get("landings", 0))
    flight.notes = request.form.get("notes")

    # Update associated telemetry CSV file if provided
    if "associated_csv" in request.form:
        assoc = request.form.get("associated_csv", "").strip()
        if assoc in ("none", "__none__"):
            flight.associated_csv = "none"
        elif assoc == "__auto__":
            flight.associated_csv = None
        elif assoc:
            flight.associated_csv = assoc
        else:
            flight.associated_csv = None

    # Commit the changes to the database
    db.session.commit()

    # Call updated helpers (no connection object required)
    recompute_flight_history()
    check_auto_maintenance()

    # Process optional background flight telemetry CSV
    if "flight_csv" in request.files:
        file = request.files["flight_csv"]
        if file and file.filename and file.filename.endswith(".csv"):
            temp_dir = tempfile.gettempdir()
            temp_filename = (
                f"upload_{int(time.time())}_{secure_filename(file.filename)}"
            )
            temp_path = os.path.join(temp_dir, temp_filename)
            file.save(temp_path)

            thread = threading.Thread(target=process_flight_csv_file, args=(temp_path,))
            thread.daemon = True
            thread.start()

    # Trigger external synchronization
    git_push_data()

    return redirect(url_for("index", _anchor="flight"))


@app.route("/edit_mx/<int:id>", methods=["POST"])
@login_required
def edit_mx(id):
    # Fetch the existing maintenance record or return a 404
    mx_entry = MaintenanceLog.query.get_or_404(id)

    # Update attributes directly from form data
    mx_entry.date = parse_date_obj(request.form.get("date"))
    mx_entry.tach_time = validate_float(request.form.get("tach"))
    mx_entry.airframe_time = validate_float(request.form.get("airframe"))
    mx_entry.recurrent_item = request.form.get("recurrent_item")
    mx_entry.category = request.form.get("category")
    mx_entry.notes = request.form.get("notes")

    # Save changes to the database
    db.session.commit()

    # Update logs and check reminders using updated helpers
    recompute_flight_history()
    check_auto_maintenance()

    # Invalidate the navigation database cache
    global NAV_CACHE
    NAV_CACHE = {"data": None, "timestamp": 0}

    # Synchronize data
    git_push_data()

    return redirect(url_for("index", _anchor="mx"))


@app.route("/edit_fuel/<int:id>", methods=["POST"])
@login_required
def edit_fuel(id):
    # Fetch the existing fuel record or return a 404
    fuel_entry = FuelLog.query.get_or_404(id)

    hours, gallons, price = (
        validate_float(request.form.get("hobbs")),
        validate_float(request.form.get("gallons")),
        validate_float(request.form.get("price")),
    )

    # Update attributes directly
    fuel_entry.date = parse_date_obj(request.form.get("date"))
    fuel_entry.hobbs = hours
    fuel_entry.gallons = gallons
    fuel_entry.price_per_gallon = price
    fuel_entry.total_cost = round(gallons * price, 2)

    # SQLAlchemy tracks these changes and syncs them on commit
    db.session.commit()
    recompute_fuel_history()

    # Trigger external synchronization
    git_push_data()

    return redirect(url_for("index", _anchor="fuel"))


@app.route("/update_oil_interval", methods=["POST"])
@login_required
def update_oil_interval():
    raw_val = request.form.get("interval_hours")
    if not raw_val and request.is_json:
        raw_val = request.json.get("interval_hours")

    interval = validate_float(raw_val, default=None)
    if interval is None or interval <= 0:
        if request.is_json:
            return jsonify({"success": False, "error": "Invalid interval value"}), 400
        flash("Invalid service interval value.", "danger")
        return redirect(url_for("index"))

    set_oil_change_interval(interval)

    if request.is_json:
        return jsonify({"success": True, "interval_hours": interval})

    flash(f"Oil service interval updated to {interval:g} hours.", "success")
    return redirect(url_for("index"))


@app.route("/api/oil_interval", methods=["GET"])
def api_get_oil_interval():
    return jsonify({"interval_hours": get_oil_change_interval()})


@app.route("/delete_flight/<int:id>", methods=["POST", "GET"])
@login_required
def delete_flight(id):
    # Fetch the record by ID or return a 404 if it doesn't exist
    flight = FlightLog.query.get_or_404(id)

    # Delete the object from the session
    db.session.delete(flight)

    # Commit the transaction to the database
    db.session.commit()

    # Recompute history (using the SQLAlchemy-based helper)
    recompute_flight_history()

    # Trigger external synchronization
    git_push_data()

    return redirect(url_for("index", _anchor="flight"))


@app.route("/delete_maintenance/<int:id>", methods=["POST", "GET"])
@login_required
def delete_maintenance(id):
    # Fetch the maintenance record or return 404
    mx_entry = MaintenanceLog.query.get_or_404(id)

    # Delete the record from the session
    db.session.delete(mx_entry)

    # Commit the transaction
    db.session.commit()

    # Update history and maintenance logic using SQLAlchemy-based helpers
    recompute_flight_history()
    check_auto_maintenance()

    # Invalidate the navigation database cache
    global NAV_CACHE
    NAV_CACHE = {"data": None, "timestamp": 0}

    # Synchronize data
    git_push_data()

    return redirect(url_for("index", _anchor="mx"))


@app.route("/delete_fuel/<int:id>", methods=["POST", "GET"])
@login_required
def delete_fuel(id):
    # Fetch the fuel record by ID or return 404 if not found
    fuel_entry = FuelLog.query.get_or_404(id)

    # Delete the record from the session
    db.session.delete(fuel_entry)

    # Commit the transaction to the database
    db.session.commit()
    recompute_fuel_history()

    # Trigger external synchronization
    git_push_data()

    return redirect(url_for("index", _anchor="fuel"))


@app.route("/api/fuel_prices", methods=["GET"])
@login_required
def api_fuel_prices():
    airport = request.args.get("airport", "").strip()
    if not airport:
        return jsonify({"error": "No airport provided"}), 400
    try:
        options, _ = scrape_airnav_to_json(airport)
        git_push_data()
        return (
            jsonify({"options": options})
            if options
            else jsonify({"error": f"No fuel data found for {airport}"})
        ), 404
    except Exception:
        return jsonify({"error": "An error occurred while fetching fuel prices."}), 500


@app.route("/upload_oil_analysis", methods=["POST"])
@login_required
def upload_oil_analysis():
    logs = OilAnalysis.query.order_by(OilAnalysis.engine_hrs.asc()).all()

    if "oil_pdf" not in request.files:
        return jsonify({"error": "No file part"}), 400

    file = request.files["oil_pdf"]
    if file.filename == "":
        return jsonify({"error": "No selected file"}), 400

    if file and file.filename.endswith(".pdf"):
        upload_folder = os.path.join(app.static_folder, "oil_analysis")
        os.makedirs(upload_folder, exist_ok=True)

        filepath = os.path.join(upload_folder, secure_filename(file.filename))
        file.save(filepath)

        try:
            # Parse the PDF and return the dictionary as JSON
            results = parse_oil_report(filepath)
            try:
                sample_date = datetime.strptime(
                    results["metadata"]["date_sampled"], "%d-%b-%y"
                ).date()
            except Exception:
                sample_date = datetime.utcnow().date()
            sample_no = results["metadata"].get("sample_no")
            exists = [
                True if float(sample_no) == float(log.sample_no) else False
                for log in logs
            ]
            if not any(exists):
                # Save to Database using SQLAlchemy
                new_entry = OilAnalysis(
                    date_sampled=sample_date,
                    oil_hrs=float(results["metadata"].get("oil_hrs", 0)),
                    engine_hrs=float(results["metadata"].get("engine_hrs", 0)),
                    iron=float(results["metals"].get("Iron", 0)),
                    copper=float(results["metals"].get("Copper", 0)),
                    chromium=float(results["metals"].get("Chromium", 0)),
                    aluminum=float(results["metals"].get("Aluminium", 0)),
                    nickel=float(results["metals"].get("Nickel", 0)),
                    lead=float(results["metals"].get("Lead", 0)),
                    diagnosis=results.get("diagnosis", ""),
                    report_path=filepath,
                    sample_no=results["metadata"].get("sample_no"),
                )

                db.session.add(new_entry)
                db.session.commit()
                return jsonify(results)
            else:
                return jsonify({"error": "Analysis Already Exists"}), 400
        except Exception as e:
            return jsonify({"error": str(e)}), 500

    return jsonify({"error": "Only PDF files are allowed"}), 400


@app.route("/api/oil_trends")
def get_oil_trends():
    logs = OilAnalysis.query.order_by(OilAnalysis.engine_hrs.asc()).all()
    latest_flight = FlightLog.query.order_by(FlightLog.hobbs.desc()).first()
    total_hobbs = validate_float(latest_flight.hobbs) if latest_flight else 0.0

    history = []
    for log in logs:
        history.append(
            {
                "engine_hrs": log.engine_hrs,
                "iron": log.iron,
                "copper": log.copper,
                "chromium": log.chromium,
                "aluminum": log.aluminum,
                "nickel": log.nickel,
                "lead": log.lead,
                "date": log.date_sampled.strftime("%Y-%m-%d"),
                "sample_no": log.sample_no,
                "current_total_hobbs": total_hobbs,
            }
        )
    return jsonify(history)


@app.route("/api/estimate_fuel", methods=["POST"])
def estimate_fuel():
    data = request.json or {}

    # Get slider heights (defaulting to 0 if missing)
    left_height = float(data.get("left_height", 0))
    right_height = float(data.get("right_height", 0))
    pitch_angle = float(data.get("pitch_angle", 11.0))
    roll_angle = float(data.get("roll_angle", 0.0))

    # Derive average GPH from fleet summary if not explicitly passed
    stats_gph = 7.97
    try:
        summary = load_fleet_summary() or generate_fleet_summary_file()
        if summary and "totals" in summary and summary["totals"].get("avg_fuel_flow"):
            stats_gph = float(summary["totals"]["avg_fuel_flow"])
    except Exception as e:
        print("Error deriving avg GPH from stats:", e)

    cruise_gph = float(data.get("cruise_gph", stats_gph))

    # Calculate using fast solver with optional pitch and roll adjustments
    left_gal, _ = calculate_fuel_fast(
        left_height, pitch_angle=pitch_angle, roll_angle=roll_angle
    )
    right_gal, _ = calculate_fuel_fast(
        right_height, pitch_angle=pitch_angle, roll_angle=roll_angle
    )
    # total_gal = left_gal + right_gal

    left_gal_r = round(left_gal, 2)
    right_gal_r = round(right_gal, 2)
    total_gal_r = round(left_gal_r + right_gal_r, 2)

    left_usable = calculate_usable_fuel(left_gal_r, unusable_per_tank=0.5, num_tanks=1)
    right_usable = calculate_usable_fuel(
        right_gal_r, unusable_per_tank=0.5, num_tanks=1
    )
    usable_total = round(left_usable + right_usable, 2)

    endurance_info = calculate_endurance(usable_total, cruise_gph=cruise_gph)

    return jsonify(
        {
            "left_gallons": left_gal_r,
            "right_gallons": right_gal_r,
            "total_gallons": total_gal_r,
            "usable_gallons": usable_total,
            "endurance_hours": endurance_info["hours"],
            "endurance_fmt": endurance_info["fmt"],
            "reserve_status": endurance_info["reserve_status"],
            "cruise_gph": cruise_gph,
        }
    )


@app.route("/api/convection_layer", methods=["POST"])
def calc_convection_alt():
    data = request.json
    dew_point = float(data.get("dew_point", 0))
    outside_air = float(data.get("outside_air_temp", 0))

    convection_alt = convection(dew_point=dew_point, outside_air_temp=outside_air)

    return jsonify(
        {
            "convection_alt": convection_alt,
        }
    )


def get_adsb_base_url():
    """Retrieve configured ADSB/feeder URL or feed UID from environment, instance config, or .env.
    Falls back to the public ADSBexchange globe."""
    env_val = (
        os.getenv("ADSB_FEEDER_URL")
        or os.getenv("ADSB_BASE_URL")
        or os.getenv("ADSB_FEED_UID")
        or os.getenv("ADSB_FEED")
        or os.getenv("ADSB_FEED_KEY")
    )
    if env_val:
        val = env_val.strip()
        if val.startswith("http://") or val.startswith("https://"):
            return val
        return f"https://globe.adsbexchange.com/?feed={val}"

    config_path = os.path.join(INSTANCE_DIR, "adsb_config.json")
    if os.path.exists(config_path):
        try:
            with open(config_path, "r") as f:
                cfg = json.load(f)
                val = (
                    cfg.get("adsb_url")
                    or cfg.get("feeder_url")
                    or cfg.get("url")
                    or cfg.get("feed_url")
                    or cfg.get("feed_uid")
                    or cfg.get("feed")
                    or cfg.get("uid")
                    or cfg.get("uuid")
                    or cfg.get("feed_uuid")
                    or cfg.get("key")
                    or cfg.get("token")
                    or cfg.get("ADSB_FEEDER_URL")
                )
                if val:
                    val_str = str(val).strip()
                    if val_str.startswith("http://") or val_str.startswith("https://"):
                        return val_str
                    return f"https://globe.adsbexchange.com/?feed={val_str}"
        except Exception as e:
            app.logger.warning(f"Error reading instance/adsb_config.json: {e}")

    env_path = os.path.join(BASE_DIR, ".env")
    if os.path.exists(env_path):
        try:
            with open(env_path, "r") as f:
                for line in f:
                    line = line.strip()
                    if line and not line.startswith("#") and "=" in line:
                        k, v = line.split("=", 1)
                        k_clean = k.strip()
                        if k_clean in (
                            "ADSB_FEEDER_URL",
                            "ADSB_BASE_URL",
                            "ADSB_FEED_UID",
                            "ADSB_FEED",
                            "ADSB_FEED_KEY",
                        ):
                            v_clean = v.strip().strip('"').strip("'")
                            if v_clean.startswith("http://") or v_clean.startswith(
                                "https://"
                            ):
                                return v_clean
                            return f"https://globe.adsbexchange.com/?feed={v_clean}"
        except Exception:
            pass

    return "https://globe.adsbexchange.com/"


@app.route("/live_map")
# @login_required # Uncomment if you want to restrict this to logged-in users
def live_map():
    adsb_url = get_adsb_base_url()
    return render_template("live_map.html", adsb_base_url=adsb_url)


@app.route("/analyzer")
def analyzer():
    is_logged_in = current_user.is_authenticated
    template = "analyzer.html"

    return render_template(template, is_logged_in=is_logged_in)


# --- Multi-Flight Stats Dashboard Route ---
@app.route("/multi_flight_stats")
def multi_flight_stats_page():
    is_logged_in = current_user.is_authenticated
    return render_template("multi_stats.html", is_logged_in=is_logged_in)


@app.route("/wiring")
def wiring_page():
    is_logged_in = current_user.is_authenticated
    return render_template("wiring.html", is_logged_in=is_logged_in)


MULTI_STATS_CACHE_FILE = os.path.join(CACHE_DIR, "multi_stats_cache.json")


def get_all_flight_stats_cached():
    """Extracts summary statistics for all saved CSV flights using disk cache."""
    if not os.path.exists(SAVE_DIR):
        return []

    csv_files = [f for f in os.listdir(SAVE_DIR) if f.endswith(".csv")]
    if not csv_files:
        return []

    cache_data = {}
    if os.path.exists(MULTI_STATS_CACHE_FILE):
        try:
            with open(MULTI_STATS_CACHE_FILE, "r") as f:
                cache_data = json.load(f)
        except Exception:
            cache_data = {}

    updated_cache = {}
    flight_stats_list = []
    cache_dirty = False

    for filename in csv_files:
        filepath = os.path.join(SAVE_DIR, filename)
        mtime = os.path.getmtime(filepath)
        CACHE_VERSION = "v9"
        cache_key = f"{CACHE_VERSION}_{filename}_{mtime}"

        if cache_key in cache_data:
            stats = cache_data[cache_key]
            if "avg_speed_mph" not in stats:
                dur = stats.get("duration_hours", 0) or 0
                dist = stats.get("distance_traveled_mi", 0) or 0
                stats["avg_speed_mph"] = round(float(dist / dur), 1) if dur > 0 else 0.0
                cache_dirty = True
        else:
            cache_dirty = True
            try:
                df = load_cached_flight_df(filename)
                if df is None or df.empty:
                    continue

                flight_ids = [
                    fid
                    for fid in df["Flight ID"].unique()
                    if pd.notna(fid) and fid != ""
                ]
                if not flight_ids:
                    continue

                target_flight = flight_ids[0]
                flight_data = df[df["Flight ID"] == target_flight].copy()

                numeric_times = pd.to_numeric(
                    flight_data["Session Time"], errors="coerce"
                )
                tot_duration = (
                    numeric_times.max() - numeric_times.min()
                    if not numeric_times.empty
                    else 0
                )

                dt = numeric_times.diff().fillna(0)
                if "RPM" in flight_data.columns:
                    rpm_series = pd.to_numeric(
                        flight_data["RPM"], errors="coerce"
                    ).fillna(0)
                    engine_mask = rpm_series > 0
                    duration = (
                        float(dt[engine_mask].sum())
                        if engine_mask.any()
                        else float(tot_duration)
                    )
                else:
                    duration = float(tot_duration)

                total_fuel = (
                    flight_data["Fuel Flow Integral"].max()
                    if "Fuel Flow Integral" in flight_data.columns
                    and flight_data["Fuel Flow Integral"].max() != ""
                    else 0
                )
                avg_flow = (total_fuel * 3600) / duration if duration > 0 else 0

                dist_miles = 0.0
                gs_col = None
                for c in ["Ground Speed (knots)", "Ground Speed", "GPS GS", "gps_gs"]:
                    if c in flight_data.columns:
                        gs_col = c
                        break

                if gs_col and "Session Time" in flight_data.columns:
                    gs_s = pd.to_numeric(flight_data[gs_col], errors="coerce").fillna(0)
                    t_s = pd.to_numeric(
                        flight_data["Session Time"], errors="coerce"
                    ).fillna(0)
                    dt_s = t_s.diff().fillna(0).clip(lower=0, upper=10)
                    dist_miles = round(
                        float((gs_s * 1.15078 * (dt_s / 3600.0)).sum()), 1
                    )

                if dist_miles <= 0.1 and "Distance Traveled" in flight_data.columns:
                    dt_series = pd.to_numeric(
                        flight_data["Distance Traveled"], errors="coerce"
                    ).dropna()
                    if not dt_series.empty:
                        dist_miles = round(float(dt_series.max() / 5280.0), 1)

                # Avg MPG (nm/gal) = total distance / total fuel burned
                avg_mpg = (
                    round(float((dist_miles / 1.15078) / total_fuel), 1)
                    if isinstance(total_fuel, (int, float)) and total_fuel > 0
                    else "N/A"
                )

                def safe_max_col(col):
                    if col in flight_data.columns:
                        s = pd.to_numeric(flight_data[col], errors="coerce").dropna()
                        return round(float(s.max()), 1) if not s.empty else "N/A"
                    return "N/A"

                avg_speed_mph = (
                    round(float(dist_miles / (duration / 3600)), 1)
                    if duration > 0
                    else 0.0
                )

                stats = {
                    "filename": filename,
                    "flight_id": str(target_flight),
                    "date": (
                        filename[:10]
                        if len(filename) >= 10
                        else str(target_flight)[:10]
                    ),
                    "duration_min": round(float(duration / 60.0), 1),
                    "duration_hours": round(float(duration / 3600.0), 2),
                    "total_fuel": (
                        round(float(total_fuel), 1)
                        if isinstance(total_fuel, (int, float))
                        else 0.0
                    ),
                    "avg_fuel_flow": round(float(avg_flow), 1),
                    "avg_mpg": avg_mpg,
                    "distance_traveled_mi": dist_miles,
                    "distance_traveled_nm": round(dist_miles / 1.15078, 1),
                    "avg_speed_mph": avg_speed_mph,
                    "max_rpm": safe_max_col("RPM"),
                    "max_cht": safe_max_col("Max CHT"),
                }

                # Advanced Telemetry Stats
                adv_stats = extract_comprehensive_flight_stats(flight_data)
                stats.update(adv_stats)

            except Exception as e:
                print(f"Error processing stats for {filename}: {e}")
                continue

        updated_cache[cache_key] = stats
        flight_stats_list.append(stats)

    if set(updated_cache.keys()) != set(cache_data.keys()):
        cache_dirty = True

    # Save cache back only when changed
    if cache_dirty:
        try:
            os.makedirs(CACHE_DIR, exist_ok=True)
            with open(MULTI_STATS_CACHE_FILE, "w") as f:
                json.dump(updated_cache, f)
        except Exception as e:
            print("Error saving multi stats cache:", e)

    return flight_stats_list


def generate_fleet_summary_file(force_write=False):
    """
    Computes comprehensive fleet totals and per-flight summary records from telemetry
    and saves them to static/fleet_summary.json and static/stats.csv.
    """
    summary_path = os.path.join(BASE_DIR, "static", "fleet_summary.json")
    stats_csv_path = os.path.join(BASE_DIR, "static", "stats.csv")
    cache_mtime_before = (
        os.path.getmtime(MULTI_STATS_CACHE_FILE)
        if os.path.exists(MULTI_STATS_CACHE_FILE)
        else 0
    )

    flight_stats_list = get_all_flight_stats_cached()
    if not flight_stats_list:
        return {"totals": {}, "flights": []}

    cache_mtime_after = (
        os.path.getmtime(MULTI_STATS_CACHE_FILE)
        if os.path.exists(MULTI_STATS_CACHE_FILE)
        else 0
    )
    if (
        not force_write
        and cache_mtime_before > 0
        and cache_mtime_after == cache_mtime_before
        and os.path.exists(summary_path)
        and os.path.exists(stats_csv_path)
        and os.path.getmtime(summary_path) >= cache_mtime_after
    ):
        cached_summary = load_fleet_summary()
        if cached_summary and len(cached_summary.get("flights", [])) == len(
            flight_stats_list
        ):
            return cached_summary

    # Sort oldest to newest for chronological tracking
    sorted_flights = sorted(
        flight_stats_list, key=lambda x: (x.get("date", ""), x.get("filename", ""))
    )

    cum_total_hours = 0.0
    cum_airborne_hours = 0.0
    flights_output = []
    csv_rows = []

    for f in sorted_flights:
        dur_h = float(f.get("duration_hours", 0.0) or 0.0)
        air_h = f.get("airborne_hours", 0.0)
        if air_h is None or air_h == "N/A":
            air_min = (
                float(f.get("climb_min", 0.0) or 0.0)
                + float(f.get("cruise_min", 0.0) or 0.0)
                + float(f.get("descent_min", 0.0) or 0.0)
            )
            air_h = round(air_min / 60.0, 2)
        else:
            air_h = float(air_h)

        cum_total_hours += dur_h
        cum_airborne_hours += air_h

        fid = f.get("flight_id") or os.path.splitext(f.get("filename", ""))[0]
        total_dur_sec = round(dur_h * 3600.0, 1)
        air_time_sec = round(air_h * 3600.0, 1)
        dist_mi = float(f.get("distance_traveled_mi", 0.0) or 0.0)
        gallons = float(f.get("total_fuel", 0.0) or 0.0)
        max_cht = f.get("max_cht", 0.0)
        max_rpm = f.get("max_rpm", 0.0)
        avg_mpg = f.get("avg_mpg", 0.0)
        avg_spd = f.get("avg_speed_mph", 0.0)

        flight_dict = dict(f)
        flight_dict.update(
            {
                "fid": fid,
                "filename": f.get("filename", ""),
                "date": f.get("date", ""),
                "total_duration": total_dur_sec,
                "engine_duration_sec": total_dur_sec,
                "duration_hours": dur_h,
                "duration_min": round(dur_h * 60.0, 1),
                "air_time": air_time_sec,
                "airborne_hours": air_h,
                "distance_traveled": dist_mi,
                "distance_traveled_mi": dist_mi,
                "distance_traveled_nm": float(
                    f.get("distance_traveled_nm", 0.0) or 0.0
                ),
                "gallons_used": gallons,
                "total_fuel": gallons,
                "avg_fuel_flow": f.get("avg_fuel_flow", 0.0),
                "avg_mpg": avg_mpg,
                "avg_speed": avg_spd,
                "avg_speed_mph": avg_spd,
                "max_cht": max_cht,
                "max_rpm": max_rpm,
                "cum_total_hours": round(cum_total_hours, 2),
                "cum_airborne_hours": round(cum_airborne_hours, 2),
                "landing_count": f.get("landing_count", 1),
            }
        )
        flights_output.append(flight_dict)

        csv_rows.append(
            [
                fid,
                total_dur_sec,
                air_time_sec,
                dist_mi,
                gallons,
                max_cht,
                max_rpm,
                avg_mpg if isinstance(avg_mpg, (int, float)) else 0.0,
                avg_spd if isinstance(avg_spd, (int, float)) else 0.0,
            ]
        )

    tot_dist = sum(f.get("distance_traveled_mi", 0.0) for f in flights_output)
    tot_fuel = sum(f.get("total_fuel", 0.0) for f in flights_output)
    tot_landings = sum(f.get("landing_count", 1) for f in flights_output)

    fleet_avg_ff = round(tot_fuel / cum_total_hours, 2) if cum_total_hours > 0 else 0.0
    fleet_avg_mpg = round((tot_dist / 1.15078) / tot_fuel, 1) if tot_fuel > 0 else 0.0
    fleet_avg_spd = (
        round(tot_dist / cum_airborne_hours, 1) if cum_airborne_hours > 0 else 0.0
    )

    all_dates = [f["date"] for f in flights_output if f.get("date")]
    min_date = min(all_dates) if all_dates else ""
    max_date = max(all_dates) if all_dates else ""
    days_span = 30
    if min_date and max_date:
        try:
            d1 = datetime.strptime(min_date[:10], "%Y-%m-%d")
            d2 = datetime.strptime(max_date[:10], "%Y-%m-%d")
            days_span = max((d2 - d1).days, 1)
        except Exception:
            pass
    months_span = max(days_span / 30.4375, 1.0)

    totals = {
        "flight_count": len(flights_output),
        "total_engine_hours": round(cum_total_hours, 2),
        "total_airborne_hours": round(cum_airborne_hours, 2),
        "total_duration": sum(f.get("total_duration", 0.0) for f in flights_output),
        "total_distance_mi": round(tot_dist, 1),
        "total_distance_traveled": round(tot_dist, 1),
        "total_fuel_gal": round(tot_fuel, 2),
        "total_gallons_used": round(tot_fuel, 2),
        "total_landings": tot_landings,
        "avg_fuel_flow": fleet_avg_ff,
        "avg_mpg": fleet_avg_mpg,
        "avg_speed_mph": fleet_avg_spd,
        "earliest_flight_date": min_date,
        "latest_flight_date": max_date,
        "days_span": days_span,
        "months_span": round(months_span, 2),
    }

    summary_data = {
        "totals": totals,
        "flights": flights_output,
    }

    # Write static/fleet_summary.json
    try:
        os.makedirs(os.path.join(BASE_DIR, "static"), exist_ok=True)
        summary_path = os.path.join(BASE_DIR, "static", "fleet_summary.json")
        with open(summary_path, "w") as f:
            json.dump(summary_data, f, indent=2)
    except Exception as err:
        print("Error saving fleet_summary.json:", err)

    # Sync static/stats.csv cleanly for backward compatibility
    try:
        stats_csv_path = os.path.join(BASE_DIR, "static", "stats.csv")
        with open(stats_csv_path, "w", newline="") as f:
            writer = csv.writer(f)
            writer.writerow(
                [
                    "fid",
                    "total_duration",
                    "air_time",
                    "distance_traveled",
                    "gallons_used",
                    "max_cht",
                    "max_rpm",
                    "avg_mpg",
                    "avg_speed",
                ]
            )
            writer.writerows(csv_rows)
    except Exception as err:
        print("Error saving stats.csv:", err)

    return summary_data


@app.route("/api/multi_flight_stats", methods=["GET"])
def api_multi_flight_stats():
    """Returns high-level summary statistics (new & old) across all saved flights with disk caching."""
    summary_data = generate_fleet_summary_file()
    flight_stats_list = summary_data.get("flights", [])
    totals = summary_data.get("totals", {})

    if not flight_stats_list:
        return jsonify({"flights": [], "totals": {}})

    # Attach dynamic DB airspeed calibration records to each flight
    for stats in flight_stats_list:
        fname = stats.get("filename")
        if fname:
            try:
                cals = (
                    AirspeedCalibration.query.filter_by(filename=fname)
                    .order_by(AirspeedCalibration.start_time)
                    .all()
                )
                stats["saved_calibrations"] = [c.to_dict() for c in cals]
                stats["has_calibration"] = len(cals) > 0
            except Exception:
                stats["saved_calibrations"] = []
                stats["has_calibration"] = False

    # Calculate DB operating costs and monthly hours
    try:
        latest_flight = FlightLog.query.order_by(FlightLog.hobbs.desc()).first()
        total_hobbs = (
            validate_float(latest_flight.hobbs)
            if (latest_flight and latest_flight.hobbs)
            else totals.get("total_engine_hours", 0.0)
        )
        months_span = totals.get("months_span", 1.0)
        hours_per_month = (
            round(total_hobbs / months_span, 1) if months_span > 0 else 0.0
        )
        hours_per_year_est = int(round(hours_per_month * 12, 0))

        per_hour_cost, mx_costs_per_hour, avg_fuel_cost_per_hour = calc_per_hour_cost(
            totals.get("avg_fuel_flow", 7.97)
        )
        total_fuel_cost = db.session.query(func.sum(FuelLog.total_cost)).scalar() or 0.0

        totals["hours_per_month"] = hours_per_month
        totals["hours_per_year_est"] = hours_per_year_est
        totals["hourly_operating_cost"] = round(per_hour_cost, 0)
        totals["hourly_fuel_cost"] = round(avg_fuel_cost_per_hour, 0)
        totals["total_fuel_cost"] = round(total_fuel_cost, 2)
    except Exception as e:
        print("Error computing DB metrics for multi-stats:", e)

    # Sort flights newest to oldest for default UI view
    flight_stats_list.sort(
        key=lambda x: (x.get("date", ""), x.get("filename", "")), reverse=True
    )

    return jsonify(sanitize_for_json({"flights": flight_stats_list, "totals": totals}))


ENGINE_HEALTH_CACHE_FILE = os.path.join(CACHE_DIR, "engine_health_cache.json")


@app.route("/api/engine_health_trends", methods=["GET"])
def api_engine_health_trends():
    """Extracts detailed CHTs, Oil Temps, OAT, Density Altitude, TAS, and Cooling Efficiency across all saved flights."""
    if not os.path.exists(SAVE_DIR):
        return jsonify({"flights": [], "summary": {}})

    csv_files = [f for f in os.listdir(SAVE_DIR) if f.endswith(".csv")]
    if not csv_files:
        return jsonify({"flights": [], "summary": {}})

    cache_data = {}
    if os.path.exists(ENGINE_HEALTH_CACHE_FILE):
        try:
            with open(ENGINE_HEALTH_CACHE_FILE, "r") as f:
                cache_data = json.load(f)
        except Exception:
            cache_data = {}

    updated_cache = {}
    cache_dirty = False
    engine_data = []

    for filename in sorted(csv_files):
        filepath = os.path.join(SAVE_DIR, filename)
        mtime = os.path.getmtime(filepath)
        cache_key = f"v9_{filename}_{mtime}"
        if cache_key in cache_data:
            entry = cache_data[cache_key]
            updated_cache[cache_key] = entry
            engine_data.append(entry)
            continue

        cache_dirty = True
        try:
            df = load_cached_flight_df(filename)
            if df is None or df.empty:
                continue

            rpm_series = (
                pd.to_numeric(df["RPM"], errors="coerce").fillna(0)
                if "RPM" in df.columns
                else pd.Series(2000, index=df.index)
            )
            gs_col = next(
                (
                    c
                    for c in df.columns
                    if "ground speed" in c.lower() or "gps gs" in c.lower()
                ),
                None,
            )
            gs_series = (
                pd.to_numeric(df[gs_col], errors="coerce").fillna(0)
                if gs_col
                else pd.Series(50, index=df.index)
            )

            cruise_mask = (rpm_series > 1800) & (gs_series > 40)
            target_df = df[cruise_mask] if cruise_mask.sum() > 20 else df

            def safe_val(col_list, agg="mean"):
                for col in col_list:
                    if col in target_df.columns:
                        s = pd.to_numeric(target_df[col], errors="coerce").dropna()
                        if not s.empty:
                            v = float(s.max()) if agg == "max" else float(s.mean())
                            return round(v, 2)
                return None

            oat_f = safe_val(["OAT (deg F)", "OAT_F", "OAT"])
            oat_c = safe_val(["OAT (deg C)", "OAT_C"])
            if oat_f is None and oat_c is not None:
                oat_f = round(oat_c * 9 / 5 + 32, 2)
            if oat_c is None and oat_f is not None:
                oat_c = round((oat_f - 32) * 5 / 9, 2)

            max_oil_temp = safe_val(
                ["Oil Temp (deg F)", "OIL TEMPERATURE (deg F)", "Oil Temp"], agg="max"
            )
            avg_oil_temp = safe_val(
                ["Oil Temp (deg F)", "OIL TEMPERATURE (deg F)", "Oil Temp"], agg="mean"
            )
            oil_temp_c_max = safe_val(
                ["Oil Temp (deg C)", "OIL TEMPERATURE (deg C)"], agg="max"
            )
            oil_temp_c_mean = safe_val(
                ["Oil Temp (deg C)", "OIL TEMPERATURE (deg C)"], agg="mean"
            )
            if max_oil_temp is None and oil_temp_c_max is not None:
                max_oil_temp = round(oil_temp_c_max * 9 / 5 + 32, 2)
            if avg_oil_temp is None and oil_temp_c_mean is not None:
                avg_oil_temp = round(oil_temp_c_mean * 9 / 5 + 32, 2)

            cht1_f = safe_val(["CHT 1 (deg F)", "CHT 1"])
            cht2_f = safe_val(["CHT 2 (deg F)", "CHT 2"])
            cht3_f = safe_val(["CHT 3 (deg F)", "CHT 3"])
            cht4_f = safe_val(["CHT 4 (deg F)", "CHT 4"])

            cht1_c = safe_val(["CHT 1 (deg C)"])
            cht2_c = safe_val(["CHT 2 (deg C)"])
            cht3_c = safe_val(["CHT 3 (deg C)"])
            cht4_c = safe_val(["CHT 4 (deg C)"])

            if cht1_f is None and cht1_c is not None:
                cht1_f = round(cht1_c * 9 / 5 + 32, 2)
            if cht2_f is None and cht2_c is not None:
                cht2_f = round(cht2_c * 9 / 5 + 32, 2)
            if cht3_f is None and cht3_c is not None:
                cht3_f = round(cht3_c * 9 / 5 + 32, 2)
            if cht4_f is None and cht4_c is not None:
                cht4_f = round(cht4_c * 9 / 5 + 32, 2)

            all_chts = [c for c in [cht1_f, cht2_f, cht3_f, cht4_f] if c is not None]
            avg_cht = (
                round(sum(all_chts) / len(all_chts), 2)
                if all_chts
                else safe_val(["AVG_CHT (deg F)", "AVG_CHT", "Max CHT"])
            )
            max_cht = safe_val(["Max CHT", "AVG_CHT (deg F)", "AVG_CHT"], agg="max")
            if max_cht is None and all_chts:
                max_cht = max(all_chts)

            cht_spread = (
                round(max(all_chts) - min(all_chts), 2) if len(all_chts) >= 2 else None
            )

            density_alt = safe_val(
                ["Density Altitude (ft)", "Density Altitude (feet)", "Density Altitude"]
            )
            press_alt = safe_val(
                [
                    "Pressure Altitude (ft)",
                    "Pressure Altitude (feet)",
                    "GPS Altitude (feet)",
                ]
            )
            tas = safe_val(["Corrected TAS (knots)", "True Airspeed (knots)", "TAS"])
            ias = safe_val(["Indicated Airspeed (knots)", "IAS"])
            power = safe_val(["Percent Power", "Engine Power"])
            ff = safe_val(["Total Fuel Flow (gal/hr)", "Fuel Flow 1 (gal/hr)"])
            rpm = safe_val(["RPM"])

            cht_delta_oat = (
                round(max_cht - oat_f, 2)
                if (max_cht is not None and oat_f is not None)
                else None
            )
            cooling_index = (
                round(max_cht / tas, 3)
                if (max_cht is not None and tas and tas > 0)
                else None
            )

            date_str = filename[:10] if len(filename) >= 10 else filename

            entry = {
                "filename": filename,
                "date": date_str,
                "oat_f": oat_f,
                "oat_c": oat_c,
                "density_alt": density_alt,
                "press_alt": press_alt,
                "tas": tas,
                "ias": ias,
                "oil_temp": max_oil_temp,
                "max_oil_temp": max_oil_temp,
                "avg_oil_temp": avg_oil_temp,
                "avg_cht": avg_cht,
                "max_cht": max_cht,
                "cht1": cht1_f,
                "cht2": cht2_f,
                "cht3": cht3_f,
                "cht4": cht4_f,
                "cht_spread": cht_spread,
                "percent_power": power,
                "fuel_flow": ff,
                "rpm": rpm,
                "cht_delta_oat": cht_delta_oat,
                "cooling_index": cooling_index,
            }
            updated_cache[cache_key] = entry
            engine_data.append(entry)
        except Exception as e:
            print(f"Error extracting engine health for {filename}: {e}")

    if set(updated_cache.keys()) != set(cache_data.keys()):
        cache_dirty = True

    if cache_dirty:
        try:
            os.makedirs(CACHE_DIR, exist_ok=True)
            with open(ENGINE_HEALTH_CACHE_FILE, "w") as f:
                json.dump(updated_cache, f)
        except Exception as e:
            print("Error saving engine health cache:", e)

    hottest_counts = {"CHT 1": 0, "CHT 2": 0, "CHT 3": 0, "CHT 4": 0}
    for d in engine_data:
        c_vals = {
            "CHT 1": d.get("cht1"),
            "CHT 2": d.get("cht2"),
            "CHT 3": d.get("cht3"),
            "CHT 4": d.get("cht4"),
        }
        valid_c = {k: v for k, v in c_vals.items() if v is not None}
        if valid_c:
            hottest = max(valid_c, key=valid_c.get)
            hottest_counts[hottest] += 1

    hottest_cyl = (
        max(hottest_counts, key=hottest_counts.get)
        if any(hottest_counts.values())
        else "N/A"
    )

    summary = {
        "total_flights": len(engine_data),
        "hottest_cylinder": hottest_cyl,
        "hottest_counts": hottest_counts,
    }

    return jsonify(sanitize_for_json({"flights": engine_data, "summary": summary}))


# --- GAMI Spread Page Route ---
@app.route("/gami")
def gami():
    return render_template("gami.html")


_airports_summary_cache = None


def get_airports_summary_list():
    global _airports_summary_cache
    if _airports_summary_cache is None:
        try:
            path = os.path.join(BASE_DIR, "data", "aerofuel", "airports_summary.json")
            if os.path.exists(path):
                with open(path, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    if isinstance(data, dict):
                        _airports_summary_cache = data.get("airports", [])
                    elif isinstance(data, list):
                        _airports_summary_cache = data
                    else:
                        _airports_summary_cache = []
            else:
                _airports_summary_cache = []
        except Exception as e:
            print("Error loading airports_summary:", e)
            _airports_summary_cache = []
    return _airports_summary_cache


@app.route("/api/airports/search", methods=["GET"])
def api_airports_search():
    """Fast search for airports by ICAO/FAA code, name, or city."""
    q = request.args.get("q", "").strip().upper()
    if not q or len(q) < 2:
        return jsonify([])
    airports = get_airports_summary_list()
    results = []
    for ap in airports:
        icao = (ap.get("icao") or "").upper()
        faa = (ap.get("faa") or "").upper()
        name = (ap.get("name") or "").upper()
        city = (ap.get("city") or "").upper()
        if (
            q == icao
            or q == faa
            or icao.startswith(q)
            or faa.startswith(q)
            or q in name
            or q in city
        ):
            results.append(
                {
                    "icao": ap.get("icao") or ap.get("faa"),
                    "faa": ap.get("faa"),
                    "name": ap.get("name"),
                    "city": ap.get("city"),
                    "state": ap.get("state"),
                    "lat": ap.get("lat"),
                    "lon": ap.get("lon"),
                }
            )
            if len(results) >= 12:
                break
    return jsonify(results)


@app.route("/api/saved_flights", methods=["GET"])
def api_saved_flights():
    """Lists all previously uploaded and processed flight data files."""
    files = [f for f in os.listdir(SAVE_DIR) if f.endswith(".csv")]
    files.sort(key=lambda x: os.path.getmtime(os.path.join(SAVE_DIR, x)), reverse=True)
    return jsonify({"files": files})


@app.route("/api/get_signals", methods=["POST"])
def api_get_signals():
    """Parses a new CSV or loads an existing one to populate the UI dropdowns."""
    saved_filename = request.form.get("saved_filename")

    try:
        if saved_filename:
            filepath = os.path.join(SAVE_DIR, saved_filename)
            if not os.path.exists(filepath):
                return jsonify({"error": "Saved file not found."}), 404
            df = load_cached_flight_df(saved_filename)

        else:
            if not current_user.is_authenticated:
                return jsonify({"error": "Authentication required to upload CSV files."}), 401
            if "saved_filename" not in request.files:
                return jsonify({"error": "No file part"}), 400
            file = request.files["saved_filename"]
            if file.filename == "" or not file.filename.endswith(".csv"):
                return jsonify({"error": "Invalid file. Please upload a CSV."}), 400

            df = pd.read_csv(file, low_memory=False)
            df = process_flights(df)

            if df is None or df.empty:
                return jsonify({"error": "No valid flight data found in the CSV."}), 400

            flight_ids = [
                fid
                for fid in df["Flight ID"].unique()
                if fid not in (None, 0, "", "nan")
            ]

            for fid in flight_ids:
                flight_data = df[df["Flight ID"] == fid]
                if flight_data.empty:
                    continue

                # Extract date from Flight ID (assumes format: "YYYY-MM-DD ... - Flight X")
                fid_str = "-".join(str(fid).split("-")[:-1])
                safe_name = fid_str.replace("/", "-").replace(":", "-")

                # Clean filename
                base_name, ext = os.path.splitext(safe_name)
                saved_filename = f"{safe_name}.csv"
                filepath = os.path.join(SAVE_DIR, saved_filename)
                flight_data.to_csv(filepath, index=False)
                save_flight_df_cache(saved_filename, flight_data)
            generate_fleet_summary_file()
            git_push_data()
            df = flight_data

        numeric_cols = df.select_dtypes(include=["number"]).columns.tolist()
        excluded = [
            "Unnamed: 103",
            "Unnamed: 0",
            "Engine Run",
            "id",
            "AP Yaw Force",
            "AP Yaw Position",
            "AP Yaw Slip (bool)",
            "AP Pitch Slip (bool)",
            "AP Roll Slip (bool)",
            "AP Roll Mode",
            "CANOPY CONTACT (V)",
            "CDI Deflection (%)",
            "CDI Scale NM",
            "CDI Source Port",
            "CDI Source Type",
            "Thermocouple 1 (deg F)",
            "Thermocouple 1 (deg C)",
            "Thermocouple 2 (deg F)",
            "Thermocouple 2 (deg C)",
            "Thermocouple 3 (deg F)",
            "Thermocouple 3 (deg C)",
            "Thermocouple 4 (deg F)",
            "Thermocouple 4 (deg C)",
            "Thermocouple 12 (deg F)",
            "Thermocouple 12 (deg C)",
            "Thermocouple 13 (deg F)",
            "Thermocouple 13 (deg C)",
            "Thermocouple 14 (deg F)",
            "Thermocouple 14 (deg C)",
            "Fuel Flow 1 (gal/hr)",
            "Fuel Flow 2 (gal/hr)",
            "GP Input 3",
            "GP Input 7",
            "GP Input 8",
            "GP Input 13",
            "RPM L",
            "RPM R",
            "Oil Pressure (PSI)",
            "Fuel Pressure (PSI)",
            "Oil Temp (deg F)",
        ]
        signals = sorted([col for col in numeric_cols if col not in excluded and "(deg C)" not in col and not col.endswith("_C") and not col.endswith("_c")])

        if "CHT" not in signals:
            signals.append("CHT")
        if "EGT" not in signals:
            signals.append("EGT")
        if (
            "Corrected TAS (knots)" not in signals
            and "Corrected TAS (knots)" in df.columns
        ):
            signals.append("Corrected TAS (knots)")
        if "CAS (knots)" not in signals and "CAS (knots)" in df.columns:
            signals.append("CAS (knots)")

        signals = sorted(signals)

        return jsonify({"signals": signals, "saved_filename": saved_filename})

    except Exception as e:
        print(f"Signal Parsing Error: {e}")
        return jsonify({"error": str(e)}), 500



# --- API endpoint for Dynon database updates ---
@app.route("/api/database_updates", methods=["POST"])
@login_required
def api_database_updates():
    """
    Trigger download of the Dynon aviation/obstacle database to the local client.
    """
    try:
        database_url = "https://dynonavionics.com/us-aviation-obstacle-data.php"

        # 1. Create a secure, temporary directory on the Flask server
        temp_dir = tempfile.mkdtemp()

        # 2. Run your existing download function synchronously
        download_dynon_databases_only(database_url, temp_dir)

        # 3. Find the single downloaded file in the temp directory
        downloaded_files = os.listdir(temp_dir)
        if not downloaded_files:
            return jsonify({"error": "No file was found after download"}), 500

        filename = downloaded_files[0]
        file_path = os.path.join(temp_dir, filename)

        # 4. Send the file directly to the user's local browser
        return send_file(
            file_path,
            as_attachment=True,
            download_name=filename,  # Keeps the original Dynon filename
        )

    except Exception as e:
        print("Database update API error:", e)
        return jsonify({"error": str(e)}), 500


# --- Proxy endpoint for posting a route string to ForeFlight performance API ---
@app.route("/api/foreflight_route", methods=["POST"])
def api_foreflight_route():
    """
    Posts a route string to ForeFlight performance API (server-side to avoid CORS issues).
    """
    try:
        data = request.get_json(silent=True) or request.form
        route_string = data.get("routeString", "")

        if not route_string:
            return jsonify({"error": "No routeString provided"}), 400

        # Clean route for ForeFlight
        clean_route = route_string.replace("➔", " ").replace("→", " ").strip()

        payload = {"routeString": clean_route}

        url = "https://plan.foreflight.com/map/api/performance/flight"

        resp = requests.post(
            url, json=payload, headers={"Content-Type": "application/json"}, timeout=10
        )

        # Try to parse response safely
        try:
            response_data = resp.json()
        except Exception:
            response_data = {"raw": resp.text}

        return jsonify(
            {"status_code": resp.status_code, "foreflight_response": response_data}
        )

    except Exception as e:
        print("ForeFlight POST error:", e)
        return jsonify({"error": str(e)}), 500


@app.route("/api/analyze_flight", methods=["POST"])
def api_analyze_flight():
    """Loads the pre-saved dataframe and extracts plot data dynamically."""
    saved_filename = request.form.get("saved_filename")
    if not saved_filename:
        return jsonify({"error": "No data file specified."}), 400

    try:
        filepath = os.path.join(SAVE_DIR, saved_filename)
        if not os.path.exists(filepath):
            return jsonify({"error": "Saved file not found on server."}), 404

        df = load_cached_flight_df(saved_filename)

        left_signal = request.form.get("left_signal", "RPM")
        right_signal = request.form.get("right_signal", "AVG_CHT")
        temp_unit = request.form.get("temp_unit", "F")

        flight_ids = [
            fid for fid in df["Flight ID"].unique() if pd.notna(fid) and fid != ""
        ]
        if not flight_ids:
            return (
                jsonify({"error": "No engine-run flights detected in this file."}),
                400,
            )

        target_flight = flight_ids[0]
        flight_data = df[df["Flight ID"] == target_flight].copy()
        flight_data = flight_data.replace([np.inf, -np.inf], 0)
        flight_data = flight_data.fillna(0)
        try:
            flight_date = datetime.strptime(
                "-".join(flight_data["Flight ID"].iloc[0].split("-")[:-1]),
                "%Y-%m-%d %H:%M:%S",
            )
        except Exception:
            flight_date = datetime.now()
        # --- Apply Filters ---
        filters_json = request.form.get("filters")
        if filters_json:
            try:
                filters = json.loads(filters_json)
                final_mask = pd.Series(True, index=flight_data.index)
                for f in filters:
                    signal = f.get("signal")
                    op = f.get("op")
                    value = float(f.get("value"))  # Convert to float immediately

                    # Ensure column is numeric
                    col = pd.to_numeric(flight_data[signal], errors="coerce")

                    # Apply the logic based on the operator
                    if op == ">":
                        final_mask &= col > value
                    elif op == "<":
                        final_mask &= col < value
                    elif op == "==":
                        final_mask &= col == value
                    elif op == ">=":
                        final_mask &= col >= value
                    elif op == "<=":
                        final_mask &= col <= value
                # print(final_mask)
                flight_data = flight_data[final_mask]
            except Exception as e:
                print(f"didnt work: {e}")

        # Sanitize data for JSON (convert Session Time from seconds to minutes)
        session_times = pd.to_numeric(
            flight_data["Session Time"], errors="coerce"
        ).fillna(0)
        x_data = [round(float(t) / 60.0, 2) for t in session_times]
        x_sec = [round(float(t), 1) for t in session_times]

        def extract_traces(sig):
            traces = []
            deg_str = f"(deg {temp_unit})" if temp_unit else "(deg F)"

            if sig == "CHT":
                cols = [
                    c
                    for c in flight_data.columns
                    if c.startswith("CHT ") and (deg_str in c or "(deg C)" not in c)
                ]
            elif sig == "EGT":
                cols = [
                    c
                    for c in flight_data.columns
                    if re.match(r"^EGT\s*\d+", c, re.IGNORECASE) and (deg_str in c or "(deg C)" not in c)
                ]
            else:
                cols = [sig] if sig in flight_data.columns else []

            for col in sorted(cols):
                traces.append({"name": col, "y": flight_data[col].tolist()})
            return traces

        only_traces = request.form.get("only_traces") == "true"
        if only_traces:
            plot_data = {
                "x": x_data,
                "x_sec": x_sec,
                "left_traces": extract_traces(left_signal),
                "right_traces": extract_traces(right_signal),
                "left_name": left_signal,
                "right_name": right_signal,
            }
            return jsonify(sanitize_for_json({"plot_data": plot_data}))

        # --- Extract Latitude / Longitude (supports Dynon naming) ---
        lat_col = next(
            (c for c in flight_data.columns if "latitude" in c.lower()), None
        )
        lon_col = next(
            (c for c in flight_data.columns if "longitude" in c.lower()), None
        )
        # --- Explicitly use GPS Altitude (feet) if available ---
        if "GPS Altitude (feet)" in flight_data.columns:
            alt_col = "GPS Altitude (feet)"
        else:
            # Fallbacks if exact name not present
            alt_candidates = [c for c in flight_data.columns if "altitude" in c.lower()]
            alt_col = next(
                (c for c in alt_candidates if "gps" in c.lower()),
                next(
                    (c for c in alt_candidates if "pressure" in c.lower()),
                    alt_candidates[0] if alt_candidates else None,
                ),
            )

        lat_data = []
        lon_data = []
        alt_data = []

        if lat_col and lon_col:
            lat_data = (
                pd.to_numeric(flight_data[lat_col], errors="coerce")
                .replace([np.inf, -np.inf], np.nan)
                .fillna(0)
                .tolist()
            )
            lon_data = (
                pd.to_numeric(flight_data[lon_col], errors="coerce")
                .replace([np.inf, -np.inf], np.nan)
                .fillna(0)
                .tolist()
            )

        if alt_col:
            alt_data = (
                pd.to_numeric(flight_data[alt_col], errors="coerce")
                .replace([np.inf, -np.inf], np.nan)
                .tolist()
            )

        def safe_numeric(series):
            return (
                pd.to_numeric(series, errors="coerce")
                .replace([np.inf, -np.inf], np.nan)
                .fillna(0)
                .tolist()
            )

        # Primary signals aligned to same dataframe index (IMPORTANT for heatmap consistency)
        airspeed_data = safe_numeric(
            flight_data.get("True Airspeed (knots)", pd.Series([0] * len(flight_data)))
        )
        groundspeed_data = safe_numeric(
            flight_data.get("Ground Speed (knots)", pd.Series([0] * len(flight_data)))
        )
        rpm = safe_numeric(flight_data.get("RPM", pd.Series([0] * len(flight_data))))
        map_data = safe_numeric(
            flight_data.get(
                "Manifold Pressure (inHg)", pd.Series([0] * len(flight_data))
            )
        )
        percent_power = safe_numeric(
            flight_data.get("Percent Power", pd.Series([0] * len(flight_data)))
        )
        fuel_flow = safe_numeric(
            flight_data.get(
                "Total Fuel Flow (gal/hr)", pd.Series([0] * len(flight_data))
            )
        )
        mpg = safe_numeric(flight_data.get("MPG", pd.Series([0] * len(flight_data))))
        # --- Vertical speed (use native Dynon data if available) ---
        if "Vertical Speed (ft/min)" in flight_data.columns:
            vertical_speed = (
                pd.to_numeric(flight_data["Vertical Speed (ft/min)"], errors="coerce")
                .replace([np.inf, -np.inf], np.nan)
                .fillna(0)
                .tolist()
            )
        else:
            # fallback: compute from altitude if missing
            altitude_series = pd.to_numeric(
                flight_data.get("Pressure Altitude (ft)", 0),
                errors="coerce",
            ).fillna(0)

            try:
                dt = (
                    pd.to_numeric(flight_data["Session Time"], errors="coerce")
                    .diff()
                    .fillna(0)
                )

                vs_fpm = (
                    altitude_series.diff().fillna(0) / dt.replace(0, np.nan)
                ) * 60.0
                vs_fpm = vs_fpm.replace([np.inf, -np.inf], 0).fillna(0)

                vertical_speed = vs_fpm.tolist()

            except Exception:
                vertical_speed = [0] * len(flight_data)

        # --- Extract Aircraft Attitude Data ---
        def extract_attitude(col_name):
            if col_name in flight_data.columns:
                return (
                    pd.to_numeric(flight_data[col_name], errors="coerce")
                    .replace([np.inf, -np.inf], np.nan)
                    .fillna(0)
                    .tolist()
                )
            return []

        pitch_data = extract_attitude("Pitch (deg)")
        roll_data = extract_attitude("Roll (deg)")
        heading_data = extract_attitude("Magnetic Heading (deg)")
        magnetic_variance = extract_attitude("Mag Var (deg)")
        fuel_logs = FuelLog.query.order_by(FuelLog.hobbs.desc())

        ias_data = safe_numeric(
            flight_data.get(
                "Indicated Airspeed (knots)", pd.Series([0] * len(flight_data))
            )
        )
        press_alt_data = safe_numeric(
            flight_data.get(
                "Pressure Altitude (ft)", pd.Series([0] * len(flight_data))
            )
        )
        egt_traces = extract_traces("EGT")

        plot_data = {
            "x": x_data,
            "x_sec": x_sec,
            "session_time": x_sec,
            "left_traces": extract_traces(left_signal),
            "right_traces": extract_traces(right_signal),
            "egt_traces": egt_traces,
            "left_name": left_signal,
            "right_name": right_signal,
            "latitude": lat_data,
            "longitude": lon_data,
            "altitude": alt_data,
            "press_alt": press_alt_data,
            "airspeed": airspeed_data,
            "ias": ias_data,
            "groundspeed": groundspeed_data,
            "vertical_speed": vertical_speed,
            "pitch": pitch_data,
            "roll": roll_data,
            "heading": heading_data,
            "mag_variance": magnetic_variance,
            "rpm": rpm,
            "map_data": map_data,
            "percent_power": percent_power,
            "fuel_flow": fuel_flow,
            "mpg": mpg,
        }

        # --- Generate Summary Stats ---
        numeric_times = pd.to_numeric(flight_data["Session Time"], errors="coerce")
        tot_duration = (
            numeric_times.max() - numeric_times.min() if not numeric_times.empty else 0
        )

        dt = numeric_times.diff().fillna(0)
        if "RPM" in flight_data.columns:
            rpm_series = pd.to_numeric(flight_data["RPM"], errors="coerce").fillna(0)
            engine_mask = rpm_series > 0
            duration = (
                float(dt[engine_mask].sum())
                if engine_mask.any()
                else float(tot_duration)
            )
        else:
            duration = float(tot_duration)

        total_fuel = (
            flight_data["Fuel Flow Integral"].max()
            if "Fuel Flow Integral" in flight_data.columns
            and flight_data["Fuel Flow Integral"].max() != ""
            else 0
        )
        avg_flow = (total_fuel * 3600) / duration if duration > 0 else 0

        # Total distance traveled (used for Avg MPG = distance / fuel)
        distance_traveled = []
        if "Distance Traveled" in flight_data.columns:
            distance_traveled = safe_numeric(
                flight_data.get("Distance Traveled", pd.Series([0] * len(flight_data)))
            )

        def safe_max(col):
            if col in flight_data.columns:
                series = pd.to_numeric(flight_data[col], errors="coerce").dropna()
                return round(series.max(), 1) if not series.empty else "N/A"
            return "N/A"

        matching_fuel_prices = [
            fuel_log.price_per_gallon
            for fuel_log in fuel_logs
            if fuel_log.date <= flight_date
        ]
        fuel_price = (
            validate_float(matching_fuel_prices[0]) if matching_fuel_prices else 0.0
        )
        distance_traveled_miles = (
            distance_traveled[-1] / 5280 if len(distance_traveled) > 0 else 0.0
        )
        distance_traveled_nm = distance_traveled_miles / 1.15078

        # Avg MPG (nm/gal) = total distance / total fuel burned
        avg_mpg = (
            round(float(distance_traveled_nm / total_fuel), 1)
            if isinstance(total_fuel, (int, float)) and total_fuel > 0
            else "N/A"
        )
        avg_speed_mph = (
            round(distance_traveled_miles / (duration / 3600), 2)
            if duration > 0
            else 0.0
        )
        per_hour_cost, _, _ = calc_per_hour_cost(avg_flow)
        actual_cost_per_hour = (
            round(per_hour_cost * (duration / 3600), 2) if duration > 0 else 0.0
        )
        target_flight_str = str(target_flight)
        stats = {
            "flight_id": target_flight_str,
            "duration_min": round(duration / 60, 2),
            "max_rpm": safe_max("RPM"),
            "max_cht": safe_max("Max CHT"),
            "total_fuel": (
                round(total_fuel, 2) if isinstance(total_fuel, (int, float)) else "N/A"
            ),
            "avg_fuel_flow": round(avg_flow, 2),
            "avg_mpg": avg_mpg,
            "distance_traveled": distance_traveled_miles,
            "current_fuel_price": fuel_price,
            "avg_speed_mph": avg_speed_mph,
            "actual_cost_per_hour": actual_cost_per_hour,
        }

        # Merge advanced flight analytics (shock cooling, CHT spread, flight phases, wind aloft, G-load)
        advanced_stats = extract_comprehensive_flight_stats(flight_data)
        stats.update(advanced_stats)

        # Query saved airspeed calibrations for this flight
        saved_calibrations = []
        try:
            base_fname = os.path.basename(saved_filename)
            cals = (
                AirspeedCalibration.query.filter(
                    (AirspeedCalibration.filename == saved_filename)
                    | (AirspeedCalibration.filename == base_fname)
                    | (AirspeedCalibration.filename == target_flight_str)
                )
                .order_by(AirspeedCalibration.start_time)
                .all()
            )
            saved_calibrations = [c.to_dict() for c in cals]
        except Exception as cal_err:
            print("Error querying saved calibrations:", cal_err)

        stats["saved_calibrations"] = saved_calibrations

        safe_response = sanitize_for_json(
            {"plot_data": plot_data, "stats": stats}
        )

        return jsonify(safe_response)

    except Exception as e:
        import traceback

        traceback.print_exc()
        print(f"Analysis Error: {e}")
        return jsonify({"error": str(e)}), 500


@app.route("/api/save_signal_bands", methods=["POST"])
@login_required
def save_signal_bands():
    try:
        new_bands_data = request.json

        # Path to your signal_bands.js file (adjust if necessary)
        filepath = os.path.join(app.root_path, "static", "signal_bands.js")

        # We must wrap the raw JSON object inside the JS variable declaration
        # exactly how it was formatted originally
        js_content = f"// --- BAND CONFIGURATION (Global State) ---\nlet SIGNAL_BANDS = {json.dumps(new_bands_data, indent=4)};\n"

        # Write the file directly
        with open(filepath, "w") as f:
            f.write(js_content)

        return jsonify({"success": True, "message": "Bands saved successfully."})

    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/api/airspeed_calibration", methods=["POST"])
@login_required
def api_airspeed_calibration():
    saved_filename = request.form.get("saved_filename")
    start_time = request.form.get("start_time", type=float)
    end_time = request.form.get("end_time", type=float)

    if not saved_filename:
        return jsonify({"error": "No file specified"}), 400

    try:
        filepath = os.path.join(SAVE_DIR, saved_filename)
        if not os.path.exists(filepath):
            return jsonify({"error": "File not found"}), 404

        df = load_cached_flight_df(saved_filename)

        # pick first flight
        flight_ids = [
            fid for fid in df["Flight ID"].unique() if pd.notna(fid) and fid != ""
        ]

        if not flight_ids:
            return jsonify({"error": "No flight data found"}), 400

        flight_id = flight_ids[0]
        flight_data = df[df["Flight ID"] == flight_id].copy().fillna(0)

        # Retain optional engine setting columns if present in flight_data
        possible_engine_cols = [
            "Manifold Pressure (inHg)",
            "MAP (inHg)",
            "MAP",
            "map_inhg",
            "Manifold Pressure",
            "Engine MAP",
            "MAP 1",
            "RPM",
            "rpm",
            "RPM L",
            "RPM R",
            "Engine Speed",
            "RPM 1",
            "Propeller RPM",
            "TACH",
            "Total Fuel Flow (gal/hr)",
            "Fuel Flow (gal/hr)",
            "Fuel Flow 1 (gal/hr)",
            "fuel_flow",
            "Fuel Flow",
            "FF (gal/hr)",
            "FF",
            "Percent Power",
            "percent_power",
            "Power (%)",
            "POWER",
            "Engine Power (%)",
            "Power",
        ]
        engine_cols = [
            col for col in possible_engine_cols if col in flight_data.columns
        ]

        # Extract OAT column safely (°C vs °F)
        oat_c_series = None
        if "OAT (deg C)" in flight_data.columns:
            oat_c_series = pd.to_numeric(flight_data["OAT (deg C)"], errors="coerce")
        elif "OAT (deg F)" in flight_data.columns:
            oat_f = pd.to_numeric(flight_data["OAT (deg F)"], errors="coerce")
            oat_c_series = (oat_f - 32.0) * 5.0 / 9.0
        elif "OAT" in flight_data.columns:
            oat_val = pd.to_numeric(flight_data["OAT"], errors="coerce")
            if oat_val.dropna().mean() > 45.0:
                oat_c_series = (oat_val - 32.0) * 5.0 / 9.0
            else:
                oat_c_series = oat_val

        as_cal_df = flight_data.rename(
            columns={
                "Session Time": "session_time",
                "Indicated Airspeed (knots)": "ias",
                "Pressure Altitude (ft)": "press_alt",
                "Magnetic Heading (deg)": "hdg",
                "Ground Speed (knots)": "gps_gs",
                "Ground Track (deg)": "gps_trk",
                "Mag Var (deg)": "mag_var",
                "Mag Variation (deg)": "mag_var",
                "Magnetic Variation (deg)": "mag_var",
                "Barometer Setting (inHg)": "baro",
                "Wind Speed (knots)": "Wind Speed (knots)",
                "Wind Direction (deg)": "Wind Direction (deg)",
            }
        )

        if oat_c_series is not None:
            as_cal_df["oat_c"] = oat_c_series
            as_cal_df["oat"] = oat_c_series
        else:
            as_cal_df["oat_c"] = 15.0
            as_cal_df["oat"] = 15.0

        possible_mag_cols = [
            "Mag Var (deg)",
            "Mag Variation (deg)",
            "Magnetic Variation (deg)",
            "MagVar (deg)",
            "MAGVAR",
            "Mag Var",
            "MagVar",
            "mag_var",
        ]
        mag_cols = [
            col
            for col in possible_mag_cols
            if col in flight_data.columns or col in as_cal_df.columns
        ]

        essential_columns = (
            [
                "session_time",
                "ias",
                "press_alt",
                "hdg",
                "gps_gs",
                "gps_trk",
                "oat_c",
                "oat",
                "baro",
                "Wind Speed (knots)",
                "Wind Direction (deg)",
            ]
            + [c for c in engine_cols if c in as_cal_df.columns]
            + [c for c in mag_cols if c in as_cal_df.columns]
        )

        as_cal_df = as_cal_df[essential_columns].copy()
        as_cal_df = as_cal_df.dropna(
            subset=["session_time", "ias", "press_alt", "hdg", "gps_gs", "gps_trk"]
        )
        as_cal_df = as_cal_df[as_cal_df["ias"] > 55.0]
        as_cal_df = as_cal_df.reset_index(drop=True)

        output = analyze_flight_data(
            as_cal_df,
            start_time=start_time,
            end_time=end_time,
            show_plot=False,
        )

        maneuver_df = as_cal_df[
            (as_cal_df["session_time"] >= start_time)
            & (as_cal_df["session_time"] <= end_time)
        ]

        avg_wind_speed = (
            maneuver_df["Wind Speed (knots)"].mean()
            if not maneuver_df.empty and "Wind Speed (knots)" in maneuver_df.columns
            else float("nan")
        )

        avg_wind_dir = (
            maneuver_df["Wind Direction (deg)"].mean()
            if not maneuver_df.empty and "Wind Direction (deg)" in maneuver_df.columns
            else float("nan")
        )

        eng = output.get("engine_settings", {})
        map_val = eng.get("manifold_pressure_inhg")
        rpm_val = eng.get("rpm")
        ff_val = eng.get("fuel_flow_gph")
        power_val = eng.get("percent_power")

        map_str = f"{map_val:.1f} inHg" if map_val is not None else "N/A"
        rpm_str = f"{rpm_val:.1f}" if rpm_val is not None else "N/A"
        ff_str = f"{ff_val:.1f} gal/hr" if ff_val is not None else "N/A"
        power_str = f"{power_val:.1f} %" if power_val is not None else "N/A"

        mag_var_val = output.get("magnetic_variation_deg", 0.0)
        mag_var_str = f"{mag_var_val:+.2f} deg" if mag_var_val != 0 else "0.0 deg"

        summary = (
            f"Data Points Analyzed:  {output['analyzed_data_points']}\n"
            f"CAS Correction:        {output['calibrated_airspeed_correction_kts']} kts\n"
            f"Airspeed Error:        {output['airspeed_error_kts']} kts\n"
            f"HDG Correction:        {output['calibrated_heading_correction_deg']} deg\n"
            f"Magnetic Variation:    {mag_var_str}\n"
            f"Wind Direction:        {output['wind_direction_deg']} deg (Avg: {avg_wind_dir:.1f})\n"
            f"Wind Speed:            {output['wind_speed_kts']} kts (Avg: {avg_wind_speed:.1f})\n"
            f"Uncorr. Avg TAS:       {output['uncorrected_average_true_airspeed_kts']} kts\n"
            f"Corrected Avg TAS:     {output['corrected_average_true_airspeed_kts']} kts\n\n"
            f"--- Engine Settings (Calibration Segment) ---\n"
            f"Manifold Pressure:     {map_str}\n"
            f"RPM:                   {rpm_str}\n"
            f"Fuel Flow:             {ff_str}\n"
            f"% Power:               {power_str}\n"
        )

        # Persist / Update AirspeedCalibration database record
        saved_calibrations = []
        try:
            filename = os.path.basename(saved_filename) if saved_filename else ""
            if filename:
                existing_cal = AirspeedCalibration.query.filter(
                    (AirspeedCalibration.filename == filename)
                    | (AirspeedCalibration.filename == saved_filename),
                    db.func.abs(AirspeedCalibration.start_time - start_time) < 1.0,
                    db.func.abs(AirspeedCalibration.end_time - end_time) < 1.0,
                ).first()

                cal_record = existing_cal or AirspeedCalibration(
                    filename=filename, start_time=start_time, end_time=end_time
                )
                cal_record.start_time = float(start_time)
                cal_record.end_time = float(end_time)
                cal_record.airspeed_error_kts = output.get("airspeed_error_kts")
                cal_record.cas_correction_kts = output.get(
                    "calibrated_airspeed_correction_kts"
                )
                cal_record.avg_ias_kts = output.get("average_indicated_airspeed_kts")
                cal_record.avg_cas_kts = output.get("average_calibrated_airspeed_kts")
                cal_record.uncorrected_tas_kts = output.get(
                    "uncorrected_average_true_airspeed_kts"
                )
                cal_record.corrected_tas_kts = output.get(
                    "corrected_average_true_airspeed_kts"
                )
                cal_record.pressure_altitude_ft = output.get("pressure_altitude_ft")
                cal_record.density_altitude_ft = output.get("density_altitude_ft")
                cal_record.compass_hdg_bias_deg = output.get(
                    "calibrated_heading_correction_deg"
                )
                cal_record.mag_variation_deg = output.get("magnetic_variation_deg")
                cal_record.wind_direction_deg = output.get("wind_direction_deg")
                cal_record.wind_speed_kts = output.get("wind_speed_kts")
                cal_record.heading_span_deg = output.get("heading_span_deg")
                cal_record.data_points = output.get("analyzed_data_points")

                cal_record.manifold_pressure_inhg = map_val
                cal_record.rpm = rpm_val
                cal_record.fuel_flow_gph = ff_val
                cal_record.percent_power = power_val

                db.session.add(cal_record)
                db.session.commit()

                cals = (
                    AirspeedCalibration.query.filter(
                        (AirspeedCalibration.filename == filename)
                        | (AirspeedCalibration.filename == saved_filename)
                    )
                    .order_by(AirspeedCalibration.start_time)
                    .all()
                )
                saved_calibrations = [c.to_dict() for c in cals]
        except Exception as db_err:
            print("Error saving airspeed calibration record to DB:", db_err)
            db.session.rollback()

        return jsonify(
            {
                "summary": summary,
                "results": sanitize_for_json(output),
                "engine_settings": sanitize_for_json(eng),
                "saved_calibrations": sanitize_for_json(saved_calibrations),
            }
        )

    except Exception as e:
        print("Airspeed calibration error:", e)
        return jsonify({"error": str(e)}), 500


@app.route("/api/delete_airspeed_calibration/<int:cal_id>", methods=["POST", "DELETE"])
@login_required
def delete_airspeed_calibration(cal_id):
    try:
        cal = AirspeedCalibration.query.get(cal_id)
        if not cal:
            return jsonify({"error": "Calibration record not found"}), 404
        filename = cal.filename
        db.session.delete(cal)
        db.session.commit()

        cals = (
            AirspeedCalibration.query.filter_by(filename=filename)
            .order_by(AirspeedCalibration.start_time)
            .all()
        )
        remaining = [c.to_dict() for c in cals]

        return jsonify(
            {"success": True, "remaining_calibrations": sanitize_for_json(remaining)}
        )
    except Exception as e:
        db.session.rollback()
        return jsonify({"error": str(e)}), 500


@app.route("/api/flight_map_telemetry", methods=["GET", "POST"])
def api_flight_map_telemetry():
    """Returns GPS coordinates, time, altitude, and speeds for modal map rendering."""
    filename = request.values.get("filename")
    if not filename:
        return jsonify({"error": "Filename required"}), 400

    filepath = os.path.join(SAVE_DIR, filename)
    if not os.path.exists(filepath):
        return jsonify({"error": "File not found"}), 404

    try:
        df = load_cached_flight_df(filename)
        lat_col = next((c for c in df.columns if "latitude" in c.lower()), None)
        lon_col = next((c for c in df.columns if "longitude" in c.lower()), None)

        if not lat_col or not lon_col:
            return (
                jsonify({"error": "No GPS coordinates found in this flight log"}),
                404,
            )

        alt_col = (
            "GPS Altitude (feet)"
            if "GPS Altitude (feet)" in df.columns
            else next((c for c in df.columns if "altitude" in c.lower()), None)
        )
        time_col = "Session Time" if "Session Time" in df.columns else df.columns[0]
        ias_col = (
            "Indicated Airspeed (knots)"
            if "Indicated Airspeed (knots)" in df.columns
            else None
        )
        tas_col = (
            "Corrected TAS (knots)"
            if "Corrected TAS (knots)" in df.columns
            else (
                "True Airspeed (knots)"
                if "True Airspeed (knots)" in df.columns
                else None
            )
        )
        hdg_col = next((c for c in df.columns if "heading" in c.lower()), None)

        def get_clean_list(col):
            if not col or col not in df.columns:
                return []
            s = pd.to_numeric(df[col], errors="coerce").replace(
                [np.inf, -np.inf], np.nan
            )
            return s.fillna(0).tolist()

        lats = get_clean_list(lat_col)
        lons = get_clean_list(lon_col)
        times = get_clean_list(time_col)
        alts = get_clean_list(alt_col)
        iass = get_clean_list(ias_col)
        tass = get_clean_list(tas_col)
        hdgs = get_clean_list(hdg_col)

        return jsonify(
            sanitize_for_json(
                {
                    "filename": filename,
                    "lat": lats,
                    "lon": lons,
                    "time": times,
                    "alt": alts,
                    "ias": iass,
                    "tas": tass,
                    "heading": hdgs,
                }
            )
        )
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/export/flights")
@login_required
def export_flights():
    # Use SQLAlchemy to query all records ordered by date and ID
    rows = FlightLog.query.order_by(FlightLog.date.desc(), FlightLog.id.desc()).all()

    si = StringIO()
    cw = csv.writer(si)

    # Define headers based on your DB schema
    cw.writerow(
        [
            "ID",
            "Date",
            "Takeoff",
            "Landing",
            "Hobbs",
            "Tach",
            "Landings",
            "Notes",
            "Hobbs Delta",
            "Tach Delta",
        ]
    )

    for r in rows:
        cw.writerow(
            [
                r.id,
                r.date,
                r.takeoff_airport,
                r.landing_airport,
                r.hobbs,
                r.tach,
                r.landings,
                r.notes,
                r.hobbs_delta,
                r.tach_delta,
            ]
        )

    output = make_response(si.getvalue())
    output.headers["Content-Disposition"] = "attachment; filename=Flight_Logs.csv"
    output.headers["Content-type"] = "text/csv"
    return output


@app.route("/export/mx")
@login_required
def export_mx():
    # Use SQLAlchemy to query all maintenance entries ordered by date and ID
    rows = MaintenanceLog.query.order_by(
        MaintenanceLog.date.desc(), MaintenanceLog.id.desc()
    ).all()

    si = StringIO()
    cw = csv.writer(si)

    # Headers for maintenance
    cw.writerow(
        [
            "ID",
            "Date",
            "Tach Time",
            "Airframe Time",
            "Recurrent Item",
            "Category",
            "Notes",
        ]
    )

    for r in rows:
        cw.writerow(
            [
                r.id,
                r.date,
                r.tach_time,
                r.airframe_time,
                r.recurrent_item,
                r.category,
                r.notes,
            ]
        )

    output = make_response(si.getvalue())
    output.headers["Content-Disposition"] = "attachment; filename=Maintenance_Logs.csv"
    output.headers["Content-type"] = "text/csv"
    return output


@app.route("/export/fuel")
@login_required
def export_fuel():
    # Query all fuel tracker records ordered by date and ID
    rows = FuelLog.query.order_by(FuelLog.date.desc(), FuelLog.id.desc()).all()

    si = StringIO()
    cw = csv.writer(si)

    # Headers for fuel
    cw.writerow(
        ["ID", "Date", "Hobbs", "Gallons", "Price Per Gallon", "Total Cost", "GPH"]
    )

    for r in rows:
        cw.writerow(
            [
                r.id,
                r.date,
                r.hobbs,
                r.gallons,
                r.price_per_gallon,
                r.total_cost,
                r.gal_per_hour,
            ]
        )

    output = make_response(si.getvalue())
    output.headers["Content-Disposition"] = "attachment; filename=Fuel_Logs.csv"
    output.headers["Content-type"] = "text/csv"
    return output


@login_manager.user_loader
def load_user(user_id):
    try:
        return db.session.get(Users, int(user_id))
    except Exception:
        return None


@app.errorhandler(413)
@app.errorhandler(RequestEntityTooLarge)
def app_handle_413(e):
    return jsonify({"error": "File is too large. Max size is 64MB."}), 413


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5001))
    app.run(debug=DEBUG, port=port)
