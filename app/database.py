"""Database setup (SQLite locally, PostgreSQL when DATABASE_URL is set) and demo seeding."""

from __future__ import annotations

import json
import os
import sqlite3
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path

from app.auth import hash_password

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("CARELINK_DATA_DIR", str(BASE_DIR)))
DB_PATH = DATA_DIR / "carelink.db"
UPLOADS_DIR = DATA_DIR / "uploads"
PHOTOS_DIR = UPLOADS_DIR / "photos"
CERTS_DIR = UPLOADS_DIR / "certs"

DATABASE_URL = os.environ.get("DATABASE_URL", "").strip()
IS_POSTGRES = DATABASE_URL.startswith(("postgres://", "postgresql://"))

DEFAULT_HOURS = {"days": [1, 2, 3, 4, 5, 6], "start": "09:00", "end": "17:00"}

MOCK_NMC_REGISTRY = [
    {"name": "Dr. Arjun Rao", "council": "Karnataka Medical Council", "regNo": "KMC12345"},
    {"name": "Dr. Priya Sharma", "council": "Maharashtra Medical Council", "regNo": "MMC23456"},
    {"name": "Dr. Kavita Iyer", "council": "Delhi Medical Council", "regNo": "DMC34567"},
]


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


class _PGConnWrapper:
    """Thin wrapper around psycopg connection to match sqlite3's ? placeholder and context manager."""

    def __init__(self, conn):
        self._conn = conn

    def execute(self, sql: str, params=()):
        pg_sql = sql.replace("?", "%s")
        return self._conn.execute(pg_sql, params)

    def executemany(self, sql: str, seq_of_params):
        pg_sql = sql.replace("?", "%s")
        with self._conn.cursor() as cur:
            cur.executemany(pg_sql, seq_of_params)

    def commit(self):
        self._conn.commit()

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        if exc_type:
            self._conn.rollback()
        else:
            self._conn.commit()
        self._conn.close()


def get_conn():
    if IS_POSTGRES:
        import psycopg
        from psycopg.rows import dict_row

        url = DATABASE_URL
        if url.startswith("postgres://"):
            url = "postgresql://" + url[len("postgres://") :]
        conn = psycopg.connect(url, row_factory=dict_row)
        return _PGConnWrapper(conn)

    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def _doc_svg(bg: str, hair: str) -> str:
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">'
        f'<circle cx="50" cy="50" r="49" fill="#e8f3f8" stroke="{bg}" stroke-width="2.5"/>'
        f'<circle cx="50" cy="38" r="18" fill="#ffd1b3"/>'
        f'<path d="{hair}" fill="#2a201c"/>'
        f'<circle cx="43" cy="37" r="2.2" fill="#222"/><circle cx="57" cy="37" r="2.2" fill="#222"/>'
        f'<path d="M46 45 Q50 49 54 45" stroke="#b25" stroke-width="2" fill="none" stroke-linecap="round"/>'
        f'<path d="M22 90 Q22 62 50 62 Q78 62 78 90 Z" fill="{bg}"/>'
        f'<polygon points="50,62 42,76 58,76" fill="#fff"/>'
        f'<path d="M36 68 Q50 86 64 68" stroke="#10262f" stroke-width="2.5" fill="none"/>'
        f'<circle cx="50" cy="85" r="4" fill="#93a9b2"/></svg>'
    )
    return "data:image/svg+xml;utf8," + urllib.parse.quote(svg)


def _pat_svg() -> str:
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">'
        '<circle cx="50" cy="50" r="49" fill="#fdf4e8" stroke="#1d5c8a" stroke-width="2.5"/>'
        '<circle cx="50" cy="38" r="18" fill="#eac096"/>'
        '<path d="M30 35 C32 18 68 18 70 35 C60 26 40 26 30 35 Z" fill="#1f2421"/>'
        '<circle cx="43" cy="37" r="2.2" fill="#222"/><circle cx="57" cy="37" r="2.2" fill="#222"/>'
        '<path d="M46 45 Q50 49 54 45" stroke="#a24" stroke-width="2" fill="none" stroke-linecap="round"/>'
        '<path d="M24 90 Q24 64 50 64 Q76 64 76 90 Z" fill="#2e7d32"/></svg>'
    )
    return "data:image/svg+xml;utf8," + urllib.parse.quote(svg)


