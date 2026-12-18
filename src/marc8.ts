/**
 * MARC-8 character encoding codec.
 *
 * MARC-8 is signaled by leader byte 9 == ' ' (space); UTF-8 uses 'a'.
 * Decoding tracks escape-designated G0/G1 sets and converts every single-byte
 * MARC-8 character set to Unicode (see marc8-tables.ts). Encoding remains
 * conservative: ASCII plus ANSEL Latin/combining characters are supported, and
 * unsupported characters become '?'.
 *
 * Chinese, Japanese and Korean text (EACC, a three-byte set) is recognized but
 * not decoded: each character becomes U+FFFD.
 */

import type { CharacterTable } from './marc8-tables.js';
import {
  ANSEL,
  ARABIC,
  CONTROLS,
  CYRILLIC,
  EXTENDED_ARABIC,
  EXTENDED_CYRILLIC,
  GREEK,
  GREEK_SYMBOLS,
  HEBREW,
  SUBSCRIPTS,
  SUPERSCRIPTS,
} from './marc8-tables.js';

const ESCAPE = 0x1b;
const SPACE = 0x20;
const REPLACEMENT = '\uFFFD';

type CharSet = 'ascii' | 'eacc' | CharacterTable;

interface DecodeState {
  g0: CharSet;
  g1: CharSet;
}

interface Decoded {
  readonly char: string;
  /** True if the character modifies the base character that follows it. */
  readonly combining: boolean;
}

const UNDECODABLE: Decoded = { char: REPLACEMENT, combining: false };

// Unicode to MARC-8 bytes. ANSEL is used from G1, so its codes get the high bit.
const COMBINING_REVERSE = new Map<string, number>();
const NON_COMBINING_REVERSE = new Map<string, number>();
for (const { chars, combining } of [ANSEL, CONTROLS]) {
  for (const [code, char] of chars) {
    (combining.has(char) ? COMBINING_REVERSE : NON_COMBINING_REVERSE).set(char, code + 0x80);
  }
}

function isCombiningMark(char: string): boolean {
  const code = char.codePointAt(0)!;
  return (code >= 0x0300 && code <= 0x036f) || (code >= 0xfe20 && code <= 0xfe2f);
}

function decodeSingleByte(code: number, set: Exclude<CharSet, 'eacc'>): Decoded {
  if (set === 'ascii') {
    return code > SPACE && code <= 0x7e
      ? { char: String.fromCharCode(code), combining: false }
      : UNDECODABLE;
  }
  const char = set.chars.get(code);
  return char === undefined ? UNDECODABLE : { char, combining: set.combining.has(char) };
}

function designate(
  bytes: Uint8Array,
  pos: number,
  state: DecodeState
): { char: string; next: number } {
  if (pos + 1 >= bytes.length) return { char: REPLACEMENT, next: bytes.length };

  const first = bytes[pos + 1]!;

  // One-character escapes, always to G0: ESC g, b or p, and ESC s back to ASCII.
  if (first === 0x73) return { char: '', next: updateState(state, 'g0', 'ascii', pos + 2) };
  if (first === 0x62 || first === 0x67 || first === 0x70) {
    return { char: '', next: updateState(state, 'g0', characterSetForFinal(first)!, pos + 2) };
  }

  let target: keyof DecodeState | undefined;
  let finalIndex: number;

  if (first === 0x28 || first === 0x2c) {
    target = 'g0';
    finalIndex = pos + 2;
  } else if (first === 0x29 || first === 0x2d) {
    target = 'g1';
    finalIndex = pos + 2;
  } else if (first === 0x24) {
    const second = bytes[pos + 2];
    if (second === undefined) return { char: REPLACEMENT, next: bytes.length };
    if (second === 0x28 || second === 0x2c) {
      target = 'g0';
      finalIndex = pos + 3;
    } else if (second === 0x29 || second === 0x2d) {
      target = 'g1';
      finalIndex = pos + 3;
    } else {
      target = 'g0';
      finalIndex = pos + 2;
    }
  } else {
    return { char: REPLACEMENT, next: pos + 2 };
  }

  if (finalIndex >= bytes.length) return { char: REPLACEMENT, next: bytes.length };

  let final = bytes[finalIndex]!;
  if (final === 0x21) {
    finalIndex++;
    if (finalIndex >= bytes.length) return { char: REPLACEMENT, next: bytes.length };
    final = bytes[finalIndex]!;
  }

  const set = characterSetForFinal(final);
  if (!set) return { char: REPLACEMENT, next: finalIndex + 1 };
  return { char: '', next: updateState(state, target, set, finalIndex + 1) };
}

function updateState(
  state: DecodeState,
  target: keyof DecodeState,
  set: CharSet,
  next: number
): number {
  state[target] = set;
  return next;
}

function characterSetForFinal(final: number): CharSet | undefined {
  switch (final) {
    case 0x31:
      return 'eacc';
    case 0x32:
      return HEBREW;
    case 0x33:
      return ARABIC;
    case 0x34:
      return EXTENDED_ARABIC;
    case 0x42:
      return 'ascii';
    case 0x45:
      return ANSEL;
    case 0x4e:
      return CYRILLIC;
    case 0x51:
      return EXTENDED_CYRILLIC;
    case 0x53:
      return GREEK;
    case 0x62:
      return SUBSCRIPTS;
    case 0x67:
      return GREEK_SYMBOLS;
    case 0x70:
      return SUPERSCRIPTS;
    default:
      return undefined;
  }
}

