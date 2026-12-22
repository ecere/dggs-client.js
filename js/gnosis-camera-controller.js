const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const EARTH_RADIUS_M = 6371008.8;

let GnosisViewClass = null;

function getGnosisViewClass() {
  if (!GnosisViewClass) {
    GnosisViewClass = class GnosisView extends window.deck.View {
      get ViewportType() {
        return window.deck.Viewport;
      }
    };
  }
  return GnosisViewClass;
}

function getDistanceAndAzimuth(lat1Deg, lon1Deg, lat2Deg, lon2Deg) {
  const phi1 = lat1Deg * DEG2RAD;
  const phi2 = lat2Deg * DEG2RAD;
  const dLambda = (lon2Deg - lon1Deg) * DEG2RAD;

  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  const az1 = Math.atan2(y, x);

  const cosC = Math.max(-1, Math.min(1,
    Math.sin(phi1) * Math.sin(phi2) + Math.cos(phi1) * Math.cos(phi2) * Math.cos(dLambda)
  ));
  return { distM: Math.acos(cosC) * EARTH_RADIUS_M, az1 };
}

export function lonLatAltToEcef(lonDeg, latDeg, altMeters = 0) {
  const lon = lonDeg * DEG2RAD;
  const lat = latDeg * DEG2RAD;
  const r = EARTH_RADIUS_M + altMeters;
  const cosLat = Math.cos(lat);
  return Array.of(
    r * cosLat * Math.cos(lon),
    r * cosLat * Math.sin(lon),
    r * Math.sin(lat)
  );
}

function quatMultiply(a, b) {
  const aw = a[0], ax = a[1], ay = a[2], az = a[3];
  const bw = b[0], bx = b[1], by = b[2], bz = b[3];
  return Array.of(
    aw * bw - ax * bx - ay * by - az * bz,
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw
  );
}

function quatNormalize(q) {
  const len = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return Array.of(q[0] / len, q[1] / len, q[2] / len, q[3] / len);
}

function quatFromAxisAngle(ux, uy, uz, rad) {
  const half = rad * 0.5;
  const s = Math.sin(half);
  return Array.of(Math.cos(half), ux * s, uy * s, uz * s);
}

function quatToMatrix4(q) {
  const w = q[0], x = q[1], y = q[2], z = q[3];
  const xx = x * x, yy = y * y, zz = z * z;
  const xy = x * y, xz = x * z, yz = y * z;
  const wx = w * x, wy = w * y, wz = w * z;

  return Array.of(
    1 - 2 * (yy + zz), 2 * (xy + wz),     2 * (xz - wy),     0,
    2 * (xy - wz),     1 - 2 * (xx + zz), 2 * (yz + wx),     0,
    2 * (xz + wy),     2 * (yz - wx),     1 - 2 * (xx + yy), 0,
    0,                 0,                 0,                 1
  );
}

function moveGeodesic(startLatDeg, startLonDeg, azimuthRad, distanceMeters) {
  if (distanceMeters <= 1e-6) {
    return { lat: startLatDeg, lon: startLonDeg, azEnd: azimuthRad };
  }

  const lat1 = startLatDeg * DEG2RAD;
  const lon1 = startLonDeg * DEG2RAD;
  const delta = distanceMeters / EARTH_RADIUS_M;

  const sinLat1 = Math.sin(lat1);
  const cosLat1 = Math.cos(lat1);
  const sinDelta = Math.sin(delta);
  const cosDelta = Math.cos(delta);
  const sinAz = Math.sin(azimuthRad);
  const cosAz = Math.cos(azimuthRad);

  const sinLat2 = sinLat1 * cosDelta + cosLat1 * sinDelta * cosAz;
  const lat2 = Math.asin(Math.max(-1, Math.min(1, sinLat2)));

  const y = sinAz * sinDelta * cosLat1;
  const x = cosDelta - sinLat1 * Math.sin(lat2);
  const lon2 = lon1 + Math.atan2(y, x);

  const azEnd = Math.atan2(
    sinAz * cosLat1,
    cosDelta * cosLat1 * cosAz - sinLat1 * sinDelta
  );

  let lonDeg = lon2 * RAD2DEG;
  while (lonDeg > 180) lonDeg -= 360;
  while (lonDeg < -180) lonDeg += 360;

  return {
    lat: Math.max(-85, Math.min(85, lat2 * RAD2DEG)),
    lon: lonDeg,
    azEnd
  };
}

