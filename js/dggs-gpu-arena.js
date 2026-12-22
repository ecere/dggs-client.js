const MAX_DRAW_SLOTS = 512;

const VS_GLSL = `#version 300 es

in vec3 aPosition;     // Localized to rootZone centroid (Float32)
in vec4 aColor;        // RGBA8 normalized
in vec3 aRtcOffset;    // Per-root-zone instanced offset: (rootCentroid - cameraEye) computed in Float64

uniform mat4 uViewProjNoTrans;

out vec4 vColor;

void main() {
  vec3 posCameraRel = aPosition + aRtcOffset;
  gl_Position = uViewProjNoTrans * vec4(posCameraRel, 1.0);
  vColor = aColor;
}
`;

const FS_GLSL = `#version 300 es
precision highp float;

in vec4 vColor;
out vec4 fragColor;

void main() {
  fragColor = vColor;
}
`;

export class DggsGpuArena {
  constructor({ maxVertices = 16_000_000, maxIndices = 36_000_000 } = {}) {
    this.maxVertices = maxVertices;
    this.maxIndices = maxIndices;

    this.gl = null;
    this.program = null;
    this.vao = null;
    this.posBuffer = null;
    this.colBuffer = null;
    this.idxBuffer = null;
    this.rtcInstanceBuffer = null;
    this.multiDrawExt = null;

    this.uViewProjLoc = null;

    this.vertCursor = 0;
    this.idxCursor = 0;
    this.allocations = new Map();

    // Multi-draw instanced command arrays
    this.counts = new Int32Array(MAX_DRAW_SLOTS);
    this.instanceCounts = new Int32Array(MAX_DRAW_SLOTS);
    this.offsetsBytes = new Int32Array(MAX_DRAW_SLOTS);
    this.baseVertices = new Int32Array(MAX_DRAW_SLOTS);
    this.baseInstances = new Uint32Array(MAX_DRAW_SLOTS);
    this.rtcFlat = new Float32Array(MAX_DRAW_SLOTS * 3);

    this.instanceCounts.fill(1);
    this.baseVertices.fill(0);
  }

  clear() {
    this.vertCursor = 0;
    this.idxCursor = 0;
    this.allocations.clear();
  }

