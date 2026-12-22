import { MvtTextureArrayAtlas } from './mvt-texture-array.js';
import {
  buildPolarCapMesh,
  buildTilePatchVertices,
  mergePatchBuffers,
  selectWantedMercatorTiles,
  resolveTilesFromCache
} from './spherical-patch-builder.js';

const MIN_ZOOM = 2;
const MAX_ZOOM = 14;
const TILE_SIZE = 256;

const NORTH_CAP = buildPolarCapMesh(true, 64);
const SOUTH_CAP = buildPolarCapMesh(false, 64);

const MVT_LAYER_STYLES = {
  ocean:          { pass: 'fill', color: Array.of(9, 17, 34, 255),      zOrder: 1 },
  water_polygons: { pass: 'fill', color: Array.of(9, 17, 34, 255),      zOrder: 2 },
  sites:          { pass: 'fill', color: Array.of(22, 34, 58, 255),     zOrder: 3 },
  water_lines:    { pass: 'line', color: Array.of(56, 189, 248, 85),    widthPx: 0.8, zOrder: 5 },
  boundaries:     { pass: 'line', color: Array.of(148, 163, 184, 150),  widthPx: 1.0, zOrder: 6 },
  streets:        { pass: 'line', color: Array.of(100, 116, 139, 115),  widthPx: 0.8, zOrder: 7, minZoom: 7 }
};

function versaTileUrl(z, x, y) {
  return 'https:' + `//tiles.versatiles.` + `org/tiles/osm-vector/${z}/${x}/${y}`;
}

const WORKER_COUNT = 3;
const MAX_INFLIGHT = 8;
const workers = Array.of();
let nextWorkerIdx = 0;
let nextReqId = 1;

const inflightByKey = new Map(); // key -> { reqId, worker }
const queuedKeys = new Set();
const pendingQueue = Array.of();
const deferredUploads = Array.of();

let atlasInstance = null;
let onTileRasterizedCallback = null;
let meshRevision = 1;

function handleWorkerMessage(e) {
  const { key, reqId, z, vertices, vertexCount, aborted, error } = e.data;

  const active = inflightByKey.get(key);
  if (active && (reqId === undefined || active.reqId === reqId)) {
    inflightByKey.delete(key);
  }

  if (!aborted && !error && vertices) {
    deferredUploads.push({
      key,
      isPinned: z === MIN_ZOOM,
      vertices,
      vertexCount
    });
    if (typeof onTileRasterizedCallback === 'function') {
      onTileRasterizedCallback();
    }
  }

  pumpTileQueue();
}

function ensureWorkers() {
  if (workers.length > 0) return;
  for (let i = 0; i < WORKER_COUNT; i++) {
    const w = new Worker('./js/mvt-worker.js', { type: 'module' });
    w.onmessage = handleWorkerMessage;
    w.onerror = err => console.error('[MVT-WORKER CRASH]', err.message || err);
    workers.push(w);
  }
}

function pumpTileQueue() {
  ensureWorkers();
  while (inflightByKey.size < MAX_INFLIGHT && pendingQueue.length > 0) {
    const item = pendingQueue.shift();
    queuedKeys.delete(item.key);

    if (inflightByKey.has(item.key)) continue;
    if (atlasInstance && atlasInstance.getSlice(item.key) >= 0) continue;

    const reqId = nextReqId++;
    const w = workers[nextWorkerIdx];
    nextWorkerIdx = (nextWorkerIdx + 1) % workers.length;
    inflightByKey.set(item.key, { reqId, worker: w });

    w.postMessage({
      type: 'fetch',
      reqId,
      key: item.key,
      z: item.z,
      x: item.x,
      y: item.y,
      url: versaTileUrl(item.z, item.x, item.y),
      layerStyles: MVT_LAYER_STYLES,
      texSize: TILE_SIZE
    });
  }
}

