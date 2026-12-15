// Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, Error Correction Level M, Versions 1..10)
// producing crisp, scannable standalone SVG markup for packaging, receipts, and retail signage.

interface QrVersionSpec {
  readonly version: number;
  readonly size: number;
  readonly dataCodewords: number;
  readonly ecPerBlock: number;
  readonly blocksGroup1: number;
  readonly dataPerBlock1: number;
  readonly blocksGroup2: number;
  readonly dataPerBlock2: number;
  readonly alignments: readonly number[];
}

/** Maximum UTF-8 byte length supported by the Version 1..10 EC-M Byte-mode QR encoder. */
export const MAX_QR_UTF8_BYTES = 213;

// ISO/IEC 18004 Table 9 — Error Correction Level M (15% recovery), Versions 1..10 (up to 213 UTF-8 bytes)
const QR_M_SPECS: readonly QrVersionSpec[] = [
  { version: 1, size: 21, dataCodewords: 16, ecPerBlock: 10, blocksGroup1: 1, dataPerBlock1: 16, blocksGroup2: 0, dataPerBlock2: 0, alignments: [] },
  { version: 2, size: 25, dataCodewords: 28, ecPerBlock: 16, blocksGroup1: 1, dataPerBlock1: 28, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 18] },
  { version: 3, size: 29, dataCodewords: 44, ecPerBlock: 26, blocksGroup1: 1, dataPerBlock1: 44, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 22] },
  { version: 4, size: 33, dataCodewords: 64, ecPerBlock: 18, blocksGroup1: 2, dataPerBlock1: 32, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 26] },
  { version: 5, size: 37, dataCodewords: 86, ecPerBlock: 24, blocksGroup1: 2, dataPerBlock1: 43, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 30] },
  { version: 6, size: 41, dataCodewords: 108, ecPerBlock: 16, blocksGroup1: 4, dataPerBlock1: 27, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 34] },
  { version: 7, size: 45, dataCodewords: 124, ecPerBlock: 18, blocksGroup1: 4, dataPerBlock1: 31, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 22, 38] },
  { version: 8, size: 49, dataCodewords: 154, ecPerBlock: 22, blocksGroup1: 2, dataPerBlock1: 38, blocksGroup2: 2, dataPerBlock2: 39, alignments: [6, 24, 42] },
  { version: 9, size: 53, dataCodewords: 182, ecPerBlock: 22, blocksGroup1: 3, dataPerBlock1: 36, blocksGroup2: 2, dataPerBlock2: 37, alignments: [6, 26, 46] },
  { version: 10, size: 57, dataCodewords: 216, ecPerBlock: 26, blocksGroup1: 4, dataPerBlock1: 43, blocksGroup2: 1, dataPerBlock2: 44, alignments: [6, 28, 50] },
];

// Version information bits (18-bit BCH) for Versions 7..10
const VERSION_INFO_BITS: Readonly<Record<number, number>> = {
  7: 0x07c94,
  8: 0x085bc,
  9: 0x09a99,
  10: 0x0a4d3,
};

// Format information bits for EC Level M (00) + Mask 0..7 (15-bit BCH XOR 0x5412)
const FORMAT_BITS_M: readonly number[] = [
  0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0,
];

function gfMul(a: number, b: number): number {
  let x = a;
  let y = b;
  let res = 0;
  while (y > 0) {
    if (y & 1) res ^= x;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
    y >>= 1;
  }
  return res;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  let root = 1;
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    for (let j = 0; j < poly.length; j++) {
      next[j] = (next[j] ?? 0) ^ poly[j]!;
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(poly[j]!, root);
    }
    poly = next;
    root = gfMul(root, 2);
  }
  return poly;
}

function rsComputeEcc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ rem[0]!;
    for (let j = 0; j < ecCount - 1; j++) {
      rem[j] = rem[j + 1]!;
    }
    rem[ecCount - 1] = 0;
    for (let j = 0; j < ecCount; j++) {
      rem[j] = (rem[j] ?? 0) ^ gfMul(gen[j + 1]!, factor);
    }
  }
  return rem;
}

function encodeDataCodewords(bytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode indicator
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i++) pushBits(bytes[i]!, 8);

  const capacityBits = spec.dataCodewords * 8;
  const term = Math.min(4, capacityBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const out = new Uint8Array(spec.dataCodewords);
  for (let i = 0; i < bits.length / 8; i++) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i * 8 + b]!;
    out[i] = byte;
  }
  let padIdx = 0;
  for (let i = bits.length / 8; i < spec.dataCodewords; i++) {
    out[i] = padIdx % 2 === 0 ? 0xec : 0x11;
    padIdx += 1;
  }
  return out;
}

function interleaveBlocks(data: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < spec.blocksGroup1; i++) {
    const slice = data.subarray(offset, offset + spec.dataPerBlock1);
    offset += spec.dataPerBlock1;
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeEcc(slice, spec.ecPerBlock));
  }
  for (let i = 0; i < spec.blocksGroup2; i++) {
    const slice = data.subarray(offset, offset + spec.dataPerBlock2);
    offset += spec.dataPerBlock2;
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeEcc(slice, spec.ecPerBlock));
  }
  const maxDataLen = Math.max(spec.dataPerBlock1, spec.dataPerBlock2);
  const out: number[] = [];
  for (let col = 0; col < maxDataLen; col++) {
    for (const blk of dataBlocks) {
      if (col < blk.length) out.push(blk[col]!);
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col++) {
    for (const ec of ecBlocks) {
      out.push(ec[col]!);
    }
  }
  return new Uint8Array(out);
}

