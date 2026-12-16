// Builds a .zip in the browser, piece by piece, from files the customer picked,
// so a whole folder can be uploaded without holding it in memory. Files are
// stored as they are (not compressed), which every unzip program opens.
//
// Limits of this plain zip format: under 4 GB in total and at most 65,535
// files (checkZipLimits says so before anything is read).

export interface ZipEntry {
  path: string; // inside the zip, with "/" between folders
  file: File;
}

const MAX_BYTES = 0xffffffff;
const MAX_FILES = 0xffff;
const encoder = new TextEncoder();

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

const crcUpdate = (crc: number, bytes: Uint8Array) => {
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return crc;
};

// Size of the finished zip, known before reading any file.
export const zipSize = (entries: ZipEntry[]) =>
  entries.reduce((sum, { path, file }) => sum + file.size + 30 + 46 + 2 * encoder.encode(path).length, 22);

// A message for the customer when the selection cannot go in one zip, or null.
export const checkZipLimits = (entries: ZipEntry[]): string | null => {
  if (entries.length > MAX_FILES) return `That is ${entries.length.toLocaleString()} files. One backup can hold up to 65,535 — choose a smaller folder.`;
  if (zipSize(entries) > MAX_BYTES) return "That is more than 4 GB. Choose a smaller folder, or back up its subfolders one at a time.";
  return null;
};

const dosDateTime = (ms: number) => {
  const d = new Date(ms);
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
};

async function* read(file: File): AsyncGenerator<Uint8Array> {
  const reader = file.stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    yield value;
  }
}

// Yields the zip's bytes in order. A file that cannot be read (in use, removed
// or changed while reading) is left out and reported through onSkip.
export async function* zipStream(entries: ZipEntry[], onSkip: (path: string) => void): AsyncGenerator<Uint8Array> {
  const central: Uint8Array[] = [];
  let offset = 0;
  let count = 0;

  for (const { path, file } of entries) {
    // First pass: the checksum has to be written before the file's bytes.
    let crc = 0xffffffff;
    let size = 0;
    try {
      for await (const chunk of read(file)) {
        crc = crcUpdate(crc, chunk);
        size += chunk.length;
      }
    } catch {
      onSkip(path);
      continue;
    }
    crc = (crc ^ 0xffffffff) >>> 0;

    const name = encoder.encode(path);
    const { time, date } = dosDateTime(file.lastModified);
    const fields = (view: DataView, at: number) => {
      view.setUint16(at, 20, true); // version needed
      view.setUint16(at + 2, 0x0800, true); // names are UTF-8
      view.setUint16(at + 4, 0, true); // stored, not compressed
      view.setUint16(at + 6, time, true);
      view.setUint16(at + 8, date, true);
      view.setUint32(at + 10, crc, true);
      view.setUint32(at + 14, size, true);
      view.setUint32(at + 18, size, true);
      view.setUint16(at + 22, name.length, true);
    };

    const local = new Uint8Array(30 + name.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    fields(localView, 4);
    local.set(name, 30);
    yield local;

    // Second pass: the bytes themselves. They must match the first pass, or
    // the zip would be damaged — so a file that changed in between stops the backup.
    let written = 0;
    for await (const chunk of read(file)) {
      written += chunk.length;
      yield chunk;
    }
    if (written !== size) throw new Error(`"${path}" changed while it was being backed up. Close the program using it and try again.`);

    const entry = new Uint8Array(46 + name.length);
    const entryView = new DataView(entry.buffer);
    entryView.setUint32(0, 0x02014b50, true);
    entryView.setUint16(4, 20, true); // version made by
    fields(entryView, 6);
    entryView.setUint32(42, offset, true); // where this file's local header starts
    entry.set(name, 46);
    central.push(entry);

    offset += local.length + size;
    count += 1;
  }

  const centralSize = central.reduce((sum, entry) => sum + entry.length, 0);
  yield* central;

  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, count, true);
  endView.setUint16(10, count, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, offset, true);
  yield end;
}
