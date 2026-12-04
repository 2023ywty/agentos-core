/**
 * Zero-dependency Protobuf wire codec for Feishu/Lark WebSocket Long Connection (`pbbp2.Frame`).
 *
 * Schema:
 *   message Header { string key = 1; string value = 2; }
 *   message Frame {
 *     uint64 SeqID = 1;
 *     uint64 LogID = 2;
 *     int32 service = 3;
 *     int32 method = 4;             // 0 = control (ping/pong), 1 = data (event/card)
 *     repeated Header headers = 5;
 *     string payload_encoding = 6;
 *     string payload_type = 7;
 *     bytes payload = 8;
 *     string LogIDNew = 9;
 *   }
 */

export interface Pbbp2Header {
  key: string;
  value: string;
}

export interface Pbbp2Frame {
  seqId: bigint;
  logId: bigint;
  service: number;
  method: number;
  headers: Pbbp2Header[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Buffer;
  logIdNew?: string;
}

export const FRAME_METHOD_CONTROL = 0;
export const FRAME_METHOD_DATA = 1;

function encodeVarint(value: bigint): Buffer {
  let v = value < 0n ? BigInt.asUintN(64, value) : value;
  const bytes: number[] = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function decodeVarint(buf: Buffer, offset: number): { value: bigint; nextOffset: number } {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++]!;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    shift += 7n;
    if (shift > 64n) throw new Error('Malformed protobuf varint (> 64 bits)');
  }
  throw new Error('Unexpected EOF while reading protobuf varint');
}

function writeRequiredVarintField(fieldNo: number, value: bigint, chunks: Buffer[]): void {
  chunks.push(encodeVarint(BigInt((fieldNo << 3) | 0)));
  chunks.push(encodeVarint(value));
}

function writeBytesField(fieldNo: number, data: Buffer, chunks: Buffer[]): void {
  if (data.length === 0) return;
  chunks.push(encodeVarint(BigInt((fieldNo << 3) | 2)));
  chunks.push(encodeVarint(BigInt(data.length)));
  chunks.push(data);
}

function writeStringField(fieldNo: number, text: string | undefined, chunks: Buffer[]): void {
  if (!text) return;
  writeBytesField(fieldNo, Buffer.from(text, 'utf8'), chunks);
}

function encodeHeader(h: Pbbp2Header): Buffer {
  const chunks: Buffer[] = [];
  writeStringField(1, h.key, chunks);
  writeStringField(2, h.value, chunks);
  return Buffer.concat(chunks);
}

function decodeHeader(buf: Buffer): Pbbp2Header {
  let key = '';
  let value = '';
  let pos = 0;
  while (pos < buf.length) {
    const tag = decodeVarint(buf, pos);
    pos = tag.nextOffset;
    const fieldNo = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      pos = len.nextOffset;
      const end = pos + Number(len.value);
      if (end > buf.length) throw new Error('Malformed protobuf Header length');
      const slice = buf.subarray(pos, end).toString('utf8');
      pos = end;
      if (fieldNo === 1) key = slice;
      else if (fieldNo === 2) value = slice;
    } else {
      pos = skipField(buf, pos, wireType);
    }
  }
  return { key, value };
}

function skipField(buf: Buffer, offset: number, wireType: number): number {
  if (wireType === 0) return decodeVarint(buf, offset).nextOffset;
  if (wireType === 1) return offset + 8;
  if (wireType === 2) {
    const len = decodeVarint(buf, offset);
    return len.nextOffset + Number(len.value);
  }
  if (wireType === 5) return offset + 4;
  throw new Error(`Unsupported protobuf wire type: ${wireType}`);
}

export function encodePbbp2Frame(frame: Pbbp2Frame): Buffer {
  const chunks: Buffer[] = [];
  // pbbp2.Frame uses proto2 `required` semantics for fields 1..4, so 0 values MUST be serialized!
  writeRequiredVarintField(1, frame.seqId, chunks);
  writeRequiredVarintField(2, frame.logId, chunks);
  writeRequiredVarintField(3, BigInt(frame.service), chunks);
  writeRequiredVarintField(4, BigInt(frame.method), chunks);
  for (const h of frame.headers) {
    const encoded = encodeHeader(h);
    chunks.push(encodeVarint(BigInt((5 << 3) | 2)));
    chunks.push(encodeVarint(BigInt(encoded.length)));
    chunks.push(encoded);
  }
  writeStringField(6, frame.payloadEncoding, chunks);
  writeStringField(7, frame.payloadType, chunks);
  if (frame.payload && frame.payload.length > 0) {
    writeBytesField(8, frame.payload, chunks);
  }
  writeStringField(9, frame.logIdNew, chunks);
  return Buffer.concat(chunks);
}

export function decodePbbp2Frame(buf: Buffer): Pbbp2Frame {
  const frame: Pbbp2Frame = {
    seqId: 0n,
    logId: 0n,
    service: 0,
    method: 0,
    headers: [],
  };
  let pos = 0;
  while (pos < buf.length) {
    const tag = decodeVarint(buf, pos);
    pos = tag.nextOffset;
    const fieldNo = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);

    if (wireType === 0) {
      const val = decodeVarint(buf, pos);
      pos = val.nextOffset;
      if (fieldNo === 1) frame.seqId = val.value;
      else if (fieldNo === 2) frame.logId = val.value;
      else if (fieldNo === 3) frame.service = Number(BigInt.asIntN(32, val.value));
      else if (fieldNo === 4) frame.method = Number(BigInt.asIntN(32, val.value));
    } else if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      pos = len.nextOffset;
      const end = pos + Number(len.value);
      if (end > buf.length) throw new Error('Malformed protobuf Frame field length');
      const slice = buf.subarray(pos, end);
      pos = end;
      if (fieldNo === 5) frame.headers.push(decodeHeader(slice));
      else if (fieldNo === 6) frame.payloadEncoding = slice.toString('utf8');
      else if (fieldNo === 7) frame.payloadType = slice.toString('utf8');
      else if (fieldNo === 8) frame.payload = Buffer.from(slice);
      else if (fieldNo === 9) frame.logIdNew = slice.toString('utf8');
    } else {
      pos = skipField(buf, pos, wireType);
    }
  }
  return frame;
}

export function getHeader(frame: Pbbp2Frame, key: string): string | undefined {
  return frame.headers.find((h) => h.key === key)?.value;
}
