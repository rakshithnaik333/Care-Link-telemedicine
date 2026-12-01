(() => {
  const $ = (sel) => document.querySelector(sel);
  const status = $('#status'), list = $('#hospitalList'), count = $('#count'), radiusSel = $('#radius'), locateBtn = $('#locateBtn');
  let userLocation = null, hospitals = [], userMarker = null, markers = [];
  const map = L.map('map', { zoomControl: true }).setView([20.5937, 78.9629], 5);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  }).addTo(map);
  const userIcon = L.divIcon({className:'user-location-pin', html:'<span></span>', iconSize:[22,22], iconAnchor:[11,11]});
  const hospitalIcon = L.divIcon({className:'hospital-map-pin', html:'🏥', iconSize:[34,34], iconAnchor:[17,17]});
  const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const distanceKm = (a,b) => {
    const rad = x => x * Math.PI / 180;
    const dLat = rad(b.lat-a.lat), dLon = rad(b.lon-a.lon);
    const x = Math.sin(dLat/2)**2 + Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(dLon/2)**2;
    return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1-x));
  };
  const distanceText = km => km < 1 ? `${Math.round(km*1000)} m away` : `${km.toFixed(km < 10 ? 1 : 0)} km away`;
  const directionsUrl = (h) => `https://www.google.com/maps/dir/?api=1&destination=${h.lat},${h.lon}`;
  function setStatus(message, kind='info') { status.textContent = message; status.dataset.kind = kind; }
  function clearMarkers() { markers.forEach(m => map.removeLayer(m)); markers = []; }
  function showLocation(coords) {
    if (userMarker) map.removeLayer(userMarker);
    userMarker = L.marker([coords.lat, coords.lon], {icon:userIcon}).addTo(map).bindPopup('Your current location');
  }
  function renderHospitals() {
    list.innerHTML = '';
    count.textContent = `${hospitals.length} found`;
    if (!hospitals.length) {
      list.innerHTML = '<div class="results-empty">No hospitals found in this radius. Try increasing the search radius.</div>';
      return;
    }
    hospitals.forEach((h, i) => {
      const card = document.createElement('article');
      card.className = 'hospital-card';
      const addr = h.address || 'Address not available from map data';
      const phone = h.phone ? `<a class="hospital-call" href="tel:${escapeHtml(h.phone)}">☎ Call</a>` : '';
      card.innerHTML = `<div class="hospital-card-title"><span class="hospital-emoji">🏥</span><div><h3>${escapeHtml(h.name)}</h3><span class="hospital-distance">${distanceText(h.distance)}</span></div></div><p>${escapeHtml(addr)}</p><div class="hospital-actions"><button class="btn alt sm viewMapBtn" type="button">View on map</button><a class="btn sm" href="${directionsUrl(h)}" target="_blank" rel="noopener">Get directions ↗</a>${phone}</div>`;
      card.querySelector('.viewMapBtn').addEventListener('click', () => {
        map.setView([h.lat,h.lon], 16); markers[i]?.openPopup();
      });
      list.appendChild(card);
    });
  }
  function getAddress(tags) {
    const parts = ['addr:housenumber','addr:street','addr:suburb','addr:city','addr:postcode'].map(k => tags[k]).filter(Boolean);
    return parts.join(', ');
  }
  async function queryHospitals(coords, radius) {
    const q = `[out:json][timeout:25];(node[amenity=hospital](around:${radius},${coords.lat},${coords.lon});way[amenity=hospital](around:${radius},${coords.lat},${coords.lon});relation[amenity=hospital](around:${radius},${coords.lat},${coords.lon});node[healthcare=hospital](around:${radius},${coords.lat},${coords.lon});way[healthcare=hospital](around:${radius},${coords.lat},${coords.lon}););out center tags;`;
    const endpoints = ['https://overpass-api.de/api/interpreter','https://overpass.kumiSystems.de/api/interpreter'];
    let lastError;
    for (const endpoint of endpoints) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 28000);
        const response = await fetch(endpoint, {method:'POST', body:q, signal:controller.signal, headers:{'Content-Type':'text/plain;charset=UTF-8'}});
        clearTimeout(timer);
        if (!response.ok) throw new Error(`Map data service returned ${response.status}`);
        const data = await response.json();
        return (data.elements || []).map(el => {
          const tags = el.tags || {};
          const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
          if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
          return {id:`${el.type}-${el.id}`,name:tags.name || tags['name:en'] || tags.operator || 'Hospital',lat,lon,address:getAddress(tags),phone:tags.phone || tags['contact:phone'] || '',distance:distanceKm(coords,{lat,lon}),tags};
        }).filter(Boolean);
      } catch (err) { lastError = err; }
    }
    throw lastError || new Error('Could not reach the map data service');
  }
  async function search(coords) {
    const radius = Number(radiusSel.value);
    locateBtn.disabled = true; locateBtn.textContent = 'Searching…';
    setStatus(`Searching for hospitals within ${radius/1000} km…`);
    list.innerHTML = '<div class="results-empty">Loading nearby hospitals…</div>';
    try {
      hospitals = await queryHospitals(coords, radius);
      hospitals.sort((a,b) => a.distance-b.distance);
      clearMarkers();
      hospitals.forEach(h => {
        const marker = L.marker([h.lat,h.lon],{icon:hospitalIcon}).addTo(map);
        marker.bindPopup(`<b>${escapeHtml(h.name)}</b><br>${escapeHtml(distanceText(h.distance))}<br><a href="${directionsUrl(h)}" target="_blank" rel="noopener">Directions</a>`);
        markers.push(marker);
      });
      showLocation(coords);
      renderHospitals();
      if (hospitals.length) {
        const bounds = L.latLngBounds([[coords.lat,coords.lon], ...hospitals.map(h=>[h.lat,h.lon])]);
        map.fitBounds(bounds.pad(0.15), {maxZoom:15});
        setStatus(`Found ${hospitals.length} hospital${hospitals.length===1?'':'s'} nearby. Results are sorted by straight-line distance.`, 'success');
      } else {
        map.setView([coords.lat,coords.lon], 14);
        setStatus('No hospitals found in the selected radius. Increase the radius and try again.','warning');
      }
    } catch (err) {
      setStatus('Could not load hospital data. Please try again in a moment or open Google Maps to search hospitals nearby.','error');
      list.innerHTML = `<div class="results-empty">Search failed. <a href="https://www.google.com/maps/search/hospitals/@${coords.lat},${coords.lon},14z" target="_blank" rel="noopener">Search hospitals in Google Maps ↗</a><br><small>${escapeHtml(err?.message || 'Network error')}</small></div>`;
    } finally { locateBtn.disabled = false; locateBtn.textContent = '📍 Find hospitals near me'; }
  }
  function locate() {
    if (!navigator.geolocation) { setStatus('Your browser does not support location access.','error'); return; }
    locateBtn.disabled = true; locateBtn.textContent = 'Getting location…';
    setStatus('Requesting your location permission…');
    navigator.geolocation.getCurrentPosition(pos => {
      userLocation = {lat:pos.coords.latitude,lon:pos.coords.longitude};
      showLocation(userLocation);
      search(userLocation);
    }, err => {
      locateBtn.disabled = false; locateBtn.textContent = '📍 Find hospitals near me';
      const msg = err.code === 1 ? 'Location permission was denied. Allow location access in your browser settings and try again.' : err.code === 2 ? 'Your current location could not be determined. Check GPS/location services and retry.' : 'Location request timed out. Please retry.';
      setStatus(msg,'error');
    }, {enableHighAccuracy:true,timeout:15000,maximumAge:60000});
  }
  locateBtn.addEventListener('click', locate);
  radiusSel.addEventListener('change', () => { if (userLocation) search(userLocation); });
  window.addEventListener('resize', () => map.invalidateSize());
  setTimeout(() => map.invalidateSize(), 250);
})();
