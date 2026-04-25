// Map2D.jsx  –  Leaflet-based 2-D map for Global Intel Map
// Performance-optimised: imperative MarkerClusterGroup, marker reuse cache,
// viewport culling, moveend-only updates.
// Props: { aircraft, selectedIcao, onSelect, center, zoom, onViewChange }

import { useEffect, useRef, useCallback } from 'react';
import { MapContainer, TileLayer, useMap, useMapEvents } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import 'leaflet.markercluster';
import 'leaflet.markercluster/dist/MarkerCluster.css';
import 'leaflet.markercluster/dist/MarkerCluster.Default.css';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function altitudeColor(alt) {
  if (alt > 10000) return '#00fff7';
  if (alt > 5000)  return '#00d4ff';
  if (alt > 2000)  return '#ffd700';
  return '#ff6b35';
}

/**
 * Returns a Leaflet DivIcon whose inner SVG is rotated to the aircraft heading.
 */
function createPlaneIcon(heading, color, isSelected) {
  const size = isSelected ? 22 : 16;
  const fill = isSelected ? '#ff003c' : color;
  const glow = isSelected ? '#ff003c' : color;
  const blur = isSelected ? 10 : 5;

  const html = `
    <div style="
      width:${size}px;
      height:${size}px;
      transform:rotate(${heading}deg);
      filter:drop-shadow(0 0 ${blur}px ${glow});
    ">
      <svg
        width="${size}"
        height="${size}"
        viewBox="0 0 24 24"
        fill="${fill}"
        xmlns="http://www.w3.org/2000/svg"
      >
        <path d="M12 2L8 10H4l2 2-2 4h4l4 6 4-6h4l-2-4 2-2h-4L12 2z"/>
      </svg>
    </div>`;

  return L.divIcon({
    className: '',
    html,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
    popupAnchor: [0, -(size / 2 + 4)],
  });
}

// ─── MapController ────────────────────────────────────────────────────────────
// Keeps the Leaflet map in sync with external prop changes (e.g. "Track Target"
// button or a search result), while reporting user-driven pan/zoom back up via
// onViewChange – without creating feedback loops.

function MapController({ center, zoom, onViewChange }) {
  const map            = useMap();
  const isProgrammatic = useRef(false);
  const timerRef       = useRef(null);
  const prevCenter     = useRef(center);
  const prevZoom       = useRef(zoom);

  useEffect(() => {
    const [lat, lng]         = center;
    const [prevLat, prevLng] = prevCenter.current;

    if (lat === prevLat && lng === prevLng && zoom === prevZoom.current) return;

    prevCenter.current = center;
    prevZoom.current   = zoom;

    isProgrammatic.current = true;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => { isProgrammatic.current = false; }, 300);

    map.setView([lat, lng], zoom, { animate: true, duration: 0.4 });
  }, [center, zoom, map]);

  useMapEvents({
    moveend() {
      if (isProgrammatic.current) return;
      const c = map.getCenter();
      onViewChange([c.lat, c.lng], map.getZoom());
    },
    zoomend() {
      if (isProgrammatic.current) return;
      const c = map.getCenter();
      onViewChange([c.lat, c.lng], map.getZoom());
    },
  });

  return null;
}

// ─── ImperativeAircraftLayer ──────────────────────────────────────────────────
// Uses Leaflet's imperative API with MarkerClusterGroup for maximum performance.
// Maintains a Map<icao24, L.Marker> cache so markers are reused (setLatLng)
// rather than recreated each update cycle. Only markers inside the padded
// viewport are added to the cluster group.

