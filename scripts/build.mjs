// Build @purpleume/rtc: JavaScript with tsup, declarations with tsc.
//
// The published types are the public contract itself (src/api.ts), emitted
// by tsc and copied to dist/index.d.ts. Nothing of the implementation's
// internal shape leaks into the declarations, and no declaration bundler
// (which would need the TypeScript 6 compiler API) is involved.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
// The CLIs are run with this Node directly: no shell, so no quoting pitfalls on Windows.
const cli = { tsup: 'node_modules/tsup/dist/cli-default.js', tsc: 'node_modules/typescript/bin/tsc' };
const run = (name, args) => execFileSync(process.execPath, [join(root, cli[name]), ...args], { cwd: root, stdio: 'inherit' });

// A stale dist must never pass for a fresh one.
rmSync(dist, { recursive: true, force: true });

run('tsup', []);
run('tsc', ['-p', 'tsconfig.build.json']);

const emitted = join(dist, '.types', 'api.d.ts');
if (!existsSync(emitted)) throw new Error('tsc did not emit dist/.types/api.d.ts');
copyFileSync(emitted, join(dist, 'index.d.ts'));
copyFileSync(emitted, join(dist, 'index.d.cts'));
rmSync(join(dist, '.types'), { recursive: true, force: true });

const rttTypes = (target) =>
  [
    '/** `@purpleume/rtc/rtt`: the standalone helpers only. */',
    `export type { EdgeInfo, ListRegionsOptions, MeasureRttOptions, PurpleumeErrorCode, RegionCore, RegionId, RegionInfo, RttResult } from '${target}';`,
    `export { PurpleumeError, listRegions, measureRtt } from '${target}';`,
    '',
  ].join('\n');
writeFileSync(join(dist, 'rtt.d.ts'), rttTypes('./index.js'));
writeFileSync(join(dist, 'rtt.d.cts'), rttTypes('./index.cjs'));

// The declarations and the JavaScript are produced separately, so check that
// they agree: every class and function the contract declares must be a
// runtime export, and nothing else may be.
const api = readFileSync(join(root, 'src', 'api.ts'), 'utf8');
const declared = [...api.matchAll(/^export declare (?:abstract )?(?:class|function) (\w+)/gm)].map((m) => m[1]).sort();
const check = async (file, expected) => {
  const mod = await import(pathToFileURL(join(dist, file)).href);
  const actual = Object.keys(mod)
    .filter((k) => k !== 'default' && k !== 'module.exports')
    .sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${file} exports ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
};
await check('index.js', declared);
await check('index.cjs', declared);
await check('rtt.js', ['PurpleumeError', 'listRegions', 'measureRtt']);
await check('rtt.cjs', ['PurpleumeError', 'listRegions', 'measureRtt']);

// The RTT entry must stay free of the room implementation.
const reachable = (file, seen = new Set()) => {
  if (seen.has(file)) return seen;
  seen.add(file);
  const text = readFileSync(join(dist, file), 'utf8');
  for (const m of text.matchAll(/from\s*["']\.\/([^"']+)["']/g)) reachable(m[1], seen);
  return seen;
};
const rttFiles = [...reachable('rtt.js')];
for (const file of rttFiles) {
  if (/RTCPeerConnection|WebSocket/.test(readFileSync(join(dist, file), 'utf8'))) {
    throw new Error(`the RTT entry pulls in room code through ${file}`);
  }
}
// ... and self-contained: one ESM file a static site can serve as it is.
if (rttFiles.length !== 1 || /^\s*import[\s{*"']|\bfrom\s*["']|\bimport\s*\(|\brequire\s*\(/m.test(readFileSync(join(dist, 'rtt.js'), 'utf8'))) {
  throw new Error('dist/rtt.js is not self-contained: it imports another module');
}

const size = (files) => {
  const buf = Buffer.concat(files.map((f) => readFileSync(join(dist, f))));
  return `${buf.length} B, ${gzipSync(buf).length} B gzip`;
};
console.log('\nbuilt:');
for (const f of readdirSync(dist).sort()) console.log(`  ${f.padEnd(24)} ${statSync(join(dist, f)).size} B`);
console.log(`full ESM (index.js + chunks): ${size([...reachable('index.js')])}`);
console.log(`RTT-only ESM (rtt.js + chunks): ${size(rttFiles)}`);
