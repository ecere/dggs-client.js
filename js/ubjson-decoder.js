export function decodeUbjson(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  let pos = 0;

  function readInt(marker) {
    switch (marker) {
      case 0x69: return view.getInt8(pos++);
      case 0x55: return view.getUint8(pos++);
      case 0x49: { const v = view.getInt16(pos, false); pos += 2; return v; }
      case 0x6C: { const v = view.getInt32(pos, false); pos += 4; return v; }
      case 0x4C: { const v = Number(view.getBigInt64(pos, false)); pos += 8; return v; }
      default: throw new Error(`Invalid UBJSON int marker: 0x${marker.toString(16)}`);
    }
  }

  function readString() {
    const lenMarker = bytes[pos++];
    const len = readInt(lenMarker);
    const str = new TextDecoder().decode(bytes.subarray(pos, pos + len));
    pos += len;
    return str;
  }

  function readValue(marker = bytes[pos++]) {
    switch (marker) {
      case 0x5A: return null;
      case 0x4E: return undefined;
      case 0x54: return true;
      case 0x46: return false;
      case 0x69: case 0x55: case 0x49: case 0x6C: case 0x4C:
        return readInt(marker);
      case 0x64: { const v = view.getFloat32(pos, false); pos += 4; return v; }
      case 0x44: { const v = view.getFloat64(pos, false); pos += 8; return v; }
      case 0x53: return readString();
      case 0x5B: {
        let count = -1;
        let elemType = null;
        if (bytes[pos] === 0x24) { pos++; elemType = bytes[pos++]; }
        if (bytes[pos] === 0x23) { pos++; count = readInt(bytes[pos++]); }

        if (count >= 0) {
          if (elemType === 0x64) {
            const arr = new Float32Array(count);
            for (let i = 0; i < count; i++) { arr[i] = view.getFloat32(pos, false); pos += 4; }
            return arr;
          }
          if (elemType === 0x44) {
            const arr = new Float64Array(count);
            for (let i = 0; i < count; i++) { arr[i] = view.getFloat64(pos, false); pos += 8; }
            return arr;
          }
          const arr = new Array(count);
          for (let i = 0; i < count; i++) {
            arr[i] = elemType !== null ? readValue(elemType) : readValue();
          }
          return arr;
        }

        const arr = Array.of();
        while (bytes[pos] !== 0x5D) {
          arr.push(elemType !== null ? readValue(elemType) : readValue());
        }
        pos++;
        return arr;
      }
      case 0x7B: {
        let count = -1;
        let valType = null;
        if (bytes[pos] === 0x24) { pos++; valType = bytes[pos++]; }
        if (bytes[pos] === 0x23) { pos++; count = readInt(bytes[pos++]); }

        const obj = {};
        if (count >= 0) {
          for (let i = 0; i < count; i++) {
            const k = readString();
            obj[k] = valType !== null ? readValue(valType) : readValue();
          }
          return obj;
        }
        while (bytes[pos] !== 0x7D) {
          const k = readString();
          obj[k] = valType !== null ? readValue(valType) : readValue();
        }
        pos++;
        return obj;
      }
      default:
        throw new Error(`Unsupported UBJSON marker 0x${marker.toString(16)} at ${pos - 1}`);
    }
  }

  return readValue();
}
