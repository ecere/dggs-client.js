let libsPromise = null;

function loadLibs() {
  if (!libsPromise) {
    const CDN = 'https:' + '//esm.' + 'sh/';
    libsPromise = Promise.all(
      Array.of(
        import(CDN + 'pbf@4.0.1'),
        import(CDN + '@mapbox/vector-tile@2.0.3'),
        import(CDN + 'earcut@3.0.1')
      )
    )
      .then(([{ default: Pbf }, { VectorTile }, { default: earcut }]) => ({
        Pbf,
        VectorTile,
        earcut
      }))
      .catch(err => {
        libsPromise = null;
        throw err;
      });
  }
  return libsPromise;
}

function signedArea(ring) {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    sum += (ring[j].x - ring[i].x) * (ring[j].y + ring[i].y);
  }
  return sum;
}

function classifyRings(rings) {
  const polygons = Array.of();
  let current = null;
  for (const ring of rings) {
    if (ring.length < 3) continue;
    const area = signedArea(ring);
    if (area === 0) continue;
    if (area > 0) {
      if (current) polygons.push(current);
      current = Array.of(ring);
    } else if (current) {
      current.push(ring);
    }
  }
  if (current) polygons.push(current);
  return polygons;
}

function extrudeLineRibbon(pts, extent, halfWidthNorm, color, outVerts) {
  const invExt = 1 / extent;
  const r = color[0] / 255;
  const g = color[1] / 255;
  const b = color[2] / 255;
  const a = color[3] / 255;

  for (let i = 0; i < pts.length - 1; i++) {
    const x0 = pts[i].x * invExt;
    const y0 = pts[i].y * invExt;
    const x1 = pts[i + 1].x * invExt;
    const y1 = pts[i + 1].y * invExt;

    const dx = x1 - x0;
    const dy = y1 - y0;
    if (Math.abs(dx) > 0.5) continue;

    const len = Math.hypot(dx, dy);
    if (len < 1e-7) continue;

    const nx = (-dy / len) * halfWidthNorm;
    const ny = (dx / len) * halfWidthNorm;

    const v0x = x0 + nx, v0y = y0 + ny;
    const v1x = x0 - nx, v1y = y0 - ny;
    const v2x = x1 + nx, v2y = y1 + ny;
    const v3x = x1 - nx, v3y = y1 - ny;

    outVerts.push(
      v0x, v0y, r, g, b, a,
      v1x, v1y, r, g, b, a,
      v2x, v2y, r, g, b, a,
      v2x, v2y, r, g, b, a,
      v1x, v1y, r, g, b, a,
      v3x, v3y, r, g, b, a
    );
  }
}

const activeControllers = new Map();

self.onmessage = async e => {
  const { type = 'fetch', key, z, x, y, url, layerStyles = {}, texSize = 256 } = e.data;

  if (type === 'abort') {
    const ctrl = activeControllers.get(key);
    if (ctrl) {
      ctrl.abort();
      activeControllers.delete(key);
    }
    return;
  }

  const controller = new AbortController();
  activeControllers.set(key, controller);

  try {
    const { Pbf, VectorTile, earcut } = await loadLibs();
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) {
      activeControllers.delete(key);
      self.postMessage({ key, z, x, y, error: `HTTP ${resp.status}` });
      return;
    }

    const buf = await resp.arrayBuffer();
    if (controller.signal.aborted) {
      activeControllers.delete(key);
      return;
    }

    const vt = new VectorTile(new Pbf(buf));
    const fillVerts = Array.of();
    const lineVerts = Array.of();

    const orderedNames = Object.keys(layerStyles).sort(
      (a, b) => (layerStyles[a].zOrder ?? 0) - (layerStyles[b].zOrder ?? 0)
    );

    for (const layerName of orderedNames) {
      const layer = vt.layers[layerName];
      if (!layer) continue;

      const style = layerStyles[layerName];
      if (style.minZoom !== undefined && z < style.minZoom) continue;
      if (style.maxZoom !== undefined && z > style.maxZoom) continue;

      const ext = layer.extent || 4096;
      const invExt = 1 / ext;

      if (style.pass === 'fill') {
        const r = style.color[0] / 255;
        const g = style.color[1] / 255;
        const b = style.color[2] / 255;
        const a = style.color[3] / 255;

        for (let i = 0; i < layer.length; i++) {
          const feat = layer.feature(i);
          if (feat.type !== 3) continue;
          const rings = feat.loadGeometry();
          const polys = classifyRings(rings);

          for (const poly of polys) {
            const flat = Array.of();
            const holeIndices = Array.of();
            for (let rIdx = 0; rIdx < poly.length; rIdx++) {
              if (rIdx > 0) holeIndices.push(flat.length / 2);
              const ring = poly[rIdx];
              for (let p = 0; p < ring.length; p++) {
                flat.push(ring[p].x * invExt, ring[p].y * invExt);
              }
            }
            const tris = earcut(flat, holeIndices, 2);
            for (let t = 0; t < tris.length; t++) {
              const vi = tris[t] * 2;
              fillVerts.push(flat[vi], flat[vi + 1], r, g, b, a);
            }
          }
        }
      } else if (style.pass === 'line') {
        const zoomScale = z <= 4 ? 1.4 : z <= 8 ? 1.15 : 1.0;
        const halfWidthNorm = (((style.widthPx ?? 1.2) * zoomScale) * 0.5) / texSize;

        for (let i = 0; i < layer.length; i++) {
          const feat = layer.feature(i);
          const geom = feat.loadGeometry();
          for (const line of geom) {
            if (line.length >= 2) {
              extrudeLineRibbon(line, ext, halfWidthNorm, style.color, lineVerts);
            }
          }
        }
      }
    }

    activeControllers.delete(key);

    const totalFloats = fillVerts.length + lineVerts.length;
    const packed = new Float32Array(totalFloats);
    packed.set(fillVerts, 0);
    packed.set(lineVerts, fillVerts.length);

    self.postMessage(
      { key, z, x, y, vertices: packed, vertexCount: totalFloats / 6 },
      Array.of(packed.buffer)
    );
  } catch (err) {
    activeControllers.delete(key);
    if (err && err.name === 'AbortError') {
      self.postMessage({ key, z, x, y, aborted: true });
      return;
    }
    self.postMessage({ key, z, x, y, error: String(err) });
  }
};
