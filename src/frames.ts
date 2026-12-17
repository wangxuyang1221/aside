// Shared by the native host and the extension worker. Measure the encoded bytes, not JS code units.
const MAX = 16 * 1024 * 1024
// A single Playwright utility-world bootstrap is ~340 KiB. Keep it on the
// direct path. Even a base64-encoded chunk fits the 1 MiB native limit.
const SLICE = 512 * 1024
type Packet = Record<string, any>
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf8', { fatal: true })
function base64(bytes: Uint8Array) {
  if (typeof Buffer !== 'undefined')
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('base64')
  let s = ''
  for (let i = 0; i < bytes.length; i += 16384) s += String.fromCharCode(...bytes.subarray(i, i + 16384))
  return btoa(s)
}
export function transmit(packet: Packet, post: (frame: Packet, encoded?: Uint8Array) => void) {
  const bytes = encoder.encode(JSON.stringify(packet))
  if (bytes.length > MAX) throw new Error('PAYLOAD_TOO_LARGE')
  if (bytes.length <= SLICE) return post(packet, bytes)
  const chunkId = crypto.randomUUID()
  const { sid, id } = packet
  for (let offset = 0; offset < bytes.length; offset += SLICE)
    post({
      sid,
      id,
      chunkId,
      offset,
      total: bytes.length,
      part: base64(bytes.subarray(offset, offset + SLICE)),
    })
}

export class Receiver {
  private partials = new Map<
    string,
    { bytes: Uint8Array; offset: number; timer: ReturnType<typeof setTimeout> }
  >()
  accept(packet: Packet): Packet | undefined {
    if (!Object.hasOwn(packet, 'chunkId')) return packet
    const { chunkId, offset, total, sid, id, part } = packet
    const key = JSON.stringify([sid, id, chunkId])
    const invalid = (): never => {
      throw new Error('INVALID_FRAME')
    }
    if (
      typeof chunkId !== 'string' ||
      chunkId.length > 64 ||
      !Number.isSafeInteger(total) ||
      total <= SLICE ||
      total > MAX ||
      typeof part !== 'string' ||
      part.length > 4 * Math.ceil(SLICE / 3)
    )
      return invalid()
    let state = this.partials.get(key)
    if (!state) {
      const used = [...this.partials.values()].reduce((n, p) => n + p.bytes.length, 0)
      if (offset !== 0 || this.partials.size >= 4 || used + total > 2 * MAX) return invalid()
      state = {
        bytes: new Uint8Array(total),
        offset: 0,
        timer: setTimeout(() => this.partials.delete(key), 5000),
      }
      this.partials.set(key, state)
    }
    if (offset !== state.offset || total !== state.bytes.length) return invalid()
    const decoded = atob(part)
    if (decoded.length !== Math.min(SLICE, total - offset)) return invalid()
    for (let i = 0; i < decoded.length; i++) state.bytes[offset + i] = decoded.charCodeAt(i)
    state.offset += decoded.length
    clearTimeout(state.timer)
    if (state.offset < total) {
      state.timer = setTimeout(() => this.partials.delete(key), 5000)
      return
    }
    this.partials.delete(key)
    const result = JSON.parse(decoder.decode(state.bytes))
    if (result.sid !== sid || result.id !== id || result.chunkId) return invalid()
    return result
  }
}
