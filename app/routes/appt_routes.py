"""Appointment booking, status updates, prescriptions, and call authorization routes."""

from __future__ import annotations

import secrets
import time
from fastapi import APIRouter, Depends, HTTPException, Query

from app.auth import require_role, require_user
from app.database import get_conn, utc_now
from app.models import BookAppointmentRequest, PrescriptionRequest, StatusUpdateRequest

router = APIRouter(prefix="/api/appointments", tags=["appointments"])


def _new_room() -> str:
    return f"CareLink-{secrets.token_hex(4)}{int(time.time())}"


@router.get("")
def list_my_appointments(session: dict = Depends(require_user)):
    role = session["role"]
    email = session["email"]
    with get_conn() as conn:
        if role == "patient":
            rows = conn.execute(
                """
                SELECT a.*, u.name AS doctor_name, u.photo_url AS doctor_photo, u.status AS doctor_status
                FROM appointments a
                LEFT JOIN users u ON u.email = a.doctor_email AND u.role = 'doctor'
                WHERE a.patient_email = ?
                ORDER BY a.date ASC, a.time ASC
                """,
                (email,),
            ).fetchall()
        elif role == "doctor":
            rows = conn.execute(
                """
                SELECT a.*, u.name AS patient_name, u.photo_url AS patient_photo, u.age AS patient_age
                FROM appointments a
                LEFT JOIN users u ON u.email = a.patient_email AND u.role = 'patient'
                WHERE a.doctor_email = ?
                ORDER BY a.date ASC, a.time ASC
                """,
                (email,),
            ).fetchall()
        else:
            rows = []

    appts = []
    for r in rows:
        item = {
            "id": r["id"],
            "doctor": r["doctor_email"],
            "patient": r["patient_email"],
            "date": r["date"],
            "time": r["time"],
            "reason": r["reason"],
            "status": r["status"],
            "room": r["room"],
        }
        if role == "patient":
            item["doctorName"] = r["doctor_name"] or ""
            item["doctorPhoto"] = r["doctor_photo"] or ""
            item["doctorStatus"] = r["doctor_status"] or ""
        elif role == "doctor":
            item["patientName"] = r["patient_name"] or ""
            item["patientPhoto"] = r["patient_photo"] or ""
            item["patientAge"] = r["patient_age"] or 0
        appts.append(item)
    return {"appointments": appts}


