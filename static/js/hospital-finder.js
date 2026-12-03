(() => {
  const $ = (sel) => document.querySelector(sel);
  const status = $('#status');
  const list = $('#hospitalList');
  const count = $('#count');
  const radiusSel = $('#radius');
  const facilityFilter = $('#facilityFilter');
  const locateBtn = $('#locateBtn');
  const placeForm = $('#placeSearchForm');
  const placeInput = $('#placeInput');
  const placeBtn = $('#placeSearchBtn');

  let userLocation = null;
  let locationLabel = 'Your current location';
  let hospitals = [];
  let userMarker = null;
  let markers = [];

  const map = L.map('map', { zoomControl: true }).setView([20.5937, 78.9629], 5);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);

  const userIcon = L.divIcon({
    className: 'user-location-pin',
    html: '<span></span>',
    iconSize: [22, 22],
    iconAnchor: [11, 11],
  });
  const hospitalIcon = L.divIcon({
    className: 'hospital-map-pin',
    html: '🏥',
    iconSize: [34, 34],
    iconAnchor: [17, 17],
  });
  const clinicIcon = L.divIcon({
    className: 'hospital-map-pin',
    html: '🩺',
    iconSize: [34, 34],
    iconAnchor: [17, 17],
  });

  const escapeHtml = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const distanceKm = (a, b) => {
    const rad = (x) => (x * Math.PI) / 180;
    const dLat = rad(b.lat - a.lat);
    const dLon = rad(b.lon - a.lon);
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(Math.max(0, 1 - x)));
  };

  const distanceText = (km) => (km < 1 ? `${Math.round(km * 1000)} m away` : `${km.toFixed(km < 10 ? 1 : 0)} km away`);
  const directionsUrl = (h) => `https://www.google.com/maps/dir/?api=1&destination=${h.lat},${h.lon}`;

  function setStatus(message, kind = 'info') {
    status.textContent = message;
    status.dataset.kind = kind;
  }

  function setBusy(busy, locateText = '📍 Use my location') {
    locateBtn.disabled = busy;
    placeBtn.disabled = busy;
    locateBtn.textContent = locateText;
  }

  function clearMarkers() {
    markers.forEach((m) => map.removeLayer(m));
    markers = [];
  }

  function showLocation(coords, label = 'Selected location') {
    if (userMarker) map.removeLayer(userMarker);
    userMarker = L.marker([coords.lat, coords.lon], { icon: userIcon }).addTo(map).bindPopup(escapeHtml(label));
  }

  function renderHospitals() {
    list.innerHTML = '';
    count.textContent = `${hospitals.length} found`;
    if (!hospitals.length) {
      const currentRadius = Number(radiusSel.value);
      const nextRadius = currentRadius < 20000 ? 20000 : 50000;
      const expandBtn =
        currentRadius < 50000 && userLocation
          ? `<p style="margin-top:12px"><button class="btn alt sm" id="expandRadiusBtn" type="button">Search within ${nextRadius / 1000} km</button></p>`
          : '';
      const gmapsLink = userLocation
        ? `<p style="margin-top:8px"><a href="https://www.google.com/maps/search/hospitals/@${userLocation.lat},${userLocation.lon},14z" target="_blank" rel="noopener">Open in Google Maps ↗</a></p>`
        : '';
      list.innerHTML = `<div class="results-empty">No hospitals found in this radius. Try increasing the search radius or including clinics.${expandBtn}${gmapsLink}</div>`;
      const btn = $('#expandRadiusBtn');
      if (btn) {
        btn.addEventListener('click', () => {
          radiusSel.value = String(nextRadius);
          search(userLocation);
        });
      }
      return;
    }

    hospitals.forEach((h, i) => {
      const card = document.createElement('article');
      card.className = 'hospital-card';
      const isClinic = h.kind === 'clinic';
      const emoji = isClinic ? '🩺' : '🏥';
      const badgeLabel = isClinic ? 'Clinic' : 'Hospital';
      const emergencyBadge = h.emergency ? '<span class="hospital-badge emergency">Emergency</span>' : '';
      const addr = h.address || 'Address not listed in map data';
      const phone = h.phone ? `<a class="hospital-call" href="tel:${escapeHtml(h.phone)}">☎ Call</a>` : '';
      card.innerHTML =
        `<div class="hospital-card-title">` +
        `<span class="hospital-emoji">${emoji}</span>` +
        `<div>` +
        `<h3>${escapeHtml(h.name)}</h3>` +
        `<div class="hospital-meta-row">` +
        `<span class="hospital-distance">${distanceText(h.distance)}</span>` +
        `<span class="hospital-badge">${badgeLabel}</span>` +
        emergencyBadge +
        `</div>` +
        `</div>` +
        `</div>` +
        `<p>${escapeHtml(addr)}</p>` +
        `<div class="hospital-actions">` +
        `<button class="btn alt sm viewMapBtn" type="button">View on map</button>` +
        `<a class="btn sm" href="${directionsUrl(h)}" target="_blank" rel="noopener">Get directions ↗</a>` +
        `${phone}` +
        `</div>`;
      card.querySelector('.viewMapBtn').addEventListener('click', () => {
        map.setView([h.lat, h.lon], 16);
        markers[i]?.openPopup();
      });
      list.appendChild(card);
    });
  }

  async function queryBackendHospitals(coords, radius, includeClinics) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 18000);
    try {
      const qs = new URLSearchParams({
        lat: String(coords.lat),
        lon: String(coords.lon),
        radius: String(radius),
        include_clinics: String(includeClinics),
      });
      const resp = await fetch(`/api/hospitals/nearby?${qs}`, { signal: controller.signal });
      if (!resp.ok) {
        const errBody = await resp.json().catch(() => ({}));
        throw new Error(errBody.detail || `Backend returned ${resp.status}`);
      }
      return await resp.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function queryDirectFallback(coords, radius, includeClinics) {
    try {
      const cat = includeClinics ? 'Hospital,Medical Clinic' : 'Hospital';
      const arcUrl = `https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?f=json&category=${encodeURIComponent(cat)}&location=${coords.lon},${coords.lat}&distance=${radius}&maxLocations=50&outFields=PlaceName,Place_addr,Phone,URL,Type`;
      const arcResp = await fetch(arcUrl);
      if (arcResp.ok) {
        const arcData = await arcResp.json();
        const arcItems = (arcData.candidates || [])
          .filter((c) => c.location && Number.isFinite(c.location.x) && Number.isFinite(c.location.y))
          .map((c, idx) => {
            const a = c.attributes || {};
            const name = (a.PlaceName || c.address || '').trim();
            const typeStr = (a.Type || '').toLowerCase();
            const kind = typeStr.includes('clinic') || (/clinic/i.test(name) && !/hospital/i.test(name)) ? 'clinic' : 'hospital';
            const dist = distanceKm(coords, { lat: c.location.y, lon: c.location.x });
            return {
              id: `arc-${idx}`,
              name,
              kind,
              lat: c.location.y,
              lon: c.location.x,
              address: a.Place_addr || '',
              phone: a.Phone || '',
              emergency: false,
              distance: dist,
            };
          })
          .filter((h) => h.name && !/veterinary|veternary|pharmacy|college|bus/i.test(h.name) && h.distance <= radius / 1000 && (includeClinics || h.kind === 'hospital'));
        if (arcItems.length) {
          arcItems.sort((a, b) => a.distance - b.distance);
          return { hospitals: arcItems, sources: ['ArcGIS'] };
        }
      }
    } catch (_) {}

    const terms = includeClinics ? ['hospital', 'clinic'] : ['hospital'];
    const found = [];
    for (const term of terms) {
      const url = `https://photon.komoot.io/api?q=${encodeURIComponent(term)}&lat=${coords.lat}&lon=${coords.lon}&limit=30`;
      const resp = await fetch(url);
      if (!resp.ok) continue;
      const data = await resp.json();
      for (const feat of data.features || []) {
        const c = feat.geometry?.coordinates || [];
        if (c.length < 2) continue;
        const p = feat.properties || {};
        const name = (p.name || '').trim();
        if (!name || /veterinary|veternary|pharmacy|college|bus/i.test(name)) continue;
        const lat = Number(c[1]);
        const lon = Number(c[0]);
        const dist = distanceKm(coords, { lat, lon });
        if (dist > radius / 1000) continue;
        const kind = p.osm_value === 'clinic' || p.osm_value === 'doctors' || /clinic/i.test(name) ? 'clinic' : 'hospital';
        if (!includeClinics && kind !== 'hospital') continue;
        const addr = ['housenumber', 'street', 'district', 'city', 'state', 'postcode']
          .map((k) => p[k])
          .filter(Boolean)
          .join(', ');
        found.push({
          id: `pho-${p.osm_type || 'N'}-${p.osm_id || found.length}`,
          name,
          kind,
          lat,
          lon,
          address: addr,
          phone: '',
          emergency: false,
          distance: dist,
        });
      }
    }
    if (found.length) {
      found.sort((a, b) => a.distance - b.distance);
      return { hospitals: found, sources: ['Photon'] };
    }

    const q = `[out:json][timeout:12];(nwr[amenity=hospital](around:${radius},${coords.lat},${coords.lon});nwr[healthcare=hospital](around:${radius},${coords.lat},${coords.lon}););out center tags;`;
    for (const ep of ['https://overpass.private.coffee/api/interpreter', 'https://overpass-api.de/api/interpreter']) {
      try {
        const resp = await fetch(ep, { method: 'POST', body: q, headers: { 'Content-Type': 'text/plain;charset=UTF-8' } });
        if (!resp.ok) continue;
        const data = await resp.json();
        const items = (data.elements || [])
          .map((el) => {
            const tags = el.tags || {};
            const lat = el.lat ?? el.center?.lat;
            const lon = el.lon ?? el.center?.lon;
            if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
            return {
              id: `ovp-${el.type}-${el.id}`,
              name: tags.name || tags['name:en'] || tags.operator || 'Hospital',
              kind: 'hospital',
              lat,
              lon,
              address: ['addr:housenumber', 'addr:street', 'addr:suburb', 'addr:city', 'addr:postcode'].map((k) => tags[k]).filter(Boolean).join(', '),
              phone: tags.phone || tags['contact:phone'] || '',
              emergency: tags.emergency === 'yes',
              distance: distanceKm(coords, { lat, lon }),
            };
          })
          .filter(Boolean)
          .sort((a, b) => a.distance - b.distance);
        return { hospitals: items, sources: ['Overpass'] };
      } catch (_) {}
    }
    throw new Error('Could not reach hospital map services');
  }

  async function search(coords) {
    const radius = Number(radiusSel.value);
    const includeClinics = facilityFilter.value !== 'hospital';
    setBusy(true, 'Searching…');
    setStatus(`Searching within ${radius / 1000} km of ${locationLabel}…`);
    list.innerHTML = '<div class="results-empty">Loading nearby hospitals…</div>';

    try {
      let data;
      try {
        data = await queryBackendHospitals(coords, radius, includeClinics);
      } catch (_) {
        data = await queryDirectFallback(coords, radius, includeClinics);
      }

      hospitals = (data.hospitals || []).map((h) => ({
        ...h,
        distance: Number.isFinite(h.distance) ? h.distance : distanceKm(coords, h),
      }));
      hospitals.sort((a, b) => a.distance - b.distance);

      clearMarkers();
      hospitals.forEach((h) => {
        const marker = L.marker([h.lat, h.lon], { icon: h.kind === 'clinic' ? clinicIcon : hospitalIcon }).addTo(map);
        marker.bindPopup(
          `<b>${escapeHtml(h.name)}</b><br>${escapeHtml(distanceText(h.distance))}<br><a href="${directionsUrl(h)}" target="_blank" rel="noopener">Directions</a>`
        );
        markers.push(marker);
      });

      showLocation(coords, locationLabel);
      renderHospitals();

      if (hospitals.length) {
        const bounds = L.latLngBounds([[coords.lat, coords.lon], ...hospitals.map((h) => [h.lat, h.lon])]);
        map.fitBounds(bounds.pad(0.15), { maxZoom: 15 });
        const srcText = data.sources?.length ? ` (${data.sources.join(' + ')})` : '';
        setStatus(`Found ${hospitals.length} nearby ${hospitals.length === 1 ? 'facility' : 'facilities'}${srcText}. Sorted by distance.`, 'success');
      } else {
        map.setView([coords.lat, coords.lon], 13);
        const nearHint = data.nearest_km ? ` Nearest mapped facility is ~${data.nearest_km} km away.` : '';
        setStatus(`No hospitals found within ${radius / 1000} km.${nearHint} Increase the search radius and try again.`, 'warning');
      }
    } catch (err) {
      setStatus('Could not load hospital data right now. Please retry or open Google Maps below.', 'error');
      list.innerHTML = `<div class="results-empty">Search failed. <a href="https://www.google.com/maps/search/hospitals/@${coords.lat},${coords.lon},14z" target="_blank" rel="noopener">Search hospitals in Google Maps ↗</a><br><small>${escapeHtml(err?.message || 'Network error')}</small></div>`;
    } finally {
      setBusy(false);
    }
  }

  async function searchByPlace(query) {
    const clean = query.trim();
    if (clean.length < 2) {
      setStatus('Please enter a city, area, or pincode (at least 2 characters).', 'warning');
      return;
    }
    setBusy(true, 'Searching…');
    setStatus(`Finding location for “${clean}”…`);
    try {
      let results = [];
      try {
        const resp = await fetch(`/api/hospitals/geocode?q=${encodeURIComponent(clean)}`);
        if (resp.ok) {
          const data = await resp.json();
          results = data.results || [];
        }
      } catch (_) {}

      if (!results.length) {
        try {
          const resp = await fetch(`https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?f=json&singleLine=${encodeURIComponent(clean)}&maxLocations=3`);
          if (resp.ok) {
            const data = await resp.json();
            results = (data.candidates || [])
              .filter((c) => c.location && Number.isFinite(c.location.x) && Number.isFinite(c.location.y))
              .map((c) => ({
                name: (c.address || clean).split(',')[0].trim(),
                display_name: c.address || clean,
                lat: c.location.y,
                lon: c.location.x,
              }));
          }
        } catch (_) {}
      }

      if (!results.length) {
        const resp = await fetch(`https://photon.komoot.io/api?q=${encodeURIComponent(clean)}&limit=3`);
        if (resp.ok) {
          const data = await resp.json();
          results = (data.features || [])
            .filter((f) => (f.geometry?.coordinates || []).length >= 2)
            .map((f) => ({
              name: f.properties?.name || clean,
              display_name: [f.properties?.name, f.properties?.city, f.properties?.state].filter(Boolean).join(', ') || clean,
              lat: f.geometry.coordinates[1],
              lon: f.geometry.coordinates[0],
            }));
        }
      }

      if (!results.length) {
        setBusy(false);
        setStatus(`Location “${clean}” was not found. Try a nearby city or pincode.`, 'warning');
        return;
      }

      const first = results[0];
      userLocation = { lat: first.lat, lon: first.lon };
      locationLabel = first.display_name || first.name || clean;
      showLocation(userLocation, locationLabel);
      await search(userLocation);
    } catch (err) {
      setBusy(false);
      setStatus(`Location lookup failed: ${err?.message || 'Network error'}`, 'error');
    }
  }

  function locate() {
    if (!navigator.geolocation) {
      setStatus('Your browser does not support GPS location. Use the city/area search box instead.', 'error');
      return;
    }
    setBusy(true, 'Getting location…');
    setStatus('Requesting your location permission…');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        userLocation = { lat: pos.coords.latitude, lon: pos.coords.longitude };
        locationLabel = 'Your current location';
        showLocation(userLocation, locationLabel);
        search(userLocation);
      },
      (err) => {
        setBusy(false);
        const msg =
          err.code === 1
            ? 'Location permission was denied. Allow location access or search a city/area above.'
            : err.code === 2
              ? 'Current location unavailable. Check GPS or search a city/area above.'
              : 'Location request timed out. Retry or search a city/area above.';
        setStatus(msg, 'error');
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 }
    );
  }

  locateBtn.addEventListener('click', locate);
  placeForm.addEventListener('submit', (e) => {
    e.preventDefault();
    searchByPlace(placeInput.value);
  });
  radiusSel.addEventListener('change', () => {
    if (userLocation) search(userLocation);
  });
  facilityFilter.addEventListener('change', () => {
    if (userLocation) search(userLocation);
  });
  window.addEventListener('resize', () => map.invalidateSize());
  setTimeout(() => map.invalidateSize(), 250);
})();
