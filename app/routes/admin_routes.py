"""Admin management, doctor credential verification, and certificate viewer routes."""

from __future__ import annotations

import base64
import json
import re
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse, Response

from app.auth import require_role
from app.database import CERTS_DIR, get_conn, serialize_user, utc_now
from app.models import AdminEditApptRequest, AdminEditUserRequest, AdminVerifyRequest

router = APIRouter(prefix="/api/admin", tags=["admin"])
REG_NO_PATTERN = re.compile(r"^[A-Z]{3}[0-9]{5,6}$")


@router.get("/overview")
def admin_overview(session: dict = Depends(require_role("admin"))):
    with get_conn() as conn:
        doc_rows = conn.execute(
            "SELECT * FROM users WHERE role = 'doctor' ORDER BY created_at DESC"
        ).fetchall()
        pat_rows = conn.execute(
            "SELECT * FROM users WHERE role = 'patient' ORDER BY created_at DESC"
        ).fetchall()
        appt_rows = conn.execute(
            """
            SELECT a.*, d.name AS doctor_name, p.name AS patient_name
            FROM appointments a
            LEFT JOIN users d ON d.email = a.doctor_email AND d.role = 'doctor'
            LEFT JOIN users p ON p.email = a.patient_email AND p.role = 'patient'
            ORDER BY a.date DESC, a.time DESC
            """
        ).fetchall()

    return {
        "doctors": [serialize_user(r, include_private=True) for r in doc_rows],
        "patients": [serialize_user(r, include_private=True) for r in pat_rows],
        "appointments": [
            {
                "id": a["id"],
                "doctor": a["doctor_email"],
                "doctorName": a["doctor_name"] or a["doctor_email"],
                "patient": a["patient_email"],
                "patientName": a["patient_name"] or a["patient_email"],
                "date": a["date"],
                "time": a["time"],
                "reason": a["reason"],
                "status": a["status"],
            }
            for a in appt_rows
        ],
    }


@router.patch("/doctors/{email}/verify")
def verify_doctor(
    email: str,
    body: AdminVerifyRequest,
    session: dict = Depends(require_role("admin")),
):
    status_val = body.status.strip().upper()
    if status_val not in ("APPROVED", "REJECTED", "PENDING"):
        raise HTTPException(status_code=400, detail="Invalid verification status.")
    clean_email = email.strip().lower()
    with get_conn() as conn:
        cur = conn.execute(
            "UPDATE users SET status = ?, reviewed_at = ? WHERE email = ? AND role = 'doctor'",
            (status_val, utc_now(), clean_email),
        )
        conn.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Doctor not found.")
    return {"email": clean_email, "status": status_val}


@router.get("/doctors/{email}/certificate")
def get_doctor_certificate(email: str, session: dict = Depends(require_role("admin"))):
    clean_email = email.strip().lower()
    with get_conn() as conn:
        row = conn.execute(
            "SELECT cert_path, cert_name, cert_mime, cert_data FROM users WHERE email = ? AND role = 'doctor'",
            (clean_email,),
        ).fetchone()
    if not row or (not row["cert_path"] and not row["cert_data"]):
        raise HTTPException(status_code=404, detail="No medical certificate file was uploaded for this record.")
    if row["cert_path"]:
        file_path = CERTS_DIR / row["cert_path"]
        if file_path.exists():
            return FileResponse(
                path=file_path,
                media_type=row["cert_mime"] or "application/octet-stream",
                filename=row["cert_name"] or row["cert_path"],
            )
    if row["cert_data"]:
        raw = base64.b64decode(row["cert_data"])
        return Response(
            content=raw,
            media_type=row["cert_mime"] or "application/octet-stream",
        )
    raise HTTPException(status_code=404, detail="Certificate file missing.")


