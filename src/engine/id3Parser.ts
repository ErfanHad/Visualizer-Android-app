export interface TrackMetadata {
  title: string;
  artist: string;
  coverBlob: Blob | null;
  coverUrl: string;
  hasEmbeddedCover: boolean;
  bitrateKbps: number;
  recommendedAudioKbps: number;
  sampleRate: number;
  channels: number;
}

function readSynchsafe(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] & 0x7f) << 21) |
    ((bytes[offset + 1] & 0x7f) << 14) |
    ((bytes[offset + 2] & 0x7f) << 7) |
    (bytes[offset + 3] & 0x7f)
  );
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function readUint24BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 16) | (bytes[offset + 1] << 8) | bytes[offset + 2];
}

function decodeTextBytes(encoding: number, data: Uint8Array): string {
  if (data.length === 0) return '';
  try {
    let text = '';
    if (encoding === 0) {
      // ISO-8859-1 (or fallback UTF-8 if valid multi-byte, common in tagged MP3s)
      const latin = new TextDecoder('iso-8859-1').decode(data);
      text = latin;
    } else if (encoding === 1) {
      // UTF-16 with BOM
      if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
        text = new TextDecoder('utf-16be').decode(data.subarray(2));
      } else if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
        text = new TextDecoder('utf-16le').decode(data.subarray(2));
      } else {
        text = new TextDecoder('utf-16le').decode(data);
      }
    } else if (encoding === 2) {
      text = new TextDecoder('utf-16be').decode(data);
    } else {
      text = new TextDecoder('utf-8').decode(data);
    }
    return text.replace(/\0+$/g, '').trim();
  } catch {
    return '';
  }
}

function findNullTerminator(data: Uint8Array, start: number, isUtf16: boolean): number {
  if (!isUtf16) {
    for (let i = start; i < data.length; i++) {
      if (data[i] === 0) return i;
    }
    return data.length;
  }
  for (let i = start; i + 1 < data.length; i += 2) {
    if (data[i] === 0 && data[i + 1] === 0) return i;
  }
  return data.length;
}

function unsynchronize(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  let j = 0;
  for (let i = 0; i < bytes.length; i++) {
    out[j++] = bytes[i];
    if (bytes[i] === 0xff && i + 1 < bytes.length && bytes[i + 1] === 0x00) {
      i++;
    }
  }
  return out.subarray(0, j);
}

interface ParsedApic {
  pictureType: number;
  mimeType: string;
  data: Uint8Array;
}

function parseApicFrame(payload: Uint8Array, isV22: boolean): ParsedApic | null {
  if (payload.length < 6) return null;
  const encoding = payload[0];
  const isUtf16 = encoding === 1 || encoding === 2;
  let offset = 1;
  let mimeType = 'image/jpeg';

  if (isV22) {
    const fmt = String.fromCharCode(payload[1], payload[2], payload[3]).toLowerCase();
    mimeType = fmt === 'png' ? 'image/png' : 'image/jpeg';
    offset = 4;
  } else {
    const mimeEnd = findNullTerminator(payload, offset, false);
    const rawMime = new TextDecoder('ascii').decode(payload.subarray(offset, mimeEnd)).trim();
    if (rawMime && rawMime !== '-->') {
      mimeType = rawMime.includes('/') ? rawMime : `image/${rawMime}`;
    }
    offset = mimeEnd + 1;
  }

  if (offset >= payload.length) return null;
  const pictureType = payload[offset];
  offset += 1;

  const descEnd = findNullTerminator(payload, offset, isUtf16);
  offset = descEnd + (isUtf16 ? 2 : 1);
  if (offset >= payload.length) return null;

  const imgBytes = payload.subarray(offset);
  if (imgBytes.length < 32) return null;
  return { pictureType, mimeType, data: imgBytes };
}

function stripExt(filename: string): string {
  return filename.replace(/\.[^/.]+$/, '').trim() || 'Untitled Track';
}

function parseMp3FrameHeader(bytes: Uint8Array, startOffset: number): { bitrateKbps: number; sampleRate: number; channels: number } {
  const fallback = { bitrateKbps: 320, sampleRate: 44100, channels: 2 };
  const bitrateTableV1L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
  const bitrateTableV2L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
  const sampleRatesV1 = [44100, 48000, 32000, 0];
  const sampleRatesV2 = [22050, 24000, 16000, 0];
  const sampleRatesV25 = [11025, 12000, 8000, 0];

  const scanLimit = Math.min(bytes.length - 4, startOffset + 65536);
  for (let i = Math.max(0, startOffset); i < scanLimit; i++) {
    if (bytes[i] === 0xff && (bytes[i + 1] & 0xe0) === 0xe0) {
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const b3 = bytes[i + 3];
      const versionBits = (b1 >> 3) & 0x03;
      const layerBits = (b1 >> 1) & 0x03;
      const bitrateIdx = (b2 >> 4) & 0x0f;
      const srIdx = (b2 >> 2) & 0x03;
      const channelMode = (b3 >> 6) & 0x03;

      if (versionBits === 1 || layerBits === 0 || bitrateIdx === 0 || bitrateIdx === 15 || srIdx === 3) {
        continue;
      }
      const sampleRate =
        versionBits === 3
          ? sampleRatesV1[srIdx]
          : versionBits === 2
          ? sampleRatesV2[srIdx]
          : sampleRatesV25[srIdx];
      const bitrateKbps = versionBits === 3 ? bitrateTableV1L3[bitrateIdx] : bitrateTableV2L3[bitrateIdx];
      if (!sampleRate || !bitrateKbps) continue;

      return {
        bitrateKbps,
        sampleRate,
        channels: channelMode === 3 ? 1 : 2,
      };
    }
  }
  return fallback;
}

