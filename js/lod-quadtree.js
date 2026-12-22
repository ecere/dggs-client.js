const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const EARTH_RADIUS_M = 6371008.8;

export function buildLodTiers({ maxRefinementLevel = 17, defaultDepth = 10 } = {}) {
  return {
    maxRefinementLevel,
    defaultDepth,
    maxRootLevel: Math.max(0, maxRefinementLevel - defaultDepth)
  };
}

function degToEcef(lonDeg, latDeg, alt = 0) {
  const lon = lonDeg * DEG2RAD;
  const lat = latDeg * DEG2RAD;
  const r = EARTH_RADIUS_M + alt;
  const cosLat = Math.cos(lat);
  return [
    r * cosLat * Math.cos(lon),
    r * cosLat * Math.sin(lon),
    r * Math.sin(lat)
  ];
}

function radToEcef(lonRad, latRad, alt = 0) {
  const r = EARTH_RADIUS_M + alt;
  const cosLat = Math.cos(latRad);
  return [
    r * cosLat * Math.cos(lonRad),
    r * cosLat * Math.sin(lonRad),
    r * Math.sin(latRad)
  ];
}

function angularDistDeg(lon1, lat1, lon2, lat2) {
  const phi1 = lat1 * DEG2RAD;
  const phi2 = lat2 * DEG2RAD;
  const dLambda = (lon2 - lon1) * DEG2RAD;
  const cosC =
    Math.sin(phi1) * Math.sin(phi2) +
    Math.cos(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  return Math.acos(Math.max(-1, Math.min(1, cosC))) * RAD2DEG;
}

/**
 * Extracts the 6 normalized inward-pointing frustum planes [nx, ny, nz, d]
 * from a column-major 4x4 viewProjectionMatrix (Gribb-Hartmann method).
 */
function extractFrustumPlanes(m) {
  const raw = [
    [m[3] + m[0], m[7] + m[4], m[11] + m[8],  m[15] + m[12]], // Left
    [m[3] - m[0], m[7] - m[4], m[11] - m[8],  m[15] - m[12]], // Right
    [m[3] + m[1], m[7] + m[5], m[11] + m[9],  m[15] + m[13]], // Bottom
    [m[3] - m[1], m[7] - m[5], m[11] - m[9],  m[15] - m[13]], // Top
    [m[3] + m[2], m[7] + m[6], m[11] + m[10], m[15] + m[14]], // Near
    [m[3] - m[2], m[7] - m[6], m[11] - m[10], m[15] - m[14]]  // Far
  ];

  return raw.map(([nx, ny, nz, d]) => {
    const invLen = 1 / Math.hypot(nx, ny, nz);
    return [nx * invLen, ny * invLen, nz * invLen, d * invLen];
  });
}

/**
 * Intersects a screen pixel ray with the Earth sphere (R = EARTH_RADIUS_M).
 * If the ray misses the limb (above horizon), projects the closest approach point onto the Earth limb.
 */
function raycastEarthOrLimb(viewport, sx, sy) {
  const nearP = viewport.unproject([sx, sy, 0]);
  const farP  = viewport.unproject([sx, sy, 1]);
  const dx = farP[0] - nearP[0];
  const dy = farP[1] - nearP[1];
  const dz = farP[2] - nearP[2];

  const a = dx * dx + dy * dy + dz * dz;
  if (a <= 0) return null;

  const b = 2 * (nearP[0] * dx + nearP[1] * dy + nearP[2] * dz);
  const c = nearP[0] * nearP[0] + nearP[1] * nearP[1] + nearP[2] * nearP[2] - EARTH_RADIUS_M * EARTH_RADIUS_M;
  const disc = b * b - 4 * a * c;

  let hx, hy, hz;
  if (disc >= 0) {
    const t = (-b - Math.sqrt(disc)) / (2 * a);
    if (t <= 0) return null;
    hx = nearP[0] + t * dx;
    hy = nearP[1] + t * dy;
    hz = nearP[2] + t * dz;
  } else {
    // Ray passes above Earth's horizon: find closest point on ray to Earth's center and project to sphere
    const tClosest = Math.max(0, -b / (2 * a));
    const cx = nearP[0] + tClosest * dx;
    const cy = nearP[1] + tClosest * dy;
    const cz = nearP[2] + tClosest * dz;
    const len = Math.hypot(cx, cy, cz);
    if (len <= 0) return null;
    const scale = EARTH_RADIUS_M / len;
    hx = cx * scale;
    hy = cy * scale;
    hz = cz * scale;
  }

  const lat = Math.asin(Math.max(-1, Math.min(1, hz / EARTH_RADIUS_M))) * RAD2DEG;
  const lon = Math.atan2(hy, hx) * RAD2DEG;
  return { lon, lat };
}

export function computeDggalTier(rs, cameraGeo, viewportHeightPx, meta, targetHexPx = 3)
{
  const maxRef = meta?.maxRefinementLevel ?? 17;
  const defDepth = meta?.defaultDepth ?? 10;
  const maxRoot = meta?.maxRootLevel ?? Math.max(0, maxRef - defDepth);

  const alt = Math.max(300, cameraGeo.alt ?? 45_000);
  const fovRad = (cameraGeo.fov ?? 53) * DEG2RAD;
  const hPx = Math.max(200, viewportHeightPx || 800);

  const metersPerPixel = (2 * alt * Math.tan(fovRad * 0.5)) / hPx;
  const desiredMetersPerSubZone = metersPerPixel * targetHexPx;

  const rawParentLevel = rs.getLevelFromMetersPerSubZone(desiredMetersPerSubZone, defDepth);
  if (rawParentLevel >= 4) {
    const rootLevel = Math.min(maxRoot, rawParentLevel);
    return {
      rootLevel,
      zoneDepth: defDepth,
      leafLevel: rootLevel + defDepth
    };
  }

  const rawLeafLevel = Math.max(4, Math.min(maxRef, rs.getLevelFromMetersPerSubZone(desiredMetersPerSubZone, 0)));
  if (rawLeafLevel >= 8) {
    const overviewRoot = Math.min(4, maxRoot);
    const zoneDepth = Math.max(4, Math.min(defDepth, rawLeafLevel - overviewRoot));
    return {
      rootLevel: overviewRoot,
      zoneDepth,
      leafLevel: overviewRoot + zoneDepth
    };
  }

  const zoneDepth = Math.max(4, Math.min(defDepth, rawLeafLevel));
  return {
    rootLevel: 0,
    zoneDepth,
    leafLevel: zoneDepth
  };
}

function maxGroundRangeDegForTier(rs, tier, pitchDeg = 90) {
  if (pitchDeg >= 55) return 88.0;

  const horizonBlend = (55 - Math.max(0, pitchDeg)) / 55;
  const cellSpacingM = rs.getMetersPerSubZoneFromLevel(tier.rootLevel, tier.zoneDepth);
  const maxCellsToHorizon = 320;
  const tiltedCapDeg = Math.min(75.0, Math.max(0.65, (cellSpacingM * maxCellsToHorizon) / 111_320));

  return 88.0 + (tiltedCapDeg - 88.0) * horizonBlend;
}

/**
 * Exact 3D Frustum + Spherical Cap intersection test for a DGGS zone.
 */
function zoneIntersectsFrustum3D(rs, zone, planes, cameraGeo, effectiveMaxDeg) {
  const c = rs.getZoneWGS84Centroid(zone);
  const cLonDeg = c.lon * RAD2DEG;
  const cLatDeg = c.lat * RAD2DEG;
  const centerEcef = radToEcef(c.lon, c.lat, 0);

  const verts = rs.getZoneWGS84Vertices(zone);
  let maxRadiusM = 0;
  let maxAngularRadiusDeg = 0;

  for (const v of verts) {
    const vEcef = radToEcef(v.lon, v.lat, 0);
    const distM = Math.hypot(
      vEcef[0] - centerEcef[0],
      vEcef[1] - centerEcef[1],
      vEcef[2] - centerEcef[2]
    );
    if (distM > maxRadiusM) maxRadiusM = distM;

    const angDeg = angularDistDeg(cLonDeg, cLatDeg, v.lon * RAD2DEG, v.lat * RAD2DEG);
    if (angDeg > maxAngularRadiusDeg) maxAngularRadiusDeg = angDeg;
  }

  // Pad bounding sphere slightly for max building extrusion height (~4 km)
  const boundingRadiusM = maxRadiusM + 4500;

  // 1. Spherical horizon / range cull: reject if closest point of zone is past horizon
  const centerDistDeg = angularDistDeg(cameraGeo.lon, cameraGeo.lat, cLonDeg, cLatDeg);
  if (centerDistDeg - maxAngularRadiusDeg > effectiveMaxDeg) {
    return false;
  }

  // 2. Exact 6-plane 3D frustum vs bounding sphere test
  for (let i = 0; i < 6; i++) {
    const [nx, ny, nz, d] = planes[i];
    const signedDist = nx * centerEcef[0] + ny * centerEcef[1] + nz * centerEcef[2] + d;
    if (signedDist < -boundingRadiusM) {
      return false;
    }
  }

  return true;
}

export function selectVisibleRootZones(
  viewport,
  cameraGeo,
  zoom,
  rs,
  { tiers = buildLodTiers(), targetHexPx = 3 } = {}
) {
  const width = viewport.width || window.innerWidth;
  const height = viewport.height || window.innerHeight;
  const uniformTier = computeDggalTier(rs, cameraGeo, height, tiers, targetHexPx);
  const maxRangeDeg = maxGroundRangeDegForTier(rs, uniformTier, cameraGeo.pitch ?? 90);

  const alt = Math.max(300, cameraGeo.alt ?? 45_000);
  const planetHorizonDeg = Math.acos(EARTH_RADIUS_M / (EARTH_RADIUS_M + alt)) * RAD2DEG;
  const effectiveMaxDeg = Math.min(planetHorizonDeg, maxRangeDeg);

  // Sample a 5x5 grid across the screen onto the Earth sphere/limb to find the true visible geographic extent
  let minLon = Infinity, minLat = Infinity;
  let maxLon = -Infinity, maxLat = -Infinity;
  let validHits = 0;

  for (let gy = 0; gy <= 4; gy++) {
    const sy = (gy / 4) * height;
    for (let gx = 0; gx <= 4; gx++) {
      const sx = (gx / 4) * width;
      const hit = raycastEarthOrLimb(viewport, sx, sy);
      if (!hit) continue;
      validHits++;
      if (hit.lon < minLon) minLon = hit.lon;
      if (hit.lon > maxLon) maxLon = hit.lon;
      if (hit.lat < minLat) minLat = hit.lat;
      if (hit.lat > maxLat) maxLat = hit.lat;
    }
  }

  // Fallback to camera sub-point if no rays hit
  if (validHits === 0) {
    minLon = maxLon = cameraGeo.lon;
    minLat = maxLat = cameraGeo.lat;
  }

  // Clamp geographic span to effectiveMaxDeg around camera sub-point
  const latCap = Math.min(89.9, effectiveMaxDeg);
  const clampedMinLat = Math.max(-85, Math.max(cameraGeo.lat - latCap, minLat));
  const clampedMaxLat = Math.min(85,  Math.min(cameraGeo.lat + latCap, maxLat));

  const cosMinLat = Math.max(0.15, Math.cos(Math.max(Math.abs(clampedMinLat), Math.abs(clampedMaxLat)) * DEG2RAD));
  const lonCap = Math.min(179.9, effectiveMaxDeg / cosMinLat);

  // If view spans antimeridian or near-global, query whole world; otherwise pad by 1 root zone radius for listZones candidate generation
  const spansWide = (maxLon - minLon) > 160 || effectiveMaxDeg > 70;
  const rootSpacingM = rs.getMetersPerSubZoneFromLevel(uniformTier.rootLevel, 0);
  const zonePadLat = (rootSpacingM / 111_320) * 1.2;
  const zonePadLon = zonePadLat / cosMinLat;

  const queryExtent = spansWide
    ? { ll: { lat: -85 * DEG2RAD, lon: -179.9 * DEG2RAD }, ur: { lat: 85 * DEG2RAD, lon: 179.9 * DEG2RAD } }
    : {
        ll: {
          lat: Math.max(-85, clampedMinLat - zonePadLat) * DEG2RAD,
          lon: Math.max(-179.9, Math.max(cameraGeo.lon - lonCap, minLon) - zonePadLon) * DEG2RAD
        },
        ur: {
          lat: Math.min(85, clampedMaxLat + zonePadLat) * DEG2RAD,
          lon: Math.min(179.9, Math.min(cameraGeo.lon + lonCap, maxLon) + zonePadLon) * DEG2RAD
        }
      };

  const planes = extractFrustumPlanes(viewport.viewProjectionMatrix);
  const candidates = rs.listZones(uniformTier.rootLevel, queryExtent);
  const dedupedRoots = new Map();

  for (const z of candidates) {
    if (dedupedRoots.has(z)) continue;

    if (!zoneIntersectsFrustum3D(rs, z, planes, cameraGeo, effectiveMaxDeg)) continue;

    dedupedRoots.set(z, {
      zone: z,
      zoneTextId: rs.getZoneTextID(z),
      rootLevel: uniformTier.rootLevel,
      zoneDepth: uniformTier.zoneDepth,
      leafLevel: uniformTier.leafLevel
    });
  }

  const extentDeg = {
    minLon: (queryExtent.ll.lon * RAD2DEG).toFixed(2),
    minLat: (queryExtent.ll.lat * RAD2DEG).toFixed(2),
    maxLon: (queryExtent.ur.lon * RAD2DEG).toFixed(2),
    maxLat: (queryExtent.ur.lat * RAD2DEG).toFixed(2)
  };

  return { dedupedRoots, leafNodes: [], extentDeg };
}
