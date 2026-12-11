// The speech gate for platforms that don't gate in native code (Android).
// The desktop app does the same thing in Rust (src-tauri/src/mic.rs).

/** Loudness of a base64 16-bit PCM chunk (0..32768), from every 4th sample. */
export function loudness(b64: string): number {
  let bin: string;
  try {
    bin = atob(b64);
  } catch {
    return 0;
  }
  let sum = 0;
  let n = 0;
  for (let i = 0; i + 1 < bin.length; i += 8) {
    const v = ((bin.charCodeAt(i) | (bin.charCodeAt(i + 1) << 8)) << 16) >> 16;
    sum += v * v;
    n++;
  }
  return n ? Math.sqrt(sum / n) : 0;
}

/** Lets speech through (with a moment before it) and holds back silence, so
 * only the parts where someone's talking leave the device. */
export class Gate {
  private noise = 250;
  private open = false;
  private hang = 0;
  private pre: string[] = [];

  constructor(
    private out: (b64: string) => void,
    private end: () => void,
  ) {}

  push(b64: string, level: number) {
    const speech = level > Math.max(500, this.noise * 3);
    if (!speech && !this.open) this.noise = this.noise * 0.95 + level * 0.05;
    if (speech) {
      if (!this.open) {
        this.open = true;
        this.pre.forEach(this.out);
        this.pre = [];
      }
      this.hang = 12; // keep sending 1.2 s after the last loud bit: that's how the far end knows you stopped
    }
    if (this.open) {
      this.out(b64);
      if (!speech && --this.hang <= 0) {
        this.open = false;
        this.end();
      }
    } else {
      this.pre.push(b64);
      if (this.pre.length > 3) this.pre.shift();
    }
  }

  reset() {
    if (this.open) this.end();
    this.open = false;
    this.hang = 0;
    this.pre = [];
  }
}
