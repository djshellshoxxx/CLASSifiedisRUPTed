// Messages shown in the app's alert region must say what happened and what to do next,
// in plain words, with an example where a format is required.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '../../packages/kernel/src/index.ts';
import { listingEditInput, mountListingEditor, type EditableListing } from '../../apps/pwa/src/listing-editor.ts';
import { parsePeerSearch } from '../../apps/pwa/src/peer-search.ts';
import { NodeStub } from '../support/node-stub.ts';

const row: EditableListing = { id: 'listing', revision: 7, data: { title: 'Original', description: 'Original text', ownerId: 'did:key:owner', kind: 'sell',
  status: 'unpublished', onHand: 1, condition: 'good', categoryId: uuidv7().parse('0195aaaa-0000-7000-8000-000000000001'), tags: [], locale: 'en', regionCell: 'c2b2', barterOptIn: false,
  privateNotes: '', value: { currency: 'CAD', amount: '1250' } } };
const edit = (fields: Record<string, string> = {}) => {
  const data = new FormData();
  for (const [key, value] of Object.entries({ title: 'Edited', description: 'Updated public text', condition: 'good', region: 'c2b2', amount: '1250', ...fields })) data.set(key, value);
  return data;
};
const messageOf = (action: () => unknown): string => {
  try { action(); } catch (error) { return (error as Error).message; }
  throw new Error('Expected an error');
};
// Words a first-time user is unlikely to know. A message may use one only with a plain explanation beside it.
const unexplainedJargon = (text: string) => /minor units?|\bcell\b|\bprincipal\b(?! \()/i.test(text.replace(/\(a geohash, for example [a-z0-9]+\)/g, ''));

describe('listing editor messages', () => {
  it('explains a missing declared value with the unit, an example and the alternative', () => {
    const text = messageOf(() => listingEditInput(row, edit({ amount: '' })));
    expect(text).toBe('Enter the declared value as a whole number in the smallest currency unit (such as cents), or check Remove declared value to delete it.');
    expect(unexplainedJargon(text)).toBe(false);
  });
  it.each(['1,000', '12.50', '-5', '1e3', '00', 'abc'])('explains how to write the value %j', amount => {
    const text = messageOf(() => listingEditInput(row, edit({ amount })));
    expect(text).toBe('Enter the declared value using digits only: no commas, spaces, decimal point, minus sign or leading zeros. Use the smallest currency unit, for example 1250 for 12.50.');
    expect(unexplainedJargon(text)).toBe(false);
  });
  it('shows the expected coarse area format with an example', () => {
    expect(messageOf(() => listingEditInput(row, edit({ region: '' }))))
      .toBe('Enter the coarse area for this listing: 4 or 5 lowercase letters and digits, except the letters a, i, l and o (a geohash, for example c2b2).');
  });
  it('still asks for a condition by name', () => {
    expect(messageOf(() => listingEditInput(row, edit({ condition: '' })))).toBe('Choose a condition for this listing.');
  });
});

describe('listing editor lifecycle messages', () => {
  class Node extends NodeStub { name = ''; required = false; get options() { return this.children as Node[]; } focus() {} scrollIntoView() {} reset() {} }
  afterEach(() => vi.unstubAllGlobals());
  function mount() {
    vi.stubGlobal('document', { createElement: (tag: string) => new Node(tag) });
    const container = new Node('section');
    const ui = mountListingEditor({ container: container as unknown as HTMLElement, command: vi.fn(), saved: vi.fn(), message: vi.fn(), action: async () => undefined });
    return ui;
  }
  it('names which listings can be edited when a closed listing is opened', () => {
    const ui = mount();
    const text = messageOf(() => ui.open({ ...row, data: { ...row.data, status: 'closed' as never } }));
    expect(text).toBe('This listing cannot be edited now. Only draft, unpublished and published listings can be edited.');
    ui.destroy();
  });
});

describe('search form messages', () => {
  const form = (fields: Record<string, string>) => { const data = new FormData(); for (const [k, v] of Object.entries(fields)) data.set(k, v); return data; };
  it('says what to do about a radius without an area', () => {
    expect(messageOf(() => parsePeerSearch(form({ distanceKm: '5' }))))
      .toBe('Enter a coarse area before choosing a radius, or set the radius to Any area.');
  });
  it('lists the radii that exist', () => {
    expect(messageOf(() => parsePeerSearch(form({ centerCell: 'u4pru', distanceKm: '3' })))).toBe('Choose a radius from the list: 5, 10, 25, 50 or 100 km.');
  });
  // Letters that look right but are outside the geohash alphabet (a, i, l, o) need the rule stated, not just the length.
  it.each(['U4PRU', 'lima', 'c2b'])('explains the coarse-area format, its alphabet and an example for %j', centerCell => {
    const text = messageOf(() => parsePeerSearch(form({ centerCell })));
    expect(text).toBe('Check the search choices. The coarse area must be 4 or 5 lowercase letters and digits, except the letters a, i, l and o (a geohash, for example c2b2).');
    expect(unexplainedJargon(text)).toBe(false);
  });
  it('tells the user how to shorten long search text and how to recover from tampered fields', () => {
    expect(messageOf(() => parsePeerSearch(form({ query: 'x'.repeat(121) })))).toBe('Search text must be 120 characters or fewer. Shorten it and search again.');
    expect(messageOf(() => parsePeerSearch({ get: () => new File(['x'], 'x') }))).toBe('Search fields must be plain text. Reload the page and try again.');
  });
});