export async function createFallbackCoverUrl(): Promise<string> {
  const canvas = document.createElement('canvas');
  canvas.width = 1000;
  canvas.height = 1000;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = 'rgb(20, 20, 20)';
    ctx.fillRect(0, 0, 1000, 1000);
    ctx.strokeStyle = 'rgb(240, 240, 240)';
    ctx.lineWidth = 12;
    ctx.beginPath();
    ctx.arc(500, 500, 380, 0, Math.PI * 2);
    ctx.stroke();
  }
  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      resolve(blob ? URL.createObjectURL(blob) : '');
    }, 'image/png');
  });
}

export async function extractMp3Metadata(file: File, arrayBuffer: ArrayBuffer): Promise<TrackMetadata> {
  const bytes = new Uint8Array(arrayBuffer);
  let title = '';
  let artist = '';
  const apics: ParsedApic[] = [];
  let audioDataOffset = 0;

  // Check ID3v2 header
  if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    const version = bytes[3];
    const flags = bytes[5];
    const tagSize = readSynchsafe(bytes, 6);
    const tagEnd = Math.min(bytes.length, 10 + tagSize);
    audioDataOffset = tagEnd;

    const globalUnsync = (flags & 0x80) !== 0;
    const hasExtHeader = (flags & 0x40) !== 0;
    let pos = 10;

    if (hasExtHeader && pos + 4 <= tagEnd) {
      const extSize = version === 4 ? readSynchsafe(bytes, pos) : readUint32BE(bytes, pos);
      pos += version === 4 ? extSize : extSize + 4;
    }

    while (pos < tagEnd) {
      if (version === 2) {
        if (pos + 6 > tagEnd) break;
        const frameId = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2]);
        if (frameId === '\0\0\0') break;
        const frameSize = readUint24BE(bytes, pos + 3);
        pos += 6;
        if (frameSize <= 0 || pos + frameSize > tagEnd) break;
        let payload: Uint8Array = bytes.subarray(pos, pos + frameSize);
        if (globalUnsync) payload = unsynchronize(payload);

        if (frameId === 'TT2' && !title) {
          title = decodeTextBytes(payload[0], payload.subarray(1));
        } else if (frameId === 'TP1' && !artist) {
          artist = decodeTextBytes(payload[0], payload.subarray(1));
        } else if (frameId === 'PIC') {
          const parsed = parseApicFrame(payload, true);
          if (parsed) apics.push(parsed);
        }
        pos += frameSize;
      } else {
        if (pos + 10 > tagEnd) break;
        const frameId = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
        if (frameId === '\0\0\0\0') break;
        const frameSize = version === 4 ? readSynchsafe(bytes, pos + 4) : readUint32BE(bytes, pos + 4);
        const frameFlags2 = bytes[pos + 9];
        pos += 10;
        if (frameSize <= 0 || pos + frameSize > tagEnd) break;

        let payload: Uint8Array = bytes.subarray(pos, pos + frameSize);
        const frameUnsync = version === 4 && (frameFlags2 & 0x02) !== 0;
        const hasDataLengthIndicator = version === 4 && (frameFlags2 & 0x01) !== 0;
        if (hasDataLengthIndicator && payload.length > 4) {
          payload = payload.subarray(4);
        }
        if (globalUnsync || frameUnsync) {
          payload = unsynchronize(payload);
        }

        if (frameId === 'TIT2' && !title) {
          title = decodeTextBytes(payload[0], payload.subarray(1));
        } else if (frameId === 'TPE1' && !artist) {
          artist = decodeTextBytes(payload[0], payload.subarray(1));
        } else if (frameId === 'APIC') {
          const parsed = parseApicFrame(payload, false);
          if (parsed) apics.push(parsed);
        }
        pos += frameSize;
      }
    }
  }

  // Fallback to ID3v1 at end of file
  if ((!title || !artist) && bytes.length >= 128) {
    const tail = bytes.subarray(bytes.length - 128);
    if (tail[0] === 0x54 && tail[1] === 0x41 && tail[2] === 0x47) {
      if (!title) {
        title = decodeTextBytes(0, tail.subarray(3, 33));
      }
      if (!artist) {
        artist = decodeTextBytes(0, tail.subarray(33, 63));
      }
    }
  }

  const chosenApic = apics.find((a) => a.pictureType === 3) ?? apics[0] ?? null;
  let coverBlob: Blob | null = null;
  let coverUrl = '';
  let hasEmbeddedCover = false;

  if (chosenApic) {
    const copy = new Uint8Array(chosenApic.data.length);
    copy.set(chosenApic.data);
    coverBlob = new Blob([copy], { type: chosenApic.mimeType });
    coverUrl = URL.createObjectURL(coverBlob);
    hasEmbeddedCover = true;
  } else {
    coverUrl = await createFallbackCoverUrl();
  }

  const headerInfo = parseMp3FrameHeader(bytes, audioDataOffset);
  const factor = headerInfo.bitrateKbps <= 128 ? 1.5 : 1.0;
  const recommendedAudioKbps = Math.min(320, Math.max(32, Math.round(headerInfo.bitrateKbps * factor)));

  return {
    title: title || stripExt(file.name),
    artist: artist || 'Unknown Artist',
    coverBlob,
    coverUrl,
    hasEmbeddedCover,
    bitrateKbps: headerInfo.bitrateKbps,
    recommendedAudioKbps,
    sampleRate: headerInfo.sampleRate,
    channels: headerInfo.channels,
  };
}