  initGl(gl) {
    if (this.gl === gl && this.program) return;
    this.gl = gl;
    this.multiDrawExt = gl.getExtension('WEBGL_multi_draw');

    const prevVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
    const prevArrayBuf = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
    const prevElemBuf = gl.getParameter(gl.ELEMENT_ARRAY_BUFFER_BINDING);

    const vs = this._compileShader(gl, gl.VERTEX_SHADER, VS_GLSL);
    const fs = this._compileShader(gl, gl.FRAGMENT_SHADER, FS_GLSL);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error('DggsGpuArena shader link failed: ' + gl.getProgramInfoLog(prog));
    }
    this.program = prog;
    this.uViewProjLoc = gl.getUniformLocation(prog, 'uViewProjNoTrans');

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);

    // 1. Per-vertex local position (relative to rootZone centroid)
    this.posBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.maxVertices * 12, gl.DYNAMIC_DRAW);
    const aPosLoc = gl.getAttribLocation(prog, 'aPosition');
    gl.enableVertexAttribArray(aPosLoc);
    gl.vertexAttribPointer(aPosLoc, 3, gl.FLOAT, false, 0, 0);

    // 2. Per-vertex RGBA color
    this.colBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.colBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.maxVertices * 4, gl.DYNAMIC_DRAW);
    const aColLoc = gl.getAttribLocation(prog, 'aColor');
    gl.enableVertexAttribArray(aColLoc);
    gl.vertexAttribPointer(aColLoc, 4, gl.UNSIGNED_BYTE, true, 0, 0);

    // 3. Per-instance root-zone RTC offset (divisor = 1, indexed via baseInstance)
    this.rtcInstanceBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.rtcInstanceBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, MAX_DRAW_SLOTS * 12, gl.DYNAMIC_DRAW);
    const aRtcLoc = gl.getAttribLocation(prog, 'aRtcOffset');
    gl.enableVertexAttribArray(aRtcLoc);
    gl.vertexAttribPointer(aRtcLoc, 3, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(aRtcLoc, 1);

    // 4. Shared triangle index arena
    this.idxBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, this.maxIndices * 4, gl.DYNAMIC_DRAW);

    gl.bindVertexArray(prevVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, prevArrayBuf);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, prevElemBuf);
  }

  _compileShader(gl, type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error('Shader compile error: ' + gl.getShaderInfoLog(sh));
    }
    return sh;
  }

  uploadRootZone(cacheKey, mesh, activeKeys = null) {
    if (!mesh || this.allocations.has(cacheKey)) return;
    if (!this.gl) return;

    const { vertCount, indexCount, positions, colors, indices, rootCentroid } = mesh;
    if (this.vertCursor + vertCount > this.maxVertices || this.idxCursor + indexCount > this.maxIndices) {
      let activeVerts = 0;
      let activeIdxs = 0;
      const survivors = Array.of();

      if (activeKeys) {
        for (const k of activeKeys) {
          const prev = this.allocations.get(k);
          if (prev && prev.mesh) {
            survivors.push(Array.of(k, prev.mesh));
            activeVerts += prev.vertCount;
            activeIdxs += prev.idxCount;
          }
        }
      }

      // Prevent recursive compaction thrashing if the active set already fills the arena
      if (activeVerts + vertCount > this.maxVertices || activeIdxs + indexCount > this.maxIndices) {
        return;
      }

      this.vertCursor = 0;
      this.idxCursor = 0;
      this.allocations.clear();
      for (const pair of survivors) {
        this.uploadRootZone(pair[0], pair[1], null);
      }
    }

    const vertOffset = this.vertCursor;
    const idxOffset = this.idxCursor;
    this.vertCursor += vertCount;
    this.idxCursor += indexCount;

    const shiftedIndices = new Uint32Array(indexCount);
    for (let k = 0; k < indexCount; k++) {
      shiftedIndices[k] = indices[k] + vertOffset;
    }

    const gl = this.gl;
    const prevVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
    const prevArrayBuf = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
    const prevElemBuf = gl.getParameter(gl.ELEMENT_ARRAY_BUFFER_BINDING);

    gl.bindVertexArray(null);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, vertOffset * 12, positions);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.colBuffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, vertOffset * 4, colors);

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBuffer);
    gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, idxOffset * 4, shiftedIndices);

    gl.bindVertexArray(prevVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, prevArrayBuf);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, prevElemBuf);

    this.allocations.set(cacheKey, {
      vertOffset,
      vertCount,
      idxOffset,
      idxCount: indexCount,
      rootCentroid,
      mesh
    });
  }

  has(cacheKey) {
    return this.allocations.has(cacheKey);
  }

  drawActive(gl, viewMatrix, projectionMatrix, cameraEye, activeKeys) {
    this.initGl(gl);

    // Rotation-only viewMatrix * projectionMatrix (translation handled via Float64 RTC per root zone)
    const rotView = viewMatrix.slice();
    rotView[12] = 0;
    rotView[13] = 0;
    rotView[14] = 0;

    const viewProjNoTrans = new Float32Array(16);
    for (let col = 0; col < 4; col++) {
      const b0 = rotView[col * 4], b1 = rotView[col * 4 + 1], b2 = rotView[col * 4 + 2], b3 = rotView[col * 4 + 3];
      viewProjNoTrans[col * 4]     = projectionMatrix[0] * b0 + projectionMatrix[4] * b1 + projectionMatrix[8]  * b2 + projectionMatrix[12] * b3;
      viewProjNoTrans[col * 4 + 1] = projectionMatrix[1] * b0 + projectionMatrix[5] * b1 + projectionMatrix[9]  * b2 + projectionMatrix[13] * b3;
      viewProjNoTrans[col * 4 + 2] = projectionMatrix[2] * b0 + projectionMatrix[6] * b1 + projectionMatrix[10] * b2 + projectionMatrix[14] * b3;
      viewProjNoTrans[col * 4 + 3] = projectionMatrix[3] * b0 + projectionMatrix[7] * b1 + projectionMatrix[11] * b2 + projectionMatrix[15] * b3;
    }

    let drawCount = 0;
    const ex = cameraEye[0], ey = cameraEye[1], ez = cameraEye[2];

    for (const key of activeKeys) {
      if (drawCount >= MAX_DRAW_SLOTS) break;
      const alloc = this.allocations.get(key);
      if (!alloc) continue;

      this.counts[drawCount] = alloc.idxCount;
      this.offsetsBytes[drawCount] = alloc.idxOffset * 4;
      this.baseInstances[drawCount] = drawCount;

      // Exact Float64 RTC transform per root zone: rootCentroid - cameraEye
      const c = alloc.rootCentroid;
      this.rtcFlat[drawCount * 3]     = c[0] - ex;
      this.rtcFlat[drawCount * 3 + 1] = c[1] - ey;
      this.rtcFlat[drawCount * 3 + 2] = c[2] - ez;

      drawCount++;
    }

    if (drawCount === 0) return 0;

    const prevProgram = gl.getParameter(gl.CURRENT_PROGRAM);
    const prevVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
    const prevArrayBuf = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
    const prevElemBuf = gl.getParameter(gl.ELEMENT_ARRAY_BUFFER_BINDING);
    const prevCull = gl.isEnabled(gl.CULL_FACE);

    // Upload per-instance RTC offsets for active root zones
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.rtcInstanceBuffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.rtcFlat.subarray(0, drawCount * 3));

    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBuffer);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.disable(gl.CULL_FACE);

    gl.uniformMatrix4fv(this.uViewProjLoc, false, viewProjNoTrans);

    if (
      this.multiDrawExt &&
      typeof this.multiDrawExt.multiDrawElementsInstancedBaseVertexBaseInstanceWEBGL === 'function'
    ) {
      this.multiDrawExt.multiDrawElementsInstancedBaseVertexBaseInstanceWEBGL(
        gl.TRIANGLES,
        this.counts,
        0,
        gl.UNSIGNED_INT,
        this.offsetsBytes,
        0,
        this.instanceCounts,
        0,
        this.baseVertices,
        0,
        this.baseInstances,
        0,
        drawCount
      );
    } else {
      const aRtcLoc = gl.getAttribLocation(this.program, 'aRtcOffset');
      gl.disableVertexAttribArray(aRtcLoc);
      for (let i = 0; i < drawCount; i++) {
        gl.vertexAttrib3f(
          aRtcLoc,
          this.rtcFlat[i * 3],
          this.rtcFlat[i * 3 + 1],
          this.rtcFlat[i * 3 + 2]
        );
        gl.drawElements(gl.TRIANGLES, this.counts[i], gl.UNSIGNED_INT, this.offsetsBytes[i]);
      }
      gl.enableVertexAttribArray(aRtcLoc);
    }

    gl.bindVertexArray(prevVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, prevArrayBuf);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, prevElemBuf);
    gl.useProgram(prevProgram);
    if (prevCull) gl.enable(gl.CULL_FACE);

    return drawCount;
  }
}

