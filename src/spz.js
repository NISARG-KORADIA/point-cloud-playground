// Minimal SPZ (Niantic Gaussian Splat) decoder.
// Extracts what a point cloud / splat-like view needs:
// positions, colors, opacity, and a per-point representative scale.
// Format ref: github.com/nianticlabs/spz  (packed layout, version 2)
//
// Layout after a 16-byte header:
//   positions  numPoints * 3 coords * 3 bytes  (24-bit fixed point)
//   scales     numPoints * 3 bytes             (log-encoded gaussian extents)
//   rotations  numPoints * 3 bytes             (skipped)
//   alphas     numPoints * 1 byte
//   colors     numPoints * 3 bytes
//   sh         numPoints * shDim * 3 bytes     (skipped)

async function gunzip(buffer) {
  const ds = new DecompressionStream("gzip");
  const stream = new Response(buffer).body.pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function decodeSpz(arrayBuffer) {
  const raw = new Uint8Array(arrayBuffer);
  // .spz is gzip-compressed (magic 1f 8b). Decompress if needed.
  const bytes = raw[0] === 0x1f && raw[1] === 0x8b ? await gunzip(arrayBuffer) : raw;

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== 0x5053474e) throw new Error("Not an SPZ file (bad magic)");
  const version = dv.getUint32(4, true);
  const numPoints = dv.getUint32(8, true);
  const shDegree = bytes[12];
  const fractionalBits = bytes[13];
  // flags = bytes[14], reserved = bytes[15]

  const shDim = [0, 3, 8, 15][shDegree] ?? 0; // coeffs per channel by degree
  const posScale = 1 / (1 << fractionalBits);

  let off = 16;
  const posBytes = off;            off += numPoints * 9;
  const scaleBytes = off;          off += numPoints * 3;
  /* rotations */                  off += numPoints * 3;
  const alphaBytes = off;          off += numPoints * 1;
  const colorBytes = off;          off += numPoints * 3;
  /* sh */                         off += numPoints * shDim * 3;

  const positions = new Float32Array(numPoints * 3);
  const colors = new Float32Array(numPoints * 3);
  const opacity = new Float32Array(numPoints);
  const scales = new Float32Array(numPoints); // 0..1 representative extent

  // 24-bit signed fixed-point -> float
  for (let i = 0; i < numPoints; i++) {
    const p = posBytes + i * 9;
    for (let c = 0; c < 3; c++) {
      const b = p + c * 3;
      let v = bytes[b] | (bytes[b + 1] << 8) | (bytes[b + 2] << 16);
      if (v & 0x800000) v |= ~0xffffff; // sign-extend 24-bit
      positions[i * 3 + c] = v * posScale;
    }
    // World Labs .spz stores direct normalized sRGB here (verified empirically),
    // not the SH DC coefficient that upstream Niantic spz uses.
    const cb = colorBytes + i * 3;
    colors[i * 3] = bytes[cb] / 255;
    colors[i * 3 + 1] = bytes[cb + 1] / 255;
    colors[i * 3 + 2] = bytes[cb + 2] / 255;

    opacity[i] = bytes[alphaBytes + i] / 255;

    // representative extent = largest of the 3 (log-encoded) axes, normalized 0..1.
    // We only need relative sizing, so the raw byte ordering suffices.
    const sb = scaleBytes + i * 3;
    const s = Math.max(bytes[sb], bytes[sb + 1], bytes[sb + 2]);
    scales[i] = s / 255;
  }

  return { numPoints, version, shDegree, positions, colors, opacity, scales };
}
