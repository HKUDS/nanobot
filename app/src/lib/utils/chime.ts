/**
 * Two soft notes, made here so there is no file to load.
 */
export function chime() {
  const context = new AudioContext()
  for (const [index, pitch] of [659.25, 880].entries()) {
    const at = context.currentTime + index * 0.11
    const tone = new OscillatorNode(context, {
      type: 'sine',
      frequency: pitch,
    })
    const volume = new GainNode(context, { gain: 0 })
    volume.gain.setValueAtTime(0, at)
    volume.gain.linearRampToValueAtTime(0.09, at + 0.015)
    volume.gain.exponentialRampToValueAtTime(0.0001, at + 0.5)
    tone.connect(volume).connect(context.destination)
    tone.start(at)
    tone.stop(at + 0.55)
  }
  setTimeout(() => void context.close(), 1200)
}
