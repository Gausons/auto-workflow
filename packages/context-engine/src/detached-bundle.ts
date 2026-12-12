import { createHash, randomUUID } from 'node:crypto';
import { verifySnapshot, type ContextEvent, type ContextSnapshot } from './index.js';

const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const invalid = (message: string) => Object.assign(new Error(message), { code: 'INVALID_BUNDLE' });
const imagePattern = /data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)/g;
const uriPrefix = (mimeType: string) => 'data:' + mimeType + ';base64,';
const maxObjectBytes = 12 * 1024 * 1024;
const maxObjectTotal = 50 * 1024 * 1024;
const maxEventBytes = 85 * 1024 * 1024;
// Allow the full text budget plus all 1,000 distinct objects as padded data
// URIs. Charge each reference before joining strings to prevent amplification.
const maxRestoredBytes = maxEventBytes + Math.ceil(maxObjectTotal / 3) * 4 + 1000 * 32;
type TextSegment = { type: 'text'; value: string };
type ObjectSegment = { type: 'object'; digest: string; mimeType: string; encoding?: 'base64' };
export type Segment = TextSegment | ObjectSegment;
export type DetachedEvent = Omit<ContextEvent, 'text'> & { fieldOrder: string[]; segments: Segment[] };
export interface ObjectDescriptor { digest: string; mimeType: string; bytes: number }
export interface DetachedManifest {
  schemaVersion: 3 | 4;
  snapshot: Omit<ContextSnapshot, 'entries'>;
  events: DetachedEvent[];
  objects: ObjectDescriptor[];
  manifestDigest: string;
}
export interface DetachedBundle {
  manifest: DetachedManifest;
  objects: Array<ObjectDescriptor & { data: Uint8Array }>;
}
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const mediaTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const manifestHash = (manifest: Omit<DetachedManifest, 'manifestDigest'>) => digest(JSON.stringify(manifest));

function imageMatches(bytes: Uint8Array, mimeType: string): boolean {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (mimeType === 'image/png') return data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mimeType === 'image/jpeg') return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (mimeType === 'image/gif') return ['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString('ascii'));
  return data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP';
}

interface ImageSpan { start: number; end: number; encoded: string; mimeType: string; encoding?: 'base64' }

// Temporarily tag raw data strings by position, then let the JSON parser decide
// which fields actually belong to image blocks. Never reserialize the evidence.
// Parse escaped JSON only for fields that carry structured tool results.
function structuredImages(text: string): ImageSpan[] {
  if (!text.includes('image') || (!text.includes('"data"') && !text.includes('\\"data\\"'))) return [];
  const pattern = /("data"\s*:\s*"|\\"data\\"(?:\s|\\[nrt])*:(?:\s|\\[nrt])*\\")([A-Za-z0-9+/]+={0,2})(?="|\\")/g;
  const spans: ImageSpan[] = [], parts: string[] = [];
  const marker = randomUUID() + ':';
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    if (spans.length >= 10000) return [];
    const start = match.index + match[1].length, encoded = match[2];
    parts.push(text.slice(cursor, start), marker + spans.length);
    cursor = start + encoded.length;
    spans.push({ start, end: cursor, encoded, mimeType: '', encoding: 'base64' });
  }
  if (!spans.length) return [];
  parts.push(text.slice(cursor));
  function markImage(_key: string, value: unknown) {
    if (!isRecord(value) || value.type !== 'image') return value;
    const source = isRecord(value.source) && value.source.type === 'base64' ? value.source : undefined;
    const data = source ? source.data : value.data, mimeType = source ? source.media_type : value.mimeType;
    if (typeof data === 'string' && data.startsWith(marker) && typeof mimeType === 'string' && mediaTypes.has(mimeType)) {
      const span = spans[Number(data.slice(marker.length))];
      if (span) span.mimeType = mimeType;
    }
    return value;
  }
  try {
    JSON.parse(parts.join(''), (key: string, value: unknown) => {
      if (isRecord(value)) {
        const nested = value.type === 'function_call_output' || value.type === 'custom_tool_call_output' ? value.output
          : value.type === 'tool_result' || value.type === 'content' ? value.content
          : value.type === 'mcpToolCall' ? value.result
          : value.sessionUpdate === 'tool_call' || value.sessionUpdate === 'tool_call_update' ? value.rawOutput : undefined;
        if (typeof nested === 'string' && nested.includes(marker)) {
          try { JSON.parse(nested, markImage); } catch { /* Preserve literal tool output. */ }
        }
      }
      return markImage(key, value);
    });
  } catch { return []; }
  return spans.filter(span => span.mimeType);
}

