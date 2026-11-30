"""Authentication, password hashing, and signed session token helpers."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from typing import Optional

from fastapi import Cookie, Depends, Header, HTTPException, status

SECRET_KEY = os.environ.get("CARELINK_SECRET", "carelink-dev-secret-change-in-prod")
TOKEN_TTL_SECONDS = 60 * 60 * 24 * 7  # 7 days


def hash_password(password: str, salt: Optional[str] = None) -> str:
    """Hash a password using PBKDF2-HMAC-SHA256 with a random 16-byte salt."""
    if salt is None:
        salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 120_000)
    return f"{salt}${dk.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    """Verify a plaintext password against a stored salt$hex hash."""
    if "$" not in stored_hash:
        return False
    salt, _ = stored_hash.split("$", 1)
    expected = hash_password(password, salt)
    return hmac.compare_digest(expected, stored_hash)


def create_token(email: str, role: str) -> str:
    """Create an HMAC-SHA256 signed session token."""
    payload = {
        "email": email.lower(),
        "role": role,
        "exp": int(time.time()) + TOKEN_TTL_SECONDS,
    }
    data = base64.urlsafe_b64encode(json.dumps(payload, separators=(",", ":")).encode("utf-8")).decode("ascii")
    sig = hmac.new(SECRET_KEY.encode("utf-8"), data.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{data}.{sig}"


def decode_token(token: str) -> Optional[dict]:
    """Validate and decode a signed session token."""
    try:
        data, sig = token.split(".", 1)
        expected_sig = hmac.new(SECRET_KEY.encode("utf-8"), data.encode("ascii"), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, expected_sig):
            return None
        payload = json.loads(base64.urlsafe_b64decode(data.encode("ascii")).decode("utf-8"))
        if payload.get("exp", 0) < int(time.time()):
            return None
        return payload
    except Exception:
        return None


def extract_token(
    authorization: Optional[str] = Header(default=None),
    carelink_token: Optional[str] = Cookie(default=None),
) -> Optional[dict]:
    """Extract and verify token from Authorization Bearer header or cookie."""
    token = None
    if authorization and authorization.lower().startswith("bearer "):
        token = authorization[7:].strip()
    elif carelink_token:
        token = carelink_token
    if not token:
        return None
    return decode_token(token)


def require_user(session: Optional[dict] = Depends(extract_token)) -> dict:
    """Dependency requiring an authenticated user."""
    if not session:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Authentication required.")
    return session


def require_role(*roles: str):
    """Dependency factory requiring one of the specified roles."""
    def _checker(session: dict = Depends(require_user)) -> dict:
        if session.get("role") not in roles:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Insufficient permissions.")
        return session
    return _checker
