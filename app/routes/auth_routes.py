"""Authentication & registration routes."""

from __future__ import annotations

import base64
import json
import re
import uuid
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Response, UploadFile, status

from app.auth import create_token, extract_token, hash_password, verify_password
from app.database import (
    CERTS_DIR,
    DEFAULT_HOURS,
    IS_POSTGRES,
    MOCK_NMC_REGISTRY,
    PHOTOS_DIR,
    get_conn,
    serialize_user,
    utc_now,
)
from app.models import LoginRequest

router = APIRouter(prefix="/api/auth", tags=["auth"])

REG_NO_PATTERN = re.compile(r"^[A-Z]{3}[0-9]{5,6}$")
EMAIL_PATTERN = re.compile(r"^\S+@\S+\.\S+$")
ALLOWED_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp"}
ALLOWED_CERT_EXTS = {".jpg", ".jpeg", ".png", ".pdf"}
MAX_CERT_BYTES = 5 * 1024 * 1024  # 5 MB
MAX_PHOTO_BYTES = 2 * 1024 * 1024  # 2 MB


def _norm_doc_name(value: str) -> str:
    s = re.sub(r"^dr\.?\s*", "", (value or "").strip(), flags=re.IGNORECASE)
    s = re.sub(r"[.,]", "", s)
    return re.sub(r"\s+", " ", s).lower()


def _matches_mock_registry(name: str, council: str, reg_no: str) -> bool:
    norm_name = _norm_doc_name(name)
    norm_reg = reg_no.strip().upper()
    return any(
        _norm_doc_name(entry["name"]) == norm_name
        and entry["council"] == council
        and entry["regNo"].upper() == norm_reg
        for entry in MOCK_NMC_REGISTRY
    )


async def _read_upload(upload: UploadFile, allowed_exts: set[str], max_bytes: int) -> tuple[bytes, str, str]:
    ext = Path(upload.filename or "").suffix.lower()
    if ext not in allowed_exts:
        raise HTTPException(status_code=400, detail=f"Unsupported file extension '{ext}'.")
    content = await upload.read()
    if not content:
        raise HTTPException(status_code=400, detail="Uploaded file is empty.")
    if len(content) > max_bytes:
        raise HTTPException(status_code=400, detail=f"File exceeds {max_bytes // (1024 * 1024)} MB limit.")
    mime = upload.content_type or {
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".png": "image/png",
        ".webp": "image/webp",
        ".pdf": "application/pdf",
    }.get(ext, "application/octet-stream")
    return content, ext, mime


