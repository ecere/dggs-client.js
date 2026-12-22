import { selectVisibleRootZones } from './lod-quadtree.js';

const RAD2DEG = 180 / Math.PI;

export class DggsTileManager {
  constructor({ rs, client, meshBuilder, gpuArena, tiers, onUpdate }) {
    this.rs = rs;
    this.client = client;
    this.meshBuilder = meshBuilder;
    this.gpuArena = gpuArena;
    this.tiers = tiers;
    this.onUpdate = onUpdate;

    // cacheKey -> { status: 'ready' | 'empty', zone, rootLevel, leafLevel, hexCount, mesh }
    this.tileCache = new Map();
    this.activeRootSpecs = new Map();
    this.currentQuadLeaves = Array.of();
    this.displayedKeys = new Set();
    this.inFlightOrQueued = new Set();
    this.targetHexPx = 6;
    this.vizMode = 'bivariate';
  }

   setTargetHexPx(px) {
     this.targetHexPx = Math.max(1, Math.min(12, Number(px) || 3));
   }

  setVizMode(mode) {
    // console.log('[SET-VIZ-MODE]', { prev: this.vizMode, next: mode, cacheSize: this.tileCache.size });
    if (this.vizMode === mode) return;
    this.vizMode = mode;

    this.gpuArena.clear();
    let rebuilt = 0;

    for (const [key, entry] of this.tileCache.entries()) {
      if (entry.status !== 'ready' || !entry.payload) continue;

      const mesh = this.meshBuilder.buildRootZoneMesh(
        entry.spec.zone,
        entry.spec.zoneDepth,
        entry.payload,
        this.vizMode
      );

      if (mesh && mesh.hexCount > 0) {
        this.gpuArena.uploadRootZone(key, mesh, this.displayedKeys);
        entry.mesh = mesh;
        entry.hexCount = mesh.hexCount;
        rebuilt++;
      } else {
        entry.mesh = null;
        entry.hexCount = 0;
      }
    }

    // console.log('[SET-VIZ-MODE DONE]', { mode: this.vizMode, rebuilt });
    this._recomputeDisplaySet();
    this._notifyUpdate();
  }

  getQuadLeaves() {
    return this.currentQuadLeaves;
  }

  getRenderableKeys() {
    return this.displayedKeys;
  }

  getMesh(key) {
    const entry = this.tileCache.get(key);
    return entry && entry.status === 'ready' ? entry.mesh : null;
  }

  _isTileResolved(key) {
    const entry = this.tileCache.get(key);
    return entry && (entry.status === 'ready' || entry.status === 'empty');
  }

  _isTileDrawable(key) {
    const entry = this.tileCache.get(key);
    return entry && entry.status === 'ready' && entry.hexCount > 0;
  }

  _computePriority(zone, rootLevel, camera) {
    const c = this.rs.getZoneWGS84Centroid(zone);
    const dLon = (c.lon * RAD2DEG) - camera.lon;
    const dLat = (c.lat * RAD2DEG) - camera.lat;
    const distDeg = Math.hypot(dLon * Math.cos((camera.lat * Math.PI) / 180), dLat);
    return rootLevel * 1000 + distDeg;
  }

  _requestZoneSpec(spec, camera, desiredMap) {
    const cacheKey = `${spec.zoneTextId}@${spec.zoneDepth}`;
    if (this._isTileResolved(cacheKey)) return;

    const priority = this._computePriority(spec.zone, spec.rootLevel, camera);
    desiredMap.set(cacheKey, {
      key: cacheKey,
      zoneTextId: spec.zoneTextId,
      depth: spec.zoneDepth,
      priority
    });

    if (this.inFlightOrQueued.has(cacheKey)) return;
    this.inFlightOrQueued.add(cacheKey);

    this.client
      .enqueueZoneData(cacheKey, spec.zoneTextId, spec.zoneDepth, priority)
      .then(payload => {
        this.inFlightOrQueued.delete(cacheKey);
        if (payload && payload.__cancelled) return;

        const mesh = payload
          ? this.meshBuilder.buildRootZoneMesh(spec.zone, spec.zoneDepth, payload, this.vizMode)
          : null;

        if (mesh && mesh.hexCount > 0) {
          this.tileCache.set(cacheKey, {
            status: 'ready',
            spec,
            zone: spec.zone,
            rootLevel: spec.rootLevel,
            leafLevel: spec.leafLevel,
            payload,
            mesh,
            hexCount: mesh.hexCount
          });
          this.gpuArena.uploadRootZone(cacheKey, mesh, this.displayedKeys);
        } else {
          // 404 or zero values means nothing exists in this zone — mark resolved empty (no coarser fallback)
          this.tileCache.set(cacheKey, {
            status: 'empty',
            zone: spec.zone,
            rootLevel: spec.rootLevel,
            leafLevel: spec.leafLevel,
            hexCount: 0,
            mesh: null
          });
        }

        this._recomputeDisplaySet();
        this._notifyUpdate();
      })
      .catch(err => {
        this.inFlightOrQueued.delete(cacheKey);
        console.error(`[DGGS-MGR] Error on ${cacheKey}:`, err);
      });
  }