function* imageSpans(text: string, schemaVersion: 3 | 4): Generator<ImageSpan> {
  const raw = schemaVersion === 4 ? structuredImages(text) : [];
  let next = 0;
  for (const match of text.matchAll(imagePattern)) {
    while (next < raw.length && raw[next].start < match.index) yield raw[next++];
    yield { start: match.index, end: match.index + match[0].length, mimeType: match[1], encoded: match[2] };
  }
  while (next < raw.length) yield raw[next++];
}

export function detachSnapshot(snapshot: ContextSnapshot, schemaVersion: 3 | 4 = 3): DetachedBundle {
  verifySnapshot(snapshot);
  const found = new Map<string, ObjectDescriptor & { data: Uint8Array }>();
  let total = 0;
  const events: DetachedEvent[] = snapshot.entries.map(entry => {
    const segments: Segment[] = [];
    let cursor = 0;
    for (const { start, end, mimeType, encoded, encoding } of imageSpans(entry.text, schemaVersion)) {
      if (encoding && encoded.length > Math.ceil(maxObjectBytes / 3) * 4) throw invalid('历史图片超过单对象限制');
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.toString('base64') !== encoded || !imageMatches(bytes, mimeType)) continue;
      if (bytes.length > maxObjectBytes) throw invalid('历史图片超过单对象限制');
      if (start > cursor) segments.push({ type: 'text', value: entry.text.slice(cursor, start) });
      const key = digest(bytes);
      if (!found.has(key)) {
        total += bytes.length;
        if (total > maxObjectTotal || found.size >= 1000) throw invalid('历史图片超过交接总量限制');
        found.set(key, { digest: key, mimeType, bytes: bytes.length, data: bytes });
      } else if (found.get(key)!.mimeType !== mimeType) throw invalid('相同对象声明了不同图片类型');
      segments.push({ type: 'object', digest: key, mimeType, ...(encoding ? { encoding } : {}) });
      cursor = end;
    }
    if (cursor < entry.text.length || segments.length === 0) segments.push({ type: 'text', value: entry.text.slice(cursor) });
    const { text: _text, ...rest } = entry;
    return { ...rest, fieldOrder: Object.keys(entry), segments };
  });
  const objects = [...found.values()];
  const { entries: _entries, ...metadata } = snapshot;
  const body = { schemaVersion, snapshot: metadata, events,
    objects: objects.map(({ digest, mimeType, bytes }) => ({ digest, mimeType, bytes })) };
  const manifest: DetachedManifest = { ...body, manifestDigest: manifestHash(body) };
  verifyDetachedManifest(manifest);
  return { manifest, objects };
}