@router.put("/users/{role}/{email}")
def admin_edit_user(
    role: str,
    email: str,
    body: AdminEditUserRequest,
    session: dict = Depends(require_role("admin")),
):
    role = role.strip().lower()
    clean_email = email.strip().lower()
    if role not in ("doctor", "patient"):
        raise HTTPException(status_code=400, detail="Invalid role.")

    with get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM users WHERE email = ? AND role = ?", (clean_email, role)
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="User not found.")

        if role == "doctor":
            new_reg = (body.regNo or row["reg_no"] or "").strip().upper()
            new_council = (body.council or row["council"] or "").strip()
            if not REG_NO_PATTERN.match(new_reg):
                raise HTTPException(
                    status_code=400,
                    detail="Invalid Registration Number. Use 3 uppercase letters followed by 5 or 6 digits.",
                )
            clash = conn.execute(
                """
                SELECT 1 FROM users
                WHERE role = 'doctor' AND email != ? AND council = ? AND UPPER(reg_no) = ?
                """,
                (clean_email, new_council, new_reg),
            ).fetchone()
            if clash:
                raise HTTPException(
                    status_code=409,
                    detail="That registration number is already used under this council.",
                )
            hours_json = (
                json.dumps({"days": body.hours.days, "start": body.hours.start, "end": body.hours.end})
                if body.hours
                else row["hours_json"]
            )
            old_key = f"{row['name']}|{row['council']}|{row['reg_no']}"
            new_key = f"{body.name.strip()}|{new_council}|{new_reg}"
            next_status = "PENDING" if old_key != new_key else row["status"]
            next_reviewed = "" if old_key != new_key else row["reviewed_at"]

            conn.execute(
                """
                UPDATE users
                SET name = ?, qual = ?, spec = ?, degree = ?, council = ?, reg_no = ?, exp = ?,
                    hours_json = ?, status = ?, reviewed_at = ?
                WHERE email = ? AND role = 'doctor'
                """,
                (
                    body.name.strip(),
                    body.qual or row["qual"],
                    body.spec or row["spec"],
                    body.degree or row["degree"],
                    new_council,
                    new_reg,
                    body.exp if body.exp is not None else row["exp"],
                    hours_json,
                    next_status,
                    next_reviewed,
                    clean_email,
                ),
            )
        else:
            conn.execute(
                """
                UPDATE users
                SET name = ?, phone = ?, age = ?, history = ?
                WHERE email = ? AND role = 'patient'
                """,
                (
                    body.name.strip(),
                    body.phone if body.phone is not None else row["phone"],
                    body.age if body.age is not None else row["age"],
                    body.history if body.history is not None else row["history"],
                    clean_email,
                ),
            )
        conn.commit()
    return {"ok": True}


@router.delete("/users/{role}/{email}")
def admin_delete_user(role: str, email: str, session: dict = Depends(require_role("admin"))):
    role = role.strip().lower()
    clean_email = email.strip().lower()
    with get_conn() as conn:
        conn.execute("DELETE FROM users WHERE email = ? AND role = ?", (clean_email, role))
        if role == "doctor":
            conn.execute("DELETE FROM appointments WHERE doctor_email = ?", (clean_email,))
        elif role == "patient":
            conn.execute("DELETE FROM appointments WHERE patient_email = ?", (clean_email,))
            conn.execute("DELETE FROM prescriptions WHERE patient_email = ?", (clean_email,))
        conn.commit()
    return {"ok": True}


@router.delete("/patients/{email}/history")
def admin_clear_patient_history(email: str, session: dict = Depends(require_role("admin"))):
    clean_email = email.strip().lower()
    with get_conn() as conn:
        conn.execute("UPDATE users SET history = '' WHERE email = ? AND role = 'patient'", (clean_email,))
        conn.execute("DELETE FROM prescriptions WHERE patient_email = ?", (clean_email,))
        conn.commit()
    return {"ok": True}


@router.delete("/prescriptions/{rx_id}")
def admin_delete_prescription(rx_id: str, session: dict = Depends(require_role("admin"))):
    with get_conn() as conn:
        conn.execute("DELETE FROM prescriptions WHERE id = ?", (rx_id,))
        conn.commit()
    return {"ok": True}


@router.put("/appointments/{appt_id}")
def admin_edit_appointment(
    appt_id: str,
    body: AdminEditApptRequest,
    session: dict = Depends(require_role("admin")),
):
    with get_conn() as conn:
        conn.execute(
            "UPDATE appointments SET date = ?, time = ?, status = ? WHERE id = ?",
            (body.date, body.time, body.status, appt_id),
        )
        conn.commit()
    return {"ok": True}


@router.delete("/appointments/{appt_id}")
def admin_delete_appointment(appt_id: str, session: dict = Depends(require_role("admin"))):
    with get_conn() as conn:
        conn.execute("DELETE FROM appointments WHERE id = ?", (appt_id,))
        conn.execute("DELETE FROM prescriptions WHERE appt_id = ?", (appt_id,))
        conn.commit()
    return {"ok": True}