/**
 * Convert a MARC-8-encoded byte sequence to a Unicode string.
 *
 * Escape-designated G0/G1 sets are decoded instead of skipped. Unknown bytes,
 * unsupported designators, and EACC (CJK) characters produce U+FFFD. MARC-8
 * can't represent U+FFFD itself, so any in the result marks text that was lost.
 */
export function marc8ToUnicode(bytes: Uint8Array): string {
  const state: DecodeState = { g0: 'ascii', g1: ANSEL };
  const out: string[] = [];
  let pendingCombining = '';
  let i = 0;

  const emit = ({ char, combining }: Decoded): void => {
    if (combining) {
      pendingCombining += char;
      return;
    }
    out.push(char + pendingCombining);
    pendingCombining = '';
  };

  while (i < bytes.length) {
    const byte = bytes[i]!;

    if (byte === ESCAPE) {
      const { char, next } = designate(bytes, i, state);
      if (char) emit({ char, combining: false });
      i = next;
      continue;
    }

    if (byte <= SPACE) {
      // Control bytes are passed through as-is, and a space is a space in every
      // set. A control byte arriving while pendingCombining is non-empty will
      // incorrectly attach the accumulated diacritics to the control character
      // rather than the next base — control bytes in the middle of field data
      // are non-conformant and rare in practice.
      emit({ char: String.fromCharCode(byte), combining: false });
      i++;
      continue;
    }

    if (byte >= 0x80 && byte < 0xa0) {
      emit(decodeSingleByte(byte - 0x80, CONTROLS));
      i++;
      continue;
    }

    const isG1 = byte >= 0xa0;
    const set = isG1 ? state.g1 : state.g0;
    if (set === 'eacc') {
      emit(UNDECODABLE);
      i += 3;
      continue;
    }

    emit(decodeSingleByte(isG1 ? byte - 0x80 : byte, set));
    i++;
  }

  if (pendingCombining) out.push(pendingCombining);
  return out.join('');
}

/**
 * Convert a Unicode string to MARC-8-encoded bytes.
 *
 * This is intentionally conservative. ASCII and ANSEL Latin/combining
 * characters are encoded. Characters with no supported MARC-8 equivalent are
 * replaced with '?'. For programmatic visibility into how much data was lost,
 * use {@link unicodeToMarc8WithStats}.
 */
export function unicodeToMarc8(text: string): Uint8Array {
  return unicodeToMarc8WithStats(text).bytes;
}

/**
 * Result of {@link unicodeToMarc8WithStats}: the encoded bytes plus a count of
 * characters that had no MARC-8 equivalent and were substituted with '?'.
 */
export interface Marc8EncodeResult {
  readonly bytes: Uint8Array;
  readonly lossyCount: number;
}

/**
 * Split text into letters and marks the way MARC-8 does. That is Unicode's
 * decomposed form (NFD), with two differences:
 *
 * - Vietnamese O and U with horn are single letters in MARC-8.
 * - A ligature or double tilde over two letters is one mark between them in Unicode
 *   (U+0361, U+0360) but two halves in MARC-8, one before each letter.
 */
function decomposeForMarc8(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[OoUu]\u031b/g, (letter) => letter.normalize('NFC'))
    .replace(/([\u0360\u0361])([^\u0300-\u036f\ufe20-\ufe2f])/gu, (_, mark, next) =>
      mark === '\u0361' ? `\ufe20${next}\ufe21` : `\ufe22${next}\ufe23`
    );
}

/**
 * Like {@link unicodeToMarc8} but also reports how many characters were
 * substituted because they have no MARC-8 equivalent. A non-zero `lossyCount`
 * means the round-trip was destructive.
 */
export function unicodeToMarc8WithStats(text: string): Marc8EncodeResult {
  const decomposed = decomposeForMarc8(text);
  const bytes: number[] = [];
  let lossyCount = 0;
  let i = 0;

  while (i < decomposed.length) {
    const cp = decomposed.codePointAt(i)!;
    const ch = decomposed[i]!;

    if (isCombiningMark(ch)) {
      bytes.push(0x3f);
      lossyCount++;
      i++;
      continue;
    }

    const charWidth = cp > 0xffff ? 2 : 1;
    let j = i + charWidth;
    const diacritics: number[] = [];
    while (j < decomposed.length && isCombiningMark(decomposed[j]!)) {
      const combCode = COMBINING_REVERSE.get(decomposed[j]!);
      if (combCode !== undefined) {
        diacritics.push(combCode);
      } else {
        // Unknown combining mark: substitute with '?' rather than dropping
        // silently, matching the leading-combining-mark behavior above.
        diacritics.push(0x3f);
        lossyCount++;
      }
      j++;
    }

    bytes.push(...diacritics);

    if (cp < 0x80) {
      bytes.push(cp);
    } else {
      const baseByte = NON_COMBINING_REVERSE.get(ch);
      if (baseByte !== undefined) {
        bytes.push(baseByte);
      } else {
        bytes.push(0x3f);
        lossyCount++;
      }
    }

    i = j;
  }

  return { bytes: new Uint8Array(bytes), lossyCount };
}
