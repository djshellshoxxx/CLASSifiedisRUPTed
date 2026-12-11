/** Renders untrusted user text safely via textContent so injected markup/autofocus/scripts never execute. */
export function renderSafeText(target: HTMLElement, text: string): void {
  target.textContent = text;
}

/** Strips autofocus, tabindex, on* event attributes, and <script> tags if rich content is sanitized. */
export function stripUnsafeFocusAttributes(htmlFragment: string): string {
  let out = htmlFragment.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  let prev = '';
  while (out !== prev) {
    prev = out;
    out = out.replace(/\s+(?:autofocus|tabindex|on[a-z]+)\s*(?:=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi, ' ');
  }
  return out.replace(/\s+>/g, '>').replace(/\s{2,}/g, ' ');
}