def init_db() -> None:
    PHOTOS_DIR.mkdir(parents=True, exist_ok=True)
    CERTS_DIR.mkdir(parents=True, exist_ok=True)

    id_col = "SERIAL PRIMARY KEY" if IS_POSTGRES else "INTEGER PRIMARY KEY AUTOINCREMENT"

    ddl_statements = [
        f"""
        CREATE TABLE IF NOT EXISTS users (
            id {id_col},
            role TEXT NOT NULL CHECK(role IN ('patient', 'doctor', 'admin')),
            name TEXT NOT NULL,
            email TEXT NOT NULL,
            pw_hash TEXT NOT NULL,
            photo_url TEXT DEFAULT '',
            phone TEXT DEFAULT '',
            age INTEGER DEFAULT 0,
            history TEXT DEFAULT '',
            qual TEXT DEFAULT '',
            spec TEXT DEFAULT '',
            degree TEXT DEFAULT '',
            council TEXT DEFAULT '',
            reg_no TEXT DEFAULT '',
            exp INTEGER DEFAULT 0,
            hours_json TEXT DEFAULT '',
            cert_path TEXT DEFAULT '',
            cert_name TEXT DEFAULT '',
            cert_mime TEXT DEFAULT '',
            cert_data TEXT DEFAULT '',
            status TEXT DEFAULT 'APPROVED',
            reviewed_at TEXT DEFAULT '',
            created_at TEXT NOT NULL,
            UNIQUE(email, role)
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS appointments (
            id TEXT PRIMARY KEY,
            doctor_email TEXT NOT NULL,
            patient_email TEXT NOT NULL,
            date TEXT NOT NULL,
            time TEXT NOT NULL,
            reason TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            room TEXT DEFAULT '',
            created_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS prescriptions (
            id TEXT PRIMARY KEY,
            appt_id TEXT NOT NULL UNIQUE,
            patient_email TEXT NOT NULL,
            doctor_email TEXT NOT NULL,
            doctor_name TEXT NOT NULL,
            doctor_reg_no TEXT NOT NULL,
            doctor_council TEXT NOT NULL,
            date TEXT NOT NULL,
            time TEXT NOT NULL,
            disease TEXT NOT NULL,
            notes TEXT DEFAULT '',
            meds TEXT NOT NULL,
            advice TEXT DEFAULT '',
            created_at TEXT NOT NULL
        )
        """,
    ]

    with get_conn() as conn:
        for stmt in ddl_statements:
            conn.execute(stmt)
        # Ensure cert_data column exists on older SQLite databases
        if not IS_POSTGRES:
            cols = [r["name"] for r in conn.execute("PRAGMA table_info(users)").fetchall()]
            if "cert_data" not in cols:
                conn.execute("ALTER TABLE users ADD COLUMN cert_data TEXT DEFAULT ''")

        existing = conn.execute("SELECT COUNT(*) AS cnt FROM users").fetchone()["cnt"]
        if existing == 0:
            now = utc_now()
            doc_pw = hash_password("doctor123")
            pat_pw = hash_password("patient123")
            adm_pw = hash_password("admin123")
            hours_str = json.dumps(DEFAULT_HOURS)

            seed_users = [
                (
                    "admin", "Administrator", "admin@carelink.local", adm_pw, "",
                    "", 0, "", "", "", "", "", "", 0, "", "", "", "", "", "APPROVED", now, now,
                ),
                (
                    "doctor", "Dr. Ananya Rao", "ananya@demo.local", doc_pw,
                    _doc_svg("#1d5c8a", "M28 35 C30 14 70 14 72 35 C64 24 36 24 28 35 Z"),
                    "", 0, "", "MBBS + MD/MS", "General Medicine", "MBBS, MD (Internal Medicine)",
                    "Karnataka Medical Council", "KMC48211", 12, hours_str, "", "seed", "", "", "APPROVED", now, now,
                ),
                (
                    "doctor", "Dr. Imran Sheikh", "imran@demo.local", doc_pw,
                    _doc_svg("#2a5068", "M32 30 C34 18 66 18 68 30 C60 22 40 22 32 30 Z"),
                    "", 0, "", "DM / MCh (Super-specialist)", "Cardiology", "MBBS, MD, DM (Cardiology)",
                    "Maharashtra Medical Council", "MMC30977", 16, hours_str, "", "seed", "", "", "APPROVED", now, now,
                ),
                (
                    "doctor", "Dr. Meera Nair", "meera@demo.local", doc_pw,
                    _doc_svg("#1f7a4d", "M28 35 C30 14 70 14 72 35 C64 24 36 24 28 35 Z"),
                    "", 0, "", "MD (Specialist)", "Dermatology", "MBBS, MD (Dermatology)",
                    "Karnataka Medical Council", "KMC52630", 8, hours_str, "", "seed", "", "", "APPROVED", now, now,
                ),
                (
                    "patient", "Rajesh Kumar", "patient@demo.local", pat_pw,
                    _pat_svg(), "+91 98765 43210", 34,
                    "Mild seasonal dust allergy. No surgeries.",
                    "", "", "", "", "", 0, "", "", "", "", "", "APPROVED", now, now,
                ),
            ]
            conn.executemany(
                """
                INSERT INTO users (
                    role, name, email, pw_hash, photo_url, phone, age, history,
                    qual, spec, degree, council, reg_no, exp, hours_json,
                    cert_path, cert_name, cert_mime, cert_data, status, reviewed_at, created_at
                ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                """,
                seed_users,
            )
            conn.commit()


def serialize_user(row, include_private: bool = False) -> dict:
    """Convert a database user row into a clean JSON-safe dictionary."""
    d = dict(row)
    hours = DEFAULT_HOURS
    if d.get("hours_json"):
        try:
            hours = json.loads(d["hours_json"])
        except Exception:
            pass
    out = {
        "role": d["role"],
        "name": d["name"],
        "email": d["email"],
        "photo": d.get("photo_url") or "",
    }
    if d["role"] == "doctor":
        out.update(
            {
                "qual": d.get("qual") or "",
                "spec": d.get("spec") or "",
                "degree": d.get("degree") or "",
                "council": d.get("council") or "",
                "regNo": d.get("reg_no") or "",
                "lic": d.get("reg_no") or "",
                "exp": d.get("exp") or 0,
                "hours": hours,
                "status": d.get("status") or "PENDING",
                "certificateName": d.get("cert_name") or "",
                "certificateMimeType": d.get("cert_mime") or "",
                "hasCertificate": bool(d.get("cert_path") or d.get("cert_data")),
            }
        )
    elif d["role"] == "patient":
        out.update(
            {
                "phone": d.get("phone") or "",
                "age": d.get("age") or 0,
                "history": d.get("history") or "",
            }
        )
    if include_private:
        out["createdAt"] = d.get("created_at") or ""
        out["reviewedAt"] = d.get("reviewed_at") or ""
    return out
