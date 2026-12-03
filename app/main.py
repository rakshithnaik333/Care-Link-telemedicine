"""CareLink Telemedicine FastAPI application & WebRTC WebSocket signaling server."""

from __future__ import annotations

import os
from collections import defaultdict
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Dict, Set

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from app.database import PHOTOS_DIR, init_db
from app.routes import admin_routes, appt_routes, auth_routes, doctor_routes, hospital_routes, patient_routes

BASE_DIR = Path(__file__).resolve().parent.parent
STATIC_DIR = BASE_DIR / "static"


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()
    STATIC_DIR.mkdir(parents=True, exist_ok=True)
    yield


app = FastAPI(title="CareLink Telemedicine", lifespan=lifespan)

app.include_router(auth_routes.router)
app.include_router(doctor_routes.router)
app.include_router(patient_routes.router)
app.include_router(appt_routes.router)
app.include_router(admin_routes.router)
app.include_router(hospital_routes.router)

PHOTOS_DIR.mkdir(parents=True, exist_ok=True)
STATIC_DIR.mkdir(parents=True, exist_ok=True)

app.mount("/uploads/photos", StaticFiles(directory=PHOTOS_DIR), name="photos")
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

# In-memory WebSocket room registry for WebRTC signaling
rooms: Dict[str, Set[WebSocket]] = defaultdict(set)


@app.websocket("/ws/{room_id}")
async def webrtc_signaling(websocket: WebSocket, room_id: str):
    """Relay WebRTC signaling messages (hello, offer, answer, ice) between peers in a room."""
    await websocket.accept()
    rooms[room_id].add(websocket)
    try:
        while True:
            data = await websocket.receive_text()
            for peer in list(rooms[room_id]):
                if peer is not websocket:
                    try:
                        await peer.send_text(data)
                    except Exception:
                        rooms[room_id].discard(peer)
    except WebSocketDisconnect:
        rooms[room_id].discard(websocket)
        if not rooms[room_id]:
            rooms.pop(room_id, None)


@app.get("/health")
def health_check():
    return {"status": "ok"}


@app.get("/api/webrtc/ice")
def get_ice_servers():
    servers = [{"urls": "stun:stun.l.google.com:19302"}]
    turn_url = os.environ.get("TURN_URL", "").strip()
    if turn_url:
        entry = {"urls": turn_url}
        if os.environ.get("TURN_USERNAME"):
            entry["username"] = os.environ["TURN_USERNAME"]
        if os.environ.get("TURN_CREDENTIAL"):
            entry["credential"] = os.environ["TURN_CREDENTIAL"]
        servers.append(entry)
    return {"iceServers": servers}


@app.get("/")
def serve_index():
    return FileResponse(STATIC_DIR / "index.html")
