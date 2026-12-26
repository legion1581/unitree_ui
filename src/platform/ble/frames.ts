/**
 * Robot BLE wire format: encryption and framing. Same as server/ble_server.py;
 * see docs/bluetooth-v1-v2.md and docs/bluetooth-v3.md.
 */

import forge from 'node-forge';

const KEY = 'df98b715d5c6ed2b25817b6f2554124a';
const IV = '2841ae97419c2973296a0d4bdfe19a4f';

export const Op = {
  HANDSHAKE: 0x01, GET_SN: 0x02, WIFI_TYPE: 0x03, WIFI_SSID: 0x04, WIFI_PWD: 0x05,
  COUNTRY: 0x06, GET_AP_MAC: 0x07, AP_READY_LEGACY: 0x07, READY: 0x08, GET_AP_MAC_2: 0x09, GET_TIME_3: 0x0b, CHECK_3: 0x0c,
  V3_VERSION: 0xf1, V3_GCM_KEY: 0xf2,
} as const;

/** Prefix of the unencrypted V3 frames: "\0UT25" */
export const V3_MAGIC = [0x00, 0x55, 0x54, 0x32, 0x35];

export const text = {
  encode: (s: string): Uint8Array => new TextEncoder().encode(s),
  decode: (b: Uint8Array): string => new TextDecoder().decode(b).replace(/\0+$/, ''),
};

function toBinary(b: Uint8Array): string {
  return String.fromCharCode(...b);
}

function fromBinary(s: string): Uint8Array {
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

function withChecksum(bytes: number[]): Uint8Array {
  return Uint8Array.from([...bytes, -bytes.reduce((a, b) => a + b, 0) & 0xff]);
}

/** V1/V2 inner frame: [0x52][len][op][data][checksum] */
function plainFrame(op: number, data: Iterable<number>): Uint8Array {
  const d = [...data];
  return withChecksum([0x52, d.length + 4, op, ...d]);
}

/** Chunk `index` of `total` of a longer value: [0x52][len][op][index][total][data][checksum] */
function chunkFrame(op: number, data: Iterable<number>, index: number, total: number): Uint8Array {
  const d = [...data];
  return withChecksum([0x52, d.length + 6, op, index, total, ...d]);
}

function cfb(data: Uint8Array, make: typeof forge.cipher.createCipher): Uint8Array {
  const c = make('AES-CFB', forge.util.hexToBytes(KEY));
  c.start({ iv: forge.util.hexToBytes(IV) });
  c.update(forge.util.createBuffer(toBinary(data)));
  c.finish();
  return fromBinary(c.output.getBytes());
}

/** V1/V2: fixed AES-CFB key. */
export const legacy = {
  command: (op: number, data: Iterable<number> = []): Uint8Array =>
    cfb(plainFrame(op, data), forge.cipher.createCipher),
  chunk: (op: number, data: Iterable<number>, index = 1, total = 1): Uint8Array =>
    cfb(chunkFrame(op, data, index, total), forge.cipher.createCipher),
  open: (raw: Uint8Array): Uint8Array => cfb(raw, forge.cipher.createDecipher),
};

/** V3 plaintext request: [magic][op][checksum] */
export function v3Request(op: number): Uint8Array {
  return withChecksum([...V3_MAGIC, op]);
}

export function isV3(raw: Uint8Array): boolean {
  return raw.length >= V3_MAGIC.length + 2 && V3_MAGIC.every((b, i) => raw[i] === b);
}

/** [12][nonce][16][tag][len][ciphertext][checksum], AES-GCM around a V1/V2 inner frame. */
function gcmSeal(plain: Uint8Array, key: Uint8Array): Uint8Array {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const c = forge.cipher.createCipher('AES-GCM', toBinary(key));
  c.start({ iv: toBinary(nonce), tagLength: 128 });
  c.update(forge.util.createBuffer(toBinary(plain)));
  c.finish();
  const body = fromBinary(c.output.getBytes());
  const tag = fromBinary(c.mode.tag.getBytes());
  return withChecksum([nonce.length, ...nonce, tag.length, ...tag, body.length, ...body]);
}

/** V3: per-robot AES-GCM key. */
export const gcm = {
  command: (key: Uint8Array, op: number, data: Iterable<number> = []): Uint8Array => gcmSeal(plainFrame(op, data), key),
  /** SSID and password are ignored by the firmware unless sent as chunks. */
  chunk: (key: Uint8Array, op: number, data: Iterable<number>): Uint8Array => gcmSeal(chunkFrame(op, data, 1, 1), key),
  /** The inner frame, or null when the frame or the key is wrong. */
  open(raw: Uint8Array, key: Uint8Array): Uint8Array | null {
    if (raw.length < 32 || raw[0] !== 12 || raw[13] !== 16) return null;
    const length = raw[30];
    if (raw.length < 31 + length) return null;
    const d = forge.cipher.createDecipher('AES-GCM', toBinary(key));
    d.start({ iv: toBinary(raw.subarray(1, 13)), tag: forge.util.createBuffer(toBinary(raw.subarray(14, 30))) });
    d.update(forge.util.createBuffer(toBinary(raw.subarray(31, 31 + length))));
    return d.finish() ? fromBinary(d.output.getBytes()) : null;
  },
};

/** Data bytes of an inner frame. */
export function frameData(frame: Uint8Array): Uint8Array {
  return frame.subarray(3, frame[1] - 1);
}
