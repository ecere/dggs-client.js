await window.__depsReady;

const dggalUrl = 'https:' + '//' + 'cdn.' + 'jsdelivr.' + 'net/npm/dggal/+esm';
const { default: DGGAL } = await import(dggalUrl);

import { OgcDggsClient } from './ogc-dggs-client.js';
import { buildLodTiers } from './lod-quadtree.js';
import { DggsMeshBuilder, lonLatRadToEcef } from './dggs-mesh-builder.js';
import { GnosisCameraController } from './gnosis-camera-controller.js';
import { DggsGpuArena, getDggsIndirectLayerClass } from './dggs-gpu-arena.js';
import { DggsTileManager } from './dggs-tile-manager.js';
import { createGlobeBackgroundLayers, initGlobeCoastlines } from './globe-background.js';


const HOST = 'http:' + '//' + '127.0.0.1:8080';
const RESOURCE_URL = `${HOST}/collections/ca_buildings/dggs/IVEA3H`;
const DEG2RAD = Math.PI / 180;

const statusEl = document.getElementById('status');
const breakdownEl = document.getElementById('lod-breakdown');
const canvasEl = document.getElementById('deck-canvas');

const dggal = await DGGAL.init();
const rs = dggal.createDGGRS('IVEA3H');
const client = new OgcDggsClient(RESOURCE_URL, { maxConcurrency: 8 });
const meshBuilder = new DggsMeshBuilder(rs);
const gpuArena = new DggsGpuArena();

let dggrsDesc = { maxRefinementLevel: 17, defaultDepth: 10 };
try {
  const desc = await client.getDggrsDescription();
  dggrsDesc = {
    maxRefinementLevel: desc.maxRefinementLevel ?? 17,
    defaultDepth: desc.defaultDepth ?? 10
  };
  console.log(
    `Connected to DGGRS: maxRefinementLevel=${dggrsDesc.maxRefinementLevel}, defaultDepth=${dggrsDesc.defaultDepth}`
  );
} catch (err) {
  console.warn('Could not fetch DGGRS description:', err);
}

const LOD_TIERS = buildLodTiers(dggrsDesc);

function build3DEarthSphere() {
  const facets = Array.of();
  const step = 10;
  for (let lat = -90; lat < 90; lat += step) {
    for (let lon = -180; lon < 180; lon += step) {
      facets.push({
        polygon: Array.of(
          lonLatRadToEcef(lon * DEG2RAD, lat * DEG2RAD, -3500),
          lonLatRadToEcef((lon + step) * DEG2RAD, lat * DEG2RAD, -3500),
          lonLatRadToEcef((lon + step) * DEG2RAD, (lat + step) * DEG2RAD, -3500),
          lonLatRadToEcef(lon * DEG2RAD, (lat + step) * DEG2RAD, -3500)
        )
      });
    }
  }
  return facets;
}

function build3DGraticule() {
  const lines = Array.of();
  for (let lon = -180; lon < 180; lon += 15) {
    const path = Array.of();
    for (let lat = -85; lat <= 85; lat += 5) {
      path.push(lonLatRadToEcef(lon * DEG2RAD, lat * DEG2RAD, 10));
    }
    lines.push({ path });
  }
  for (let lat = -75; lat <= 75; lat += 15) {
    const path = Array.of();
    for (let lon = -180; lon <= 180; lon += 5) {
      path.push(lonLatRadToEcef(lon * DEG2RAD, lat * DEG2RAD, 10));
    }
    lines.push({ path });
  }
  return lines;
}

const EARTH_FACETS = build3DEarthSphere();
const GRATICULE_3D = build3DGraticule();

let moveDebounceTimer = null;
let lastStats = { activeRoots: 0, pendingCount: 0, totalHexes: 0, levelCounts: new Map() };

