const RATE = 16_000
const HEADER = 44

function header(view: DataView, bytes: number) {
  const words: [number, string][] = [
    [0, 'RIFF'],
    [8, 'WAVEfmt '],
    [36, 'data'],
  ]
  for (const [at, word] of words) {
    for (const [index, letter] of word.split('').entries()) {
      view.setUint8(at + index, letter.charCodeAt(0))
    }
  }
  view.setUint32(4, HEADER - 8 + bytes, true)
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, RATE, true)
  view.setUint32(28, RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  view.setUint32(40, bytes, true)
}

/**
 * One channel of plain samples, for services that read nothing else.
 */
export async function wavOf(blob: Blob): Promise<Blob> {
  const context = new OfflineAudioContext(1, 1, RATE)
  const audio = await context.decodeAudioData(await blob.arrayBuffer())
  const samples = audio.getChannelData(0)
  const view = new DataView(new ArrayBuffer(HEADER + samples.length * 2))
  header(view, samples.length * 2)
  for (const [index, sample] of samples.entries()) {
    const level = Math.max(-1, Math.min(1, sample)) * 0x7f_ff
    view.setInt16(HEADER + index * 2, level, true)
  }
  return new Blob([view], { type: 'audio/wav' })
}
