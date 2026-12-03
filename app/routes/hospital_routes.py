"""Nearby hospital search and geocoding routes backed by OpenStreetMap sources."""

from __future__ import annotations

import json
import math
import re
import threading
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Any, Dict, List, Optional, Tuple

from fastapi import APIRouter, HTTPException, Query

router = APIRouter(prefix="/api/hospitals", tags=["hospitals"])

USER_AGENT = "CareLinkTelemedicine/1.0 (https://github.com/rakshithnaik333/Care-Link-telemedicine)"
CACHE_TTL_SECONDS = 900
CACHE_MAX_ENTRIES = 200

_cache_lock = threading.Lock()
_nearby_cache: Dict[Tuple[float, float, int, bool], Tuple[float, Dict[str, Any]]] = {}
_geocode_cache: Dict[str, Tuple[float, List[Dict[str, Any]]]] = {}
_nominatim_lock = threading.Lock()
_last_nominatim_ts = 0.0

EXCLUDED_WORDS = (
    "veterinary",
    "veternary",
    "animal",
    "pet clinic",
    "bus stop",
    "bus stand",
    "parking",
    "atm",
    "medical store",
    "pharmacy",
    "chemist",
    "hostel",
    "quarters",
)
HOSPITAL_WORDS = ("hospital", "medical centre", "medical center", "infirmary", "nursing home")
CLINIC_WORDS = ("clinic", "polyclinic", "dispensary", "health centre", "health center", "phc", "chc")


def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    rad = math.radians
    d_lat = rad(lat2 - lat1)
    d_lon = rad(lon2 - lon1)
    a = (
        math.sin(d_lat / 2) ** 2
        + math.cos(rad(lat1)) * math.cos(rad(lat2)) * math.sin(d_lon / 2) ** 2
    )
    return 6371.0 * 2.0 * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))


