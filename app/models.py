"""Pydantic request models for CareLink API."""

from __future__ import annotations

from typing import List, Optional
from pydantic import BaseModel, Field


class LoginRequest(BaseModel):
    role: str
    email: str
    password: str


class HoursModel(BaseModel):
    days: List[int]
    start: str
    end: str


class BookAppointmentRequest(BaseModel):
    doctor: str
    date: str
    time: str
    reason: str = Field(min_length=1)


class StatusUpdateRequest(BaseModel):
    status: str


class PrescriptionRequest(BaseModel):
    disease: str = Field(min_length=1)
    notes: str = ""
    meds: str = Field(min_length=1)
    advice: str = ""


class HistoryUpdateRequest(BaseModel):
    history: str = ""


class AdminVerifyRequest(BaseModel):
    status: str


class AdminEditUserRequest(BaseModel):
    name: str = Field(min_length=1)
    # Patient fields
    phone: Optional[str] = None
    age: Optional[int] = None
    history: Optional[str] = None
    # Doctor fields
    qual: Optional[str] = None
    spec: Optional[str] = None
    degree: Optional[str] = None
    council: Optional[str] = None
    regNo: Optional[str] = None
    exp: Optional[int] = None
    hours: Optional[HoursModel] = None


class AdminEditApptRequest(BaseModel):
    date: str
    time: str
    status: str
