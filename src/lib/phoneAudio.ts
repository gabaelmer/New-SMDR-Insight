// Lightweight Web Audio API synthesizer for interactive VoIP handset & keypad feedback.
// AudioContext is lazily created only after an explicit user gesture.

const DTMF_FREQS: Record<string, [number, number]> = {
  '1': [697, 1209],
  '2': [697, 1336],
  '3': [697, 1477],
  '4': [770, 1209],
  '5': [770, 1336],
  '6': [770, 1477],
  '7': [852, 1209],
  '8': [852, 1336],
  '9': [852, 1477],
  '*': [941, 1209],
  '0': [941, 1336],
  '#': [941, 1477],
};

class PhoneAudioEngine {
  private ctx: AudioContext | null = null;
  private dialOscA: OscillatorNode | null = null;
  private dialOscB: OscillatorNode | null = null;
  private dialGain: GainNode | null = null;
  private dialTimeout: ReturnType<typeof setTimeout> | null = null;
  private muted = false;

  private ensureContext(): AudioContext | null {
    if (this.muted || typeof window === 'undefined') return null;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  public setMuted(nextMuted: boolean): void {
    this.muted = nextMuted;
    if (nextMuted) {
      this.stopDialTone();
    }
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public playHookClick(offHook: boolean): void {
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(offHook ? 220 : 165, now);
    osc.frequency.exponentialRampToValueAtTime(offHook ? 520 : 95, now + 0.045);

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.08, now + 0.006);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.055);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.06);
  }

  public startDialTone(): void {
    this.stopDialTone();
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const oscA = ctx.createOscillator();
    const oscB = ctx.createOscillator();
    const gain = ctx.createGain();

    oscA.type = 'sine';
    oscB.type = 'sine';
    oscA.frequency.setValueAtTime(350, now);
    oscB.frequency.setValueAtTime(440, now);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.026, now + 0.05);

    oscA.connect(gain);
    oscB.connect(gain);
    gain.connect(ctx.destination);

    oscA.start(now);
    oscB.start(now);

    this.dialOscA = oscA;
    this.dialOscB = oscB;
    this.dialGain = gain;

    // Gracefully fade out after 4.5s so an open dial tone never becomes fatiguing
    this.dialTimeout = setTimeout(() => {
      this.stopDialTone();
    }, 4500);
  }

  public stopDialTone(): void {
    if (this.dialTimeout) {
      clearTimeout(this.dialTimeout);
      this.dialTimeout = null;
    }
    const ctx = this.ctx;
    const oscA = this.dialOscA;
    const oscB = this.dialOscB;
    const gain = this.dialGain;
    this.dialOscA = null;
    this.dialOscB = null;
    this.dialGain = null;

    if (ctx && gain && oscA && oscB) {
      try {
        const now = ctx.currentTime;
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(Math.max(gain.gain.value, 0.0001), now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.04);
        oscA.stop(now + 0.045);
        oscB.stop(now + 0.045);
      } catch {
        // Ignore already-stopped oscillators
      }
    }
  }

  public playDtmfDigit(digit: string): void {
    this.stopDialTone();
    const freqs = DTMF_FREQS[digit];
    if (!freqs) return;
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const oscA = ctx.createOscillator();
    const oscB = ctx.createOscillator();
    const gain = ctx.createGain();

    oscA.type = 'sine';
    oscB.type = 'sine';
    oscA.frequency.setValueAtTime(freqs[0], now);
    oscB.frequency.setValueAtTime(freqs[1], now);

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.045, now + 0.01);
    gain.gain.setValueAtTime(0.045, now + 0.095);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.135);

    oscA.connect(gain);
    oscB.connect(gain);
    gain.connect(ctx.destination);

    oscA.start(now);
    oscB.start(now);
    oscA.stop(now + 0.14);
    oscB.stop(now + 0.14);
  }

  public playRingbackChime(): void {
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const oscA = ctx.createOscillator();
    const oscB = ctx.createOscillator();
    const gain = ctx.createGain();

    oscA.type = 'sine';
    oscB.type = 'sine';
    oscA.frequency.setValueAtTime(440, now);
    oscB.frequency.setValueAtTime(480, now);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.032, now + 0.04);
    gain.gain.setValueAtTime(0.032, now + 0.38);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.48);

    oscA.connect(gain);
    oscB.connect(gain);
    gain.connect(ctx.destination);

    oscA.start(now);
    oscB.start(now);
    oscA.stop(now + 0.5);
    oscB.stop(now + 0.5);
  }

  public playAuthSuccessChime(): void {
    this.stopDialTone();
    const ctx = this.ensureContext();
    if (!ctx) return;

    const notes = [523.25, 659.25];
    notes.forEach((freq, idx) => {
      const start = ctx.currentTime + idx * 0.075;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, start);

      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.linearRampToValueAtTime(0.04, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.22);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.24);
    });
  }
}

export const phoneAudio = new PhoneAudioEngine();