function moveCartesian(startLatDeg, startLonDeg, posX, posY, startYawDeg, maintainHeading = false) {
  const dist = Math.hypot(posX, posY);
  if (dist <= 1e-6) {
    return { lat: startLatDeg, lon: startLonDeg, yaw: startYawDeg };
  }

  const angleRad = Math.PI * 0.5 - Math.atan2(posY, posX);
  const startYawRad = startYawDeg * DEG2RAD;
  const res = moveGeodesic(startLatDeg, startLonDeg, startYawRad + angleRad, dist);

  let yawDeg = startYawDeg;
  if (!maintainHeading) {
    let az = res.azEnd - angleRad;
    const twoPi = Math.PI * 2;
    while (az > twoPi) az -= twoPi;
    while (az < 0) az += twoPi;
    yawDeg = az * RAD2DEG;
  }

  return { lat: res.lat, lon: res.lon, yaw: yawDeg };
}

function clampGnosisPitch(pitchDeg, altMeters) {
  let minPitch = 0;
  if (altMeters > 12_000_000) minPitch = 55;
  else if (altMeters > 10_000_000) minPitch = 50;
  else if (altMeters > 8_000_000) minPitch = 48;
  else if (altMeters > 5_000_000) minPitch = 45;
  else if (altMeters > 1_000_000) minPitch = 15;
  else if (altMeters > 500_000) minPitch = 5;

  return Math.max(minPitch, Math.min(90, pitchDeg));
}

export class GnosisCameraController {
  constructor(canvas, initialCam, onCameraChange) {
    this.canvas = canvas;
    this.onCameraChange = onCameraChange;

    // pitch: 90 = nadir (straight down), 0 = level horizon
    // yaw: clockwise compass azimuth (0 = North, 90 = East, 180 = South, 270 = West)
    this.camera = {
      lat: initialCam.lat ?? 45.42,
      lon: initialCam.lon ?? -75.70,
      alt: initialCam.alt ?? 45_000,
      yaw: initialCam.yaw ?? 0,
      pitch: initialCam.pitch ?? 90,
      roll: 0,
      fov: initialCam.fov ?? 53
    };

    this.dragging = false;
    this.dragMode = 'pan';
    this.startX = 0;
    this.startY = 0;
    this.startCam = { ...this.camera };
    this.animFrame = null;

    this._bindEvents();
  }

