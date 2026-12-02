#!/usr/bin/env python3
"""Build data/words.dat, the word list dotsmith searches.

Format (compact, gzip-friendly): sections headed `#<tier>`, then one word per
line followed by a single frequency character. The character is `0` for words
wordfreq doesn't know (Zipf < 1.0), else digits/uppercase `1`..`Z` (index i),
meaning Zipf ~= (10 + (i-1)*2) / 10, i.e. 0.2-Zipf buckets from 1.0 up to 7.8+.

* Dictionary words come from SCOWL (via the `wordlist-english` npm package),
  sizes 10-70 across the english/american/british/canadian/australian lists.
  `tier` is the smallest SCOWL size the word appears in (10 = most basic).
* Extra words (names, places, brands, slang) are frequent words from wordfreq's
  top-40k English list that SCOWL lacks. They get tier 99 and the UI hides them
  unless asked.
* `zipf10` is wordfreq's Zipf frequency x10, rounded (0-80). 30 ~ "known to most
  adults", 40+ ~ everyday.

Run with a Python that has wordfreq installed:
    ~/.venvs/wordfreq/bin/python scripts/build-words.py
"""
import json
import pathlib
import re

from wordfreq import top_n_list, zipf_frequency

ROOT = pathlib.Path(__file__).resolve().parent.parent
SCOWL = ROOT / "node_modules" / "wordlist-english"
OUT = ROOT / "data" / "words.dat"
ZCHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"

VARIANTS = ["english", "american", "british", "canadian", "australian"]
SIZES = [10, 20, 35, 40, 50, 55, 60, 70]
AZ = re.compile(r"^[a-z]+$")
MIN_LEN, MAX_LEN = 2, 24

tier = {}
for size in SIZES:
    for v in VARIANTS:
        for w in json.loads((SCOWL / f"{v}-words-{size}.json").read_text()):
            if AZ.match(w) and MIN_LEN <= len(w) <= MAX_LEN and w not in tier:
                tier[w] = size

extra = 0
for w in top_n_list("en", 40000):
    if AZ.match(w) and 3 <= len(w) <= MAX_LEN and w not in tier:
        tier[w] = 99
        extra += 1

rows = []
for w, t in tier.items():
    z = round(zipf_frequency(w, "en") * 10)
    if t == 99 and z < 25:  # extras must be reasonably frequent
        continue
    if z < 10 and t > 50:  # obscure and unknown to wordfreq: drop
        continue
    rows.append((w, z, t))


def zchar(z):
    return "0" if z < 10 else ZCHARS[min(35, (z - 10) // 2 + 1)]


lines = []
for t in sorted({t for _, _, t in rows}):
    lines.append(f"#{t}")
    lines.extend(w + zchar(z) for w, z, tt in sorted(rows) if tt == t)
OUT.write_text("\n".join(lines) + "\n")
print(f"wrote {len(rows)} words ({extra} extra candidates) -> {OUT}")
