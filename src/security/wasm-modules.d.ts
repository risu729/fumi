// A `.wasm` import is a compiled module in the Workers runtime (the Cloudflare Vite plugin
// and the Vitest plugin both give one): the BIMI logo rasterizer imports resvg's.
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