  getCameraMatrices() {
    const w = this.canvas.clientWidth || window.innerWidth || 800;
    const h = this.canvas.clientHeight || window.innerHeight || 600;
    const aspect = w / Math.max(1, h);

    const lon = this.camera.lon * DEG2RAD;
    const lat = this.camera.lat * DEG2RAD;
    const eye = lonLatAltToEcef(this.camera.lon, this.camera.lat, this.camera.alt);

    const sinLon = Math.sin(lon), cosLon = Math.cos(lon);
    const sinLat = Math.sin(lat), cosLat = Math.cos(lat);

    // World (ECEF) -> Local Nadir Frame (column-major 4x4)
    const Rpos = Array.of(
      -sinLon, -sinLat * cosLon, cosLat * cosLon, 0,
       cosLon, -sinLat * sinLon, cosLat * sinLon, 0,
       0,       cosLat,          sinLat,          0,
       0,       0,               0,               1
    );

    const yawRad = this.camera.yaw * DEG2RAD;
    const tiltRad = -(90 - this.camera.pitch) * DEG2RAD;

    const qYaw = quatFromAxisAngle(0, 0, 1, yawRad);
    const qPitch = quatFromAxisAngle(1, 0, 0, tiltRad);
    const qUser = quatNormalize(quatMultiply(qPitch, qYaw));

    const Ruser = quatToMatrix4(qUser);

    // Column-major R = Ruser * Rpos
    const R = new Array(16);
    for (let col = 0; col < 4; col++) {
      const b0 = Rpos[col * 4], b1 = Rpos[col * 4 + 1], b2 = Rpos[col * 4 + 2], b3 = Rpos[col * 4 + 3];
      R[col * 4]     = Ruser[0] * b0 + Ruser[4] * b1 + Ruser[8]  * b2 + Ruser[12] * b3;
      R[col * 4 + 1] = Ruser[1] * b0 + Ruser[5] * b1 + Ruser[9]  * b2 + Ruser[13] * b3;
      R[col * 4 + 2] = Ruser[2] * b0 + Ruser[6] * b1 + Ruser[10] * b2 + Ruser[14] * b3;
      R[col * 4 + 3] = Ruser[3] * b0 + Ruser[7] * b1 + Ruser[11] * b2 + Ruser[15] * b3;
    }

    const viewMatrix = R.slice();
    viewMatrix[12] = -(R[0] * eye[0] + R[4] * eye[1] + R[8]  * eye[2]);
    viewMatrix[13] = -(R[1] * eye[0] + R[5] * eye[1] + R[9]  * eye[2]);
    viewMatrix[14] = -(R[2] * eye[0] + R[6] * eye[1] + R[10] * eye[2]);
    viewMatrix[15] = 1;

    const near = Math.max(50, this.camera.alt * 0.02);
    const far = Math.max(25_000_000, this.camera.alt + EARTH_RADIUS_M * 3);
    const f = 1.0 / Math.tan((this.camera.fov * 0.5) * DEG2RAD);
    const rangeInv = 1.0 / (near - far);

    const projectionMatrix = Array.of(
      f / aspect, 0, 0, 0,
      0,          f, 0, 0,
      0,          0, (near + far) * rangeInv, -1,
      0,          0, near * far * rangeInv * 2, 0
    );

    return { viewMatrix, projectionMatrix, eye, R };
  }
  getDeckView() {
    const { viewMatrix, projectionMatrix } = this.getCameraMatrices();
    const GnosisView = getGnosisViewClass();
    return new GnosisView({
      id: 'gnosis3d',
      viewMatrix,
      projectionMatrix
    });
  }

  flyTo(dest, durationMs = 850) {
    if (this.animFrame) cancelAnimationFrame(this.animFrame);

    const start = { ...this.camera };
    const target = {
      lat: dest.lat ?? start.lat,
      lon: dest.lon ?? start.lon,
      alt: dest.alt ?? start.alt,
      yaw: dest.yaw ?? 0,
      pitch: dest.pitch ?? 90,
      fov: start.fov
    };

    let dLon = target.lon - start.lon;
    if (dLon > 180) dLon -= 360;
    if (dLon < -180) dLon += 360;

    let dYaw = target.yaw - start.yaw;
    if (dYaw > 180) dYaw -= 360;
    if (dYaw < -180) dYaw += 360;

    const t0 = performance.now();
    const step = now => {
      const rawT = Math.min(1, (now - t0) / durationMs);
      const t = rawT < 0.5 ? 4 * rawT * rawT * rawT : 1 - Math.pow(-2 * rawT + 2, 3) / 2;

      this.camera.lat = start.lat + (target.lat - start.lat) * t;
      this.camera.lon = start.lon + dLon * t;
      this.camera.alt = Math.exp(
        Math.log(start.alt) + (Math.log(target.alt) - Math.log(start.alt)) * t
      );
      this.camera.yaw = start.yaw + dYaw * t;
      this.camera.pitch = start.pitch + (target.pitch - start.pitch) * t;

      this.onCameraChange(this.camera, rawT >= 1);
      if (rawT < 1) {
        this.animFrame = requestAnimationFrame(step);
      }
    };
    this.animFrame = requestAnimationFrame(step);
  }

