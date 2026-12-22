const EARTH_RADIUS_M = 6371008.8;

export function lonLatRadToEcef(lonRad, latRad, altMeters = 0) {
  const r = EARTH_RADIUS_M + altMeters;
  const cosLat = Math.cos(latRad);
  return Array.of(
    r * cosLat * Math.cos(lonRad),
    r * cosLat * Math.sin(lonRad),
    r * Math.sin(latRad)
  );
}

export function densityToColor(d) {
  if (d < 50)   return Array.of(30, 58, 138, 255);
  if (d < 250)  return Array.of(2, 132, 199, 255);
  if (d < 1000) return Array.of(16, 185, 129, 255);
  if (d < 3000) return Array.of(245, 158, 11, 255);
  return Array.of(239, 68, 68, 255);
}

export function placesToColor(p) {
  if (p <= 0)   return Array.of(30, 58, 138, 255);
  if (p < 5)    return Array.of(14, 165, 233, 255);
  if (p < 25)   return Array.of(16, 185, 129, 255);
  if (p < 100)  return Array.of(245, 158, 11, 255);
  return Array.of(244, 63, 94, 255);
}

export class DggsMeshBuilder {
  constructor(rs) {
    this.rs = rs;
    this.unitVertCache = new Map();
  }

  getUnitSphereVertices(zone) {
    let cached = this.unitVertCache.get(zone);
    if (cached) return cached;

    const verts = this.rs.getZoneWGS84Vertices(zone);
    const n = verts.length;
    const flat = new Float64Array(n * 3);
    for (let i = 0; i < n; i++) {
      const lon = verts[i].lon;
      const lat = verts[i].lat;
      const cosLat = Math.cos(lat);
      flat[i * 3]     = cosLat * Math.cos(lon);
      flat[i * 3 + 1] = cosLat * Math.sin(lon);
      flat[i * 3 + 2] = Math.sin(lat);
    }

    if (this.unitVertCache.size > 250_000) {
      this.unitVertCache.clear();
    }
    this.unitVertCache.set(zone, flat);
    return flat;
  }

  getRootZoneCentroidEcef(rootZone) {
    const c = this.rs.getZoneWGS84Centroid(rootZone);
    return lonLatRadToEcef(c.lon, c.lat, 0);
  }

