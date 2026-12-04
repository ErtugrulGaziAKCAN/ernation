// The one piece of `node:buffer` the Worker uses (nodejs_compat): Buffer's native byte search, for
// the multipart parser (files/multipart.ts). Declared here rather than pulling in @types/node.
declare module 'node:buffer' {
  export const Buffer: {
    from(buffer: ArrayBufferLike, byteOffset?: number, length?: number): { indexOf(value: Uint8Array, byteOffset?: number): number };
  };
}