@router.get("/slots")
def get_taken_slots(
    doctor: str = Query(...),
    date: str = Query(...),
    session: dict = Depends(require_user),
):
    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT time FROM appointments
            WHERE doctor_email = ? AND date = ? AND status IN ('pending', 'confirmed')
            """,
            (doctor.strip().lower(), date.strip()),
        ).fetchall()
    return {"taken": [r["time"] for r in rows]}


@router.post("")
def book_appointment(body: BookAppointmentRequest, session: dict = Depends(require_role("patient"))):
    doc_email = body.doctor.strip().lower()
    with get_conn() as conn:
        doc = conn.execute(
            "SELECT status FROM users WHERE email = ? AND role = 'doctor'", (doc_email,)
        ).fetchone()
        if not doc or doc["status"] != "APPROVED":
            raise HTTPException(status_code=403, detail="This doctor is not currently verified for bookings.")

        clash = conn.execute(
            """
            SELECT 1 FROM appointments
            WHERE doctor_email = ? AND date = ? AND time = ? AND status IN ('pending', 'confirmed')
            """,
            (doc_email, body.date, body.time),
        ).fetchone()
        if clash:
            raise HTTPException(status_code=409, detail="This time slot is already booked.")

        appt_id = f"a{int(time.time() * 1000)}{secrets.token_hex(2)}"
        conn.execute(
            """
            INSERT INTO appointments (id, doctor_email, patient_email, date, time, reason, status, room, created_at)
            VALUES (?, ?, ?, ?, ?, ?, 'pending', '', ?)
            """,
            (appt_id, doc_email, session["email"], body.date, body.time, body.reason.strip(), utc_now()),
        )
        conn.commit()
    return {"id": appt_id, "status": "pending"}


@router.patch("/{appt_id}/status")
def update_appointment_status(
    appt_id: str,
    body: StatusUpdateRequest,
    session: dict = Depends(require_user),
):
    new_status = body.status.strip().lower()
    role = session["role"]
    with get_conn() as conn:
        appt = conn.execute("SELECT * FROM appointments WHERE id = ?", (appt_id,)).fetchone()
        if not appt:
            raise HTTPException(status_code=404, detail="Appointment not found.")

        if role == "doctor":
            doc = conn.execute(
                "SELECT status FROM users WHERE email = ? AND role = 'doctor'", (session["email"],)
            ).fetchone()
            if not doc or doc["status"] != "APPROVED":
                raise HTTPException(status_code=403, detail="Your doctor account is not approved yet.")
            if appt["doctor_email"] != session["email"]:
                raise HTTPException(status_code=403, detail="Not your appointment.")
            if new_status not in ("confirmed", "declined"):
                raise HTTPException(status_code=400, detail="Invalid status transition for doctor.")
        elif role == "patient":
            if appt["patient_email"] != session["email"] or new_status != "cancelled":
                raise HTTPException(status_code=403, detail="Patients can only cancel their own appointments.")
        else:
            raise HTTPException(status_code=403, detail="Forbidden.")

        room = appt["room"] or (_new_room() if new_status == "confirmed" else "")
        conn.execute(
            "UPDATE appointments SET status = ?, room = ? WHERE id = ?",
            (new_status, room, appt_id),
        )
        conn.commit()
    return {"id": appt_id, "status": new_status, "room": room}


@router.get("/{appt_id}/rx")
def get_prescription_form_data(appt_id: str, session: dict = Depends(require_role("doctor"))):
    with get_conn() as conn:
        doc = conn.execute(
            "SELECT * FROM users WHERE email = ? AND role = 'doctor'", (session["email"],)
        ).fetchone()
        if not doc or doc["status"] != "APPROVED":
            raise HTTPException(status_code=403, detail="Your medical credentials are under Admin verification.")
        appt = conn.execute("SELECT * FROM appointments WHERE id = ?", (appt_id,)).fetchone()
        if not appt or appt["doctor_email"] != session["email"]:
            raise HTTPException(status_code=404, detail="Appointment not found.")
        pat = conn.execute(
            "SELECT name, email, age FROM users WHERE email = ? AND role = 'patient'",
            (appt["patient_email"],),
        ).fetchone()
        rx = conn.execute("SELECT * FROM prescriptions WHERE appt_id = ?", (appt_id,)).fetchone()

    return {
        "appointment": dict(appt),
        "patient": dict(pat) if pat else {"name": "Patient", "email": appt["patient_email"]},
        "doctor": {
            "name": doc["name"],
            "regNo": doc["reg_no"],
            "council": doc["council"],
        },
        "prescription": {
            "id": rx["id"],
            "disease": rx["disease"],
            "notes": rx["notes"],
            "meds": rx["meds"],
            "advice": rx["advice"],
        } if rx else None,
    }


@router.post("/{appt_id}/rx")
def save_prescription(
    appt_id: str,
    body: PrescriptionRequest,
    session: dict = Depends(require_role("doctor")),
):
    with get_conn() as conn:
        doc = conn.execute(
            "SELECT * FROM users WHERE email = ? AND role = 'doctor'", (session["email"],)
        ).fetchone()
        if not doc or doc["status"] != "APPROVED":
            raise HTTPException(status_code=403, detail="Your medical credentials are under Admin verification.")
        appt = conn.execute("SELECT * FROM appointments WHERE id = ?", (appt_id,)).fetchone()
        if not appt or appt["doctor_email"] != session["email"]:
            raise HTTPException(status_code=404, detail="Appointment not found.")

        existing = conn.execute("SELECT id FROM prescriptions WHERE appt_id = ?", (appt_id,)).fetchone()
        if existing:
            conn.execute(
                """
                UPDATE prescriptions
                SET disease = ?, notes = ?, meds = ?, advice = ?,
                    doctor_name = ?, doctor_reg_no = ?, doctor_council = ?
                WHERE appt_id = ?
                """,
                (
                    body.disease.strip(), body.notes.strip(), body.meds.strip(), body.advice.strip(),
                    doc["name"], doc["reg_no"], doc["council"], appt_id,
                ),
            )
            rx_id = existing["id"]
        else:
            rx_id = f"r{int(time.time() * 1000)}{secrets.token_hex(2)}"
            conn.execute(
                """
                INSERT INTO prescriptions (
                    id, appt_id, patient_email, doctor_email, doctor_name, doctor_reg_no, doctor_council,
                    date, time, disease, notes, meds, advice, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    rx_id, appt_id, appt["patient_email"], appt["doctor_email"],
                    doc["name"], doc["reg_no"], doc["council"],
                    appt["date"], appt["time"],
                    body.disease.strip(), body.notes.strip(), body.meds.strip(), body.advice.strip(),
                    utc_now(),
                ),
            )

        conn.execute("UPDATE appointments SET status = 'completed' WHERE id = ?", (appt_id,))
        conn.commit()
    return {"id": rx_id, "status": "completed"}


@router.get("/{appt_id}/call")
def authorize_call(appt_id: str, session: dict = Depends(require_user)):
    with get_conn() as conn:
        appt = conn.execute("SELECT * FROM appointments WHERE id = ?", (appt_id,)).fetchone()
        if not appt or appt["status"] != "confirmed":
            raise HTTPException(status_code=403, detail="You can't join this call.")
        doc = conn.execute(
            "SELECT name, photo_url, status FROM users WHERE email = ? AND role = 'doctor'",
            (appt["doctor_email"],),
        ).fetchone()
        if not doc or doc["status"] != "APPROVED":
            raise HTTPException(status_code=403, detail="You can't join this call.")

        role = session["role"]
        if role == "patient" and appt["patient_email"] == session["email"]:
            other = {"name": doc["name"], "photo": doc["photo_url"] or ""}
        elif role == "doctor" and appt["doctor_email"] == session["email"]:
            pat = conn.execute(
                "SELECT name, photo_url FROM users WHERE email = ? AND role = 'patient'",
                (appt["patient_email"],),
            ).fetchone()
            other = {"name": pat["name"] if pat else "Patient", "photo": (pat["photo_url"] or "") if pat else ""}
        else:
            raise HTTPException(status_code=403, detail="You can't join this call.")

    return {
        "appointment": {
            "id": appt["id"],
            "date": appt["date"],
            "time": appt["time"],
            "room": appt["room"] or f"CareLink-{appt['id']}",
        },
        "otherUser": other,
    }