function ImperativeAircraftLayer({ aircraft, selectedIcao, onSelect }) {
  const map            = useMap();
  const clusterRef     = useRef(null);
  const markerCacheRef = useRef(new Map()); // icao24 → L.Marker
  const activeSetRef   = useRef(new Set()); // icao24s currently on map

  // Create the cluster group once
  useEffect(() => {
    const cluster = L.markerClusterGroup({
      maxClusterRadius: 45,
      disableClusteringAtZoom: 8,
      spiderfyOnMaxZoom: false,
      showCoverageOnHover: false,
      chunkedLoading: true,
      animate: false,
      // Custom cluster icon to match the intel theme
      iconCreateFunction(clust) {
        const count = clust.getChildCount();
        let size = 32, bg = 'rgba(0,255,247,0.15)', border = 'rgba(0,255,247,0.5)';
        if (count > 100) { size = 44; bg = 'rgba(0,255,247,0.25)'; }
        else if (count > 50) { size = 38; bg = 'rgba(0,255,247,0.2)'; }
        return L.divIcon({
          html: `<div style="
            display:flex;align-items:center;justify-content:center;
            width:${size}px;height:${size}px;border-radius:50%;
            background:${bg};border:1px solid ${border};
            color:#00fff7;font-size:11px;font-family:'Courier New',monospace;
            letter-spacing:1px;font-weight:700;
            box-shadow:0 0 12px rgba(0,255,247,0.25);
          ">${count}</div>`,
          className: '',
          iconSize: [size, size],
          iconAnchor: [size / 2, size / 2],
        });
      },
    });
    clusterRef.current = cluster;
    map.addLayer(cluster);

    return () => {
      map.removeLayer(cluster);
      markerCacheRef.current.clear();
      activeSetRef.current.clear();
    };
  }, [map]);

  // Sync markers whenever aircraft data or selection changes
  const syncMarkers = useCallback(() => {
    const cluster   = clusterRef.current;
    if (!cluster) return;

    const bounds    = map.getBounds().pad(0.15);
    const cache     = markerCacheRef.current;
    const activeSet = activeSetRef.current;
    const newActive = new Set();

    const toAdd    = [];
    const toRemove = [];

    for (const a of aircraft) {
      const latlng = L.latLng(a.latitude, a.longitude);
      if (!bounds.contains(latlng)) continue;

      newActive.add(a.icao24);
      const isSelected = a.icao24 === selectedIcao;
      const color      = altitudeColor(a.altitude);

      if (cache.has(a.icao24)) {
        // ── Reuse existing marker ──
        const marker = cache.get(a.icao24);
        marker.setLatLng(latlng);
        marker.setIcon(createPlaneIcon(a.heading, color, isSelected));
        marker.setZIndexOffset(isSelected ? 1000 : 0);
        // Update stored data for potential popup
        marker._aircraftData = a;
      } else {
        // ── Create new marker ──
        const marker = L.marker(latlng, {
          icon: createPlaneIcon(a.heading, color, isSelected),
          zIndexOffset: isSelected ? 1000 : 0,
        });
        marker._aircraftData = a;

        // Popup with flight info
        marker.on('click', () => {
          const data = marker._aircraftData;
          const sel  = data.icao24 === selectedIcao;
          onSelect(sel ? null : data.icao24);
        });

        marker.bindPopup(() => {
          const d = marker._aircraftData;
          if (!d.callsign || d.callsign === 'UNKNOWN') return '';
          return `<div style="
            font-family:'Courier New',monospace;padding:6px 2px 2px;
          ">
            <div style="color:#00fff7;font-size:13px;font-weight:700;letter-spacing:3px">${d.callsign}</div>
            <div style="color:rgba(0,255,247,0.55);font-size:10px;letter-spacing:1px;margin-top:4px">
              ALT&nbsp;&nbsp;${Math.round(d.altitude).toLocaleString()}&nbsp;m
            </div>
            <div style="color:rgba(0,255,247,0.55);font-size:10px;letter-spacing:1px">
              SPD&nbsp;&nbsp;${Math.round(d.velocity)}&nbsp;m/s
              &nbsp;&nbsp;HDG&nbsp;${Math.round(d.heading)}°
            </div>
            ${d.origin && d.origin !== '??' ? `<div style="color:rgba(0,255,247,0.4);font-size:9px;letter-spacing:1px;margin-top:2px">${d.origin}</div>` : ''}
          </div>`;
        }, {
          className: 'gim-popup',
        });

        cache.set(a.icao24, marker);
        toAdd.push(marker);
      }
    }

    // Remove markers that are no longer visible or no longer in data
    for (const icao of activeSet) {
      if (!newActive.has(icao)) {
        const marker = cache.get(icao);
        if (marker) {
          toRemove.push(marker);
          cache.delete(icao);
        }
      }
    }

    if (toRemove.length > 0) cluster.removeLayers(toRemove);
    if (toAdd.length > 0)    cluster.addLayers(toAdd);

    activeSetRef.current = newActive;
  }, [aircraft, selectedIcao, map, onSelect]);

  // Run sync when aircraft data changes
  useEffect(() => {
    syncMarkers();
  }, [syncMarkers]);

  // Re-sync on moveend so viewport-culled markers update
  useMapEvents({
    moveend: syncMarkers,
  });

  return null;
}

