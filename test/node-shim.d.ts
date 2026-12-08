// The few Node.js functions platform.test.ts and placement.test.ts need. The SDK's tsconfig has
// no Node types on purpose (the SDK runs in browsers), so they are declared
// here instead of pulling all of @types/node into the type check.
declare module 'node:fs' {
  export function readdirSync(path: string): string[];
  export function readFileSync(path: string, encoding: 'utf8'): string;
  export function existsSync(path: string): boolean;
}
declare module 'node:path' {
  export function dirname(path: string): string;
  export function join(...paths: string[]): string;
}
declare module 'node:url' {
  export function fileURLToPath(url: string): string;
}