@router.post("/register")
async def register(
    response: Response,
    role: str = Form(...),
    name: str = Form(...),
    email: str = Form(...),
    password: str = Form(...),
    photo: UploadFile = File(...),
    phone: str = Form(""),
    age: Optional[int] = Form(None),
    qual: str = Form(""),
    spec: str = Form(""),
    degree: str = Form(""),
    council: str = Form(""),
    regNo: str = Form(""),
    exp: Optional[int] = Form(None),
    hours: str = Form(""),
    medicalCert: Optional[UploadFile] = File(None),
):
    role = role.strip().lower()
    if role not in ("patient", "doctor"):
        raise HTTPException(status_code=400, detail="Registration is only available for patient or doctor.")

    clean_email = email.strip().lower()
    clean_name = name.strip()
    if not clean_name:
        raise HTTPException(status_code=400, detail="Name is required.")
    if not EMAIL_PATTERN.match(clean_email):
        raise HTTPException(status_code=400, detail="Enter a valid email address.")
    if len(password) < 8:
        raise HTTPException(status_code=400, detail="Password must be at least 8 characters.")

    photo_bytes, photo_ext, photo_mime = await _read_upload(photo, ALLOWED_IMAGE_EXTS, MAX_PHOTO_BYTES)
    if IS_POSTGRES:
        photo_url = f"data:{photo_mime};base64,{base64.b64encode(photo_bytes).decode('ascii')}"
    else:
        photo_filename = f"{uuid.uuid4().hex}{photo_ext}"
        (PHOTOS_DIR / photo_filename).write_bytes(photo_bytes)
        photo_url = f"/uploads/photos/{photo_filename}"

    with get_conn() as conn:
        exists = conn.execute(
            "SELECT 1 FROM users WHERE email = ? AND role = ?", (clean_email, role)
        ).fetchone()
        if exists:
            raise HTTPException(status_code=409, detail="This email is already registered. Log in instead.")

        now = utc_now()
        pw_hash = hash_password(password)

        if role == "patient":
            if not phone.strip() or age is None:
                raise HTTPException(status_code=400, detail="Phone and age are required.")
            conn.execute(
                """
                INSERT INTO users (role, name, email, pw_hash, photo_url, phone, age, status, created_at)
                VALUES ('patient', ?, ?, ?, ?, ?, ?, 'APPROVED', ?)
                """,
                (clean_name, clean_email, pw_hash, photo_url, phone.strip(), int(age), now),
            )
        else:
            if not all([qual.strip(), spec.strip(), degree.strip(), council.strip(), regNo.strip()]) or exp is None:
                raise HTTPException(status_code=400, detail="Fill in all doctor details, including council and registration number.")
            norm_reg = regNo.strip().upper()
            if not REG_NO_PATTERN.match(norm_reg):
                raise HTTPException(
                    status_code=400,
                    detail="Invalid Medical Registration Number. Use 3 uppercase letters followed by 5 or 6 digits (example: KMC12345).",
                )
            dup_reg = conn.execute(
                "SELECT 1 FROM users WHERE role = 'doctor' AND council = ? AND UPPER(reg_no) = ?",
                (council.strip(), norm_reg),
            ).fetchone()
            if dup_reg:
                raise HTTPException(
                    status_code=409,
                    detail="This registration number is already registered under the selected State Medical Council.",
                )

            if not medicalCert:
                raise HTTPException(status_code=400, detail="Please upload your medical certificate (.jpg, .png or .pdf).")
            cert_bytes, cert_ext, cert_mime = await _read_upload(medicalCert, ALLOWED_CERT_EXTS, MAX_CERT_BYTES)
            cert_filename = ""
            cert_data_b64 = ""
            if IS_POSTGRES:
                cert_data_b64 = base64.b64encode(cert_bytes).decode("ascii")
            else:
                cert_filename = f"{uuid.uuid4().hex}{cert_ext}"
                (CERTS_DIR / cert_filename).write_bytes(cert_bytes)

            parsed_hours = DEFAULT_HOURS
            if hours.strip():
                try:
                    h_obj = json.loads(hours)
                    if h_obj.get("days") and h_obj.get("start") and h_obj.get("end") and h_obj["start"] < h_obj["end"]:
                        parsed_hours = {"days": [int(d) for d in h_obj["days"]], "start": h_obj["start"], "end": h_obj["end"]}
                except Exception:
                    raise HTTPException(status_code=400, detail="Invalid working hours format.")

            doc_name = clean_name if re.match(r"^dr\.?\s", clean_name, re.IGNORECASE) else f"Dr. {clean_name}"
            doc_status = "APPROVED" if _matches_mock_registry(doc_name, council.strip(), norm_reg) else "PENDING"

            conn.execute(
                """
                INSERT INTO users (
                    role, name, email, pw_hash, photo_url, qual, spec, degree,
                    council, reg_no, exp, hours_json, cert_path, cert_name, cert_mime, cert_data,
                    status, reviewed_at, created_at
                ) VALUES ('doctor', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    doc_name, clean_email, pw_hash, photo_url, qual.strip(), spec.strip(), degree.strip(),
                    council.strip(), norm_reg, int(exp), json.dumps(parsed_hours),
                    cert_filename, medicalCert.filename or cert_filename or "certificate", cert_mime, cert_data_b64,
                    doc_status, now if doc_status == "APPROVED" else "", now,
                ),
            )

        conn.commit()
        row = conn.execute(
            "SELECT * FROM users WHERE email = ? AND role = ?", (clean_email, role)
        ).fetchone()

    token = create_token(clean_email, role)
    response.set_cookie("carelink_token", token, httponly=True, samesite="lax", max_age=60 * 60 * 24 * 7)
    return {"token": token, "user": serialize_user(row, include_private=True)}


@router.post("/login")
def login(body: LoginRequest, response: Response):
    role = body.role.strip().lower()
    email = body.email.strip().lower()
    if role not in ("patient", "doctor", "admin"):
        raise HTTPException(status_code=400, detail="Invalid account role.")

    with get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM users WHERE email = ? AND role = ?", (email, role)
        ).fetchone()

    if not row or not verify_password(body.password, row["pw_hash"]):
        detail = (
            "Email or password is incorrect for the admin account."
            if role == "admin"
            else f"Email or password is incorrect for this {role} account."
        )
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=detail)

    token = create_token(email, role)
    response.set_cookie("carelink_token", token, httponly=True, samesite="lax", max_age=60 * 60 * 24 * 7)
    return {"token": token, "user": serialize_user(row, include_private=True)}


@router.get("/me")
def me(session: Optional[dict] = Depends(extract_token)):
    if not session:
        return {"user": None}
    with get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM users WHERE email = ? AND role = ?",
            (session["email"], session["role"]),
        ).fetchone()
    if not row:
        return {"user": None}
    return {"user": serialize_user(row, include_private=True)}


@router.post("/logout")
def logout(response: Response):
    response.delete_cookie("carelink_token")
    return {"ok": True}
