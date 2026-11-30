# CareLink Telemedicine

A full-stack telemedicine web application built with **Python (FastAPI + SQLite + WebSockets)** and a modular **HTML/CSS/ES-Module** frontend.

## Features
- **Multi-role Authentication:** Patient, Doctor, and Admin accounts with PBKDF2-SHA256 password hashing and HMAC-signed session tokens.
- **Doctor Credential Verification:** Doctors upload profile photos and medical certificates (`.jpg`, `.png`, `.pdf`) stored on disk; Admins review and approve/reject credentials in a dedicated verification table.
- **Appointment Scheduling:** Real-time 30-minute slot availability based on each doctor's working days and hours.
- **WebRTC Video Consultations:** Cross-device WebSocket signaling (`/ws/{room_id}`), same-browser `BroadcastChannel` fallback, and manual SDP code exchange fallback.
- **Medical History & Printable Prescriptions:** Doctors write/edit prescriptions after consultations; patients can view and print/save prescriptions as PDF.
- **6-Language Support:** English, Tamil, Telugu, Hindi, Kannada, and Malayalam.

## Running Locally

```powershell
cd C:\Users\Rakshith\.gemini\antigravity\scratch\carelink
.\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload
```

Then open: `http://127.0.0.1:8000`

## Deploying for Real-Time Users

CareLink uses **HTTPS** (required by browsers for camera/microphone access on non-localhost domains) and **WebSockets** (`/ws/{room_id}`).

### Option 1: Deploy to Render (Recommended — includes `render.yaml`)
1. Push this `carelink` folder to a GitHub repository.
2. In [Render](https://render.com), click **New → Blueprint** and select your repo.
3. Render automatically reads `render.yaml`, provisions a persistent disk at `/var/data` (for `carelink.db` and `uploads/`), sets `CARELINK_SECRET`, and exposes an HTTPS + WSS URL.

### Option 2: Deploy with Docker (Railway, Fly.io, or VPS)
```bash
docker build -t carelink .
docker run -d -p 8000:8000 \
  -e CARELINK_SECRET="your-long-random-secret" \
  -e CARELINK_DATA_DIR="/var/data" \
  -v carelink_data:/var/data \
  carelink
```

### Environment Variables
See `.env.example` for all supported variables (`CARELINK_SECRET`, `CARELINK_DATA_DIR`, and optional `TURN_URL`, `TURN_USERNAME`, `TURN_CREDENTIAL` for WebRTC across strict firewalls).

## Demo Accounts
- **Admin:** `admin@carelink.local` / `admin123`
- **Doctor:** `ananya@demo.local` / `doctor123` (also `imran@demo.local`, `meera@demo.local`)
- **Patient:** `patient@demo.local` / `patient123`