export function verifyDetachedManifest(value: unknown): DetachedManifest {
  if (!isRecord(value) || (value.schemaVersion !== 3 && value.schemaVersion !== 4) || !isRecord(value.snapshot) ||
      !Array.isArray(value.events) || value.events.length > 100000 || !Array.isArray(value.objects) || value.objects.length > 1000 ||
      typeof value.manifestDigest !== 'string' || !/^[a-f0-9]{64}$/.test(value.manifestDigest)) throw invalid('交接清单格式无效');
  const descriptors = new Map<string, ObjectDescriptor>();
  let total = 0;
  for (const item of value.objects) {
    if (!isRecord(item) || typeof item.digest !== 'string' || !/^[a-f0-9]{64}$/.test(item.digest) ||
        typeof item.mimeType !== 'string' || !mediaTypes.has(item.mimeType) || !Number.isSafeInteger(item.bytes) ||
        (item.bytes as number) < 1 || (item.bytes as number) > maxObjectBytes || descriptors.has(item.digest)) throw invalid('交接对象描述无效');
    total += item.bytes as number;
    if (total > maxObjectTotal) throw invalid('交接对象总量超限');
    descriptors.set(item.digest, item as unknown as ObjectDescriptor);
  }
  const used = new Set<string>();
  let textBytes = 0, imageBytes = 0;
  for (const entry of value.events) {
    if (!isRecord(entry) || !['user', 'assistant', 'tool_call', 'tool_result', 'reference'].includes(String(entry.role)) ||
        typeof entry.source !== 'string' || !Array.isArray(entry.segments) || !entry.segments.length || entry.segments.length > 10000 ||
        !Array.isArray(entry.fieldOrder) || !entry.fieldOrder.includes('text') || !entry.fieldOrder.includes('role') || !entry.fieldOrder.includes('source') ||
        new Set(entry.fieldOrder).size !== entry.fieldOrder.length ||
        entry.fieldOrder.some(key => !['role', 'text', 'source', 'line', 'timestamp', 'turnId', 'name', 'callId', 'phase'].includes(String(key))) ||
        (entry.name !== undefined && typeof entry.name !== 'string') ||
        (entry.callId !== undefined && typeof entry.callId !== 'string') ||
        (entry.phase !== undefined && !['commentary', 'final'].includes(String(entry.phase)))) throw invalid('交接事件格式无效');
    for (const segment of entry.segments) {
      if (!isRecord(segment)) throw invalid('交接内容格式无效');
      if (segment.type === 'text' && typeof segment.value === 'string') textBytes += Buffer.byteLength(segment.value);
      else if (segment.type === 'object' && typeof segment.digest === 'string' && typeof segment.mimeType === 'string') {
        const descriptor = descriptors.get(segment.digest);
        if (!descriptor || descriptor.mimeType !== segment.mimeType) throw invalid('交接内容引用无效');
        if (segment.encoding !== undefined && (value.schemaVersion !== 4 || segment.encoding !== 'base64')) throw invalid('交接对象编码与清单版本不匹配');
        used.add(segment.digest);
        imageBytes += Math.ceil(descriptor.bytes / 3) * 4 + (segment.encoding === 'base64' ? 0 : uriPrefix(descriptor.mimeType).length);
      } else throw invalid('交接内容引用无效');
      if (textBytes > maxEventBytes) throw invalid('交接事件正文超限');
      if (textBytes + imageBytes > maxRestoredBytes) throw invalid('交接清单展开后超过大小限制');
    }
  }
  if (used.size !== descriptors.size) throw invalid('交接清单包含无引用对象');
  const { manifestDigest, ...body } = value;
  if (manifestHash(body as Omit<DetachedManifest, 'manifestDigest'>) !== manifestDigest) throw invalid('交接清单摘要无效');
  return value as unknown as DetachedManifest;
}

export function restoreDetachedSnapshot(manifestValue: unknown, objects: ReadonlyMap<string, Uint8Array>): ContextSnapshot {
  const manifest = verifyDetachedManifest(manifestValue);
  const materialized = new Map<string, string>();
  for (const item of manifest.objects) {
    const bytes = objects.get(item.digest);
    if (!bytes || bytes.byteLength !== item.bytes || digest(bytes) !== item.digest || !imageMatches(bytes, item.mimeType)) throw invalid('交接对象缺失或已损坏');
    materialized.set(item.digest, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'));
  }
  const entries: ContextEvent[] = manifest.events.map(({ segments, fieldOrder, ...entry }) => {
    const text = segments.map(segment => {
      if (segment.type === 'text') return segment.value;
      const encoded = materialized.get(segment.digest)!;
      return segment.encoding === 'base64' ? encoded : uriPrefix(segment.mimeType) + encoded;
    }).join('');
    const restored: Record<string, unknown> = {};
    for (const key of fieldOrder) restored[key] = key === 'text' ? text : (entry as Record<string, unknown>)[key];
    return restored as unknown as ContextEvent;
  });
  try { return verifySnapshot({ ...manifest.snapshot, entries }); }
  catch { throw invalid('还原后的来源快照校验失败'); }
}
