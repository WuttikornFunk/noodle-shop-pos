// T6.1: the "new order" sound, made with Web Audio (no sound file).
//
// Browsers only let a page start audio after a tap, so unlock() is called
// from a button (the kitchen's "เริ่มรับออเดอร์", the waiter's
// "เปิดการแจ้งเตือน"): it creates the AudioContext there and resumes it.
// play() is a short two-note "ding-dong" played twice.
//
// T6.3: iOS also leaves a context 'interrupted' (a call, another app), so
// anything not 'running' is resumed; ready() / onChange() let a screen ask
// for a tap again.

type AudioContextClass = typeof AudioContext

export type Chime = {
  unlock(): Promise<void>
  play(): void
  /** sound can be heard now */
  ready(): boolean
  /** ready() may have changed; returns "stop listening" */
  onChange(listener: () => void): () => void
}

export function createChime(): Chime {
  let ctx: AudioContext | null = null
  const listeners = new Set<() => void>()
  const changed = () => {
    for (const l of listeners) l()
  }
  // 'interrupted' is not in every TypeScript DOM library.
  const state = () => ctx?.state as string | undefined

  function tone(at: number, freq: number, length: number): void {
    if (!ctx) return
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.value = freq
    gain.gain.setValueAtTime(0.0001, at)
    gain.gain.exponentialRampToValueAtTime(0.6, at + 0.02)
    gain.gain.exponentialRampToValueAtTime(0.0001, at + length)
    osc.connect(gain).connect(ctx.destination)
    osc.start(at)
    osc.stop(at + length + 0.05)
  }

  return {
    async unlock() {
      try {
        const Ctor: AudioContextClass | undefined =
          window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioContextClass }).webkitAudioContext
        if (!Ctor) return
        if (state() === 'closed') ctx = null
        if (!ctx) {
          ctx = new Ctor()
          ctx.onstatechange = changed
        }
        await ctx.resume()
        changed()
      } catch {
        // No sound on this browser: the screen still works.
      }
    },
    play() {
      try {
        if (!ctx) return
        if (state() !== 'running') void ctx.resume().catch(() => {})
        const t = ctx.currentTime + 0.05
        for (const start of [t, t + 0.9]) {
          tone(start, 880, 0.35)
          tone(start + 0.3, 660, 0.5)
        }
      } catch {
        // ignore
      }
    },
    ready: () => state() === 'running',
    onChange(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }
}
