import { runBlindMatchDeviceQualification } from './blindmatch-device.ts';

const run = document.querySelector<HTMLButtonElement>('#run')!;
const status = document.querySelector<HTMLElement>('#status')!;
const result = document.querySelector<HTMLElement>('#result')!;
if (globalThis.isSecureContext && globalThis.crypto?.subtle && globalThis.indexedDB) {
  run.disabled = false;
  status.textContent = 'Ready.';
} else {
  status.textContent = 'Open the page in a secure context with Web Crypto and IndexedDB available.';
}

run.addEventListener('click', async () => {
  if (run.disabled) return;
  run.disabled = true;
  result.textContent = '';
  status.textContent = 'Running with synthetic data.';
  let interrupted = document.hidden;
  const checkVisibility = () => { if (document.hidden) interrupted = true; };
  document.addEventListener('visibilitychange', checkVisibility);
  try {
    const metrics = await runBlindMatchDeviceQualification();
    if (interrupted) {
      status.textContent = 'The page was hidden during this run. Repeat with the tab visible for comparable timings.';
      return;
    }
    result.textContent = JSON.stringify({
      source: result.dataset.source, bundleSha256: result.dataset.sha256, ...metrics,
    }, null, 2);
    status.textContent = 'Passed. Timings are in milliseconds.';
  } catch {
    status.textContent = 'Qualification failed. Discard this measurement and inspect the test environment before retrying.';
  } finally {
    document.removeEventListener('visibilitychange', checkVisibility);
    run.disabled = false;
  }
});
