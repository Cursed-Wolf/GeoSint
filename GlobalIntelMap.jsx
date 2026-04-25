import { useState, useEffect, useRef, useCallback } from "react";
import * as THREE from "three";
import Map2D from "./Map2D";

// ─── Constants ───────────────────────────────────────────────────────────────
const API_URL = import.meta.env.VITE_FLIGHT_API_URL || "/api/flights";
const API_KEY = import.meta.env.VITE_FLIGHT_API_KEY || ""; // Add your API key here once you register
const POLL_INTERVAL = 12000;
const MAPBOX_GEOCODE = "https://api.mapbox.com/geocoding/v5/mapbox.places";

/*
 * ── EARTH TEXTURE SOURCES (public domain / free) ──────────────────────────
 *
 * NASA Blue Marble (highest quality, recommended):
 *   Day:   https://eoimages.gsfc.nasa.gov/images/imagerecords/74000/74117/world.200412.3x5400x2700.jpg
 *   Night: https://eoimages.gsfc.nasa.gov/images/imagerecords/79000/79765/dnb_land_ocean_ice.2012.3600x1800.jpg
 *   Bump:  https://eoimages.gsfc.nasa.gov/images/imagerecords/73000/73934/gebco_08_rev_elev_21600x10800.png
 *
 * Natural Earth (lighter weight):
 *   https://www.naturalearthdata.com/downloads/
 *
 * Solar System Scope (free for personal use, beautiful 8K):
 *   https://www.solarsystemscope.com/textures/
 *
 * We load via a reliable CDN proxy below.
 */

// Public CDN-hosted NASA Blue Marble textures (cross-origin friendly)
const EARTH_DAY_TEX   = "https://unpkg.com/three-globe/example/img/earth-blue-marble.jpg";
const EARTH_NIGHT_TEX = "https://unpkg.com/three-globe/example/img/earth-night.jpg";
const EARTH_BUMP_TEX  = "https://unpkg.com/three-globe/example/img/earth-topology.png";
const EARTH_SPEC_TEX  = "https://unpkg.com/three-globe/example/img/earth-water.png";
const CLOUD_TEX       = "https://unpkg.com/three-globe/example/img/earth-clouds.png";
const STARS_TEX       = "https://unpkg.com/three-globe/example/img/night-sky.png";

// Lightweight world-countries GeoJSON (Natural Earth 110m)
const GEOJSON_URL = "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_110m_admin_0_countries.geojson";

// ─── Utilities ────────────────────────────────────────────────────────────────
function parseOpenSkyStates(raw) {
  // Support for adsb.lol format
  if (raw?.ac) {
    return raw.ac
      .filter(s => s.lat !== undefined && s.lon !== undefined)
      .map(s => ({
        icao24: s.hex || "unknown",
        callsign: (s.flight || "").trim() || "UNKNOWN",
        origin: "??",
        longitude: s.lon,
        latitude: s.lat,
        altitude: (s.alt_geom || s.alt_baro || 0) * 0.3048, // feet to meters
        velocity: (s.gs || 0) * 0.514444, // knots to m/s
        heading: s.track || s.true_heading || s.mag_heading || 0,
        verticalRate: (s.baro_rate || 0) * 0.00508, // ft/min to m/s
        onGround: s.alt_baro === "ground" || false,
      }))
      .filter(a => !a.onGround);
  }

  // Original OpenSky format
  if (!raw?.states) return [];
  return raw.states
    .filter(s => s[5] !== null && s[6] !== null)
    .map(s => ({
      icao24: s[0],
      callsign: (s[1] || "").trim() || "UNKNOWN",
      origin: s[2] || "??",
      longitude: s[5],
      latitude: s[6],
      altitude: s[7] || s[13] || 0,
      velocity: s[9] || 0,
      heading: s[10] || 0,
      verticalRate: s[11] || 0,
      onGround: s[8],
    }))
    .filter(a => !a.onGround);
}

function altitudeColor(alt) {
  if (alt > 10000) return "#00fff7";
  if (alt > 5000) return "#00d4ff";
  if (alt > 2000) return "#ffd700";
  return "#ff6b35";
}

function deadReckon(plane, dt) {
  const R = 6371000;
  const d = plane.velocity * dt;
  const hdg = (plane.heading * Math.PI) / 180;
  const lat1 = (plane.latitude * Math.PI) / 180;
  const lng1 = (plane.longitude * Math.PI) / 180;
  const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d / R) + Math.cos(lat1) * Math.sin(d / R) * Math.cos(hdg));
  const lng2 = lng1 + Math.atan2(Math.sin(hdg) * Math.sin(d / R) * Math.cos(lat1), Math.cos(d / R) - Math.sin(lat1) * Math.sin(lat2));
  return {
    ...plane,
    latitude: (lat2 * 180) / Math.PI,
    longitude: (lng2 * 180) / Math.PI,
  };
}

// ─── SVG Plane Icon ──────────────────────────────────────────────────────────
function PlaneIcon({ color = "#00fff7", size = 14, heading = 0 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" style={{ transform: `rotate(${heading}deg)`, display: "block" }} fill={color} xmlns="http://www.w3.org/2000/svg">
      <path d="M12 2L8 10H4l2 2-2 4h4l4 6 4-6h4l-2-4 2-2h-4L12 2z" />
    </svg>
  );
}

// ─── Coordinate Conversion ────────────────────────────────────────────────────
// Converts geographic lat/lng to 3D Cartesian on a sphere of given radius.
// The THREE.js globe follows the convention:
//   +Y = North Pole, +X = (0°lat, 90°E lon), +Z = (0°lat, 0°lon)
function latLngToVec3(lat, lng, radius = 1) {
  const phi   = (90 - lat) * (Math.PI / 180);   // polar angle from +Y
  const theta = (lng + 180) * (Math.PI / 180);  // azimuthal from -Z
  return new THREE.Vector3(
    -radius * Math.sin(phi) * Math.cos(theta),
     radius * Math.cos(phi),
     radius * Math.sin(phi) * Math.sin(theta)
  );
}