  convertScreenToGeo(x, y) {
    const w = this.canvas.clientWidth || window.innerWidth || 800;
    const h = this.canvas.clientHeight || window.innerHeight || 600;
    const { eye, R } = this.getCameraMatrices();

    const ndcX = (2.0 * x) / Math.max(1, w) - 1.0;
    const ndcY = 1.0 - (2.0 * y) / Math.max(1, h);
    const aspect = w / Math.max(1, h);
    const tanHalfFov = Math.tan((this.camera.fov * 0.5) * DEG2RAD);

    const cx = ndcX * aspect * tanHalfFov;
    const cy = ndcY * tanHalfFov;
    const cz = -1.0;

    const dx = R[0] * cx + R[1] * cy + R[2] * cz;
    const dy = R[4] * cx + R[5] * cy + R[6] * cz;
    const dz = R[8] * cx + R[9] * cy + R[10] * cz;

    const a = dx * dx + dy * dy + dz * dz;
    const b = 2.0 * (eye[0] * dx + eye[1] * dy + eye[2] * dz);
    const c = eye[0] * eye[0] + eye[1] * eye[1] + eye[2] * eye[2] - EARTH_RADIUS_M * EARTH_RADIUS_M;
    const disc = b * b - 4.0 * a * c;
    if (disc < 0 || a <= 0) return null;

    const t = (-b - Math.sqrt(disc)) / (2.0 * a);
    if (t <= 0) return null;

    const hx = eye[0] + t * dx;
    const hy = eye[1] + t * dy;
    const hz = eye[2] + t * dz;

    return {
      lat: Math.asin(Math.max(-1, Math.min(1, hz / EARTH_RADIUS_M))) * RAD2DEG,
      lon: Math.atan2(hy, hx) * RAD2DEG,
      alt: 0
    };
  }

  transitionCamera(dest, delaySec = 1.5, maintainHeading = false) {
    if (this.animFrame) {
      cancelAnimationFrame(this.animFrame);
      this.animFrame = null;
    }

    const startTime = performance.now();
    const delayMs = Math.max(1, delaySec * 1000);
    const transitionStart = { ...this.camera };
    const orientationSet = dest.yaw !== undefined || dest.pitch !== undefined;

    const targetPos = {
      lat: dest.lat ?? transitionStart.lat,
      lon: dest.lon ?? transitionStart.lon,
      alt: dest.alt ?? transitionStart.alt
    };

    const { distM: transitionDistance, az1: transitionAzimuth } =
      getDistanceAndAzimuth(transitionStart.lat, transitionStart.lon, targetPos.lat, targetPos.lon);

    let deltaYaw = (dest.yaw ?? transitionStart.yaw) - transitionStart.yaw;
    if (deltaYaw > 180) deltaYaw -= 360;
    if (deltaYaw < -180) deltaYaw += 360;
    const deltaPitch = (dest.pitch ?? transitionStart.pitch) - transitionStart.pitch;

    const step = now => {
      const u = Math.min(1, Math.max(0, (now - startTime) / delayMs));

      const moved = moveGeodesic(
        transitionStart.lat,
        transitionStart.lon,
        transitionAzimuth,
        transitionDistance * u
      );
      this.camera.lat = moved.lat;
      this.camera.lon = moved.lon;
      this.camera.alt = transitionStart.alt + (targetPos.alt - transitionStart.alt) * u;

      if (!maintainHeading && !orientationSet && transitionDistance > 1e-6) {
        let yawDeg = (transitionStart.yaw * DEG2RAD + moved.azEnd - transitionAzimuth) * RAD2DEG;
        while (yawDeg >= 360) yawDeg -= 360;
        while (yawDeg < 0) yawDeg += 360;
        this.camera.yaw = yawDeg;
      }

      if (orientationSet) {
        this.camera.yaw = transitionStart.yaw + deltaYaw * u;
        this.camera.pitch = clampGnosisPitch(transitionStart.pitch + deltaPitch * u, this.camera.alt);
      }

      this.startCam = { ...this.camera };
      const done = u >= 1;
      this.onCameraChange(this.camera, done);

      if (!done) this.animFrame = requestAnimationFrame(step);
      else this.animFrame = null;
    };

    this.animFrame = requestAnimationFrame(step);
  }