function updateHud() {
  const { pendingCount, totalHexes, levelCounts } = lastStats;
  const breakdownStr = Array.from(levelCounts.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([lvl, cnt]) => `L${lvl}: ${cnt.toLocaleString()}`)
    .join(' | ');

  const cam = gnosisCam.camera;
  const altStr =
    cam.alt >= 10_000
      ? `${(cam.alt / 1000).toFixed(1)} km`
      : `${Math.round(cam.alt).toLocaleString()} m`;

  statusEl.innerHTML =
    `Pos: <b>${cam.lat.toFixed(4)}°, ${cam.lon.toFixed(4)}°</b> | ` +
    `Alt: <b>${altStr}</b> | ` +
    `Yaw: <b>${((cam.yaw % 360 + 360) % 360).toFixed(1)}°</b> | ` +
    `Pitch: <b>${cam.pitch.toFixed(1)}°</b><br>` +
    `Hexes: <b>${totalHexes.toLocaleString()}</b> (${pendingCount} loading)`;

  breakdownEl.textContent = breakdownStr || 'Streaming native tiles...';
}

const gnosisCam = new GnosisCameraController(
  canvasEl,
  {
    lat: 45.42,
    lon: -75.70,
    alt: 45_000,
    yaw: 0,
    pitch: 90,
    fov: 53
  },
  (cam, committed) => {
    deckgl.setProps({ views: gnosisCam.getDeckView() });
    updateHud();
    if (committed) {
      clearTimeout(moveDebounceTimer);
      moveDebounceTimer = setTimeout(syncViewport, 30);
    }
  }
);

const deckgl = new deck.Deck({
  canvas: 'deck-canvas',
  width: '100%',
  height: '100%',
  views: gnosisCam.getDeckView(),
  controller: false,
  onLoad: () => {
    syncViewport();
  }
});
const tileManager = new DggsTileManager({
  rs,
  client,
  meshBuilder,
  gpuArena,
  tiers: LOD_TIERS,
  onUpdate: stats => {
    lastStats = stats;
    renderScene();
  }
});

const hexSizeSlider = document.getElementById('hex-size-slider');
const hexSizeVal = document.getElementById('hex-size-val');

if (hexSizeSlider && hexSizeVal) {
  hexSizeSlider.addEventListener('input', () => {
    const val = parseFloat(hexSizeSlider.value);
    hexSizeVal.textContent = `${val.toFixed(1)} px`;
    tileManager.setTargetHexPx(val);
    syncViewport();
  });
}

const LEGEND_CONFIGS = {
  buildings: {
    title: 'Equal-Area Building Density (bldgs / km²)',
    gradient: 'linear-gradient(90deg, rgb(30,58,138) 0%, rgb(2,132,199) 25%, rgb(16,185,129) 50%, rgb(245,158,11) 75%, rgb(239,68,68) 100%)',
    ticks: ['1', '50', '250', '1,000', '3,000+']
  },
  places: {
    title: 'Equal-Area Place / POI Density (places / km²)',
    gradient: 'linear-gradient(90deg, rgb(30,58,138) 0%, rgb(14,165,233) 25%, rgb(16,185,129) 50%, rgb(245,158,11) 75%, rgb(244,63,94) 100%)',
    ticks: ['0', '1', '5', '25', '100+']
  },
  bivariate: {
    title: 'Height: Buildings | Color: Places (/ km²)',
    gradient: 'linear-gradient(90deg, rgb(30,58,138) 0%, rgb(14,165,233) 25%, rgb(16,185,129) 50%, rgb(245,158,11) 75%, rgb(244,63,94) 100%)',
    ticks: ['0', '1', '5', '25', '100+']
  }
};

function updateLegend(mode) {
  const cfg = LEGEND_CONFIGS[mode] || LEGEND_CONFIGS.bivariate;
  const titleEl = document.getElementById('legend-title');
  const barEl = document.getElementById('legend-bar');
  const ticksEl = document.getElementById('legend-ticks');

  if (titleEl) titleEl.textContent = cfg.title;
  if (barEl) barEl.style.background = cfg.gradient;
  if (ticksEl) {
    ticksEl.innerHTML = cfg.ticks.map(t => `<span>${t}</span>`).join('');
  }
}

