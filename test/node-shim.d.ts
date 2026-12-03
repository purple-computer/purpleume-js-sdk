// The few Node.js functions platform.test.ts needs. The SDK's tsconfig has
// no Node types on purpose (the SDK runs in browsers), so they are declared
// here instead of pulling all of @types/node into the type check.
declare module 'node:fs' {
  export function readdirSync(path: string): string[];
  export function readFileSync(path: string, encoding: 'utf8'): string;
}
declare module 'node:path' {
  export function dirname(path: string): string;
  export function join(...paths: string[]): string;
}
declare module 'node:url' {
  export function fileURLToPath(url: string): string;
}