let DggsIndirectLayerClass = null;

export function getDggsIndirectLayerClass() {
  if (!DggsIndirectLayerClass) {
    DggsIndirectLayerClass = class DggsIndirectLayer extends window.deck.Layer {
      initializeState() {}

      shouldUpdateState() {
        return true;
      }

      draw({ context, moduleParameters }) {
        if (moduleParameters && moduleParameters.picking && moduleParameters.picking.isActive) {
          return;
        }

        const { arena, gnosisCam, activeKeys, getMesh } = this.props;
        if (!arena || !gnosisCam || !activeKeys || activeKeys.size === 0) return;

        const gl = context.gl || this.context.gl;
        if (!gl) return;

        arena.initGl(gl);
        if (getMesh) {
          for (const key of activeKeys) {
            if (!arena.has(key)) {
              const mesh = getMesh(key);
              if (mesh) arena.uploadRootZone(key, mesh, activeKeys);
            }
          }
        }

        const { viewMatrix, projectionMatrix, eye } = gnosisCam.getCameraMatrices();
        arena.drawActive(gl, viewMatrix, projectionMatrix, eye, activeKeys);
      }
    };
    DggsIndirectLayerClass.layerName = 'DggsIndirectLayer';
  }
  return DggsIndirectLayerClass;
}
