import zlib from 'zlib';

export interface XlsxZipEntry {
  name: string;
  content: Buffer;
}

/**
 * Minimal zero-dependency XLSX (ZIP) reader using Node's built-in zlib.
 * Reads from the Central Directory so streaming/data-descriptor ZIPs work cleanly.
 */
export function readXlsxEntries(buffer: Buffer): Map<string, string> {
  const entries = new Map<string, string>();
  // Locate End of Central Directory record (signature 0x06054b50)
  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid XLSX archive: missing end of central directory');
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  let cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  for (let i = 0; i < totalEntries; i++) {
    if (buffer.readUInt32LE(cdOffset) !== 0x02014b50) {
      throw new Error('Invalid XLSX archive: bad central directory header');
    }
    const method = buffer.readUInt16LE(cdOffset + 10);
    const compressedSize = buffer.readUInt32LE(cdOffset + 20);
    const nameLen = buffer.readUInt16LE(cdOffset + 28);
    const extraLen = buffer.readUInt16LE(cdOffset + 30);
    const commentLen = buffer.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = buffer.readUInt32LE(cdOffset + 42);
    const name = buffer.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf8');

    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid XLSX archive: bad local file header for ${name}`);
    }
    const lfhNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const rawSlice = buffer.subarray(dataStart, dataStart + compressedSize);

    let data: Buffer;
    if (method === 0) {
      data = rawSlice;
    } else if (method === 8) {
      data = zlib.inflateRawSync(rawSlice);
    } else {
      continue;
    }

    if (name.endsWith('.xml')) {
      entries.set(name, data.toString('utf8'));
    }
  }

  return entries;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function readFirstSheetInfo(buffer: Buffer): { rowCount: number; text: string } {
  const entries = readXlsxEntries(buffer);
  const sheetXml = entries.get('xl/worksheets/sheet1.xml') ?? '';
  const sharedStringsXml = entries.get('xl/sharedStrings.xml') ?? '';

  const rowMatches = sheetXml.match(/<row\b/g);
  const rowCount = rowMatches ? rowMatches.length : 0;

  const parts: string[] = [];
  for (const m of sharedStringsXml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) {
    parts.push(decodeXmlEntities(m[1]));
  }
  for (const m of sheetXml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) {
    parts.push(decodeXmlEntities(m[1]));
  }
  for (const m of sheetXml.matchAll(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/g)) {
    parts.push(decodeXmlEntities(m[1]));
  }

  return { rowCount, text: parts.join(' ') };
}
