// CTR-UX-001 UX-5: show/hide toggle for passphrase fields. Only the input type changes; autocomplete,
// paste and password managers are left alone.
import { t } from './ui-text.ts';

export function mountPassphraseToggles(doc: Document): { hideAll(): void } {
  const toggles = [...doc.querySelectorAll<HTMLButtonElement>('button[data-reveal]')].map(button => {
    const input = doc.getElementById(button.dataset.reveal!) as HTMLInputElement;
    const set = (visible: boolean) => {
      input.type = visible ? 'text' : 'password';
      button.textContent = t(visible ? 'shell.hide_passphrase' : 'shell.show_passphrase');
    };
    button.addEventListener('click', () => set(input.type === 'password'));
    set(false);
    return set;
  });
  const hideAll = () => { for (const set of toggles) set(false); };
  // A revealed passphrase must not stay on screen after the page is left.
  doc.addEventListener('visibilitychange', () => { if (doc.hidden) hideAll(); });
  return { hideAll };
}
