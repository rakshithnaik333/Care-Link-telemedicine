"""Patient profile, medical history, and photo update routes."""

from __future__ import annotations

import base64
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile

from app.auth import require_role, require_user
from app.database import IS_POSTGRES, PHOTOS_DIR, get_conn, serialize_user
from app.models import HistoryUpdateRequest

router = APIRouter(prefix="/api/patients", tags=["patients"])

ALLOWED_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp"}


def _can_view_patient(conn, session: dict, patient_email: str) -> bool:
    role = session["role"]
    if role == "admin":
        return True
    if role == "patient":
        return session["email"] == patient_email
    if role == "doctor":
        doc = conn.execute(
            "SELECT status FROM users WHERE email = ? AND role = 'doctor'",
            (session["email"],),
        ).fetchone()
        if not doc or doc["status"] != "APPROVED":
            return False
        appt = conn.execute(
            """
            SELECT 1 FROM appointments
            WHERE doctor_email = ? AND patient_email = ? AND status IN ('confirmed', 'completed')
            LIMIT 1
            """,
            (session["email"], patient_email),
        ).fetchone()
        return appt is not None
    return False


@router.get("/{email}")
def get_patient_profile(email: str, session: dict = Depends(require_user)):
    clean_email = email.strip().lower()
    with get_conn() as conn:
        if not _can_view_patient(conn, session, clean_email):
            raise HTTPException(status_code=403, detail="You don't have access to this profile.")
        pat_row = conn.execute(
            "SELECT * FROM users WHERE email = ? AND role = 'patient'", (clean_email,)
        ).fetchone()
        if not pat_row:
            raise HTTPException(status_code=404, detail="Patient not found.")

        rx_rows = conn.execute(
            """
            SELECT * FROM prescriptions
            WHERE patient_email = ?
            ORDER BY date DESC, time DESC
            """,
            (clean_email,),
        ).fetchall()

        appt_rows = conn.execute(
            """
            SELECT a.*, u.name AS doctor_name, u.photo_url AS doctor_photo
            FROM appointments a
            LEFT JOIN users u ON u.email = a.doctor_email AND u.role = 'doctor'
            WHERE a.patient_email = ?
            ORDER BY a.date DESC, a.time DESC
            """,
            (clean_email,),
        ).fetchall()

    prescriptions = [
        {
            "id": r["id"],
            "appt": r["appt_id"],
            "patient": r["patient_email"],
            "doctor": r["doctor_email"],
            "doctorName": r["doctor_name"],
            "doctorRegNo": r["doctor_reg_no"],
            "doctorCouncil": r["doctor_council"],
            "date": r["date"],
            "time": r["time"],
            "disease": r["disease"],
            "notes": r["notes"],
            "meds": r["meds"],
            "advice": r["advice"],
        }
        for r in rx_rows
    ]
    consultations = [
        {
            "id": a["id"],
            "doctor": a["doctor_email"],
            "doctorName": a["doctor_name"] or "",
            "doctorPhoto": a["doctor_photo"] or "",
            "patient": a["patient_email"],
            "date": a["date"],
            "time": a["time"],
            "reason": a["reason"],
            "status": a["status"],
        }
        for a in appt_rows
    ]
    return {
        "patient": serialize_user(pat_row),
        "prescriptions": prescriptions,
        "consultations": consultations,
    }


@router.put("/{email}/history")
def update_history(email: str, body: HistoryUpdateRequest, session: dict = Depends(require_user)):
    clean_email = email.strip().lower()
    if session["role"] == "admin":
        raise HTTPException(status_code=403, detail="Admins use the edit patient dialog.")
    with get_conn() as conn:
        if not _can_view_patient(conn, session, clean_email):
            raise HTTPException(status_code=403, detail="You don't have access to this profile.")
        conn.execute(
            "UPDATE users SET history = ? WHERE email = ? AND role = 'patient'",
            (body.history.strip(), clean_email),
        )
        conn.commit()
    return {"ok": True}


@router.post("/photo")
async def update_patient_photo(
    photo: UploadFile = File(...),
    session: dict = Depends(require_role("patient")),
):
    ext = Path(photo.filename or "").suffix.lower()
    if ext not in ALLOWED_IMAGE_EXTS:
        raise HTTPException(status_code=400, detail="Unsupported image format.")
    content = await photo.read()
    if not content or len(content) > 2 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="Photo must be non-empty and under 2 MB.")
    if IS_POSTGRES:
        mime = photo.content_type or "image/jpeg"
        photo_url = f"data:{mime};base64,{base64.b64encode(content).decode('ascii')}"
    else:
        filename = f"{uuid.uuid4().hex}{ext}"
        (PHOTOS_DIR / filename).write_bytes(content)
        photo_url = f"/uploads/photos/{filename}"
    with get_conn() as conn:
        conn.execute(
            "UPDATE users SET photo_url = ? WHERE email = ? AND role = 'patient'",
            (photo_url, session["email"]),
        )
        conn.commit()
    return {"photo": photo_url}
