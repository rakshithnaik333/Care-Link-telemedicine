"""Doctor listing, profile, working hours, and photo update routes."""

from __future__ import annotations

import base64
import json
import uuid
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile

from app.auth import extract_token, require_role
from app.database import IS_POSTGRES, PHOTOS_DIR, get_conn, serialize_user
from app.models import HoursModel

router = APIRouter(prefix="/api/doctors", tags=["doctors"])

ALLOWED_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp"}


@router.get("")
def list_approved_doctors(spec: Optional[str] = Query(default=None)):
    """Return all approved doctors (optionally filtered by specialty)."""
    with get_conn() as conn:
        if spec:
            rows = conn.execute(
                "SELECT * FROM users WHERE role = 'doctor' AND status = 'APPROVED' AND spec = ? ORDER BY name",
                (spec,),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM users WHERE role = 'doctor' AND status = 'APPROVED' ORDER BY name"
            ).fetchall()
    return {"doctors": [serialize_user(r) for r in rows]}


@router.get("/{email}")
def get_doctor_profile(email: str, session: Optional[dict] = Depends(extract_token)):
    if not session:
        raise HTTPException(status_code=401, detail="Authentication required.")
    clean_email = email.strip().lower()
    with get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM users WHERE email = ? AND role = 'doctor'", (clean_email,)
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Doctor not found.")
    if session["role"] == "patient" and row["status"] != "APPROVED":
        raise HTTPException(
            status_code=403,
            detail="This doctor's profile is not available until verification is approved.",
        )
    return {"doctor": serialize_user(row, include_private=(session["role"] == "admin"))}


@router.put("/hours")
def update_hours(body: HoursModel, session: dict = Depends(require_role("doctor"))):
    if not body.days or not body.start or not body.end or body.start >= body.end:
        raise HTTPException(status_code=400, detail="Choose working days and a start time before end time.")
    with get_conn() as conn:
        row = conn.execute(
            "SELECT status FROM users WHERE email = ? AND role = 'doctor'", (session["email"],)
        ).fetchone()
        if not row or row["status"] != "APPROVED":
            raise HTTPException(
                status_code=403,
                detail="Working-hour and consultation settings unlock after verification.",
            )
        conn.execute(
            "UPDATE users SET hours_json = ? WHERE email = ? AND role = 'doctor'",
            (json.dumps({"days": body.days, "start": body.start, "end": body.end}), session["email"]),
        )
        conn.commit()
    return {"ok": True}


@router.post("/photo")
async def update_doctor_photo(
    photo: UploadFile = File(...),
    session: dict = Depends(require_role("doctor")),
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
            "UPDATE users SET photo_url = ? WHERE email = ? AND role = 'doctor'",
            (photo_url, session["email"]),
        )
        conn.commit()
    return {"photo": photo_url}