// Returns a quaternion that orients a marker placed at (lat,lng) so that
// its local +Y points away from the globe surface and its local -Z points
// toward the heading direction (clockwise from north).
function markerQuaternion(lat, lng, headingDeg) {
  const pos    = latLngToVec3(lat, lng, 1);
  const up     = pos.clone().normalize();            // radial outward = marker's +Y
  const north3 = new THREE.Vector3(0, 1, 0);
  // tangent pointing north at this location
  const northTan = north3.clone().sub(up.clone().multiplyScalar(north3.dot(up))).normalize();
  const east3    = new THREE.Vector3().crossVectors(up, northTan).normalize();

  // rotate northTan by heading around the up axis
  const hdgRad = headingDeg * (Math.PI / 180);
  const forward = northTan.clone()
    .multiplyScalar(Math.cos(hdgRad))
    .addScaledVector(east3, Math.sin(hdgRad));

  const m = new THREE.Matrix4().makeBasis(
    new THREE.Vector3().crossVectors(forward, up).normalize(),  // right
    up,                                                          // up
    forward.clone().negate()                                     // forward (-Z)
  );
  return new THREE.Quaternion().setFromRotationMatrix(m);
}

// ─── Three.js Globe Component ─────────────────────────────────────────────────
function Globe3D({ aircraft, selectedIcao, onSelect }) {
  const mountRef   = useRef(null);
  const sceneRef   = useRef({});   // holds all Three objects so we can update them
  const pointerRef = useRef({ down: false, moved: false, startX: 0, startY: 0 });

  // ── Bootstrap Three.js once ────────────────────────────────────────────────
  useEffect(() => {
    const el = mountRef.current;
    if (!el) return;

    // ── Renderer ──────────────────────────────────────────────────────────────
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(el.clientWidth, el.clientHeight);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.1;
    el.appendChild(renderer.domElement);

    // ── Scene & Camera ────────────────────────────────────────────────────────
    const scene  = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(45, el.clientWidth / el.clientHeight, 0.1, 1000);
    camera.position.set(0, 0, 2.8);

    // ── Starfield (spherical backdrop) ────────────────────────────────────────
    const loader = new THREE.TextureLoader();
    loader.crossOrigin = "anonymous";

    const starGeo  = new THREE.SphereGeometry(90, 64, 64);
    const starMat  = new THREE.MeshBasicMaterial({ side: THREE.BackSide });
    loader.load(STARS_TEX, t => { starMat.map = t; starMat.needsUpdate = true; });
    scene.add(new THREE.Mesh(starGeo, starMat));

    // ── Earth sphere ──────────────────────────────────────────────────────────
    // SphereGeometry(radius, widthSeg, heightSeg)
    // High segment count for smooth surface + correct UV mapping for texture
    const EARTH_R = 1.0;
    const earthGeo = new THREE.SphereGeometry(EARTH_R, 128, 128);

    const dayTex   = loader.load(EARTH_DAY_TEX);
    const nightTex = loader.load(EARTH_NIGHT_TEX);
    const bumpTex  = loader.load(EARTH_BUMP_TEX);
    const specTex  = loader.load(EARTH_SPEC_TEX);

    // Custom shader material: blends day/night based on sun angle
    const earthMat = new THREE.ShaderMaterial({
      uniforms: {
        dayTexture:   { value: dayTex   },
        nightTexture: { value: nightTex },
        bumpTexture:  { value: bumpTex  },
        bumpScale:    { value: 0.05     },
        sunDirection: { value: new THREE.Vector3(1, 0.3, 0.5).normalize() },
      },
      vertexShader: `
        varying vec2 vUv;
        varying vec3 vNormal;
        varying vec3 vPosition;
        void main() {
          vUv = uv;
          vNormal = normalize(normalMatrix * normal);
          vPosition = (modelViewMatrix * vec4(position, 1.0)).xyz;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform sampler2D dayTexture;
        uniform sampler2D nightTexture;
        uniform sampler2D bumpTexture;
        uniform vec3 sunDirection;
        varying vec2 vUv;
        varying vec3 vNormal;
        void main() {
          vec3 day   = texture2D(dayTexture,   vUv).rgb;
          vec3 night = texture2D(nightTexture, vUv).rgb * 1.4;
          // bump tinting
          float bump = texture2D(bumpTexture, vUv).r;
          day = mix(day, day * 1.05, bump * 0.3);
          // sun diffuse
          vec3 sunDir = normalize(sunDirection);
          float cosAngle = dot(vNormal, sunDir);
          float dayMix = smoothstep(-0.2, 0.3, cosAngle);
          vec3 color = mix(night, day, dayMix);
          // rim / atmosphere
          float rimFactor = 1.0 - max(dot(normalize(-vPosition), vNormal), 0.0);
          rimFactor = pow(rimFactor, 3.5);
          color += vec3(0.05, 0.15, 0.35) * rimFactor * 0.8;
          gl_FragColor = vec4(color, 1.0);
        }
      `,
    });

    const earth = new THREE.Mesh(earthGeo, earthMat);
    scene.add(earth);

    // ── Atmosphere glow (additive shell slightly larger than earth) ────────────
    const atmGeo = new THREE.SphereGeometry(EARTH_R * 1.025, 64, 64);
    const atmMat = new THREE.ShaderMaterial({
      uniforms: { glowColor: { value: new THREE.Color(0x1a6fff) } },
      vertexShader: `
        varying float intensity;
        void main() {
          vec3 viewDir = normalize(cameraPosition - (modelMatrix * vec4(position,1.0)).xyz);
          intensity = pow(1.0 - dot(normalize(normal), viewDir), 3.5);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 glowColor;
        varying float intensity;
        void main() {
          gl_FragColor = vec4(glowColor, intensity * 0.6);
        }
      `,
      side: THREE.FrontSide,
      blending: THREE.AdditiveBlending,
      transparent: true,
      depthWrite: false,
    });
    scene.add(new THREE.Mesh(atmGeo, atmMat));

    // ── Cloud layer (slightly outside earth) ──────────────────────────────────
    const cloudGeo = new THREE.SphereGeometry(EARTH_R * 1.008, 64, 64);
    const cloudMat = new THREE.MeshPhongMaterial({ transparent: true, opacity: 0.35, depthWrite: false });
    loader.load(CLOUD_TEX, t => { cloudMat.map = t; cloudMat.needsUpdate = true; });
    const clouds = new THREE.Mesh(cloudGeo, cloudMat);
    scene.add(clouds);

    // ── Country boundaries (GeoJSON → neon-green lines on globe) ──────────────
    const BORDER_R = EARTH_R * 1.002; // slightly above surface
    const bordersGroup = new THREE.Group();
    scene.add(bordersGroup);

    // Helper: convert [lng, lat] to Vec3 on globe
    const geoToVec3 = (coord) => {
      const [lng, lat] = coord;
      const phi   = (90 - lat) * (Math.PI / 180);
      const theta = (lng + 180) * (Math.PI / 180);
      return new THREE.Vector3(
        -BORDER_R * Math.sin(phi) * Math.cos(theta),
         BORDER_R * Math.cos(phi),
         BORDER_R * Math.sin(phi) * Math.sin(theta)
      );
    };

    // Draw a single ring of coordinates as a THREE.Line
    const drawRing = (coords, material) => {
      const points = [];
      for (let i = 0; i < coords.length; i++) {
        points.push(geoToVec3(coords[i]));
      }
      const geometry = new THREE.BufferGeometry().setFromPoints(points);
      return new THREE.Line(geometry, material);
    };

    // Neon-green border material
    const borderMat = new THREE.LineBasicMaterial({
      color: 0x39ff14,
      transparent: true,
      opacity: 0.85,
      linewidth: 1,
    });

    // Glow pass: thicker, transparent, additive-blended
    const glowMat = new THREE.LineBasicMaterial({
      color: 0x39ff14,
      transparent: true,
      opacity: 0.25,
      linewidth: 2,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });

    fetch(GEOJSON_URL)
      .then(r => r.json())
      .then(geojson => {
        for (const feature of geojson.features) {
          const geom = feature.geometry;
          let polys = [];
          if (geom.type === 'Polygon') {
            polys = geom.coordinates;
          } else if (geom.type === 'MultiPolygon') {
            for (const poly of geom.coordinates) {
              polys.push(...poly);
            }
          }
          for (const ring of polys) {
            // Main border line
            bordersGroup.add(drawRing(ring, borderMat));
            // Glow pass
            bordersGroup.add(drawRing(ring, glowMat));
          }
        }
      })
      .catch(err => console.warn('Country borders GeoJSON failed:', err));

    // ── Lighting ──────────────────────────────────────────────────────────────
    const ambient = new THREE.AmbientLight(0xffffff, 0.08);
    scene.add(ambient);
    const sun = new THREE.DirectionalLight(0xfff8e7, 1.8);
    sun.position.set(5, 2, 3);
    scene.add(sun);

    // ── Aircraft markers (InstancedMesh for performance) ──────────────────────
    // Each marker = small cone (body) + tiny sphere (nose)
    const MAX_PLANES = 15000;
    const planeGeo = new THREE.ConeGeometry(0.003, 0.012, 4);   // 4-sided cone = diamond shape
    planeGeo.rotateX(Math.PI / 2);   // point toward +Z (forward)
    const planeMat = new THREE.MeshBasicMaterial({ color: 0x00fff7 });
    const planesMesh = new THREE.InstancedMesh(planeGeo, planeMat, MAX_PLANES);
    planesMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    planesMesh.count = 0;
    scene.add(planesMesh);

    // Selected plane highlight (single separate mesh, always on top)
    const selGeo  = new THREE.SphereGeometry(0.008, 8, 8);
    const selMat  = new THREE.MeshBasicMaterial({ color: 0xff003c });
    const selMesh = new THREE.Mesh(selGeo, selMat);
    selMesh.visible = false;
    scene.add(selMesh);

    // Glow ring for selected
    const ringGeo = new THREE.RingGeometry(0.010, 0.018, 32);
    const ringMat = new THREE.MeshBasicMaterial({ color: 0xff003c, side: THREE.DoubleSide, transparent: true, opacity: 0.5 });
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    ringMesh.visible = false;
    scene.add(ringMesh);

    // ── Orbit controls (manual implementation) ────────────────────────────────
    const camState = {
      spherical: new THREE.Spherical().setFromVector3(camera.position),
      dragging: false, lastX: 0, lastY: 0,
      velTheta: 0, velPhi: 0,
      autoRotate: true,
    };

    // ── Raycaster for click-to-select ──────────────────────────────────────────
    const raycaster = new THREE.Raycaster();
    raycaster.params.Points.threshold = 0.02;

    // ── Resize handler ────────────────────────────────────────────────────────
    const onResize = () => {
      if (!el) return;
      camera.aspect = el.clientWidth / el.clientHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(el.clientWidth, el.clientHeight);
    };
    window.addEventListener("resize", onResize);

    // ── Animation loop ────────────────────────────────────────────────────────
    let rafId;
    const dummy = new THREE.Object3D();
    const colorNormal   = new THREE.Color(0x00fff7);
    const colorMid      = new THREE.Color(0x00d4ff);
    const colorLow      = new THREE.Color(0xffd700);
    const colorVeryLow  = new THREE.Color(0xff6b35);

    const animate = () => {
      rafId = requestAnimationFrame(animate);

      // Auto-rotate
      if (!camState.dragging) {
        if (camState.autoRotate) camState.velTheta -= 0.0004;
        camState.spherical.theta += camState.velTheta;
        camState.spherical.phi   += camState.velPhi;
        camState.spherical.phi    = Math.max(0.15, Math.min(Math.PI - 0.15, camState.spherical.phi));
        camState.velTheta *= 0.92;
        camState.velPhi   *= 0.92;
        if (Math.abs(camState.velTheta) < 0.00005 && camState.autoRotate) camState.velTheta = -0.0004;
      }
      camera.position.setFromSpherical(camState.spherical);
      camera.lookAt(0, 0, 0);

      // Slow cloud drift
      clouds.rotation.y += 0.00008;

      renderer.render(scene, camera);
    };
    animate();

    // Store refs so aircraft updates can reach Three objects
    sceneRef.current = {
      planesMesh, selMesh, ringMesh, earthMat, camState,
      raycaster, camera, renderer, scene, dummy,
      colorNormal, colorMid, colorLow, colorVeryLow,
    };

    // ── Mouse / touch controls ────────────────────────────────────────────────
    const canvas = renderer.domElement;

    canvas.addEventListener("mousedown", e => {
      camState.dragging = true;
      camState.autoRotate = false;
      camState.lastX = e.clientX;
      camState.lastY = e.clientY;
      camState.velTheta = 0;
      camState.velPhi   = 0;
      pointerRef.current = { down: true, moved: false, startX: e.clientX, startY: e.clientY };
    });

    canvas.addEventListener("mousemove", e => {
      if (!camState.dragging) return;
      const dx = e.clientX - camState.lastX;
      const dy = e.clientY - camState.lastY;
      camState.velTheta = -dx * 0.005;
      camState.velPhi   = -dy * 0.005;
      camState.spherical.theta += camState.velTheta;
      camState.spherical.phi   += camState.velPhi;
      camState.spherical.phi    = Math.max(0.15, Math.min(Math.PI - 0.15, camState.spherical.phi));
      camState.lastX = e.clientX;
      camState.lastY = e.clientY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) pointerRef.current.moved = true;
    });

    const stopDrag = () => { camState.dragging = false; };
    canvas.addEventListener("mouseup",    stopDrag);
    canvas.addEventListener("mouseleave", stopDrag);

    canvas.addEventListener("wheel", e => {
      e.preventDefault();
      camState.autoRotate = false;
      camState.spherical.radius = Math.max(1.3, Math.min(6, camState.spherical.radius + e.deltaY * 0.002));
    }, { passive: false });

    // Touch support
    let lastTouchDist = null;
    canvas.addEventListener("touchstart", e => {
      if (e.touches.length === 1) {
        camState.dragging = true;
        camState.autoRotate = false;
        camState.lastX = e.touches[0].clientX;
        camState.lastY = e.touches[0].clientY;
      }
      if (e.touches.length === 2) {
        lastTouchDist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
      }
    });
    canvas.addEventListener("touchmove", e => {
      if (e.touches.length === 1 && camState.dragging) {
        const dx = e.touches[0].clientX - camState.lastX;
        const dy = e.touches[0].clientY - camState.lastY;
        camState.spherical.theta -= dx * 0.005;
        camState.spherical.phi   -= dy * 0.005;
        camState.spherical.phi    = Math.max(0.15, Math.min(Math.PI - 0.15, camState.spherical.phi));
        camState.lastX = e.touches[0].clientX;
        camState.lastY = e.touches[0].clientY;
      }
      if (e.touches.length === 2 && lastTouchDist !== null) {
        const dist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        camState.spherical.radius = Math.max(1.3, Math.min(6, camState.spherical.radius * (lastTouchDist / dist)));
        lastTouchDist = dist;
      }
    });
    canvas.addEventListener("touchend", () => { camState.dragging = false; });

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("resize", onResize);
      renderer.dispose();
      if (el.contains(renderer.domElement)) el.removeChild(renderer.domElement);
    };
  }, []); // run once

  // ── Update aircraft markers whenever data changes ────────────────────────
  useEffect(() => {
    const s = sceneRef.current;
    if (!s.planesMesh) return;
    const { planesMesh, selMesh, ringMesh, dummy, colorNormal, colorMid, colorLow, colorVeryLow, camera } = s;

    const LIFT = 1.008;   // markers sit 0.8% above surface
    planesMesh.count = Math.min(aircraft.length, 15000);

    aircraft.slice(0, 15000).forEach((a, i) => {
      const pos = latLngToVec3(a.latitude, a.longitude, LIFT);
      dummy.position.copy(pos);
      dummy.quaternion.copy(markerQuaternion(a.latitude, a.longitude, a.heading));
      // scale slightly with altitude
      const s2 = 0.7 + Math.min(a.altitude / 12000, 1) * 0.6;
      dummy.scale.setScalar(s2);
      dummy.updateMatrix();
      planesMesh.setMatrixAt(i, dummy.matrix);

      let col;
      if (a.altitude > 10000) col = colorNormal;
      else if (a.altitude > 5000) col = colorMid;
      else if (a.altitude > 2000) col = colorLow;
      else col = colorVeryLow;
      planesMesh.setColorAt(i, col);
    });

    planesMesh.instanceMatrix.needsUpdate = true;
    if (planesMesh.instanceColor) planesMesh.instanceColor.needsUpdate = true;

    // Selected plane highlight
    if (selectedIcao) {
      const sel = aircraft.find(a => a.icao24 === selectedIcao);
      if (sel) {
        const pos = latLngToVec3(sel.latitude, sel.longitude, LIFT + 0.005);
        selMesh.position.copy(pos);
        selMesh.visible = true;

        // Orient ring to face outward from globe
        ringMesh.position.copy(latLngToVec3(sel.latitude, sel.longitude, LIFT + 0.001));
        ringMesh.quaternion.copy(markerQuaternion(sel.latitude, sel.longitude, 0));
        ringMesh.visible = true;
      }
    } else {
      selMesh.visible  = false;
      ringMesh.visible = false;
    }
  }, [aircraft, selectedIcao]);

  // ── Click handler for plane selection ─────────────────────────────────────
  const handleClick = useCallback((e) => {
    if (pointerRef.current.moved) return;
    const s = sceneRef.current;
    if (!s.raycaster || !aircraft.length) return;

    const rect = e.currentTarget.getBoundingClientRect();
    const ndc  = new THREE.Vector2(
      ((e.clientX - rect.left)  / rect.width)  * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1
    );
    s.raycaster.setFromCamera(ndc, s.camera);

    // Test against instanced mesh
    const hits = s.raycaster.intersectObject(s.planesMesh);
    if (hits.length > 0) {
      const idx = hits[0].instanceId;
      if (idx !== undefined && idx < aircraft.length) {
        onSelect(aircraft[idx].icao24);
        return;
      }
    }
    onSelect(null);
  }, [aircraft, onSelect]);

  return (
    <div
      ref={mountRef}
      style={{ width: "100%", height: "100%", cursor: "grab", background: "#000" }}
      onClick={handleClick}
    />
  );
}