  async updateForViewport(viewport, camera) {
    if (!viewport) return;

    const frameId = ++this.frameSeq;
    this.currentFrameId = frameId;
    // console.log(`==== START OF FRAME #${frameId} ==== Cam=(${camera.lat.toFixed(4)}°, ${camera.lon.toFixed(4)}°) Alt=${(camera.alt / 1000).toFixed(1)}km Pitch=${camera.pitch.toFixed(1)}°`);

    const cameraGeo = {
      lon: camera.lon,
      lat: camera.lat,
      alt: camera.alt,
      pitch: camera.pitch,
      fov: camera.fov
    };
    const approxZoom = Math.log2(40_000_000 / Math.max(300, camera.alt)) - 17.2;

   const { dedupedRoots, leafNodes, extentDeg } = selectVisibleRootZones(
     viewport,
     cameraGeo,
     approxZoom,
     this.rs,
     { tiers: this.tiers, targetHexPx: this.targetHexPx }
   );

    this.activeRootSpecs = dedupedRoots;
    this.currentQuadLeaves = leafNodes;
    this.lastExtentDeg = extentDeg;
    const firstSpec = dedupedRoots.values().next().value;
    this.lastRootLevel = firstSpec ? firstSpec.rootLevel : null;

    const desiredMap = new Map();
    for (const spec of dedupedRoots.values()) {
      this._requestZoneSpec(spec, camera, desiredMap);
    }

    this.client.syncDesiredQueue(desiredMap);
    this._recomputeDisplaySet();
    this._notifyUpdate();
  }

  _recomputeDisplaySet() {
    const nextKeys = new Set();

    // 1. Add every ready target root zone in the current viewport; collect still-loading targets
    const uncachedSpecs = Array.of();
    for (const spec of this.activeRootSpecs.values()) {
      const targetKey = `${spec.zoneTextId}@${spec.zoneDepth}`;
      if (this._isTileDrawable(targetKey)) {
        nextKeys.add(targetKey);
      } else if (!this._isTileResolved(targetKey)) {
        uncachedSpecs.push(spec);
      }
      // Note: if _isTileResolved(targetKey) is true and it's empty (404), do NOT substitute a coarser tile!
    }

    // 2. ONLY while a target root zone is still downloading, temporarily show its cached ancestor
    for (const spec of uncachedSpecs) {
      const sameLvlOverview = `${spec.zoneTextId}@5`;
      if (this._isTileDrawable(sameLvlOverview)) {
        nextKeys.add(sameLvlOverview);
        continue;
      }

      let curr = spec.zone;
      let lvl = spec.rootLevel;
      while (lvl > 0) {
        const parents = this.rs.getZoneParents(curr);
        if (!parents || parents.length === 0) break;
        curr = parents[0];
        lvl -= 1;
        const textId = this.rs.getZoneTextID(curr);
        if (this._isTileDrawable(`${textId}@10`)) {
          nextKeys.add(`${textId}@10`);
          break;
        }
        if (this._isTileDrawable(`${textId}@5`)) {
          nextKeys.add(`${textId}@5`);
          break;
        }
      }
    }

    // 3. Retain previously displayed tiles ONLY if they belong to a still-loading target's footprint
    if (uncachedSpecs.length > 0) {
      const resolvedTargetZones = new Set();
      for (const spec of this.activeRootSpecs.values()) {
        const k = `${spec.zoneTextId}@${spec.zoneDepth}`;
        if (this._isTileResolved(k)) resolvedTargetZones.add(spec.zone);
      }

      for (const prevKey of this.displayedKeys) {
        if (nextKeys.size >= 480) break;
        if (nextKeys.has(prevKey) || !this._isTileDrawable(prevKey)) continue;

        const entry = this.tileCache.get(prevKey);
        if (readyOrEmptyAncestorCovers(entry, resolvedTargetZones, this.rs)) continue;

        nextKeys.add(prevKey);
      }
    }

    this.displayedKeys = nextKeys;
  }

  _notifyUpdate() {
    let totalHexes = 0;
    const levelCounts = new Map();

    for (const key of this.displayedKeys) {
      const entry = this.tileCache.get(key);
      if (!entry || entry.status !== 'ready') continue;
      totalHexes += entry.hexCount;
      levelCounts.set(entry.leafLevel, (levelCounts.get(entry.leafLevel) || 0) + entry.hexCount);
    }

    const pendingCount = Array.from(this.activeRootSpecs.values()).filter(
      s => !this._isTileResolved(`${s.zoneTextId}@${s.zoneDepth}`)
    ).length;

    if (this.onUpdate) {
      this.onUpdate({
        activeRoots: this.activeRootSpecs.size,
        pendingCount,
        totalHexes,
        levelCounts
      });
    }

    /*
    if (pendingCount === 0 && this.lastExtentDeg && this.lastLoggedFrame !== this.currentFrameId) {
      this.lastLoggedFrame = this.currentFrameId;
      const summary = Array.from(this.activeRootSpecs.values()).map(s => {
        const k = `${s.zoneTextId}@${s.zoneDepth}`;
        const e = this.tileCache.get(k);
        const inGpu = this.gpuArena.allocations.has(k);
        return `${k}:${e ? e.status : 'missing'}${e?.status === 'ready' ? `(hex=${e.hexCount},gpu=${inGpu})` : ''}`;
      });
      console.log(`  L${this.lastRootLevel} leaves=${this.currentQuadLeaves.length} roots=${this.activeRootSpecs.size} BBOX=[${this.lastExtentDeg.minLon}, ${this.lastExtentDeg.minLat}, ${this.lastExtentDeg.maxLon}, ${this.lastExtentDeg.maxLat}]`);
      console.log(`  Roots:`, summary.join(', '));
      console.log(`==== END OF FRAME #${this.currentFrameId} ====`);
    }
    */
  }
}

function readyOrEmptyAncestorCovers(entry, resolvedTargetZones, rs) {
  if (resolvedTargetZones.has(entry.zone)) return true;
  let curr = entry.zone;
  let lvl = entry.rootLevel;
  while (lvl > 0) {
    const parents = rs.getZoneParents(curr);
    if (!parents || parents.length === 0) break;
    curr = parents[0];
    lvl -= 1;
    if (resolvedTargetZones.has(curr)) return true;
  }
  return false;
}
