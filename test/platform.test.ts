import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The React Native SDK replaces platform.ts and render.ts as a whole
// (docs/internal/plans/react-native-sdk.md). That only works while the rest
// of the SDK reads the environment and renders through them. The element
// observers (adaptive.ts, also replaced) and the timing API of the latency
// probe (rtt.ts, which React Native has) are allowed as well.
const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const ALLOWED = new Set(['platform.ts', 'render.ts', 'adaptive.ts', 'rtt.ts']);
const ENVIRONMENT = [
  /\bnavigator\./,
  /\bdocument\./,
  /\bwindow\./,
  /typeof (?:navigator|document|window|WebSocket|RTCPeerConnection|RTCRtpSender) /,
  /new RTCPeerConnection\b/,
  /\bRTCRtpSender\.prototype\b/,
  /\bnew MediaStream\b/,
  /\.srcObject\b/,
  /\.style\.filter\b/,
];

/** The source without comments, so prose may still mention the browser. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('platform boundary', () => {
  it('only platform.ts and render.ts read the environment', () => {
    const offenders: string[] = [];
    for (const file of readdirSync(SRC).filter((f) => f.endsWith('.ts') && !ALLOWED.has(f))) {
      const lines = code(readFileSync(join(SRC, file), 'utf8')).split('\n');
      lines.forEach((line, i) => {
        if (ENVIRONMENT.some((re) => re.test(line))) offenders.push(`${file}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(offenders, 'read the environment through platform.ts (or render through render.ts) instead').toEqual([]);
  });
});