const vizModeSelect = document.getElementById('viz-mode-select');
if (vizModeSelect) {
  vizModeSelect.value = tileManager.vizMode;
  updateLegend(tileManager.vizMode);
  vizModeSelect.addEventListener('change', () => {
    const mode = vizModeSelect.value;
    updateLegend(mode);
    tileManager.setVizMode(mode);
    deckgl.redraw(true);
  });
}

function syncViewport() {
  const vps = deckgl.getViewports();
  if (!vps || vps.length === 0) return;
  tileManager.updateForViewport(vps[0], gnosisCam.camera);
}

let renderTick = 0;

function renderScene() {
  const activeKeys = tileManager.getRenderableKeys();
  const DggsIndirectLayer = getDggsIndirectLayerClass();

  const layers = Array.of(
      ...createGlobeBackgroundLayers(gnosisCam.camera),
    new DggsIndirectLayer({
      id: 'dggs-indirect-arena',
      arena: gpuArena,
      gnosisCam,
      activeKeys,
      vizMode: tileManager.vizMode,
      renderTick: ++renderTick,
      getMesh: key => tileManager.getMesh(key)
    })
  );

  deckgl.setProps({ layers });
  deckgl.redraw(true);

  const { pendingCount, totalHexes, levelCounts } = lastStats;
  const breakdownStr = Array.from(levelCounts.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([lvl, cnt]) => `L${lvl}: ${cnt.toLocaleString()}`)
    .join(' | ');

  const cam = gnosisCam.camera;
  statusEl.innerHTML =
    `Cam: <b>${cam.lat.toFixed(2)}°, ${cam.lon.toFixed(2)}°</b> (${(cam.alt / 1000).toFixed(1)} km) | ` +
    `Hexes: <b>${totalHexes.toLocaleString()}</b> (${pendingCount} loading)`;
  breakdownEl.textContent = breakdownStr || 'Streaming native tiles...';

  updateHud();
}

const CITY_PRESETS = {
  'All Canada':      { lon: -96.0,   lat: 56.0,  alt: 4_800_000, pitch: 90, yaw: 0 },
  'Vancouver':       { lon: -123.12, lat: 49.28, alt: 45_000,    pitch: 90, yaw: 0 },
  'Calgary':         { lon: -114.07, lat: 51.05, alt: 45_000,    pitch: 90, yaw: 0 },
  'Edmonton':        { lon: -113.49, lat: 53.54, alt: 45_000,    pitch: 90, yaw: 0 },
  'Winnipeg':        { lon: -97.14,  lat: 49.90, alt: 45_000,    pitch: 90, yaw: 0 },
  'Toronto':         { lon: -79.38,  lat: 43.65, alt: 50_000,    pitch: 90, yaw: 0 },
  'Ottawa–Gatineau': { lon: -75.70,  lat: 45.42, alt: 45_000,    pitch: 90, yaw: 0 },
  'Montréal':        { lon: -73.57,  lat: 45.50, alt: 45_000,    pitch: 90, yaw: 0 },
  'Québec City':     { lon: -71.21,  lat: 46.81, alt: 45_000,    pitch: 90, yaw: 0 },
  'Halifax':         { lon: -63.57,  lat: 44.65, alt: 40_000,    pitch: 90, yaw: 0 },
  'Yellowknife':     { lon: -114.37, lat: 62.45, alt: 35_000,    pitch: 90, yaw: 0 }
};

const citiesEl = document.querySelector('.cities');
if (citiesEl) {
  citiesEl.innerHTML = '';
  for (const [name, dest] of Object.entries(CITY_PRESETS)) {
    const btn = document.createElement('button');
    btn.textContent = name;
    btn.addEventListener('click', () => camController.flyTo(dest));
    citiesEl.appendChild(btn);
  }
}


document.querySelectorAll('.cities button').forEach(btn => {
  btn.addEventListener('click', () => {
    const preset = CITY_PRESETS[btn.textContent.trim()];
    if (preset) {
      gnosisCam.flyTo(preset, 900);
    }
  });
});

initGlobeCoastlines(renderScene);

renderScene();
setTimeout(syncViewport, 120);