// ─── Main App ─────────────────────────────────────────────────────────────────
export default function App() {
  const [mode, setMode] = useState("2d"); // "2d" | "3d"
  const [aircraft, setAircraft] = useState([]);
  const [rawAircraft, setRawAircraft] = useState([]);
  const [selectedIcao, setSelectedIcao] = useState(null);
  const [loading, setLoading] = useState(true);
  const [lastUpdate, setLastUpdate] = useState(null);
  const [error, setError] = useState(null);
  const [searchVal, setSearchVal] = useState("");
  const [center, setCenter] = useState([20, 0]);
  const [zoom, setZoom] = useState(2.5);
  const [statusMsg, setStatusMsg] = useState("");
  const [showStats, setShowStats] = useState(true);
  const lastFetchRef = useRef(0);
  const rafRef = useRef(null);

  const fetchFlights = useCallback(async () => {
    try {
      setError(null);
      // If using a service that requires an API key in the URL, you would append it like:
      // const res = await fetch(`${API_URL}?api_key=${API_KEY}`);
      const res = await fetch(API_URL, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      
      // NOTE: If you change from OpenSky to another API (like AirLabs or AviationStack),
      // the data format will be different and you must update parseOpenSkyStates!
      const planes = parseOpenSkyStates(data);
      setRawAircraft(planes);
      setAircraft(planes);
      setLastUpdate(new Date());
      lastFetchRef.current = Date.now();
      setLoading(false);
    } catch (err) {
      setError("OpenSky API unavailable — using demo data");
      // Demo data
      const demo = Array.from({ length: 200 }, (_, i) => ({
        icao24: `demo${i}`,
        callsign: `FL${String(i).padStart(3, "0")}`,
        origin: ["US", "DE", "GB", "FR", "JP", "IN", "AU"][i % 7],
        longitude: (Math.random() * 360) - 180,
        latitude: (Math.random() * 140) - 70,
        altitude: Math.random() * 12000 + 1000,
        velocity: Math.random() * 200 + 150,
        heading: Math.random() * 360,
        verticalRate: (Math.random() - 0.5) * 10,
        onGround: false,
      }));
      setRawAircraft(demo);
      setAircraft(demo);
      lastFetchRef.current = Date.now();
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchFlights();
    const interval = setInterval(fetchFlights, POLL_INTERVAL);
    return () => clearInterval(interval);
  }, [fetchFlights]);

  // Dead reckoning – throttled to every 5 seconds instead of every frame
  useEffect(() => {
    // Immediate first update
    const update = () => {
      const dt = (Date.now() - lastFetchRef.current) / 1000;
      setAircraft(rawAircraft.map(p => deadReckon(p, dt)));
    };
    update();
    const intervalId = setInterval(update, 5000);
    return () => clearInterval(intervalId);
  }, [rawAircraft]);

  const selectedPlane = aircraft.find(a => a.icao24 === selectedIcao);

  const handleSearch = async (e) => {
    e.preventDefault();
    const val = searchVal.trim();
    if (!val) return;
    // Try coord parse
    const coordRx = /^(-?\d+\.?\d*)[,\s]+(-?\d+\.?\d*)$/;
    const m = val.match(coordRx);
    if (m) {
      const lat = parseFloat(m[1]), lng = parseFloat(m[2]);
      setCenter([lat, lng]);
      setZoom(7);
      setStatusMsg(`Locked: ${lat.toFixed(4)}, ${lng.toFixed(4)}`);
      return;
    }
    // Callsign search
    const match = aircraft.find(a => a.callsign.toUpperCase().includes(val.toUpperCase()));
    if (match) {
      setCenter([match.latitude, match.longitude]);
      setZoom(8);
      setSelectedIcao(match.icao24);
      setStatusMsg(`Target acquired: ${match.callsign}`);
      return;
    }
    // Geocode (CORS-limited in browser, try anyway)
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(val)}&format=json&limit=1`);
      const d = await r.json();
      if (d.length > 0) {
        setCenter([parseFloat(d[0].lat), parseFloat(d[0].lon)]);
        setZoom(7);
        setStatusMsg(`Navigating to: ${d[0].display_name.split(",")[0]}`);
      } else {
        setStatusMsg("No results found");
      }
    } catch {
      setStatusMsg("Geocoding unavailable");
    }
  };

  const altGroups = {
    "12000+": aircraft.filter(a => a.altitude > 12000).length,
    "8-12k": aircraft.filter(a => a.altitude > 8000 && a.altitude <= 12000).length,
    "2-8k": aircraft.filter(a => a.altitude > 2000 && a.altitude <= 8000).length,
    "<2k": aircraft.filter(a => a.altitude <= 2000).length,
  };

  return (
    <div style={{ width: "100vw", height: "100vh", background: "#020810", fontFamily: "'Courier New', monospace", overflow: "hidden", position: "relative" }}>
      {/* Map Canvas */}
      <div style={{ position: "absolute", inset: 0, zIndex: 0 }}>
        {mode === "2d"
          ? <Map2D aircraft={aircraft} selectedIcao={selectedIcao} onSelect={setSelectedIcao} center={center} zoom={zoom} onViewChange={(c, z) => { setCenter(c); setZoom(z); }} />
          : <Globe3D aircraft={aircraft} selectedIcao={selectedIcao} onSelect={setSelectedIcao} />
        }
      </div>

      {/* Scanline overlay */}
      <div style={{ position: "absolute", inset: 0, background: "repeating-linear-gradient(0deg, transparent, transparent 2px, rgba(0,0,0,0.03) 2px, rgba(0,0,0,0.03) 4px)", pointerEvents: "none", zIndex: 1005 }} />

      {/* Corner frame */}
      {["tl","tr","bl","br"].map(corner => (
        <div key={corner} style={{
          position: "absolute", zIndex: 1010, pointerEvents: "none",
          top: corner.includes("t") ? 0 : "auto",
          bottom: corner.includes("b") ? 0 : "auto",
          left: corner.includes("l") ? 0 : "auto",
          right: corner.includes("r") ? 0 : "auto",
          width: 60, height: 60,
          borderTop: corner.includes("t") ? "2px solid rgba(0,255,247,0.4)" : "none",
          borderBottom: corner.includes("b") ? "2px solid rgba(0,255,247,0.4)" : "none",
          borderLeft: corner.includes("l") ? "2px solid rgba(0,255,247,0.4)" : "none",
          borderRight: corner.includes("r") ? "2px solid rgba(0,255,247,0.4)" : "none",
        }} />
      ))}

      {/* TOP BAR */}
      <div style={{
        position: "absolute", top: 0, left: 0, right: 0, zIndex: 1020,
        background: "linear-gradient(180deg, #020810 0%, rgba(2,8,16,0.97) 100%)",
        opacity: 1,
        borderBottom: "1px solid rgba(0,255,247,0.15)",
        padding: "12px 24px",
        display: "flex", alignItems: "center", gap: 24,
      }}>
        {/* Logo */}
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div style={{ width: 32, height: 32, position: "relative" }}>
            <div style={{ position: "absolute", inset: 0, border: "2px solid #00fff7", borderRadius: "50%", animation: "spin 4s linear infinite" }} />
            <div style={{ position: "absolute", inset: 4, border: "1px solid rgba(0,255,247,0.4)", borderRadius: "50%" }} />
            <div style={{ position: "absolute", inset: "50%", transform: "translate(-50%,-50%)", width: 6, height: 6, background: "#00fff7", borderRadius: "50%", boxShadow: "0 0 10px #00fff7" }} />
          </div>
          <div>
            <div style={{ color: "#00fff7", fontSize: 13, letterSpacing: 4, fontWeight: 700, textShadow: "0 0 20px rgba(0,255,247,0.8)" }}>GLOBAL INTEL</div>
            <div style={{ color: "rgba(0,255,247,0.4)", fontSize: 8, letterSpacing: 6 }}>AERIAL SURVEILLANCE SYS</div>
          </div>
        </div>

        {/* Search */}
        <form onSubmit={handleSearch} style={{ flex: 1, maxWidth: 400, position: "relative" }}>
          <input
            value={searchVal}
            onChange={e => setSearchVal(e.target.value)}
            placeholder="SEARCH TARGET · LOCATION · CALLSIGN · COORDS"
            style={{
              width: "100%", background: "rgba(0,255,247,0.04)", border: "1px solid rgba(0,255,247,0.25)",
              color: "#00fff7", padding: "8px 44px 8px 14px", fontSize: 11, letterSpacing: 2,
              outline: "none", fontFamily: "inherit", boxSizing: "border-box",
              boxShadow: "0 0 20px rgba(0,255,247,0.1)",
            }}
          />
          <button type="submit" style={{ position: "absolute", right: 10, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", color: "#00fff7", cursor: "pointer", fontSize: 14 }}>⌕</button>
        </form>

        {/* Status */}
        {statusMsg && <div style={{ color: "#ffd700", fontSize: 10, letterSpacing: 2, animation: "fadeIn 0.3s" }}>{statusMsg}</div>}

        {/* Mode Toggle */}
        <div style={{ display: "flex", gap: 4 }}>
          {["2d", "3d"].map(m => (
            <button key={m} onClick={() => setMode(m)} style={{
              background: mode === m ? "rgba(0,255,247,0.15)" : "transparent",
              border: `1px solid ${mode === m ? "rgba(0,255,247,0.6)" : "rgba(0,255,247,0.2)"}`,
              color: mode === m ? "#00fff7" : "rgba(0,255,247,0.5)",
              padding: "6px 16px", cursor: "pointer", fontSize: 11, letterSpacing: 3,
              fontFamily: "inherit", transition: "all 0.2s",
              boxShadow: mode === m ? "0 0 15px rgba(0,255,247,0.2)" : "none",
            }}>{m.toUpperCase()} MAP</button>
          ))}
        </div>

        {/* Aircraft count */}
        <div style={{ textAlign: "right" }}>
          <div style={{ color: "#00fff7", fontSize: 20, fontWeight: 700, textShadow: "0 0 20px rgba(0,255,247,0.8)", letterSpacing: 2 }}>
            {loading ? "···" : aircraft.length.toLocaleString()}
          </div>
          <div style={{ color: "rgba(0,255,247,0.4)", fontSize: 8, letterSpacing: 4 }}>ACTIVE AIRCRAFT</div>
        </div>
      </div>

      {/* LEFT PANEL - Stats */}
      <div style={{
        position: "absolute", left: 16, top: 90, zIndex: 1020,
        background: "#020810", opacity: 1,
        border: "1px solid rgba(0,255,247,0.15)",
        padding: "16px",
        minWidth: 200,
      }}>
        <div style={{ color: "rgba(0,255,247,0.5)", fontSize: 8, letterSpacing: 5, marginBottom: 14 }}>ALTITUDE DISTRIBUTION</div>
        {Object.entries(altGroups).map(([label, count]) => (
          <div key={label} style={{ marginBottom: 10 }}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
              <span style={{ color: "rgba(255,255,255,0.6)", fontSize: 10, letterSpacing: 1 }}>{label}m</span>
              <span style={{ color: "#00fff7", fontSize: 10, letterSpacing: 1 }}>{count}</span>
            </div>
            <div style={{ height: 2, background: "rgba(0,255,247,0.1)", position: "relative" }}>
              <div style={{
                height: "100%", background: "#00fff7",
                width: `${aircraft.length ? (count / aircraft.length * 100) : 0}%`,
                boxShadow: "0 0 8px #00fff7",
                transition: "width 1s ease",
              }} />
            </div>
          </div>
        ))}

        <div style={{ marginTop: 16, paddingTop: 16, borderTop: "1px solid rgba(0,255,247,0.1)" }}>
          <div style={{ color: "rgba(0,255,247,0.5)", fontSize: 8, letterSpacing: 5, marginBottom: 10 }}>SYSTEM STATUS</div>
          {[
            { label: "DATA FEED", val: error ? "DEMO" : "LIVE", ok: !error },
            { label: "UPDATE CYCLE", val: "12s", ok: true },
            { label: "DEAD RECKON", val: "ACTIVE", ok: true },
            { label: "MODE", val: mode.toUpperCase(), ok: true },
          ].map(({ label, val, ok }) => (
            <div key={label} style={{ display: "flex", justifyContent: "space-between", marginBottom: 6, alignItems: "center" }}>
              <span style={{ color: "rgba(255,255,255,0.4)", fontSize: 9, letterSpacing: 1 }}>{label}</span>
              <span style={{ color: ok ? "#00ff88" : "#ffd700", fontSize: 9, letterSpacing: 1 }}>{val}</span>
            </div>
          ))}
        </div>

        {lastUpdate && (
          <div style={{ marginTop: 12, color: "rgba(0,255,247,0.3)", fontSize: 8, letterSpacing: 2 }}>
            LAST SYNC {lastUpdate.toTimeString().slice(0, 8)}
          </div>
        )}
      </div>

      {/* LEGEND */}
      <div style={{
        position: "absolute", left: 16, bottom: 24, zIndex: 1020,
        background: "#020810", opacity: 1,
        border: "1px solid rgba(0,255,247,0.15)", padding: "12px 16px",
      }}>
        <div style={{ color: "rgba(0,255,247,0.5)", fontSize: 8, letterSpacing: 5, marginBottom: 10 }}>ALTITUDE LEGEND</div>
        {[
          { col: "#00fff7", label: ">10,000m" },
          { col: "#00d4ff", label: "5,000–10,000m" },
          { col: "#ffd700", label: "2,000–5,000m" },
          { col: "#ff6b35", label: "<2,000m" },
        ].map(({ col, label }) => (
          <div key={label} style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
            <div style={{ width: 10, height: 10, background: col, boxShadow: `0 0 8px ${col}`, clipPath: "polygon(50% 0%, 62% 62%, 50% 48%, 38% 62%)" }} />
            <span style={{ color: "rgba(255,255,255,0.5)", fontSize: 9 }}>{label}</span>
          </div>
        ))}
      </div>

      {/* TARGET LOCKED PANEL */}
      {selectedPlane && (
        <div style={{
          position: "absolute", right: 16, top: 90, zIndex: 1030,
          background: "#020810", opacity: 1,
          border: "1px solid rgba(255,0,60,0.5)",
          boxShadow: "0 0 30px rgba(255,0,60,0.2), inset 0 0 30px rgba(255,0,60,0.03)",
          padding: "20px",
          minWidth: 260,
          animation: "slideIn 0.3s ease",
        }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
            <div style={{ color: "#ff003c", fontSize: 10, letterSpacing: 5, fontWeight: 700, textShadow: "0 0 15px rgba(255,0,60,0.8)" }}>
              ◉ TARGET LOCKED
            </div>
            <button onClick={() => setSelectedIcao(null)} style={{ background: "none", border: "none", color: "rgba(255,0,60,0.6)", cursor: "pointer", fontSize: 16 }}>✕</button>
          </div>

          <div style={{ fontSize: 28, color: "#fff", letterSpacing: 4, fontWeight: 700, marginBottom: 4, textShadow: "0 0 20px rgba(255,255,255,0.5)" }}>
            {selectedPlane.callsign}
          </div>
          <div style={{ color: "rgba(255,255,255,0.35)", fontSize: 9, letterSpacing: 4, marginBottom: 20 }}>
            ICAO24: {selectedPlane.icao24.toUpperCase()}
          </div>

          {[
            { label: "ORIGIN COUNTRY", val: selectedPlane.origin },
            { label: "ALTITUDE", val: `${Math.round(selectedPlane.altitude).toLocaleString()} m`, accent: altitudeColor(selectedPlane.altitude) },
            { label: "VELOCITY", val: `${Math.round(selectedPlane.velocity)} m/s` },
            { label: "HEADING", val: `${Math.round(selectedPlane.heading)}°` },
            { label: "VERT RATE", val: `${selectedPlane.verticalRate.toFixed(1)} m/s`, accent: selectedPlane.verticalRate > 0 ? "#00ff88" : selectedPlane.verticalRate < 0 ? "#ff6b35" : "#fff" },
            { label: "LATITUDE", val: selectedPlane.latitude.toFixed(4) + "°" },
            { label: "LONGITUDE", val: selectedPlane.longitude.toFixed(4) + "°" },
          ].map(({ label, val, accent }) => (
            <div key={label} style={{ display: "flex", justifyContent: "space-between", marginBottom: 10, paddingBottom: 10, borderBottom: "1px solid rgba(255,255,255,0.05)" }}>
              <span style={{ color: "rgba(255,255,255,0.35)", fontSize: 9, letterSpacing: 2 }}>{label}</span>
              <span style={{ color: accent || "#00fff7", fontSize: 11, letterSpacing: 2, fontWeight: 600 }}>{val}</span>
            </div>
          ))}

          <button onClick={() => {
            setCenter([selectedPlane.latitude, selectedPlane.longitude]);
            setZoom(8);
          }} style={{
            width: "100%", marginTop: 8, background: "rgba(255,0,60,0.1)",
            border: "1px solid rgba(255,0,60,0.4)", color: "#ff003c",
            padding: "8px", cursor: "pointer", fontSize: 9, letterSpacing: 3, fontFamily: "inherit",
          }}>
            TRACK TARGET
          </button>
        </div>
      )}

      {/* Loading overlay */}
      {loading && (
        <div style={{
          position: "absolute", inset: 0, zIndex: 1050,
          background: "rgba(2,8,16,0.92)", display: "flex", alignItems: "center", justifyContent: "center",
          flexDirection: "column", gap: 20,
        }}>
          <div style={{ width: 80, height: 80, position: "relative" }}>
            {[0,1,2].map(i => (
              <div key={i} style={{
                position: "absolute", inset: i * 10, borderRadius: "50%",
                border: `1px solid rgba(0,255,247,${0.8 - i * 0.25})`,
                animation: `spin ${1 + i * 0.5}s linear infinite ${i % 2 ? "reverse" : ""}`,
              }} />
            ))}
          </div>
          <div style={{ color: "#00fff7", fontSize: 11, letterSpacing: 6 }}>ACQUIRING SIGNAL</div>
          <div style={{ color: "rgba(0,255,247,0.4)", fontSize: 9, letterSpacing: 4 }}>CONNECTING TO OPENSKY NETWORK...</div>
        </div>
      )}

      {/* Error banner */}
      {error && !loading && (
        <div style={{
          position: "absolute", bottom: 80, left: "50%", transform: "translateX(-50%)",
          background: "rgba(255,180,0,0.1)", border: "1px solid rgba(255,180,0,0.4)",
          color: "#ffd700", padding: "8px 20px", fontSize: 10, letterSpacing: 3, zIndex: 1020,
          opacity: 1,
        }}>
          ⚠ {error}
        </div>
      )}

      {/* BOTTOM BAR */}
      <div style={{
        position: "absolute", bottom: 0, left: 0, right: 0, zIndex: 1020,
        background: "linear-gradient(0deg, rgba(2,8,16,0.95) 0%, transparent 100%)",
        padding: "12px 24px", display: "flex", alignItems: "center", justifyContent: "space-between",
      }}>
        <div style={{ color: "rgba(0,255,247,0.3)", fontSize: 8, letterSpacing: 4 }}>
          SRC: OPENSKY-NETWORK.ORG · REFRESH: 12s · DEAD RECKONING: ENABLED
        </div>
        <div style={{ display: "flex", gap: 24 }}>
          {mode === "2d" && (
            <div style={{ color: "rgba(0,255,247,0.3)", fontSize: 8, letterSpacing: 3 }}>
              DRAG TO PAN · SCROLL TO ZOOM · CLICK AIRCRAFT TO SELECT
            </div>
          )}
          {mode === "3d" && (
            <div style={{ color: "rgba(0,255,247,0.3)", fontSize: 8, letterSpacing: 3 }}>
              DRAG TO ROTATE · SCROLL TO ZOOM · CLICK AIRCRAFT TO SELECT · TEXTURES: NASA BLUE MARBLE
            </div>
          )}
        </div>
      </div>

      <style>{`
        @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
        @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
        @keyframes slideIn { from { opacity: 0; transform: translateX(20px); } to { opacity: 1; transform: translateX(0); } }
        * { box-sizing: border-box; }
        ::-webkit-scrollbar { width: 4px; background: #020810; }
        ::-webkit-scrollbar-thumb { background: rgba(0,255,247,0.3); }
        input::placeholder { color: rgba(0,255,247,0.3); }
      `}</style>
    </div>
  );
}
