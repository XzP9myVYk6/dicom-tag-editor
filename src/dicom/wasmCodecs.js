/**
 * Lazy-loaded WebAssembly decoders for the compressed Transfer Syntaxes the pure-JS renderer
 * cannot decode: JPEG 2000 (OpenJPEG), JPEG-LS (CharLS), and HTJ2K (OpenJPH).
 *
 * The vendored Emscripten builds under `vendor/codecs/` are loaded only when a frame needs them,
 * served from this origin (no CDN), and run entirely in the browser like the rest of the editor.
 * Decoding never touches the stored PixelData bytes, which are still written back verbatim on save.
 */

const CODECS = {
  jpeg2000: { script: 'openjpeg/openjpegwasm_decode.js', global: 'OpenJPEGWASM', decoder: 'J2KDecoder' },
  'jpeg-ls': { script: 'charls/charlswasm_decode.js', global: 'CharLSWASM', decoder: 'JpegLSDecoder' },
  htj2k: { script: 'openjph/openjphjs.js', global: 'Module', decoder: 'HTJ2KDecoder' },
};

const VENDOR_BASE = new URL('../../vendor/codecs/', import.meta.url);

/** @type {Map<string, Promise<any>>} */
const modulePromises = new Map();

/** @type {((codec: string, info: { url: string, global: string }) => Promise<any>) | null} */
let moduleLoaderOverride = null;

/** Codec ids (`transferSyntaxInfo.codec`) that have a WASM decoder. */
export function hasWasmDecoder(codec) {
  return Object.hasOwn(CODECS, codec);
}

/**
 * Replace how codec modules are instantiated (tests load the same vendored builds through Node's
 * CommonJS loader). Pass null to restore the browser loader. Clears cached instances.
 * @param {((codec: string, info: { url: string, global: string }) => Promise<any>) | null} loader
 */
export function setWasmCodecLoader(loader) {
  moduleLoaderOverride = loader;
  modulePromises.clear();
}

function loadClassicScript(url) {
  return new Promise((resolve, reject) => {
    if (typeof importScripts === 'function') {
      importScripts(url);
      resolve();
      return;
    }
    if (typeof document === 'undefined') {
      reject(new Error('No script loader available for WASM codecs in this environment.'));
      return;
    }
    const script = document.createElement('script');
    script.src = url;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`Failed to load codec script ${url}`));
    document.head.appendChild(script);
  });
}

async function instantiateInBrowser(codec, { url, global }) {
  // The Emscripten glue is a classic script that defines one global factory. Several codecs may
  // share a generic global name (OpenJPH uses `Module`), so capture it right after this load.
  await loadClassicScript(url);
  const factory = globalThis[global];
  if (typeof factory !== 'function') throw new Error(`Codec factory ${global} missing after loading ${url}`);
  return factory({
    locateFile: (file) => new URL(file, url).href,
    // OpenJPEG logs every header it reads; failures surface as an 'unsupported' frame instead.
    print: () => {},
    printErr: () => {},
  });
}

function loadCodecModule(codec) {
  let promise = modulePromises.get(codec);
  if (!promise) {
    const spec = CODECS[codec];
    const info = { url: new URL(spec.script, VENDOR_BASE).href, global: spec.global };
    promise = (moduleLoaderOverride ? moduleLoaderOverride(codec, info) : instantiateInBrowser(codec, info));
    // A failed load (offline, blocked) may be retried on the next frame.
    promise.catch(() => modulePromises.delete(codec));
    modulePromises.set(codec, promise);
  }
  return promise;
}

/** Convert CharLS line-interleaved output (R row, G row, B row per line) to pixel-interleaved. */
function lineToPixelInterleaved(data, width, height, components, bytesPerSample) {
  const out = new Uint8Array(data.length);
  const rowBytes = width * bytesPerSample;
  for (let y = 0; y < height; y++) {
    for (let c = 0; c < components; c++) {
      const src = (y * components + c) * rowBytes;
      for (let x = 0; x < width; x++) {
        const dst = ((y * width + x) * components + c) * bytesPerSample;
        for (let b = 0; b < bytesPerSample; b++) out[dst + b] = data[src + x * bytesPerSample + b];
      }
    }
  }
  return out;
}

/**
 * Decode one compressed frame with the matching WASM codec.
 * @param {'jpeg2000'|'jpeg-ls'|'htj2k'} codec
 * @param {Uint8Array} bytes the frame's codestream
 * @returns {Promise<{ data: Uint8Array, width: number, height: number, bitsPerSample: number,
 *   componentCount: number, isSigned: boolean|null, planarConfig: 0|1 }>} little-endian samples
 */
export async function decodeWasmFrame(codec, bytes) {
  const spec = CODECS[codec];
  if (!spec) throw new Error(`No WASM decoder for codec ${codec}`);
  const instance = await loadCodecModule(codec);
  const decoder = new instance[spec.decoder]();
  try {
    decoder.getEncodedBuffer(bytes.length).set(bytes);
    decoder.decode();
    const info = decoder.getFrameInfo();
    const bytesPerSample = info.bitsPerSample > 8 ? 2 : 1;
    // Copy out of the WASM heap before delete() frees it.
    let data = new Uint8Array(decoder.getDecodedBuffer());
    /** @type {0 | 1} */
    let planarConfig = 0;
    if (codec === 'jpeg-ls' && info.componentCount > 1) {
      const interleave = decoder.getInterleaveMode();
      if (interleave === 0) planarConfig = 1;
      else if (interleave === 1) {
        data = lineToPixelInterleaved(data, info.width, info.height, info.componentCount, bytesPerSample);
      }
    }
    return {
      data,
      width: info.width,
      height: info.height,
      bitsPerSample: info.bitsPerSample,
      componentCount: info.componentCount,
      isSigned: typeof info.isSigned === 'boolean' ? info.isSigned : null,
      planarConfig,
    };
  } finally {
    decoder.delete();
  }
}
