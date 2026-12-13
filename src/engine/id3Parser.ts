export type BitrateMode = 'CBR' | 'VBR' | 'UNKNOWN';

export interface TrackMetadata {
  title: string;
  artist: string;
  coverBlob: Blob | null;
  coverUrl: string;
  hasEmbeddedCover: boolean;
  bitrateKbps: number;
  bitrateMode: BitrateMode;
  recommendedAudioKbps: number;
  sampleRate: number;
  sampleRateDetected: boolean;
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

const BITRATE_TABLE_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const BITRATE_TABLE_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const SAMPLE_RATES_V1 = [44100, 48000, 32000, 0];
const SAMPLE_RATES_V2 = [22050, 24000, 16000, 0];
const SAMPLE_RATES_V25 = [11025, 12000, 8000, 0];

interface Mp3FrameHeader {
  versionBits: number;
  bitrateKbps: number;
  sampleRate: number;
  channels: number;
  samplesPerFrame: number;
  frameSize: number;
}

export interface Mp3StreamAnalysis {
  bitrateKbps: number;
  bitrateMode: BitrateMode;
  sampleRate: number;
  sampleRateDetected: boolean;
  channels: number;
  frameCount: number;
  totalAudioBytes: number;
  durationSec: number;
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function matchAscii(bytes: Uint8Array, offset: number, str: string): boolean {
  if (offset < 0 || offset + str.length > bytes.length) return false;
  for (let i = 0; i < str.length; i++) {
    if (bytes[offset + i] !== str.charCodeAt(i)) return false;
  }
  return true;
}

function parseFrameHeaderAt(bytes: Uint8Array, offset: number, audioEnd: number): Mp3FrameHeader | null {
  if (offset < 0 || offset + 4 > audioEnd) return null;
  if (bytes[offset] !== 0xff || (bytes[offset + 1] & 0xe0) !== 0xe0) return null;

  const b1 = bytes[offset + 1];
  const b2 = bytes[offset + 2];
  const b3 = bytes[offset + 3];

  const versionBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  const bitrateIdx = (b2 >> 4) & 0x0f;
  const srIdx = (b2 >> 2) & 0x03;
  const padding = (b2 >> 1) & 0x01;
  const channelMode = (b3 >> 6) & 0x03;

  // Enforce valid MPEG version (not 1), Layer III (1), non-free/non-bad bitrate, valid sample rate
  if (versionBits === 1 || layerBits !== 1 || bitrateIdx === 0 || bitrateIdx === 15 || srIdx === 3) {
    return null;
  }

  const sampleRate =
    versionBits === 3
      ? SAMPLE_RATES_V1[srIdx]
      : versionBits === 2
      ? SAMPLE_RATES_V2[srIdx]
      : SAMPLE_RATES_V25[srIdx];
  const bitrateKbps =
    versionBits === 3 ? BITRATE_TABLE_V1_L3[bitrateIdx] : BITRATE_TABLE_V2_L3[bitrateIdx];

  if (!sampleRate || !bitrateKbps) return null;

  const samplesPerFrame = versionBits === 3 ? 1152 : 576;
  const frameSize = Math.floor((samplesPerFrame * bitrateKbps * 1000) / (8 * sampleRate)) + padding;
  if (frameSize < 21 || offset + frameSize > audioEnd) return null;

  return {
    versionBits,
    bitrateKbps,
    sampleRate,
    channels: channelMode === 3 ? 1 : 2,
    samplesPerFrame,
    frameSize,
  };
}

function findSyncChain(
  bytes: Uint8Array,
  startOffset: number,
  audioEnd: number,
  maxScanBytes: number,
  requiredVersion?: number,
  requiredSampleRate?: number
): { offset: number; header: Mp3FrameHeader } | null {
  const limit = Math.min(audioEnd - 4, startOffset + maxScanBytes);
  for (let i = Math.max(0, startOffset); i <= limit; i++) {
    const f1 = parseFrameHeaderAt(bytes, i, audioEnd);
    if (!f1) continue;
    if (requiredVersion !== undefined && f1.versionBits !== requiredVersion) continue;
    if (requiredSampleRate !== undefined && f1.sampleRate !== requiredSampleRate) continue;

    const pos2 = i + f1.frameSize;
    const f2 = parseFrameHeaderAt(bytes, pos2, audioEnd);
    if (!f2 || f2.versionBits !== f1.versionBits || f2.sampleRate !== f1.sampleRate) continue;

    // Verify a 3rd consecutive frame when space permits to eliminate random sync collisions
    const pos3 = pos2 + f2.frameSize;
    if (pos3 + 24 < audioEnd) {
      const f3 = parseFrameHeaderAt(bytes, pos3, audioEnd);
      if (!f3 || f3.versionBits !== f1.versionBits || f3.sampleRate !== f1.sampleRate) continue;
    }

    return { offset: i, header: f1 };
  }
  return null;
}

function detectMetadataHeaderFrame(bytes: Uint8Array, frameOffset: number, header: Mp3FrameHeader): 'Xing' | 'Info' | 'VBRI' | null {
  const sideInfoSize = header.versionBits === 3 ? (header.channels === 1 ? 17 : 32) : (header.channels === 1 ? 9 : 17);
  const xingOffset = frameOffset + 4 + sideInfoSize;
  if (xingOffset + 4 <= frameOffset + header.frameSize) {
    if (matchAscii(bytes, xingOffset, 'Xing')) return 'Xing';
    if (matchAscii(bytes, xingOffset, 'Info')) return 'Info';
  }
  const vbriOffset = frameOffset + 36;
  if (vbriOffset + 4 <= frameOffset + header.frameSize && matchAscii(bytes, vbriOffset, 'VBRI')) {
    return 'VBRI';
  }
  return null;
}

function trimTrailingMetadataEnd(bytes: Uint8Array, audioStart: number): number {
  let audioEnd = bytes.length;

  // Strip ID3v1 (128 bytes) and optional ID3v1 Enhanced TAG+ (227 bytes)
  if (audioEnd - audioStart >= 128 && matchAscii(bytes, audioEnd - 128, 'TAG')) {
    audioEnd -= 128;
    if (audioEnd - audioStart >= 227 && matchAscii(bytes, audioEnd - 227, 'TAG+')) {
      audioEnd -= 227;
    }
  }

  // Strip APEv2 footer/tag if present right before ID3v1 or EOF
  if (audioEnd - audioStart >= 32 && matchAscii(bytes, audioEnd - 32, 'APETAGEX')) {
    const apeSize = readUint32LE(bytes, audioEnd - 20);
    const apeFlags = readUint32LE(bytes, audioEnd - 12);
    const hasHeader = (apeFlags & 0x80000000) !== 0;
    const totalApeBytes = apeSize + (hasHeader ? 32 : 0);
    if (apeSize >= 32 && totalApeBytes <= audioEnd - audioStart) {
      audioEnd -= totalApeBytes;
    }
  }

  return audioEnd;
}

export function analyzeMp3AudioStream(bytes: Uint8Array, id3v2EndOffset: number): Mp3StreamAnalysis {
  const fallback: Mp3StreamAnalysis = {
    bitrateKbps: 320,
    bitrateMode: 'UNKNOWN',
    sampleRate: 44100,
    sampleRateDetected: false,
    channels: 2,
    frameCount: 0,
    totalAudioBytes: 0,
    durationSec: 0,
  };

  const audioStart = Math.max(0, id3v2EndOffset);
  const audioEnd = trimTrailingMetadataEnd(bytes, audioStart);
  if (audioEnd - audioStart < 42) {
    return fallback;
  }

  const initial = findSyncChain(bytes, audioStart, audioEnd, 262144);
  if (!initial) {
    return fallback;
  }

  const streamVersion = initial.header.versionBits;
  const streamSampleRate = initial.header.sampleRate;
  let streamChannels = initial.header.channels;

  let pos = initial.offset;
  let headerTag: 'Xing' | 'Info' | 'VBRI' | null = null;

  // Skip Xing/Info/VBRI header frame so it does not skew audio byte count, duration, or bitrate diversity
  const metaTag = detectMetadataHeaderFrame(bytes, pos, initial.header);
  if (metaTag) {
    headerTag = metaTag;
    pos += initial.header.frameSize;
  }

  let frameCount = 0;
  let totalAudioBytes = 0;
  let totalSamples = 0;
  const distinctBitrates = new Set<number>();

  while (pos + 4 <= audioEnd) {
    const hdr = parseFrameHeaderAt(bytes, pos, audioEnd);
    if (hdr && hdr.versionBits === streamVersion && hdr.sampleRate === streamSampleRate) {
      frameCount++;
      totalAudioBytes += hdr.frameSize;
      totalSamples += hdr.samplesPerFrame;
      distinctBitrates.add(hdr.bitrateKbps);
      streamChannels = hdr.channels;
      pos += hdr.frameSize;
    } else {
      if (audioEnd - pos < 256) break;
      const resync = findSyncChain(bytes, pos + 1, audioEnd, 16384, streamVersion, streamSampleRate);
      if (!resync) break;
      pos = resync.offset;
    }
  }

  if (frameCount === 0 || totalSamples === 0) {
    return fallback;
  }

  const durationSec = totalSamples / streamSampleRate;
  const avgBitrateKbps = (totalAudioBytes * 8) / (durationSec * 1000);

  let bitrateMode: BitrateMode = 'CBR';
  if (distinctBitrates.size > 1 || headerTag === 'Xing' || headerTag === 'VBRI') {
    bitrateMode = 'VBR';
  }

  let bitrateKbps: number;
  if (bitrateMode === 'CBR' && distinctBitrates.size === 1) {
    bitrateKbps = distinctBitrates.values().next().value!;
  } else {
    bitrateKbps = Math.max(8, Math.min(320, Math.round(avgBitrateKbps)));
  }

  return {
    bitrateKbps,
    bitrateMode,
    sampleRate: streamSampleRate,
    sampleRateDetected: true,
    channels: streamChannels,
    frameCount,
    totalAudioBytes,
    durationSec,
  };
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

  // Check ID3v2 header(s)
  while (
    audioDataOffset + 10 <= bytes.length &&
    bytes[audioDataOffset] === 0x49 &&
    bytes[audioDataOffset + 1] === 0x44 &&
    bytes[audioDataOffset + 2] === 0x33
  ) {
    const headerStart = audioDataOffset;
    const version = bytes[headerStart + 3];
    const flags = bytes[headerStart + 5];
    const tagSize = readSynchsafe(bytes, headerStart + 6);
    const hasFooter = version === 4 && (flags & 0x10) !== 0;
    const tagEnd = Math.min(bytes.length, headerStart + 10 + tagSize);
    audioDataOffset = Math.min(bytes.length, tagEnd + (hasFooter ? 10 : 0));

    const globalUnsync = (flags & 0x80) !== 0;
    const hasExtHeader = (flags & 0x40) !== 0;
    let pos = headerStart + 10;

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

  const headerInfo = analyzeMp3AudioStream(bytes, audioDataOffset);
  const factor = headerInfo.bitrateKbps <= 128 ? 1.5 : 1.0;
  const recommendedAudioKbps = Math.min(320, Math.max(32, Math.round(headerInfo.bitrateKbps * factor)));

  return {
    title: title || stripExt(file.name),
    artist: artist || 'Unknown Artist',
    coverBlob,
    coverUrl,
    hasEmbeddedCover,
    bitrateKbps: headerInfo.bitrateKbps,
    bitrateMode: headerInfo.bitrateMode,
    recommendedAudioKbps,
    sampleRate: headerInfo.sampleRate,
    sampleRateDetected: headerInfo.sampleRateDetected,
    channels: headerInfo.channels,
  };
}