function buildMatrix(spec: QrVersionSpec, codewords: Uint8Array): Uint8Array {
  const n = spec.size;
  const mod = new Uint8Array(n * n);
  const isFunc = new Uint8Array(n * n);
  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= n || c >= n) return;
    mod[r * n + c] = dark ? 1 : 0;
    isFunc[r * n + c] = 1;
  };

  // Finder patterns + separators
  const drawFinder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || c < 0 || r >= n || c >= n) continue;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        const dark = dist !== 2 && dist !== 4;
        setFunc(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  // Timing patterns
  for (let i = 0; i < n; i++) {
    if (!isFunc[6 * n + i]) setFunc(6, i, i % 2 === 0);
    if (!isFunc[i * n + 6]) setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const centers = spec.alignments;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      const r0 = centers[i]!;
      const c0 = centers[j]!;
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0)
      ) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFunc(r0 + dr, c0 + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) setFunc(8, n - 1 - i, false);
  for (let i = 0; i < 7; i++) setFunc(n - 1 - i, 8, false);
  setFunc(n - 8, 8, true); // dark module

  // Version info for >= 7
  const vBits = VERSION_INFO_BITS[spec.version];
  if (vBits !== undefined) {
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) === 1;
      const a = n - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data bits in upward/downward zigzag
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < n; vert++) {
      const r = ((right + 1) & 2) === 0 ? n - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunc[r * n + c]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          dark = ((codewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx += 1;
        }
        mod[r * n + c] = dark ? 1 : 0;
      }
    }
  }

  // Evaluate masks 0..7 and select lowest penalty
  const maskPred = (mask: number, r: number, c: number): boolean => {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    }
  };

  let bestPenalty = Number.MAX_SAFE_INTEGER;
  let bestGrid = new Uint8Array(n * n);

  for (let mask = 0; mask < 8; mask++) {
    const grid = new Uint8Array(mod);
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (!isFunc[r * n + c] && maskPred(mask, r, c)) {
          grid[r * n + c] = grid[r * n + c]! ^ 1;
        }
      }
    }
    // Write format info
    const fmt = FORMAT_BITS_M[mask]!;
    for (let i = 0; i <= 5; i++) grid[8 * n + i] = (fmt >>> (14 - i)) & 1;
    grid[8 * n + 7] = (fmt >>> 8) & 1;
    grid[8 * n + 8] = (fmt >>> 7) & 1;
    grid[7 * n + 8] = (fmt >>> 6) & 1;
    for (let i = 9; i < 15; i++) grid[(14 - i) * n + 8] = (fmt >>> (14 - i)) & 1;
    for (let i = 0; i < 8; i++) grid[8 * n + (n - 1 - i)] = (fmt >>> i) & 1;
    for (let i = 8; i < 15; i++) grid[(n - 15 + i) * n + 8] = (fmt >>> i) & 1;

    // Penalty score (runs + 2x2 blocks + balance)
    let penalty = 0;
    let darkCount = 0;
    for (let r = 0; r < n; r++) {
      let runLen = 1;
      for (let c = 0; c < n; c++) {
        const v = grid[r * n + c]!;
        if (v) darkCount += 1;
        if (c > 0 && v === grid[r * n + c - 1]) {
          runLen += 1;
        } else {
          if (runLen >= 5) penalty += 3 + (runLen - 5);
          runLen = 1;
        }
      }
      if (runLen >= 5) penalty += 3 + (runLen - 5);
    }
    for (let c = 0; c < n; c++) {
      let runLen = 1;
      for (let r = 1; r < n; r++) {
        if (grid[r * n + c] === grid[(r - 1) * n + c]) {
          runLen += 1;
        } else {
          if (runLen >= 5) penalty += 3 + (runLen - 5);
          runLen = 1;
        }
      }
      if (runLen >= 5) penalty += 3 + (runLen - 5);
    }
    for (let r = 0; r < n - 1; r++) {
      for (let c = 0; c < n - 1; c++) {
        const v = grid[r * n + c]!;
        if (v === grid[r * n + c + 1] && v === grid[(r + 1) * n + c] && v === grid[(r + 1) * n + c + 1]) {
          penalty += 3;
        }
      }
    }
    const pct = (darkCount * 100) / (n * n);
    penalty += Math.floor(Math.abs(pct - 50) / 5) * 10;

    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestGrid = grid;
    }
  }

  return bestGrid;
}

export function renderQrSvg(
  text: string,
  options: { readonly margin?: number; readonly fg?: string; readonly bg?: string } = {},
): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length === 0) throw new Error("QR input text must not be empty.");
  const spec = QR_M_SPECS.find((s) => {
    const headerBits = 4 + (s.version <= 9 ? 8 : 16);
    return headerBits + bytes.length * 8 <= s.dataCodewords * 8;
  });
  if (!spec) {
    throw new Error(`QR payload exceeds Version 10-M capacity (${bytes.length} bytes).`);
  }
  const data = encodeDataCodewords(bytes, spec);
  const codewords = interleaveBlocks(data, spec);
  const grid = buildMatrix(spec, codewords);

  const margin = Math.max(2, Math.min(8, Math.floor(options.margin ?? 4)));
  const fg = /^#[0-9a-fA-F]{3,8}$/.test(options.fg ?? "") ? options.fg! : "#111827";
  const bg = /^#[0-9a-fA-F]{3,8}$/.test(options.bg ?? "") ? options.bg! : "#ffffff";
  const total = spec.size + margin * 2;

  const parts: string[] = [];
  for (let r = 0; r < spec.size; r++) {
    for (let c = 0; c < spec.size; c++) {
      if (grid[r * spec.size + c]) {
        parts.push(`M${c + margin},${r + margin}h1v1h-1z`);
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="${bg}"/><path d="${parts.join("")}" fill="${fg}"/></svg>`;
}