  buildRootZoneMesh(parentZone, targetDepth, payload, vizMode = 'bivariate') {
    if (!payload || !payload.values) return null;

   if (!this._loggedFields || this._lastLoggedMode !== vizMode) {
     this._loggedFields = true;
     this._lastLoggedMode = vizMode;
     // console.log('[DGGS-BUILD]', { vizMode, keys: Object.keys(payload.values) });
   }


    const parentLevel = this.rs.getZoneLevel(parentZone);
    const bldgSeriesList = payload.values.bldgs_per_km2 || Array.of();
    const placeSeriesList = payload.values.places_per_km2 || Array.of();

    const bldgEntry =
      bldgSeriesList.find(s => s.depth === targetDepth) ||
      bldgSeriesList[bldgSeriesList.length - 1];

    const placeEntry =
      placeSeriesList.find(s => s.depth === targetDepth) ||
      placeSeriesList[placeSeriesList.length - 1];

    const bldgsArr = Array.isArray(bldgEntry?.data) ? bldgEntry.data : null;
    const placesArr = Array.isArray(placeEntry?.data) ? placeEntry.data : null;
    if (!bldgsArr && !placesArr) return null;

    const actualDepth = bldgEntry?.depth ?? placeEntry?.depth ?? targetDepth;
    const leafLevel = parentLevel + actualDepth;
    if (leafLevel < 1) return null;

    const subZones = this.rs.getSubZones(parentZone, actualDepth);
    const dataLen = Math.max(bldgsArr ? bldgsArr.length : 0, placesArr ? placesArr.length : 0);
    const count = Math.min(subZones.length, dataLen);

    // Pass 1: Filter active sub-zones and tally exact vertex/index counts
    const ownedIndices = Array.of();
    let totalVerts = 0;
    let totalIndices = 0;

    for (let i = 0; i < count; i++) {
      const bDensity = bldgsArr ? (bldgsArr[i] ?? 0) : 0;
      const pDensity = placesArr ? (placesArr[i] ?? 0) : 0;
      const activeVal = vizMode === 'places' ? pDensity : Math.max(bDensity, pDensity);
      if (activeVal <= 0) continue;

      const sz = subZones[i];
      const uFlat = this.getUnitSphereVertices(sz);
      const n = uFlat.length / 3;
      if (n < 3) continue;

      ownedIndices.push(i);
      totalVerts += n * 3;
      totalIndices += (n - 2) * 3 + n * 6;
    }

    const activeHexCount = ownedIndices.length;
    if (activeHexCount === 0) return null;

    const rootCentroid = this.getRootZoneCentroidEcef(parentZone);
    const cx = rootCentroid[0], cy = rootCentroid[1], cz = rootCentroid[2];

    const positions = new Float32Array(totalVerts * 3);
    const colors = new Uint8Array(totalVerts * 4);
    const indices = new Uint32Array(totalIndices);

    let vertIdx = 0;
    let idxCursor = 0;
    const rBase = EARTH_RADIUS_M;

    // Pass 2: Emit Float32 RTC vertices and triangle indices
    for (let k = 0; k < activeHexCount; k++) {
      const i = ownedIndices[k];
      const bDensity = bldgsArr ? (bldgsArr[i] ?? 0) : 0;
      const pDensity = placesArr ? (placesArr[i] ?? 0) : 0;
      const sz = subZones[i];
      const uFlat = this.getUnitSphereVertices(sz);
      const n = uFlat.length / 3;

      let elev, rgba;
      if (vizMode === 'places') {
        elev = Math.sqrt(pDensity) * 180 + leafLevel * 4;
        rgba = placesToColor(pDensity);
      } else if (vizMode === 'bivariate') {
        elev = Math.sqrt(bDensity) * 45 + leafLevel * 4;
        rgba = placesToColor(pDensity);
      } else {
        elev = Math.sqrt(bDensity) * 45 + leafLevel * 4;
        rgba = densityToColor(bDensity);
      }

      const rTop = rBase + elev;

      const topStart = vertIdx;
      for (let v = 0; v < n; v++) {
        const ux = uFlat[v * 3], uy = uFlat[v * 3 + 1], uz = uFlat[v * 3 + 2];
        positions[vertIdx * 3]     = ux * rTop - cx;
        positions[vertIdx * 3 + 1] = uy * rTop - cy;
        positions[vertIdx * 3 + 2] = uz * rTop - cz;

        colors[vertIdx * 4]     = rgba[0];
        colors[vertIdx * 4 + 1] = rgba[1];
        colors[vertIdx * 4 + 2] = rgba[2];
        colors[vertIdx * 4 + 3] = rgba[3];
        vertIdx++;
      }

      for (let t = 1; t < n - 1; t++) {
        indices[idxCursor++] = topStart;
        indices[idxCursor++] = topStart + t;
        indices[idxCursor++] = topStart + t + 1;
      }

      const wallTopStart = vertIdx;
      const wallBotStart = vertIdx + n;
      const wallR = Math.round(rgba[0] * 0.74);
      const wallG = Math.round(rgba[1] * 0.74);
      const wallB = Math.round(rgba[2] * 0.74);
      const wallA = rgba[3];

      for (let v = 0; v < n; v++) {
        const ux = uFlat[v * 3], uy = uFlat[v * 3 + 1], uz = uFlat[v * 3 + 2];

        const tIdx = wallTopStart + v;
        positions[tIdx * 3]     = ux * rTop - cx;
        positions[tIdx * 3 + 1] = uy * rTop - cy;
        positions[tIdx * 3 + 2] = uz * rTop - cz;
        colors[tIdx * 4]     = wallR;
        colors[tIdx * 4 + 1] = wallG;
        colors[tIdx * 4 + 2] = wallB;
        colors[tIdx * 4 + 3] = wallA;

        const bIdx = wallBotStart + v;
        positions[bIdx * 3]     = ux * rBase - cx;
        positions[bIdx * 3 + 1] = uy * rBase - cy;
        positions[bIdx * 3 + 2] = uz * rBase - cz;
        colors[bIdx * 4]     = Math.round(wallR * 0.85);
        colors[bIdx * 4 + 1] = Math.round(wallG * 0.85);
        colors[bIdx * 4 + 2] = Math.round(wallB * 0.85);
        colors[bIdx * 4 + 3] = wallA;
      }
      vertIdx += n * 2;

      for (let v = 0; v < n; v++) {
        const next = (v + 1) % n;
        const t0 = wallTopStart + v;
        const t1 = wallTopStart + next;
        const b0 = wallBotStart + v;
        const b1 = wallBotStart + next;

        indices[idxCursor++] = b0;
        indices[idxCursor++] = b1;
        indices[idxCursor++] = t1;
        indices[idxCursor++] = b0;
        indices[idxCursor++] = t1;
        indices[idxCursor++] = t0;
      }
    }

    return {
      hexCount: activeHexCount,
      rootCentroid,
      positions,
      colors,
      indices,
      vertCount: vertIdx,
      indexCount: idxCursor
    };
  }
}
