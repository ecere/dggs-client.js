const DEG2RAD = Math.PI / 180;
export const EARTH_RADIUS_M = 6371008.8;
export const GLOBE_RADIUS_M = EARTH_RADIUS_M - 15;
export const MERCATOR_MAX_LAT = 85.05112878;

export function mercatorYToLatDeg(yFrac) {
  const n = Math.PI - 2 * Math.PI * yFrac;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

export function latToMercatorY(latDeg) {
  const clamped = Math.max(-MERCATOR_MAX_LAT, Math.min(MERCATOR_MAX_LAT, latDeg));
  const latRad = clamped * DEG2RAD;
  return (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) * 0.5;
}

export function buildPolarCapMesh(isNorth, lonBands = 64, radius = GLOBE_RADIUS_M) {
  const poleLat = (isNorth ? 90 : -90) * DEG2RAD;
  const edgeLat = (isNorth ? MERCATOR_MAX_LAT : -MERCATOR_MAX_LAT) * DEG2RAD;

  const positions = Array.of();
  const uvs = Array.of();
  const slices = Array.of();

  const pz = Math.sin(poleLat) * radius;
  const cosEdge = Math.cos(edgeLat);
  const sinEdge = Math.sin(edgeLat);

  for (let i = 0; i < lonBands; i++) {
    const lon0 = (-180 + (i / lonBands) * 360) * DEG2RAD;
    const lon1 = (-180 + ((i + 1) / lonBands) * 360) * DEG2RAD;

    const x0 = cosEdge * Math.cos(lon0) * radius;
    const y0 = cosEdge * Math.sin(lon0) * radius;
    const z0 = sinEdge * radius;

    const x1 = cosEdge * Math.cos(lon1) * radius;
    const y1 = cosEdge * Math.sin(lon1) * radius;
    const z1 = sinEdge * radius;

    if (isNorth) {
      positions.push(0, 0, pz, x0, y0, z0, x1, y1, z1);
    } else {
      positions.push(0, 0, pz, x1, y1, z1, x0, y0, z0);
    }
    uvs.push(0.5, 0.5, 0.5, 0.5, 0.5, 0.5);
    slices.push(-1, -1, -1);
  }

  return {
    positions: new Float32Array(positions),
    uvs: new Float32Array(uvs),
    slices: new Float32Array(slices)
  };
}
export function buildTilePatchVertices(z, x, y, sliceIndex) {
  const n = Math.pow(2, z);
  const westDeg = (x / n) * 360 - 180;
  const eastDeg = ((x + 1) / n) * 360 - 180;
  const northDeg = mercatorYToLatDeg(y / n);
  const southDeg = mercatorYToLatDeg((y + 1) / n);

  const segs = z <= 2 ? 12 : z <= 4 ? 6 : z <= 6 ? 3 : 2;
  const stride = segs + 1;
  const gridPos = new Float32Array(stride * stride * 3);
  const gridUv = new Float32Array(stride * stride * 2);

  const vNorth = latToMercatorY(northDeg);
  const vSouth = latToMercatorY(southDeg);
  const vSpan = Math.max(1e-9, vSouth - vNorth);

  let g = 0;
  for (let iy = 0; iy <= segs; iy++) {
    const ty = iy / segs;
    const latDeg = northDeg + (southDeg - northDeg) * ty;
    const lat = latDeg * DEG2RAD;
    const cosLat = Math.cos(lat);
    const sinLat = Math.sin(lat);
    const texV = (latToMercatorY(latDeg) - vNorth) / vSpan;

    for (let ix = 0; ix <= segs; ix++) {
      const tx = ix / segs;
      const lon = (westDeg + (eastDeg - westDeg) * tx) * DEG2RAD;

      gridPos[g * 3]     = cosLat * Math.cos(lon) * GLOBE_RADIUS_M;
      gridPos[g * 3 + 1] = cosLat * Math.sin(lon) * GLOBE_RADIUS_M;
      gridPos[g * 3 + 2] = sinLat * GLOBE_RADIUS_M;

      gridUv[g * 2]     = tx;
      gridUv[g * 2 + 1] = texV;
      g++;
    }
  }

  const triVerts = segs * segs * 6;
  const positions = new Float32Array(triVerts * 3);
  const uvs = new Float32Array(triVerts * 2);
  const slices = new Float32Array(triVerts);

  let pOut = 0, uOut = 0, sOut = 0;
  const pushVert = idx => {
    positions[pOut++] = gridPos[idx * 3];
    positions[pOut++] = gridPos[idx * 3 + 1];
    positions[pOut++] = gridPos[idx * 3 + 2];
    uvs[uOut++] = gridUv[idx * 2];
    uvs[uOut++] = gridUv[idx * 2 + 1];
    slices[sOut++] = sliceIndex;
  };

  for (let iy = 0; iy < segs; iy++) {
    for (let ix = 0; ix < segs; ix++) {
      const a = iy * stride + ix;
      const b = a + stride;
      const c = a + 1;
      const d = b + 1;
      pushVert(a); pushVert(b); pushVert(c);
      pushVert(c); pushVert(b); pushVert(d);
    }
  }

  return { positions, uvs, slices };
}

export function mergePatchBuffers(patches) {
  let totalVerts = 0;
  for (const p of patches) totalVerts += p.slices.length;

  const allPos = new Float32Array(totalVerts * 3);
  const allUv = new Float32Array(totalVerts * 2);
  const allSlice = new Float32Array(totalVerts);

  let vOffset = 0;
  for (const p of patches) {
    allPos.set(p.positions, vOffset * 3);
    allUv.set(p.uvs, vOffset * 2);
    allSlice.set(p.slices, vOffset);
    vOffset += p.slices.length;
  }

  return { allPos, allUv, allSlice, totalVerts };
}
function lonLatToEcefUnit(lonDeg, latDeg) {
  const lon = lonDeg * DEG2RAD;
  const lat = latDeg * DEG2RAD;
  const cosLat = Math.cos(lat);
  return Array.of(cosLat * Math.cos(lon), cosLat * Math.sin(lon), Math.sin(lat));
}

function extractFrustumPlanes(vpMat) {
  const m = vpMat;
  const raw = Array.of(
    Array.of(m[3] + m[0], m[7] + m[4], m[11] + m[8],  m[15] + m[12]),
    Array.of(m[3] - m[0], m[7] - m[4], m[11] - m[8],  m[15] - m[12]),
    Array.of(m[3] + m[1], m[7] + m[5], m[11] + m[9],  m[15] + m[13]),
    Array.of(m[3] - m[1], m[7] - m[5], m[11] - m[9],  m[15] - m[13]),
    Array.of(m[3] + m[2], m[7] + m[6], m[11] + m[10], m[15] + m[14]),
    Array.of(m[3] - m[2], m[7] - m[6], m[11] - m[10], m[15] - m[14])
  );
  return raw.map(p => {
    const len = Math.hypot(p[0], p[1], p[2]) || 1;
    return Array.of(p[0] / len, p[1] / len, p[2] / len, p[3] / len);
  });
}

function isTileVisibleInFrustum(z, x, y, planes, eyeEcef) {
  const n = Math.pow(2, z);
  const west = (x / n) * 360 - 180;
  const east = ((x + 1) / n) * 360 - 180;
  const north = mercatorYToLatDeg(y / n);
  const south = mercatorYToLatDeg((y + 1) / n);
  const midLon = (west + east) * 0.5;
  const midLat = (north + south) * 0.5;

  const cUnit = lonLatToEcefUnit(midLon, midLat);
  const cx = cUnit[0] * GLOBE_RADIUS_M;
  const cy = cUnit[1] * GLOBE_RADIUS_M;
  const cz = cUnit[2] * GLOBE_RADIUS_M;

  const nwUnit = lonLatToEcefUnit(west, north);
  const dx = (nwUnit[0] - cUnit[0]) * GLOBE_RADIUS_M;
  const dy = (nwUnit[1] - cUnit[1]) * GLOBE_RADIUS_M;
  const dz = (nwUnit[2] - cUnit[2]) * GLOBE_RADIUS_M;
  const boundRadius = Math.hypot(dx, dy, dz) * 1.15;

  const eyeDist = Math.hypot(eyeEcef[0], eyeEcef[1], eyeEcef[2]);
  const dotEye = cUnit[0] * eyeEcef[0] + cUnit[1] * eyeEcef[1] + cUnit[2] * eyeEcef[2];
  const horizonMinCos = GLOBE_RADIUS_M / Math.max(GLOBE_RADIUS_M + 1, eyeDist);
  const angularMargin = boundRadius / GLOBE_RADIUS_M;
  if (dotEye / eyeDist < Math.cos(Math.acos(horizonMinCos) + angularMargin)) {
    return false;
  }

  for (let i = 0; i < 6; i++) {
    const p = planes[i];
    if (p[0] * cx + p[1] * cy + p[2] * cz + p[3] < -boundRadius) return false;
  }
  return true;
}

let lastStatsKey = '';

export function selectWantedMercatorTiles(vpMat, camera, minZoom = 2, maxZoom = 14) {
  const alt = Math.max(300, camera?.alt ?? 4_800_000);
  const camLat = camera?.lat ?? 45.42;
  const cosCamLat = Math.max(0.25, Math.cos(camLat * DEG2RAD));
  const fovRad = (camera?.fov ?? 53) * DEG2RAD;
  const screenH = window.innerHeight || 900;
  const metersPerPixelAt1m = (2 * Math.tan(fovRad * 0.5)) / screenH;

  const desiredMetersPerTile = alt * metersPerPixelAt1m * 256;
  const worldSpanAtLat = 2 * Math.PI * GLOBE_RADIUS_M * cosCamLat;
  const rawCenterZ = Math.round(Math.log2(worldSpanAtLat / Math.max(100, desiredMetersPerTile)));
  const targetZ = Math.max(minZoom, Math.min(maxZoom, rawCenterZ));

  const planes = extractFrustumPlanes(vpMat);
  const camUnit = lonLatToEcefUnit(camera?.lon ?? -75.70, camLat);
  const rEye = EARTH_RADIUS_M + alt;
  const eyeEcef = Array.of(camUnit[0] * rEye, camUnit[1] * rEye, camUnit[2] * rEye);

  const wantedTiles = Array.of();

  function traverse(z, x, y) {
    if (!isTileVisibleInFrustum(z, x, y, planes, eyeEcef)) return;

    const n = Math.pow(2, z);
    const west = (x / n) * 360 - 180;
    const east = ((x + 1) / n) * 360 - 180;
    const north = mercatorYToLatDeg(y / n);
    const south = mercatorYToLatDeg((y + 1) / n);
    const midLon = (west + east) * 0.5;
    const midLat = (north + south) * 0.5;

    const cUnit = lonLatToEcefUnit(midLon, midLat);
    const cx = cUnit[0] * GLOBE_RADIUS_M;
    const cy = cUnit[1] * GLOBE_RADIUS_M;
    const cz = cUnit[2] * GLOBE_RADIUS_M;

    const distToEye = Math.max(100, Math.hypot(cx - eyeEcef[0], cy - eyeEcef[1], cz - eyeEcef[2]));
    const tileArcMeters = (2 * Math.PI * GLOBE_RADIUS_M * Math.max(0.25, Math.cos(midLat * DEG2RAD))) / n;
    const projectedPx = tileArcMeters / (distToEye * metersPerPixelAt1m);

    const leafZ = projectedPx > 260 ? targetZ : Math.max(minZoom, targetZ - 1);
    if (z < leafZ && z < maxZoom) {
      const cz1 = z + 1;
      for (let dx = 0; dx < 2; dx++) {
        for (let dy = 0; dy < 2; dy++) {
          traverse(cz1, x * 2 + dx, y * 2 + dy);
        }
      }
      return;
    }

    wantedTiles.push({ key: `${z}/${x}/${y}`, z, x, y, distToEye });
  }

  const n0 = Math.pow(2, minZoom);
  for (let x = 0; x < n0; x++) {
    for (let y = 0; y < n0; y++) {
      traverse(minZoom, x, y);
    }
  }

  wantedTiles.sort((a, b) => a.distToEye - b.distToEye);
  return wantedTiles;
}

export function resolveTilesFromCache(wantedTiles, atlasInstance, minZoom = 2) {
  const renderTiles = Array.of();
  const missingTiles = Array.of();
  const coveredAncestors = new Set();

  for (const tile of wantedTiles) {
    const exactSlice = atlasInstance ? atlasInstance.getSlice(tile.key) : -1;
    if (exactSlice >= 0) {
      renderTiles.push({ z: tile.z, x: tile.x, y: tile.y, slice: exactSlice });
      continue;
    }

    missingTiles.push(tile);

    // Search AT MOST 2 levels coarser (z - 1, z - 2); never lower!
    const minFallbackZ = Math.max(minZoom, tile.z - 2);
    let foundAncestor = false;

    for (let pz = tile.z - 1; pz >= minFallbackZ; pz--) {
      const shift = tile.z - pz;
      const px = tile.x >> shift;
      const py = tile.y >> shift;
      const pKey = `${pz}/${px}/${py}`;

      if (coveredAncestors.has(pKey)) {
        foundAncestor = true;
        break;
      }

      const pSlice = atlasInstance ? atlasInstance.getSlice(pKey) : -1;
      if (pSlice >= 0) {
        coveredAncestors.add(pKey);
        renderTiles.push({ z: pz, x: px, y: py, slice: pSlice });
        foundAncestor = true;
        break;
      }
    }

    // If neither z, z-1, nor z-2 is cached, draw solid ocean (-1) rather than coarse lower-zoom tiles
    if (!foundAncestor) {
      renderTiles.push({ z: tile.z, x: tile.x, y: tile.y, slice: -1 });
    }
  }

  const byZoom = new Map();
  for (const t of renderTiles) {
    const label = t.slice >= 0 ? `L${t.z}` : `blank@L${t.z}`;
    byZoom.set(label, (byZoom.get(label) || 0) + 1);
  }
  const summary = Array.from(byZoom.entries()).map(([k, v]) => `${k}:${v}`).join(' ');
  const statsKey = `${summary}|miss:${missingTiles.length}`;
  if (statsKey !== lastStatsKey) {
    lastStatsKey = statsKey;
    console.log('[MVT-CACHE-RESOLVE]', { wanted: wantedTiles.length, rendered: summary, missing: missingTiles.length });
  }

  return { renderTiles, missingTiles: missingTiles.slice(0, 64) };
}
