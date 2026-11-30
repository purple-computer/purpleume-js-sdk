import { defineConfig } from 'tsup';

// JavaScript only. Declarations are emitted by `tsc` in scripts/build.mjs:
// tsup's --dts needs the TypeScript compiler API, which TypeScript 7 no
// longer ships.
const shared = {
  format: ['esm', 'cjs'],
  target: 'es2022',
  platform: 'browser',
  // No shared chunks: every output file stands alone. `dist/rtt.js` in
  // particular is one ESM file without imports, so a static site can copy
  // it and load it with `<script type="module">`. The price is that each
  // entry carries its own copy of `PurpleumeError`; `instanceof` works across
  // the copies all the same (see errors.ts).
  splitting: false,
  treeshake: true,
  // scripts/build.mjs empties dist once; two configs must not wipe each other.
  clean: false,
  dts: false,
  minify: false,
} as const;

export default defineConfig([
  { ...shared, format: [...shared.format], entry: { index: 'src/index.ts' } },
  { ...shared, format: [...shared.format], entry: { rtt: 'src/rtt-only.ts' } },
]);
