// Word list: parse data/words.dat (format documented in scripts/build-words.py).

const ZCHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** Tier 99 marks names, places, brands and slang (frequent words SCOWL lacks). */
export const EXTRA_TIER = 99;

/**
 * @param {string} text contents of words.dat
 * @returns {{words: string[], zipf: Uint8Array, tier: Uint8Array, size: number, index: Map<string, number>}}
 *   zipf is Zipf frequency x10 (0 = unknown, 30 = "gist", 77 = "the").
 */
export function parseWords(text) {
  const words = [];
  const zipf = [];
  const tier = [];
  let t = 0;
  for (const line of text.split('\n')) {
    if (!line) continue;
    if (line[0] === '#') {
      t = Number(line.slice(1));
      continue;
    }
    const i = ZCHARS.indexOf(line[line.length - 1]);
    words.push(line.slice(0, -1));
    zipf.push(i <= 0 ? 0 : 10 + (i - 1) * 2);
    tier.push(t);
  }
  const index = new Map();
  words.forEach((w, i) => index.set(w, i));
  return { words, zipf: Uint8Array.from(zipf), tier: Uint8Array.from(tier), size: words.length, index };
}

/** Human label for a Zipf x10 score. */
export function commonness(z10) {
  if (z10 >= 40) return 'everyday';
  if (z10 >= 30) return 'common';
  if (z10 >= 20) return 'familiar';
  if (z10 >= 10) return 'rare';
  return 'obscure';
}
