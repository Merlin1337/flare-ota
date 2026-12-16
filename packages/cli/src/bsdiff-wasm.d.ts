// bsdiff-wasm ships no types: the part of its Emscripten module we use.
declare module "bsdiff-wasm" {
  interface Tool {
    FS: { writeFile(path: string, data: Uint8Array): void; readFile(path: string): Uint8Array };
    callMain(args: string[]): number;
  }
  type Load = (options?: { print?: (line: string) => void; printErr?: (line: string) => void }) => Promise<Tool>;
  export const loadBsdiff: Load;
  export const loadBspatch: Load;
}