function syncTileRequests(missingTiles) {
  const wantedKeys = new Set();
  for (const item of missingTiles) {
    wantedKeys.add(item.key);
  }

  // Abort in-flight tiles that are no longer visible (preserve pinned z=2 base tiles)
  for (const [key, active] of inflightByKey.entries()) {
    if (!wantedKeys.has(key) && !key.startsWith(`${MIN_ZOOM}/`)) {
      active.worker.postMessage({ type: 'abort', key });
      inflightByKey.delete(key);
    }
  }

  // Rebuild pendingQueue strictly from currently visible uncached tiles (closest-to-eye first)
  queuedKeys.clear();
  pendingQueue.length = 0;

  for (const item of missingTiles) {
    if (atlasInstance && atlasInstance.getSlice(item.key) >= 0) continue;
    if (inflightByKey.has(item.key) || queuedKeys.has(item.key)) continue;
    queuedKeys.add(item.key);
    pendingQueue.push(item);
  }

  pumpTileQueue();
}

export function initGlobeCoastlines(onLoaded) {
  onTileRasterizedCallback = onLoaded;
  const baseBatch = Array.of();
  for (let x = 0; x < 4; x++) {
    for (let y = 0; y < 4; y++) {
      baseBatch.push({ key: `${MIN_ZOOM}/${x}/${y}`, z: MIN_ZOOM, x, y });
    }
  }
  syncTileRequests(baseBatch);
}

function collectVisiblePatches(vpMat, cam) {
  const wantedTiles = selectWantedMercatorTiles(vpMat, cam, MIN_ZOOM, MAX_ZOOM);
  const { renderTiles, missingTiles } = resolveTilesFromCache(wantedTiles, atlasInstance, MIN_ZOOM);

  syncTileRequests(missingTiles);

  const patches = Array.of();
  for (const t of renderTiles) {
    patches.push(buildTilePatchVertices(t.z, t.x, t.y, t.slice));
  }
  patches.push(NORTH_CAP, SOUTH_CAP);
  return patches;
}

let GlobeMvtLayerClass = null;

function getGlobeMvtLayerClass() {
  if (!GlobeMvtLayerClass) {
    GlobeMvtLayerClass = class GlobeMvtArrayLayer extends window.deck.Layer {
      static layerName = 'GlobeMvtArrayLayer';

      initializeState() {
        if (!atlasInstance) {
          atlasInstance = new MvtTextureArrayAtlas(this.context.gl, {
            tileSize: TILE_SIZE,
            maxLayers: 512
          });
        }
        this.setState({ lastBuildSignature: '' });
      }

      draw() {
        if (!atlasInstance) return;

        if (deferredUploads.length > 0) {
          const batch = deferredUploads.splice(0, deferredUploads.length);
          atlasInstance.rasterizeBatch(batch);
          meshRevision++;
        }

        const vpMat = this.context.viewport.viewProjectionMatrix;
        const cam = this.props.camera || { lat: 45.42, lon: -75.70, alt: 4_800_000, pitch: 90, yaw: 0 };
        const sig = `${meshRevision}|${cam.lat.toFixed(4)},${cam.lon.toFixed(4)},${Math.round(cam.alt)},${cam.pitch.toFixed(1)},${cam.yaw.toFixed(1)}`;

        if (this.state.lastBuildSignature !== sig) {
          this.state.lastBuildSignature = sig;
          const patches = collectVisiblePatches(vpMat, cam);
          atlasInstance.uploadGlobeGeometry(mergePatchBuffers(patches));
        }

        atlasInstance.drawGlobe(vpMat);
      }
    };
  }
  return GlobeMvtLayerClass;
}

export function createGlobeBackgroundLayers(camera = null) {
  const GlobeMvtLayer = getGlobeMvtLayerClass();
  return Array.of(
    new GlobeMvtLayer({
      id: 'globe-mvt-array-layer',
      camera,
      meshRevision
    })
  );
}
