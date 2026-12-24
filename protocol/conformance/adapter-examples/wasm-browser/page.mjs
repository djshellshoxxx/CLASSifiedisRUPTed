// Runs in the browser page served by host.mjs.
import init, * as raw from './pkg/classrupted_wasm.js';
import { createLineHandler } from './common/handle.mjs';
import { createClassRuptedWasm } from './js/index.mjs';

let ready = 'ok';
try {
  await init();
  globalThis.crSdk = createClassRuptedWasm(raw);
  // The browser engine is in the name, so a report says where the cases ran.
  globalThis.crHandleLine = createLineHandler(globalThis.crSdk, `classrupted-rust-wasm-browser (${navigator.userAgent})`);
} catch (err) {
  ready = String(err);
}
document.documentElement.dataset.crReady = ready;
