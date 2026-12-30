export interface TarEntryInput {
  name: string;
  data: Buffer | string;
  mode?: number;
}

/**
 * Build a flat POSIX USTAR tar archive in memory (zero dependencies).
 * Compatible with GNU tar, BSD tar (macOS), and BusyBox tar.
 */
export function buildUstarTar(entries: readonly TarEntryInput[]): Buffer {
  const chunks: Buffer[] = [];
  const mtimeSec = Math.floor(Date.now() / 1000);
  const seen = new Set<string>();

  for (const entry of entries) {
    if (
      !entry.name ||
      entry.name.includes("/") ||
      entry.name.includes("\\") ||
      entry.name === "." ||
      entry.name === ".." ||
      /[^\x20-\x7e]/.test(entry.name)
    ) {
      throw new Error(`Invalid flat USTAR entry name: ${JSON.stringify(entry.name)}`);
    }
    const nameBytes = Buffer.byteLength(entry.name, "utf8");
    if (nameBytes > 100) {
      throw new Error(`USTAR entry name exceeds 100 bytes: ${entry.name}`);
    }
    const lower = entry.name.toLowerCase();
    if (seen.has(lower)) {
      throw new Error(`Duplicate or case-colliding USTAR entry name: ${entry.name}`);
    }
    seen.add(lower);

    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const mode = entry.mode ?? 0o600;
    const hdr = Buffer.alloc(512, 0);

    hdr.write(entry.name, 0, 100, "utf8");
    hdr.write(`${mode.toString(8).padStart(7, "0")}\0`, 100, 8, "ascii");
    hdr.write("0000000\0", 108, 8, "ascii");
    hdr.write("0000000\0", 116, 8, "ascii");
    hdr.write(`${data.byteLength.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    hdr.write(`${mtimeSec.toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
    // Checksum field filled with ASCII spaces prior to sum calculation
    hdr.fill(0x20, 148, 156);
    hdr.write("0", 156, 1, "ascii"); // regular file
    hdr.write("ustar\0", 257, 6, "ascii");
    hdr.write("00", 263, 2, "ascii");

    let sum = 0;
    for (let i = 0; i < 512; i++) {
      sum += hdr[i]!;
    }
    hdr.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");

    chunks.push(hdr);
    if (data.byteLength > 0) {
      chunks.push(data);
      const rem = data.byteLength % 512;
      if (rem !== 0) {
        chunks.push(Buffer.alloc(512 - rem, 0));
      }
    }
  }

  // Two 512-byte zero blocks mark EOF
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}
