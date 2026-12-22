const RASTER_VERT_SRC = `#version 300 es
layout(location = 0) in vec2 aPos;
layout(location = 1) in vec4 aColor;
out vec4 vColor;
void main() {
  vec2 ndc = vec2(aPos.x * 2.0 - 1.0, aPos.y * 2.0 - 1.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
  vColor = aColor;
}`;

const RASTER_FRAG_SRC = `#version 300 es
precision mediump float;
in vec4 vColor;
out vec4 fragColor;
void main() {
  fragColor = vColor;
}`;

const GLOBE_VERT_SRC = `#version 300 es
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec2 aUv;
layout(location = 2) in float aSlice;
uniform mat4 uViewProjectionMatrix;
out vec2 vUv;
flat out float vSlice;
void main() {
  gl_Position = uViewProjectionMatrix * vec4(aPosition, 1.0);
  vUv = aUv;
  vSlice = aSlice;
}`;

const GLOBE_FRAG_SRC = `#version 300 es
precision mediump float;
precision mediump sampler2DArray;
uniform sampler2DArray uTileArray;
in vec2 vUv;
flat in float vSlice;
out vec4 fragColor;
void main() {
  if (vSlice < 0.0) {
    fragColor = vec4(9.0 / 255.0, 17.0 / 255.0, 34.0 / 255.0, 1.0);
  } else {
    fragColor = texture(uTileArray, vec3(vUv, vSlice));
  }
}`;

function buildProgram(gl, vertSrc, fragSrc) {
  const vs = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vs, vertSrc);
  gl.compileShader(vs);

  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  gl.shaderSource(fs, fragSrc);
  gl.compileShader(fs);

  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  return prog;
}

const MAX_VBO_BYTES = 8 * 1024 * 1024;
export class MvtTextureArrayAtlas {
  constructor(gl, { tileSize = 256, maxLayers = 512 } = {}) {
    this.gl = gl;
    this.tileSize = tileSize;
    this.maxLayers = maxLayers;
    this.sliceByKey = new Map();
    this.pinnedKeys = new Set();
    this.freeSlices = Array.of();
    for (let i = maxLayers - 1; i >= 0; i--) this.freeSlices.push(i);

    this.rasterProgram = buildProgram(gl, RASTER_VERT_SRC, RASTER_FRAG_SRC);
    this.rasterVao = gl.createVertexArray();
    this.rasterVbo = gl.createBuffer();
    gl.bindVertexArray(this.rasterVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.rasterVbo);
    gl.bufferData(gl.ARRAY_BUFFER, MAX_VBO_BYTES, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 8);
    gl.bindVertexArray(null);

    this.texArray = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texArray);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, tileSize, tileSize, maxLayers);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);

    this.fbo = gl.createFramebuffer();

    this.globeProgram = buildProgram(gl, GLOBE_VERT_SRC, GLOBE_FRAG_SRC);
    this.uGlobeVpLoc = gl.getUniformLocation(this.globeProgram, 'uViewProjectionMatrix');
    this.uGlobeTexLoc = gl.getUniformLocation(this.globeProgram, 'uTileArray');
    this.globeVao = gl.createVertexArray();
    this.globePosBuf = gl.createBuffer();
    this.globeUvBuf = gl.createBuffer();
    this.globeSliceBuf = gl.createBuffer();

    gl.bindVertexArray(this.globeVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.globePosBuf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.globeUvBuf);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.globeSliceBuf);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    this.globeVertCount = 0;
  }

  pinKey(key) {
    this.pinnedKeys.add(key);
  }

  getSlice(key) {
    const slice = this.sliceByKey.get(key);
    if (slice !== undefined) {
      this.sliceByKey.delete(key);
      this.sliceByKey.set(key, slice);
      return slice;
    }
    return -1;
  }

  allocateSlice(key) {
    const existing = this.getSlice(key);
    if (existing >= 0) return existing;
    if (this.freeSlices.length > 0) {
      const s = this.freeSlices.pop();
      this.sliceByKey.set(key, s);
      return s;
    }
    for (const [candidateKey, slice] of this.sliceByKey.entries()) {
      if (!this.pinnedKeys.has(candidateKey)) {
        this.sliceByKey.delete(candidateKey);
        this.sliceByKey.set(key, slice);
        return slice;
      }
    }
    return 0;
  }
  rasterizeBatch(items) {
    if (!items || items.length === 0) return;
    const gl = this.gl;

    const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    const prevViewport = gl.getParameter(gl.VIEWPORT);
    const prevProg = gl.getParameter(gl.CURRENT_PROGRAM);
    const prevVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
    const prevDepth = gl.isEnabled(gl.DEPTH_TEST);
    const prevCull = gl.isEnabled(gl.CULL_FACE);
    const prevBlend = gl.isEnabled(gl.BLEND);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, this.tileSize, this.tileSize);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    gl.useProgram(this.rasterProgram);
    gl.bindVertexArray(this.rasterVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.rasterVbo);

    for (const item of items) {
      const slice = this.allocateSlice(item.key);
      if (item.isPinned) this.pinKey(item.key);

      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, this.texArray, 0, slice);
      gl.clearColor(17 / 255, 28 / 255, 51 / 255, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      if (item.vertexCount > 0 && item.vertices.byteLength <= MAX_VBO_BYTES) {
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, item.vertices);
        gl.drawArrays(gl.TRIANGLES, 0, item.vertexCount);
      }
    }

    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
    gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);

    if (prevDepth) gl.enable(gl.DEPTH_TEST);
    if (prevCull) gl.enable(gl.CULL_FACE);
    if (!prevBlend) gl.disable(gl.BLEND);
    gl.useProgram(prevProg);
    gl.bindVertexArray(prevVao);
  }

  uploadGlobeGeometry({ allPos, allUv, allSlice, totalVerts }) {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.globePosBuf);
    gl.bufferData(gl.ARRAY_BUFFER, allPos, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.globeUvBuf);
    gl.bufferData(gl.ARRAY_BUFFER, allUv, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.globeSliceBuf);
    gl.bufferData(gl.ARRAY_BUFFER, allSlice, gl.DYNAMIC_DRAW);
    this.globeVertCount = totalVerts;
  }

  drawGlobe(vpMat) {
    if (this.globeVertCount === 0) return;
    const gl = this.gl;

    const prevProg = gl.getParameter(gl.CURRENT_PROGRAM);
    const prevVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
    const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D_ARRAY);
    const prevCull = gl.isEnabled(gl.CULL_FACE);

    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.useProgram(this.globeProgram);
    gl.bindVertexArray(this.globeVao);

    gl.uniformMatrix4fv(this.uGlobeVpLoc, false, vpMat);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texArray);
    gl.uniform1i(this.uGlobeTexLoc, 0);

    gl.drawArrays(gl.TRIANGLES, 0, this.globeVertCount);

    gl.bindVertexArray(prevVao);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, prevTex);
    gl.useProgram(prevProg);
    if (prevCull) gl.enable(gl.CULL_FACE);
  }
}