// ─── Map2D (default export) ───────────────────────────────────────────────────

export default function Map2D({ aircraft, selectedIcao, onSelect, center, zoom, onViewChange }) {
  return (
    <>
      {/* ── Leaflet + popup + cluster theming ──────────────────────────── */}
      <style>{`
        .leaflet-container { background: #020810 !important; font-family: 'Courier New', monospace; }
        .leaflet-tile-pane { opacity: 0.88; }

        /* ── Popup shell ──────────────────────────────────────────────── */
        .gim-popup .leaflet-popup-content-wrapper {
          background: rgba(2, 8, 16, 0.92) !important;
          border: 1px solid rgba(0, 255, 247, 0.35) !important;
          border-radius: 0 !important;
          box-shadow: 0 0 24px rgba(0, 255, 247, 0.18) !important;
          backdrop-filter: blur(10px);
          padding: 10px 14px !important;
        }
        .gim-popup .leaflet-popup-tip-container { display: none; }
        .gim-popup .leaflet-popup-content { margin: 0 !important; }
        .gim-popup .leaflet-popup-close-button {
          color: rgba(0,255,247,0.5) !important;
          font-size: 16px !important;
          top: 4px !important;
          right: 6px !important;
        }

        /* ── Attribution bar ──────────────────────────────────────────── */
        .leaflet-control-attribution {
          background: rgba(2,8,16,0.75) !important;
          color: rgba(0,255,247,0.3) !important;
          font-size: 8px !important;
          letter-spacing: 1px;
          border-top: 1px solid rgba(0,255,247,0.08) !important;
        }
        .leaflet-control-attribution a { color: rgba(0,255,247,0.45) !important; }

        .leaflet-div-icon { background: none; border: none; }

        /* ── Cluster overrides ────────────────────────────────────────── */
        .marker-cluster-small,
        .marker-cluster-medium,
        .marker-cluster-large {
          background: transparent !important;
        }
        .marker-cluster-small div,
        .marker-cluster-medium div,
        .marker-cluster-large div {
          background: transparent !important;
        }
      `}</style>

      <MapContainer
        center={center}
        zoom={zoom}
        zoomSnap={0.5}
        zoomDelta={0.5}
        style={{ width: '100%', height: '100%', background: '#020810' }}
        zoomControl={false}
        attributionControl={true}
      >
        <TileLayer
          url="https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png"
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions">CARTO</a>'
          subdomains="abcd"
          maxZoom={19}
        />

        <MapController
          center={center}
          zoom={zoom}
          onViewChange={onViewChange}
        />

        <ImperativeAircraftLayer
          aircraft={aircraft}
          selectedIcao={selectedIcao}
          onSelect={onSelect}
        />
      </MapContainer>
    </>
  );
}
