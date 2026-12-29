#!/usr/bin/env python3
"""Generate js/data/cjk-readings.json from the official Unicode Unihan database.

Covers all BMP CJK Unified Ideographs (U+4E00..U+9FFF):
  - t2s: Traditional -> Simplified Chinese character map (kSimplifiedVariant)
  - py:  Mandarin Pinyin (tone-stripped, ü encoded as 'v' to distinguish lü/lu;
         second reading separated by '|' when mainland/Taiwan differ)
  - jy:  Cantonese Jyutping (tone-stripped, up to 2 readings separated by '|')
  - jp:  Primary Japanese reading in hiragana (kJapanese fallback for offline local songs)

Usage:
    python3 tools/catalog-sync/build_cjk_data.py --unihan /path/to/Unihan.zip \
        --out js/data/cjk-readings.json
"""
from __future__ import annotations

import argparse
import json
import re
import unicodedata
import urllib.request
import zipfile
from io import BytesIO
from pathlib import Path

UNIHAN_URL = 'https://www.unicode.org/Public/UCD/latest/ucd/Unihan.zip'


def strip_tone_py(s: str) -> str:
    s = s.lower()
    for ch in 'ǖǘǚǜü':
        s = s.replace(ch, 'v')
    s = unicodedata.normalize('NFD', s)
    s = ''.join(c for c in s if unicodedata.category(c) != 'Mn')
    return re.sub(r'[^a-z]', '', s)


def strip_tone_jy(s: str) -> str:
    return re.sub(r'[^a-z]', '', s.lower())


def kata_to_hira(s: str) -> str:
    return ''.join(chr(ord(c) - 0x60) if 0x30A1 <= ord(c) <= 0x30F6 else c for c in s)


def build_from_zip(zf: zipfile.ZipFile) -> dict:
    py, jy, jp, t2s = {}, {}, {}, {}

    for line in zf.read('Unihan_Readings.txt').decode('utf-8').splitlines():
        if not line or line.startswith('#'):
            continue
        parts = line.split('\t')
        if len(parts) < 3:
            continue
        cp = int(parts[0][2:], 16)
        if not (0x4E00 <= cp <= 0x9FFF):
            continue
        ch = chr(cp)
        field, val = parts[1], parts[2].strip()
        if field == 'kMandarin':
            toks = []
            for t in val.split():
                st = strip_tone_py(t)
                if st and st not in toks:
                    toks.append(st)
            if toks:
                py[ch] = '|'.join(toks[:2])
        elif field == 'kCantonese':
            toks = []
            for t in val.split():
                st = strip_tone_jy(t)
                if st and st not in toks:
                    toks.append(st)
            if toks:
                jy[ch] = '|'.join(toks[:2])
        elif field == 'kJapanese':
            for t in val.split():
                if re.match(r'^[\u3040-\u30ff]+$', t):
                    jp[ch] = kata_to_hira(t)
                    break

    for line in zf.read('Unihan_Variants.txt').decode('utf-8').splitlines():
        if not line or line.startswith('#'):
            continue
        parts = line.split('\t')
        if len(parts) < 3 or parts[1] != 'kSimplifiedVariant':
            continue
        cp = int(parts[0][2:], 16)
        if not (0x4E00 <= cp <= 0x9FFF):
            continue
        m = re.search(r'U\+([0-9A-F]+)', parts[2])
        if m:
            s_ch = chr(int(m.group(1), 16))
            if s_ch != chr(cp):
                t2s[chr(cp)] = s_ch

    # Note: Unihan uses 'v' for ü in py; keep version & license attribution.
    return {
        'version': 1,
        'source': 'Unicode Unihan Database (Unicode License v3)',
        't2s': t2s,
        'py': py,
        'jy': jy,
        'jp': jp,
    }


def main():
    ap = argparse.ArgumentParser(description='Build js/data/cjk-readings.json from Unicode Unihan.zip')
    ap.add_argument('--unihan', help='Local path to Unihan.zip (downloads latest if omitted)')
    ap.add_argument('--out', default='js/data/cjk-readings.json')
    args = ap.parse_args()

    if args.unihan:
        zf = zipfile.ZipFile(args.unihan)
    else:
        data = urllib.request.urlopen(UNIHAN_URL, timeout=60).read()
        zf = zipfile.ZipFile(BytesIO(data))

    obj = build_from_zip(zf)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(obj, ensure_ascii=False, separators=(',', ':'))
    out.write_text(raw, encoding='utf-8')
    print(f'Wrote {out} ({len(raw.encode("utf-8")):,} bytes; t2s={len(obj["t2s"])}, py={len(obj["py"])}, jy={len(obj["jy"])}, jp={len(obj["jp"])})')


if __name__ == '__main__':
    main()
