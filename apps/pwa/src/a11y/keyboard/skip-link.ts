import type { KeyboardContract } from './types.ts';

export const SKIP_LINK_CONTRACT: KeyboardContract = Object.freeze({
  primitive: 'SkipLink',
  keys: ['Tab', 'Enter'],
  behavior: 'Revealed on focus at top of page; Enter moves focus to the main landmark.',
});

export interface SkipLinkOptions {
  readonly targetId?: string;
  readonly label?: string;
  readonly doc?: Document;
}

export function focusMainLandmark(target: HTMLElement | null | undefined): boolean {
  if (!target) return false;
  if (!target.hasAttribute('tabindex') && target.tabIndex < 0) {
    target.setAttribute('tabindex', '-1');
  }
  target.focus({ preventScroll: false });
  return true;
}

export function SkipLink(options: SkipLinkOptions = {}): HTMLAnchorElement {
  const doc = options.doc ?? globalThis.document;
  const targetId = options.targetId ?? 'main';
  const link = doc.createElement('a');
  link.className = 'skip a11y-target';
  link.href = `#${targetId}`;
  link.textContent = options.label ?? 'Skip to main content';
  link.addEventListener('click', (event) => {
    const target = doc.getElementById(targetId);
    if (!target) return;
    event.preventDefault();
    focusMainLandmark(target);
  });
  return link;
}

export const createSkipLink = SkipLink;

/** Enhances existing skip links on a page so activation consistently moves DOM focus to the target landmark. */
export function bindSkipLink(root: Document | HTMLElement = globalThis.document): () => void {
  const doc = 'ownerDocument' in root && root.ownerDocument ? root.ownerDocument : (root as Document);
  const links = Array.from(root.querySelectorAll<HTMLAnchorElement>('a.skip[href^="#"]'));
  const cleanups: Array<() => void> = [];
  for (const link of links) {
    const onClick = (event: Event) => {
      const href = link.getAttribute('href');
      if (!href || href.length < 2) return;
      const target = doc.getElementById(href.slice(1));
      if (!target) return;
      event.preventDefault();
      focusMainLandmark(target);
    };
    link.addEventListener('click', onClick);
    cleanups.push(() => link.removeEventListener('click', onClick));
  }
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