  _bindEvents() {
    this.canvas.addEventListener('contextmenu', e => {
      e.preventDefault();
      e.stopPropagation();
    });

    this.canvas.addEventListener('pointerdown', e => {
      e.preventDefault();
      if (e.button === 2) {
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
      if (this.animFrame) {
        cancelAnimationFrame(this.animFrame);
        this.animFrame = null;
      }

      this.dragging = true;
      this.startX = e.clientX;
      this.startY = e.clientY;
      this.startCam = { ...this.camera };
      this.dragMode = (e.button === 2 || e.shiftKey) ? 'rotate' : 'pan';
    }, { capture: true });

    window.addEventListener('pointermove', e => {
      if (!this.dragging) return;

      const desiredMode = (e.buttons === 2 || e.shiftKey) ? 'rotate' : 'pan';
      if (desiredMode !== this.dragMode) {
        this.dragMode = desiredMode;
        this.startX = e.clientX;
        this.startY = e.clientY;
        this.startCam = { ...this.camera };
      }

      const dx = e.clientX - this.startX;
      const dy = e.clientY - this.startY;

      if (this.dragMode === 'pan') {
        const w = this.canvas.clientWidth || window.innerWidth;
        const h = this.canvas.clientHeight || window.innerHeight;
        const fovRad = this.camera.fov * DEG2RAD;
        let fovX;
        if (w > h) {
          fovX = fovRad;
        } else {
          const focal = h / (2 * Math.tan(fovRad * 0.5));
          fovX = Math.atan(w / (2 * focal)) * 2;
        }

        let surfaceDistX = 2 * Math.tan(fovX * 0.5) * Math.max(2, this.startCam.alt);
        surfaceDistX = Math.min(surfaceDistX, EARTH_RADIUS_M);
        const surfaceDistY = surfaceDistX;

        const sx = (surfaceDistX * dx) / Math.max(1, w);
        const sy = (surfaceDistY * dy) / Math.max(1, h);

        const moved = moveCartesian(
          this.startCam.lat,
          this.startCam.lon,
          -sx,
          sy,
          this.startCam.yaw,
          false
        );
        this.camera.lat = moved.lat;
        this.camera.lon = moved.lon;
        this.camera.yaw = moved.yaw;
      } else {
        const yaw = (this.startCam.yaw + dx / 4.0) % 360;
        const pitch = clampGnosisPitch(
          this.startCam.pitch - dy / 4.0,
          this.camera.alt
        );

        this.camera.yaw = yaw;
        this.camera.pitch = pitch;
      }

      this.onCameraChange(this.camera, false);
    });

    const endDrag = () => {
      if (!this.dragging) return;
      this.dragging = false;
      this.onCameraChange(this.camera, true);
    };

    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);

    this.canvas.addEventListener('wheel', e => {
      e.preventDefault();
      if (this.animFrame) {
        cancelAnimationFrame(this.animFrame);
        this.animFrame = null;
      }

      const factor = e.ctrlKey ? 1.08 : 1.32;
      if (e.deltaY > 0) {
        this.camera.alt = Math.min(20_000_000, this.camera.alt * factor);
      } else {
        this.camera.alt = Math.max(300, this.camera.alt / factor);
      }
      this.camera.pitch = clampGnosisPitch(this.camera.pitch, this.camera.alt);
      this.onCameraChange(this.camera, true);
    }, { passive: false });

    this.canvas.addEventListener('dblclick', e => {
      e.preventDefault();
      e.stopPropagation();

      const rect = this.canvas.getBoundingClientRect();
      const pos = this.convertScreenToGeo(e.clientX - rect.left, e.clientY - rect.top);
      if (!pos) return;

      const cur = this.camera;
      if (pos.lon - cur.lon > 180) pos.lon -= 360;
      else if (pos.lon - cur.lon < -180) pos.lon += 360;

      this.transitionCamera({
        lat: cur.lat + (pos.lat - cur.lat) * 0.95,
        lon: cur.lon + (pos.lon - cur.lon) * 0.95,
        alt: Math.max(300, cur.alt + (pos.alt - cur.alt) * 0.8)
      }, 1.5);
    });
  }
}
