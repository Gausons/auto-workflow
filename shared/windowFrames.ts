// A fresh Web Crypto key per viewer keeps relayed window images out of the
// workbench's plaintext traffic. The authenticated sockets carry the public keys.
export const frameIdBytes = 36;
export const maxWindowImageBytes = 512 * 1024;
export const maxWindowPacketBytes = frameIdBytes + 12 + maxWindowImageBytes + 16;
const curve = { name: 'ECDH', namedCurve: 'P-256' };

export async function windowFrameKeys() {
  const pair = await crypto.subtle.generateKey(curve, false, ['deriveKey']);
  const raw = await crypto.subtle.exportKey('raw', pair.publicKey);
  return {
    publicKey: btoa(String.fromCharCode(...new Uint8Array(raw))),
    async derive(peer: string) {
      const bytes = Uint8Array.from(atob(peer), char => char.charCodeAt(0));
      const key = await crypto.subtle.importKey('raw', bytes, curve, false, []);
      return crypto.subtle.deriveKey({ name: 'ECDH', public: key }, pair.privateKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    }
  };
}

export async function sealWindowFrame(key: CryptoKey, connection: string, jpeg: Uint8Array<ArrayBuffer>) {
  const id = new TextEncoder().encode(connection);
  if (id.length !== frameIdBytes || !jpeg.length || jpeg.length > maxWindowImageBytes) throw new Error('窗口画面大小无效');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: id }, key, jpeg);
  const packet = new Uint8Array(id.length + iv.length + encrypted.byteLength);
  packet.set(id);
  packet.set(iv, id.length);
  packet.set(new Uint8Array(encrypted), id.length + iv.length);
  return packet;
}

export async function openWindowFrame(key: CryptoKey, connection: string, packet: ArrayBuffer) {
  const id = packet.slice(0, frameIdBytes);
  if (packet.byteLength > maxWindowPacketBytes || new TextDecoder().decode(id) !== connection) throw new Error('窗口画面标识无效');
  const iv = packet.slice(frameIdBytes, frameIdBytes + 12);
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: id }, key, packet.slice(frameIdBytes + 12));
}
