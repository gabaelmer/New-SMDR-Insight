// Lightweight Web Audio API synthesizer for optional IP telephone feedback.
// Disabled by default and lazily initialized strictly on explicit user interaction.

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

interface ActiveToneHandle {
  stop: () => void;
}

class PhoneAudioEngine {
  private ctx: AudioContext | null = null;
  private enabled = false;
  private activeDtmf: ActiveToneHandle | null = null;
  private activeCue: ActiveToneHandle | null = null;

  private ensureContext(): AudioContext | null {
    if (!this.enabled || typeof window === 'undefined') return null;
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return null;
      if (this.ctx && this.ctx.state === 'closed') {
        this.ctx = null;
      }
      if (!this.ctx) {
        this.ctx = new AudioCtx();
      }
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume().catch(() => {});
      }
      return this.ctx;
    } catch {
      return null;
    }
  }

  public setEnabled(nextEnabled: boolean): void {
    this.enabled = nextEnabled;
    if (!nextEnabled) {
      this.stopAll();
    }
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public stopAll(): void {
    this.activeDtmf?.stop();
    this.activeDtmf = null;
    this.activeCue?.stop();
    this.activeCue = null;
  }

  // Backward-compatible no-op for clean teardown
  public stopDialTone(): void {
    this.stopAll();
  }

  public playHookClick(offHook: boolean): void {
    const ctx = this.ensureContext();
    if (!ctx) return;

    this.activeCue?.stop();
    try {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(offHook ? 210 : 175, now);
      osc.frequency.exponentialRampToValueAtTime(offHook ? 480 : 98, now + 0.048);

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.065, now + 0.006);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.058);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.064);

      this.activeCue = {
        stop: () => {
          try {
            const t = ctx.currentTime;
            gain.gain.cancelScheduledValues(t);
            gain.gain.setValueAtTime(0.0001, t);
            osc.stop(t + 0.005);
          } catch {
            // Ignore already-stopped nodes
          }
        },
      };
    } catch {
      // Ignore Web Audio errors gracefully
    }
  }

  public playTouchClick(): void {
    const ctx = this.ensureContext();
    if (!ctx) return;

    try {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(760, now);
      osc.frequency.exponentialRampToValueAtTime(420, now + 0.016);

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.022, now + 0.003);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.02);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.022);
    } catch {
      // Ignore Web Audio errors gracefully
    }
  }

  public playDtmfDigit(digit: string): void {
    const freqs = DTMF_FREQS[digit];
    if (!freqs) return;
    const ctx = this.ensureContext();
    if (!ctx) return;

    // Prevent overlapping DTMF tones on rapid taps
    this.activeDtmf?.stop();

    try {
      const now = ctx.currentTime;
      const oscA = ctx.createOscillator();
      const oscB = ctx.createOscillator();
      const gain = ctx.createGain();

      oscA.type = 'sine';
      oscB.type = 'sine';
      oscA.frequency.setValueAtTime(freqs[0], now);
      oscB.frequency.setValueAtTime(freqs[1], now);

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.036, now + 0.008);
      gain.gain.setValueAtTime(0.036, now + 0.078);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.115);

      oscA.connect(gain);
      oscB.connect(gain);
      gain.connect(ctx.destination);

      oscA.start(now);
      oscB.start(now);
      oscA.stop(now + 0.12);
      oscB.stop(now + 0.12);

      this.activeDtmf = {
        stop: () => {
          try {
            const t = ctx.currentTime;
            gain.gain.cancelScheduledValues(t);
            gain.gain.setValueAtTime(0.0001, t);
            oscA.stop(t + 0.005);
            oscB.stop(t + 0.005);
          } catch {
            // Ignore already-stopped nodes
          }
        },
      };
    } catch {
      // Ignore Web Audio errors gracefully
    }
  }

  public playAuthSuccessChime(): void {
    this.stopAll();
    const ctx = this.ensureContext();
    if (!ctx) return;

    try {
      const notes = [523.25, 659.25];
      notes.forEach((freq, idx) => {
        const start = ctx.currentTime + idx * 0.075;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, start);

        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.linearRampToValueAtTime(0.038, start + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.21);

        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + 0.23);
      });
    } catch {
      // Ignore Web Audio errors gracefully
    }
  }

  public playAuthErrorTone(): void {
    this.stopAll();
    const ctx = this.ensureContext();
    if (!ctx) return;

    try {
      const notes = [329.63, 246.94];
      notes.forEach((freq, idx) => {
        const start = ctx.currentTime + idx * 0.09;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, start);

        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.linearRampToValueAtTime(0.032, start + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.14);

        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + 0.16);
      });
    } catch {
      // Ignore Web Audio errors gracefully
    }
  }
}

export const phoneAudio = new PhoneAudioEngine();