def _fetch_json(url: str, data: Optional[bytes] = None, timeout: int = 8, extra_headers: Optional[Dict[str, str]] = None) -> Any:
    headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    if extra_headers:
        headers.update(extra_headers)
    req = urllib.request.Request(url, data=data, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _nominatim_get(url: str, timeout: int = 8) -> Any:
    """Respect Nominatim's 1 req/sec guideline across concurrent requests."""
    global _last_nominatim_ts
    with _nominatim_lock:
        wait = 1.05 - (time.monotonic() - _last_nominatim_ts)
        if wait > 0:
            time.sleep(wait)
        try:
            return _fetch_json(url, timeout=timeout)
        finally:
            _last_nominatim_ts = time.monotonic()


def _prune_cache(cache: Dict[Any, Tuple[float, Any]]) -> None:
    now = time.monotonic()
    expired = [k for k, (ts, _) in cache.items() if now - ts > CACHE_TTL_SECONDS]
    for k in expired:
        cache.pop(k, None)
    while len(cache) > CACHE_MAX_ENTRIES:
        oldest = min(cache.items(), key=lambda item: item[1][0])[0]
        cache.pop(oldest, None)


def _classify_facility(name: str, osm_key: str, osm_val: str, include_clinics: bool) -> Optional[str]:
    low_name = name.lower()
    low_val = osm_val.lower()
    if any(bad in low_name for bad in EXCLUDED_WORDS) or low_val in ("veterinary", "pharmacy", "college", "university", "bus_stop", "parking"):
        return None
    if low_val == "hospital" or (osm_key == "healthcare" and low_val == "hospital"):
        return "hospital"
    if any(w in low_name for w in HOSPITAL_WORDS) and low_val in ("", "hospital", "yes", "building", "healthcare", "clinic", "centre"):
        return "hospital"
    if include_clinics:
        if low_val in ("clinic", "doctors", "centre") or osm_key == "healthcare":
            return "clinic"
        if any(w in low_name for w in CLINIC_WORDS):
            return "clinic"
    return None


def _format_nominatim_address(addr: Dict[str, Any], display_name: str, name: str) -> str:
    keys = ("house_number", "road", "neighbourhood", "suburb", "quarter", "town", "city", "state_district", "state", "postcode")
    parts: List[str] = []
    for k in keys:
        val = str(addr.get(k) or "").strip()
        if val and val not in parts and val.lower() != name.lower():
            parts.append(val)
    if parts:
        return ", ".join(parts)
    chunks = [c.strip() for c in display_name.split(",") if c.strip() and c.strip().lower() != name.lower()]
    return ", ".join(chunks[:4])


def _format_photon_address(props: Dict[str, Any]) -> str:
    parts: List[str] = []
    for k in ("housenumber", "street", "district", "locality", "city", "state", "postcode"):
        val = str(props.get(k) or "").strip()
        if val and val not in parts:
            parts.append(val)
    return ", ".join(parts)


def _format_osm_tags_address(tags: Dict[str, Any]) -> str:
    keys = ("addr:housenumber", "addr:street", "addr:suburb", "addr:city", "addr:district", "addr:state", "addr:postcode")
    parts = [str(tags[k]).strip() for k in keys if tags.get(k)]
    return ", ".join(parts) if parts else str(tags.get("addr:full") or "").strip()


def _query_arcgis(lat: float, lon: float, radius_m: int, include_clinics: bool) -> List[Dict[str, Any]]:
    categories = "Hospital,Medical Clinic" if include_clinics else "Hospital"
    params = urllib.parse.urlencode({
        "f": "json",
        "category": categories,
        "location": f"{lon:.6f},{lat:.6f}",
        "distance": str(radius_m),
        "maxLocations": "50",
        "outFields": "PlaceName,Place_addr,Phone,URL,Type",
    })
    data = _fetch_json(
        f"https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?{params}",
        timeout=7,
    )
    results: List[Dict[str, Any]] = []
    for idx, cand in enumerate(data.get("candidates") or []):
        loc = cand.get("location") or {}
        if loc.get("x") is None or loc.get("y") is None:
            continue
        attrs = cand.get("attributes") or {}
        name = str(attrs.get("PlaceName") or cand.get("address") or "").strip()
        if not name or any(bad in name.lower() for bad in EXCLUDED_WORDS):
            continue
        type_str = str(attrs.get("Type") or "")
        is_clinic = "clinic" in type_str.lower() or ("clinic" in name.lower() and "hospital" not in name.lower())
        kind = "clinic" if is_clinic else "hospital"
        if not include_clinics and kind != "hospital":
            continue
        results.append({
            "id": f"arc-{idx}-{round(float(loc['y']), 5)}-{round(float(loc['x']), 5)}",
            "name": name,
            "kind": kind,
            "lat": float(loc["y"]),
            "lon": float(loc["x"]),
            "address": str(attrs.get("Place_addr") or "").strip(),
            "phone": str(attrs.get("Phone") or "").strip(),
            "emergency": False,
            "website": str(attrs.get("URL") or "").strip(),
            "source": "ArcGIS Places",
        })
    return results


def _query_nominatim(lat: float, lon: float, radius_m: int, include_clinics: bool) -> List[Dict[str, Any]]:
    lat_delta = radius_m / 111320.0
    lon_delta = radius_m / (111320.0 * max(0.2, math.cos(math.radians(lat))))
    viewbox = f"{lon - lon_delta:.5f},{lat + lat_delta:.5f},{lon + lon_delta:.5f},{lat - lat_delta:.5f}"

    queries = ["hospital"]
    if include_clinics:
        queries.append("clinic")

    results: List[Dict[str, Any]] = []
    for q in queries:
        params = urllib.parse.urlencode({
            "format": "jsonv2",
            "q": q,
            "viewbox": viewbox,
            "bounded": "1",
            "limit": "40",
            "addressdetails": "1",
            "extratags": "1",
        })
        rows = _nominatim_get(f"https://nominatim.openstreetmap.org/search?{params}", timeout=4)
        for item in rows if isinstance(rows, list) else []:
            try:
                ilat = float(item["lat"])
                ilon = float(item["lon"])
            except (KeyError, TypeError, ValueError):
                continue
            name = str(item.get("name") or "").strip()
            if not name:
                name = str(item.get("display_name") or "").split(",")[0].strip() or "Hospital"
            kind = _classify_facility(name, str(item.get("category") or ""), str(item.get("type") or ""), include_clinics)
            if not kind:
                continue
            extratags = item.get("extratags") or {}
            phone = str(extratags.get("phone") or extratags.get("contact:phone") or "").strip()
            results.append({
                "id": f"nom-{item.get('osm_type', 'n')}-{item.get('osm_id', item.get('place_id', ''))}",
                "name": name,
                "kind": kind,
                "lat": ilat,
                "lon": ilon,
                "address": _format_nominatim_address(item.get("address") or {}, str(item.get("display_name") or ""), name),
                "phone": phone,
                "emergency": str(extratags.get("emergency") or "").lower() == "yes",
                "website": str(extratags.get("website") or extratags.get("contact:website") or "").strip(),
                "source": "OpenStreetMap Nominatim",
            })
        if len(results) >= 12 and q == "hospital":
            # Avoid extra rate-limited call if Nominatim already returned plenty of hospitals
            break
    return results


def _query_photon(lat: float, lon: float, radius_m: int, include_clinics: bool) -> List[Dict[str, Any]]:
    terms = ["hospital", "clinic"] if include_clinics else ["hospital"]
    results: List[Dict[str, Any]] = []
    for term in terms:
        params = urllib.parse.urlencode({
            "q": term,
            "lat": f"{lat:.6f}",
            "lon": f"{lon:.6f}",
            "limit": "35",
        })
        data = _fetch_json(f"https://photon.komoot.io/api?{params}", timeout=4)
        for feat in data.get("features") or []:
            coords = (feat.get("geometry") or {}).get("coordinates") or []
            if len(coords) < 2:
                continue
            ilon, ilat = float(coords[0]), float(coords[1])
            props = feat.get("properties") or {}
            name = str(props.get("name") or "").strip()
            if not name:
                continue
            kind = _classify_facility(name, str(props.get("osm_key") or ""), str(props.get("osm_value") or ""), include_clinics)
            if not kind:
                continue
            results.append({
                "id": f"pho-{props.get('osm_type', 'N')}-{props.get('osm_id', '')}",
                "name": name,
                "kind": kind,
                "lat": ilat,
                "lon": ilon,
                "address": _format_photon_address(props),
                "phone": "",
                "emergency": False,
                "website": "",
                "source": "Komoot Photon",
            })
    return results


def _query_overpass(lat: float, lon: float, radius_m: int, include_clinics: bool) -> List[Dict[str, Any]]:
    lat_delta = radius_m / 111320.0
    lon_delta = radius_m / (111320.0 * max(0.2, math.cos(math.radians(lat))))
    bbox = f"{lat - lat_delta:.5f},{lon - lon_delta:.5f},{lat + lat_delta:.5f},{lon + lon_delta:.5f}"
    clinic_part = "nwr[amenity=clinic];nwr[healthcare=clinic];nwr[healthcare=centre];" if include_clinics else ""
    query = (
        f"[out:json][timeout:8][bbox:{bbox}];"
        f"(nwr[amenity=hospital];nwr[healthcare=hospital];{clinic_part});"
        "out center tags;"
    ).encode("utf-8")

    endpoints = (
        "https://overpass-api.de/api/interpreter",
        "https://overpass.private.coffee/api/interpreter",
    )
    last_err: Optional[Exception] = None
    for ep in endpoints:
        try:
            data = _fetch_json(
                ep,
                data=query,
                timeout=9,
                extra_headers={"Content-Type": "text/plain;charset=UTF-8"},
            )
            items: List[Dict[str, Any]] = []
            for el in data.get("elements") or []:
                tags = el.get("tags") or {}
                center = el.get("center") or {}
                elat = el.get("lat") if el.get("lat") is not None else center.get("lat")
                elon = el.get("lon") if el.get("lon") is not None else center.get("lon")
                if elat is None or elon is None:
                    continue
                name = str(tags.get("name") or tags.get("name:en") or tags.get("operator") or "Hospital").strip()
                osm_val = str(tags.get("amenity") or tags.get("healthcare") or "hospital")
                kind = _classify_facility(name, "amenity", osm_val, include_clinics) or "hospital"
                items.append({
                    "id": f"ovp-{el.get('type', 'node')}-{el.get('id', '')}",
                    "name": name,
                    "kind": kind,
                    "lat": float(elat),
                    "lon": float(elon),
                    "address": _format_osm_tags_address(tags),
                    "phone": str(tags.get("phone") or tags.get("contact:phone") or "").strip(),
                    "emergency": str(tags.get("emergency") or "").lower() == "yes",
                    "website": str(tags.get("website") or tags.get("contact:website") or "").strip(),
                    "source": "OpenStreetMap Overpass",
                })
            return items
        except Exception as exc:
            last_err = exc
    if last_err:
        raise last_err
    return []


def _norm_name(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", name.lower())


def _richness_score(item: Dict[str, Any]) -> Tuple[int, int, int, int]:
    generic = 0 if _norm_name(item["name"]) in ("hospital", "clinic") else 1
    return (
        generic,
        1 if item.get("phone") else 0,
        1 if item.get("address") else 0,
        len(item.get("name") or ""),
    )


def _dedupe_and_sort(items: List[Dict[str, Any]], lat: float, lon: float, radius_m: int) -> List[Dict[str, Any]]:
    max_km = radius_m / 1000.0
    within: List[Dict[str, Any]] = []
    for item in items:
        dist = _haversine_km(lat, lon, item["lat"], item["lon"])
        if dist <= max_km:
            copy = dict(item)
            copy["distance"] = round(dist, 3)
            within.append(copy)

    # Sort best-described items first so deduplication preserves richer records
    within.sort(key=_richness_score, reverse=True)
    kept: List[Dict[str, Any]] = []
    for item in within:
        norm = _norm_name(item["name"])
        duplicate = False
        for existing in kept:
            if _haversine_km(item["lat"], item["lon"], existing["lat"], existing["lon"]) <= 0.09:
                enorm = _norm_name(existing["name"])
                if norm == enorm or norm in ("hospital", "clinic") or enorm in norm or norm in enorm:
                    if not existing.get("phone") and item.get("phone"):
                        existing["phone"] = item["phone"]
                    if not existing.get("address") and item.get("address"):
                        existing["address"] = item["address"]
                    duplicate = True
                    break
        if not duplicate:
            kept.append(item)

    kept.sort(key=lambda h: (h["distance"], 0 if h["kind"] == "hospital" else 1))
    return kept


@router.get("/nearby")
def get_nearby_hospitals(
    lat: float = Query(..., ge=-90, le=90),
    lon: float = Query(..., ge=-180, le=180),
    radius: int = Query(5000, ge=500, le=50000),
    include_clinics: bool = Query(True),
):
    """Find nearby hospitals (and optionally clinics) using Nominatim, Photon, and Overpass."""
    cache_key = (round(lat, 3), round(lon, 3), int(radius), bool(include_clinics))
    with _cache_lock:
        _prune_cache(_nearby_cache)
        cached = _nearby_cache.get(cache_key)
        if cached:
            payload = dict(cached[1])
            payload["cached"] = True
            return payload

    raw_items: List[Dict[str, Any]] = []
    active_sources: List[str] = []
    errors: List[str] = []

    with ThreadPoolExecutor(max_workers=3) as pool:
        futures = {
            pool.submit(_query_arcgis, lat, lon, radius, include_clinics): "ArcGIS",
            pool.submit(_query_nominatim, lat, lon, radius, include_clinics): "Nominatim",
            pool.submit(_query_photon, lat, lon, radius, include_clinics): "Photon",
        }
        for fut in as_completed(futures):
            src = futures[fut]
            try:
                rows = fut.result()
                active_sources.append(src)
                raw_items.extend(rows)
            except Exception as exc:
                errors.append(f"{src}: {exc}")

    merged = _dedupe_and_sort(raw_items, lat, lon, radius)

    if len(merged) < 3:
        try:
            ovp_rows = _query_overpass(lat, lon, radius, include_clinics)
            active_sources.append("Overpass")
            raw_items.extend(ovp_rows)
            merged = _dedupe_and_sort(raw_items, lat, lon, radius)
        except Exception as exc:
            errors.append(f"Overpass: {exc}")

    if not active_sources:
        raise HTTPException(
            status_code=502,
            detail="Unable to reach external hospital map services right now. " + "; ".join(errors[:2]),
        )

    nearest_km: Optional[float] = None
    if not merged and raw_items:
        nearest_km = round(min(_haversine_km(lat, lon, item["lat"], item["lon"]) for item in raw_items), 1)

    payload = {
        "hospitals": merged,
        "count": len(merged),
        "sources": active_sources,
        "nearest_km": nearest_km,
        "cached": False,
    }
    with _cache_lock:
        _nearby_cache[cache_key] = (time.monotonic(), payload)
        _prune_cache(_nearby_cache)
    return payload


@router.get("/geocode")
def geocode_place(q: str = Query(..., min_length=2, max_length=120)):
    """Convert a city, area, address, or pincode into map coordinates."""
    clean_q = q.strip()
    cache_key = clean_q.lower()
    with _cache_lock:
        _prune_cache(_geocode_cache)
        cached = _geocode_cache.get(cache_key)
        if cached:
            return {"results": cached[1], "cached": True}

    results: List[Dict[str, Any]] = []
    try:
        params = urllib.parse.urlencode({"format": "jsonv2", "q": clean_q, "limit": "6", "addressdetails": "1"})
        rows = _nominatim_get(f"https://nominatim.openstreetmap.org/search?{params}", timeout=4)
        ranked_rows = []
        broad_types = {"state_district", "county", "state", "country", "region"}
        for idx, item in enumerate(rows if isinstance(rows, list) else []):
            try:
                addresstype = str(item.get("addresstype") or item.get("type") or "").lower()
                is_broad = 1 if addresstype in broad_types else 0
                ranked_rows.append((
                    is_broad,
                    idx,
                    {
                        "name": str(item.get("name") or clean_q),
                        "display_name": str(item.get("display_name") or clean_q),
                        "lat": float(item["lat"]),
                        "lon": float(item["lon"]),
                    },
                ))
            except (KeyError, TypeError, ValueError):
                continue
        ranked_rows.sort(key=lambda r: (r[0], r[1]))
        results = [r[2] for r in ranked_rows[:5]]
    except Exception:
        pass

    if not results:
        try:
            params = urllib.parse.urlencode({"f": "json", "singleLine": clean_q, "maxLocations": "5"})
            data = _fetch_json(
                f"https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?{params}",
                timeout=7,
            )
            for cand in data.get("candidates") or []:
                loc = cand.get("location") or {}
                if loc.get("x") is None or loc.get("y") is None:
                    continue
                label = str(cand.get("address") or clean_q)
                results.append({
                    "name": label.split(",")[0].strip() or clean_q,
                    "display_name": label,
                    "lat": float(loc["y"]),
                    "lon": float(loc["x"]),
                })
        except Exception:
            pass

    if not results:
        try:
            params = urllib.parse.urlencode({"name": clean_q, "count": "5", "format": "json"})
            data = _fetch_json(f"https://geocoding-api.open-meteo.com/v1/search?{params}", timeout=7)
            for item in data.get("results") or []:
                label_parts = [str(item.get(k) or "").strip() for k in ("name", "admin1", "country") if item.get(k)]
                results.append({
                    "name": str(item.get("name") or clean_q),
                    "display_name": ", ".join(dict.fromkeys(label_parts)) or clean_q,
                    "lat": float(item["latitude"]),
                    "lon": float(item["longitude"]),
                })
        except Exception:
            pass

    if not results:
        try:
            params = urllib.parse.urlencode({"q": clean_q, "limit": "5"})
            data = _fetch_json(f"https://photon.komoot.io/api?{params}", timeout=4)
            for feat in data.get("features") or []:
                coords = (feat.get("geometry") or {}).get("coordinates") or []
                if len(coords) < 2:
                    continue
                props = feat.get("properties") or {}
                label_parts = [str(props.get(k) or "").strip() for k in ("name", "city", "state", "country") if props.get(k)]
                results.append({
                    "name": str(props.get("name") or clean_q),
                    "display_name": ", ".join(dict.fromkeys(label_parts)) or clean_q,
                    "lat": float(coords[1]),
                    "lon": float(coords[0]),
                })
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Location lookup failed: {exc}")

    with _cache_lock:
        _geocode_cache[cache_key] = (time.monotonic(), results)
        _prune_cache(_geocode_cache)
    return {"results": results, "cached": False}
