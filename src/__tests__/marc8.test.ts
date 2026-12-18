import { describe, it, expect } from 'vitest';
import { marc8ToUnicode, unicodeToMarc8, unicodeToMarc8WithStats } from '../marc8';
import { parseMarcBinary, parseMarcBinaryWithWarnings } from '../parser';
import { serializeMarcBinary } from '../serializer';
import { isDataField } from '../types';
import type { MarcRecord, ControlField, DataField } from '../types';

const ESC = 0x1b;
const SUBFIELD_DELIMITER = 0x1f;
const FIELD_TERMINATOR = 0x1e;
const RECORD_TERMINATOR = 0x1d;

function encodeAscii(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concatBytes(...segments: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(segments.reduce((sum, segment) => sum + segment.length, 0));
  let offset = 0;
  for (const segment of segments) {
    result.set(segment, offset);
    offset += segment.length;
  }
  return result;
}

function buildMarc8Record(
  fields: readonly (ControlField | DataField | { tag: string; rawBytes: Uint8Array })[]
): Uint8Array {
  const directoryEntries: string[] = [];
  const dataSegments: Uint8Array[] = [];
  let position = 0;

  for (const field of fields) {
    let tag: string;
    let data: Uint8Array;
    if ('rawBytes' in field) {
      tag = field.tag;
      data = field.rawBytes;
    } else if ('data' in field) {
      tag = field.tag;
      data = encodeAscii(field.data);
    } else {
      tag = field.tag;
      data = concatBytes(
        encodeAscii(field.indicator1 + field.indicator2),
        ...field.subfields.map((sf) =>
          concatBytes(
            new Uint8Array([SUBFIELD_DELIMITER]),
            encodeAscii(sf.code),
            encodeAscii(sf.value)
          )
        )
      );
    }

    const fieldLength = data.length + 1;
    directoryEntries.push(
      tag + fieldLength.toString().padStart(4, '0') + position.toString().padStart(5, '0')
    );
    dataSegments.push(data, new Uint8Array([FIELD_TERMINATOR]));
    position += fieldLength;
  }

  const directory = encodeAscii(directoryEntries.join(''));
  const baseAddress = 24 + directory.length + 1;
  const data = concatBytes(...dataSegments);
  const recordLength = baseAddress + data.length + 1;
  const leader = `${recordLength.toString().padStart(5, '0')}nam  22${baseAddress
    .toString()
    .padStart(5, '0')}   4500`;
  const result = new Uint8Array(recordLength);
  result.set(encodeAscii(leader), 0);
  result.set(directory, 24);
  result[24 + directory.length] = FIELD_TERMINATOR;
  result.set(data, baseAddress);
  result[recordLength - 1] = RECORD_TERMINATOR;
  return result;
}

describe('marc8ToUnicode', () => {
  it('passes ASCII characters through unchanged', () => {
    const bytes = new Uint8Array([0x48, 0x65, 0x6c, 0x6c, 0x6f]); // "Hello"
    expect(marc8ToUnicode(bytes)).toBe('Hello');
  });

  it('decodes extended Latin single-byte characters', () => {
    // 0xA1 = Ł, 0xB1 = ł
    const bytes = new Uint8Array([0xa1, 0xb1]);
    expect(marc8ToUnicode(bytes)).toBe('Łł');
  });

  it('decodes common extended characters', () => {
    expect(marc8ToUnicode(new Uint8Array([0xa5]))).toBe('Æ');
    expect(marc8ToUnicode(new Uint8Array([0xb5]))).toBe('æ');
    expect(marc8ToUnicode(new Uint8Array([0xa6]))).toBe('Œ');
    expect(marc8ToUnicode(new Uint8Array([0xb6]))).toBe('œ');
    expect(marc8ToUnicode(new Uint8Array([0xb9]))).toBe('£');
  });

  it('decodes combining diacritics with reordering (diacritic follows base in output)', () => {
    // MARC8: 0xE2 (acute accent) + 0x65 ('e') → Unicode: 'e' + combining acute = é
    const bytes = new Uint8Array([0xe2, 0x65]);
    const result = marc8ToUnicode(bytes);
    // Should produce 'e' + combining acute accent (U+0301)
    expect(result.startsWith('e')).toBe(true);
    expect(result.codePointAt(1)).toBe(0x0301);
  });

  it('decodes grave accent combining', () => {
    // 0xE1 (grave) + 0x61 ('a') → à
    const bytes = new Uint8Array([0xe1, 0x61]);
    const result = marc8ToUnicode(bytes);
    expect(result.normalize('NFC')).toBe('à');
  });

  it('decodes umlaut/diaeresis combining', () => {
    // 0xE8 (diaeresis) + 0x75 ('u') → ü
    const bytes = new Uint8Array([0xe8, 0x75]);
    const result = marc8ToUnicode(bytes);
    expect(result.normalize('NFC')).toBe('ü');
  });

  it('handles orphan diacritic at end gracefully', () => {
    const bytes = new Uint8Array([0xe2]); // acute accent with nothing after
    expect(() => marc8ToUnicode(bytes)).not.toThrow();
  });

  it('does not throw on bytes not in the MARC8 table', () => {
    // 0x80 is in the extended range but has no defined MARC8 mapping
    const bytes = new Uint8Array([0x80]);
    expect(() => marc8ToUnicode(bytes)).not.toThrow();
    // Result is some placeholder character; exact value is implementation detail
    expect(typeof marc8ToUnicode(bytes)).toBe('string');
  });

  it('decodes the ANSEL characters at C0-C8', () => {
    expect(
      marc8ToUnicode(new Uint8Array([0xc0, 0xc1, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8]))
    ).toBe('°ℓ℗©♯¿¡ß€');
    expect(marc8ToUnicode(new Uint8Array([0xbf]))).toBe('\uFFFD'); // not assigned
  });

  it('decodes the non-sorting and joiner control characters', () => {
    expect(marc8ToUnicode(new Uint8Array([0x88, 0x89, 0x8d, 0x8e]))).toBe(
      '\u0098\u009C\u200D\u200C'
    );
  });

  it('decodes one-character escapes for subscripts, superscripts and Greek symbols', () => {
    // H ESC b 2 ESC s O
    expect(marc8ToUnicode(new Uint8Array([0x48, ESC, 0x62, 0x32, ESC, 0x73, 0x4f]))).toBe('H₂O');
    // m ESC p 2 ESC s .
    expect(marc8ToUnicode(new Uint8Array([0x6d, ESC, 0x70, 0x32, ESC, 0x73, 0x2e]))).toBe('m².');
    // ESC g a b c ESC s a
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x67, 0x61, 0x62, 0x63, ESC, 0x73, 0x61]))).toBe(
      'αβγa'
    );
  });

  it('decodes escape-designated Greek, with combining accents after their base', () => {
    // ESC ( S, then: Lambda, acute + omicron, gamma, omicron, final sigma; ESC ( B, A
    expect(
      marc8ToUnicode(
        new Uint8Array([
          ...[ESC, 0x28, 0x53, 0x4e, 0x22, 0x72, 0x64, 0x72, 0x77],
          ...[ESC, 0x28, 0x42, 0x41],
        ])
      )
    ).toBe('Λο\u0301γοςA');
  });

  it('decodes escape-designated Hebrew', () => {
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x28, 0x32, 0x60, 0x61, 0x62]))).toBe('אבג');
  });

  it('places Hebrew points and Arabic vowel marks after their base letter', () => {
    // sheva (47) precedes bet (61) in MARC-8
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x28, 0x32, 0x47, 0x61]))).toBe('ב\u05B0');
    // fatha (6E) precedes beh (48) in MARC-8
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x28, 0x33, 0x6e, 0x48]))).toBe('ب\u064E');
  });

  it('decodes escape-designated Cyrillic', () => {
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x28, 0x4e, 0x41, 0x42, 0x57]))).toBe('абв');
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x28, 0x4e, 0x61, 0x62, 0x77]))).toBe('АБВ');
  });

  it('decodes spaces, digits and punctuation inside a non-Latin set', () => {
    expect(
      marc8ToUnicode(
        new Uint8Array([
          ...[ESC, 0x28, 0x4e, 0x6d, 0x49, 0x52, 0x20, 0x49, 0x20, 0x4d, 0x49, 0x52],
          ...[0x2c, 0x20, 0x31, 0x39],
        ])
      )
    ).toBe('Мир и мир, 19');
  });

  it('decodes Extended Cyrillic and Extended Arabic designated to G1', () => {
    // ESC ) Q: ghe with upturn (C0), capital Dje (E1)
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x29, 0x51, 0xc0, 0xe1]))).toBe('ґЂ');
    // ESC ) 4: peh (A9)
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x29, 0x34, 0xa9]))).toBe('پ');
  });

  it('decodes escape-designated Arabic', () => {
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x28, 0x33, 0x63, 0x4a, 0x47, 0x48]))).toBe('كتاب');
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x28, 0x33, 0x2c, 0x31]))).toBe('،١');
  });

  it('decodes escape-designated subscript and superscript sets', () => {
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x28, 0x62, 0x32, ESC, 0x28, 0x70, 0x33]))).toBe(
      '₂³'
    );
  });

  it('replaces each EACC triple with one U+FFFD and keeps the text around it', () => {
    // ESC $ 1, two triples, a space, ESC ( B, A
    expect(
      marc8ToUnicode(
        new Uint8Array([
          ...[ESC, 0x24, 0x31, 0x21, 0x30, 0x21, 0x21, 0x30, 0x34, 0x20],
          ...[ESC, 0x28, 0x42, 0x41],
        ])
      )
    ).toBe('\uFFFD\uFFFD A');
  });

  it('emits replacement characters for malformed or unknown escape sequences', () => {
    expect(marc8ToUnicode(new Uint8Array([ESC]))).toBe('�');
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x28]))).toBe('�');
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x28, 0x7e, 0x41]))).toBe('�A');
  });

  it('does not lose characters after unsupported designators', () => {
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x78, 0x41, 0x42]))).toBe('�AB');
  });

  it('decodes multiple combining marks on one base character', () => {
    // MARC8: 0xE5 (macron) + 0xE8 (diaeresis) + 0x61 ('a') → a + macron + diaeresis
    const bytes = new Uint8Array([0xe5, 0xe8, 0x61]);
    const result = marc8ToUnicode(bytes);
    expect(result[0]).toBe('a');
    expect(result.codePointAt(1)).toBe(0x0304); // combining macron
    expect(result.codePointAt(2)).toBe(0x0308); // combining diaeresis
  });

  it('designates G1 set via ESC ) and decodes G1 bytes', () => {
    // ESC ) S designates Greek to G1; byte 0xE1 (≥ 0xA0, so G1) normalizes to 0x61 → α
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x29, 0x53, 0xe1]))).toBe('α');
  });

  it('designates G0 via alternate ESC , intermediate', () => {
    // ESC , S is equivalent to ESC ( S for G0 designation
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x2c, 0x53, 0x61]))).toBe('α');
  });

  it('designates EACC to G0 via standard ESC $ ( form', () => {
    // ESC $ ( 1 is the canonical EACC G0 designation; three bytes make one character
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x24, 0x28, 0x31, 0x21, 0x30, 0x34]))).toBe(
      '\uFFFD'
    );
  });

  it('designates EACC to G1 via ESC $ ) and decodes G1 EACC bytes', () => {
    // ESC $ ) 1 designates EACC to G1; G0 stays ASCII
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x24, 0x29, 0x31, 0xa1, 0xb0, 0xb4, 0x41]))).toBe(
      '\uFFFDA'
    );
  });

  it('emits replacement for ESC $ when no byte follows', () => {
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x24]))).toBe('�');
  });

  it('consumes 0x21 intermediate byte in designation', () => {
    // ESC ) ! E — the documented form for ANSEL, with 0x21 before the final byte
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x29, 0x21, 0x45, 0xa1]))).toBe('Ł');
  });

  it('emits replacement when truncated after 0x21 intermediate', () => {
    // ESC ( ! with nothing after the 0x21
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x28, 0x21]))).toBe('�');
  });

  it('ESC ( B designates ASCII to G0', () => {
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x28, 0x42, 0x41]))).toBe('A');
  });

  it('ESC ( E designates ANSEL to G0 (0x45 case)', () => {
    // After ESC ( E, G0 = ANSEL; byte 0x21 → Ł
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x28, 0x45, 0x21]))).toBe('Ł');
  });

  it('emits replacement for unmapped byte in an active character set', () => {
    // After ESC ( E (ANSEL G0), byte 0x2F has no entry in the ANSEL table
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x28, 0x45, 0x2f]))).toBe('�');
  });

  it('ESC ( S designates Basic Greek to G0 (0x53 case)', () => {
    // final byte 0x53 → Greek; byte 0x61 → α
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x28, 0x53, 0x61]))).toBe('α');
  });

  it('emits replacement for truncated EACC sequence', () => {
    // Designate EACC to G0 then supply only 2 bytes of what should be a 3-byte triple
    expect(marc8ToUnicode(new Uint8Array([ESC, 0x24, 0x31, 0x21, 0x21]))).toBe('�');
  });

  it('passes control bytes (< 0x20) through unchanged', () => {
    expect(marc8ToUnicode(new Uint8Array([0x09]))).toBe('\t');
    expect(marc8ToUnicode(new Uint8Array([0x0a]))).toBe('\n');
  });

  it('returns empty string for empty input', () => {
    expect(marc8ToUnicode(new Uint8Array([]))).toBe('');
  });
});

describe('unicodeToMarc8', () => {
  it('encodes ASCII characters unchanged', () => {
    const result = unicodeToMarc8('Hello');
    expect(Array.from(result)).toEqual([0x48, 0x65, 0x6c, 0x6c, 0x6f]);
  });

  it('encodes extended Latin characters to MARC8 bytes', () => {
    const result = unicodeToMarc8('Łł');
    expect(result[0]).toBe(0xa1);
    expect(result[1]).toBe(0xb1);
  });

  it('encodes acute accent with reordering (diacritic precedes base in MARC8)', () => {
    // é in NFC; NFD gives e + combining acute
    const result = unicodeToMarc8('é');
    // MARC8 output should be: 0xE2 (acute) then 0x65 ('e')
    expect(result[0]).toBe(0xe2); // acute accent
    expect(result[1]).toBe(0x65); // 'e'
  });

  it('replaces unknown characters with ?', () => {
    const result = unicodeToMarc8('中'); // CJK not in basic MARC8
    expect(result[0]).toBe(0x3f); // '?'
  });

  it('round-trips ASCII through encode → decode', () => {
    const text = 'The quick brown fox';
    const encoded = unicodeToMarc8(text);
    const decoded = marc8ToUnicode(encoded);
    expect(decoded).toBe(text);
  });

  it('round-trips extended Latin through encode → decode', () => {
    const text = 'Łøæœ';
    const encoded = unicodeToMarc8(text);
    const decoded = marc8ToUnicode(encoded);
    expect(decoded).toBe(text);
  });

  it('encodes the ANSEL characters at C0-C8', () => {
    const { bytes, lossyCount } = unicodeToMarc8WithStats('°ℓ℗©♯¿¡ß€');
    expect(Array.from(bytes)).toEqual([0xc0, 0xc1, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8]);
    expect(lossyCount).toBe(0);
  });

  it('encodes the non-sorting and joiner control characters', () => {
    const { bytes, lossyCount } = unicodeToMarc8WithStats('\u0098The \u009Ccat\u200D\u200C');
    expect(Array.from(bytes)).toEqual([
      ...[0x88, 0x54, 0x68, 0x65, 0x20, 0x89, 0x63, 0x61, 0x74, 0x8d, 0x8e],
    ]);
    expect(lossyCount).toBe(0);
  });

  it('round-trips accented characters with diacritics through encode → decode', () => {
    const text = 'éàü';
    const encoded = unicodeToMarc8(text);
    const decoded = marc8ToUnicode(encoded);
    expect(decoded.normalize('NFC')).toBe(text);
  });

  it('replaces orphan combining mark at start with ?', () => {
    // A combining mark with no preceding base character has no valid MARC-8 encoding
    const result = unicodeToMarc8('́');
    expect(Array.from(result)).toEqual([0x3f]);
  });

  it('substitutes unknown combining marks with ? (consistent with leading-combining behavior)', () => {
    // U+0338 (combining long solidus) is in the combining range but not in ANSEL
    const result = unicodeToMarc8('a̸');
    // After fix: substituted with '?' rather than dropped, so the diacritic
    // count is preserved (one '?' diacritic precedes the 'a' base).
    expect(Array.from(result)).toEqual([0x3f, 0x61]);
  });

  it('encodes supplementary character (> U+FFFF) as single ?', () => {
    // 𝄞 (U+1D11E) spans a surrogate pair in JS but has no MARC-8 equivalent
    const result = unicodeToMarc8('𝄞');
    expect(Array.from(result)).toEqual([0x3f]);
  });

  it('returns empty bytes for empty string', () => {
    expect(unicodeToMarc8('').length).toBe(0);
  });
});

describe('EACC coverage (documented limitation)', () => {
  it('decodes EACC triples to U+FFFD', () => {
    // Build a MARC-8 stream that switches to EACC then emits one triple.
    const bytes = new Uint8Array([
      ESC,
      0x24,
      0x31, // designate G0 = EACC (multi-byte)
      0x70,
      0x70,
      0x70, // one three-byte character
    ]);
    const decoded = marc8ToUnicode(bytes);
    expect(decoded).toContain('�');
  });
});

describe('unicodeToMarc8WithStats', () => {
  it('reports zero lossy substitutions for ASCII input', () => {
    const { bytes, lossyCount } = unicodeToMarc8WithStats('Hello');
    expect(lossyCount).toBe(0);
    expect(bytes.length).toBe(5);
  });

  it('reports lossy substitutions for unmappable CJK', () => {
    const { bytes, lossyCount } = unicodeToMarc8WithStats('中');
    expect(lossyCount).toBe(1);
    expect(bytes[0]).toBe(0x3f);
  });

  it('reports lossy substitutions for unknown combining marks', () => {
    const { bytes, lossyCount } = unicodeToMarc8WithStats('a̸');
    expect(lossyCount).toBe(1);
    expect(Array.from(bytes)).toEqual([0x3f, 0x61]);
  });
});

describe('MARC-8 lossy serialization', () => {
  it('substitutes ? for unrepresentable characters in MARC-8 output', () => {
    const record: MarcRecord = {
      leader: '00000nam  2200000   4500',
      fields: [
        {
          tag: '245',
          indicator1: '1',
          indicator2: '0',
          subfields: [{ code: 'a', value: '中文' }],
        },
      ],
    };
    const buffer = serializeMarcBinary([record], { encoding: 'marc8' });
    const records = parseMarcBinary(buffer);
    const df = records[0]?.fields[0] as { subfields: { value: string }[] } | undefined;
    // Both CJK chars substituted with '?'
    expect(df?.subfields[0]?.value).toBe('??');
  });

  it('round-trips clean ASCII through MARC-8 without substitution', () => {
    const record: MarcRecord = {
      leader: '00000nam a2200000 a 4500',
      fields: [
        {
          tag: '245',
          indicator1: '1',
          indicator2: '0',
          subfields: [{ code: 'a', value: 'Hello' }],
        },
      ],
    };
    const buffer = serializeMarcBinary([record], { encoding: 'marc8' });
    const records = parseMarcBinary(buffer);
    const df = records[0]?.fields[0] as { subfields: { value: string }[] } | undefined;
    expect(df?.subfields[0]?.value).toBe('Hello');
  });
});

describe('MARC8 parser integration', () => {
  it('parses MARC8-encoded records when leader byte 9 is space', () => {
    // Build a record with leader byte 9 = ' ' (MARC8) using UTF-8 serialization
    // then manually patch the encoding indicator in the buffer
    const record: MarcRecord = {
      leader: '00000nam  2200000   4500', // byte 9 is space (index 9 = ' ')
      fields: [
        { tag: '001', data: 'test001' },
        {
          tag: '245',
          indicator1: '1',
          indicator2: '0',
          subfields: [{ code: 'a', value: 'Hello World' }],
        },
      ],
    };

    // Serialize as MARC8
    const buffer = serializeMarcBinary([record], { encoding: 'marc8' });

    // Leader byte 9 should be ' ' (0x20)
    expect(buffer[9]).toBe(0x20);

    // Parse back
    const records = parseMarcBinary(buffer);
    expect(records).toHaveLength(1);
    expect(records[0]?.fields[0]).toMatchObject({ tag: '001', data: 'test001' });
  });

  it('round-trips a simple record through MARC8 serialize → parse', () => {
    const record: MarcRecord = {
      leader: '00000nam a2200000   4500',
      fields: [
        { tag: '001', data: 'ocm12345' },
        {
          tag: '245',
          indicator1: '1',
          indicator2: '0',
          subfields: [{ code: 'a', value: 'ASCII Title Only' }],
        },
      ],
    };

    const buffer = serializeMarcBinary([record], { encoding: 'marc8' });
    const records = parseMarcBinary(buffer);

    expect(records).toHaveLength(1);
    expect(records[0]?.fields).toHaveLength(2);
    const df = records[0]?.fields[1] as { subfields: { code: string; value: string }[] };
    expect(df.subfields[0]?.value).toBe('ASCII Title Only');
  });

  it('parses mixed escape-designated MARC8 field data', () => {
    const titleField = concatBytes(
      encodeAscii('10'),
      new Uint8Array([SUBFIELD_DELIMITER]),
      encodeAscii('aGreek '),
      new Uint8Array([ESC, 0x28, 0x53]),
      encodeAscii('ab'),
      new Uint8Array([ESC, 0x28, 0x42]),
      encodeAscii(' Hebrew '),
      new Uint8Array([ESC, 0x28, 0x32, 0x60, 0x61])
    );
    const buffer = buildMarc8Record([
      { tag: '001', data: 'mixed001' },
      { tag: '245', rawBytes: titleField },
    ]);

    const records = parseMarcBinary(buffer);

    expect(records).toHaveLength(1);
    const field = records[0]?.fields[1];
    expect(field && isDataField(field) ? field.subfields[0]?.value : undefined).toBe(
      'Greek αβ Hebrew אב'
    );
  });
});

describe('decoding loss warnings', () => {
  const CJK = [ESC, 0x24, 0x31, 0x21, 0x30, 0x34, ESC, 0x28, 0x42];
  const subfield = (code: string, bytes: number[]): Uint8Array =>
    concatBytes(new Uint8Array([SUBFIELD_DELIMITER]), encodeAscii(code), new Uint8Array(bytes));
  const asUtf8 = (buffer: Uint8Array): Uint8Array => {
    const copy = buffer.slice();
    copy[9] = 0x61; // leader/09 = 'a'
    return copy;
  };

  it('reports MARC-8 text that cannot be decoded, once per field', () => {
    const buffer = buildMarc8Record([
      { tag: '001', data: 'loss001' },
      {
        tag: '245',
        rawBytes: concatBytes(
          encodeAscii('10'),
          subfield('a', CJK),
          subfield('b', [0x41]),
          subfield('c', CJK)
        ),
      },
    ]);

    const { record, warnings } = parseMarcBinaryWithWarnings(buffer).results[0]!;

    expect(record?.fields).toHaveLength(2);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ type: 'encoding_error', tag: '245' });
    expect(warnings[0]?.message).toContain('$a, $c');
    expect(warnings[0]?.message).toContain('MARC-8');
  });

  it('reports lost text in a control field', () => {
    const buffer = buildMarc8Record([{ tag: '001', rawBytes: new Uint8Array([0x41, 0xff]) }]);
    const { warnings } = parseMarcBinaryWithWarnings(buffer).results[0]!;
    expect(warnings).toEqual([expect.objectContaining({ type: 'encoding_error', tag: '001' })]);
  });

  it('reports bytes that are not valid UTF-8', () => {
    // Latin-1 "Café" in a record flagged as UTF-8
    const buffer = asUtf8(
      buildMarc8Record([
        {
          tag: '245',
          rawBytes: concatBytes(encodeAscii('10'), subfield('a', [0x43, 0x61, 0x66, 0xe9])),
        },
      ])
    );
    const { warnings } = parseMarcBinaryWithWarnings(buffer).results[0]!;
    expect(warnings).toEqual([expect.objectContaining({ type: 'encoding_error', tag: '245' })]);
    expect(warnings[0]?.message).toContain('UTF-8');
  });

  it('does not report a U+FFFD that is really in the UTF-8 source', () => {
    const buffer = asUtf8(
      buildMarc8Record([
        { tag: '245', rawBytes: concatBytes(encodeAscii('10'), subfield('a', [0xef, 0xbf, 0xbd])) },
      ])
    );
    expect(parseMarcBinaryWithWarnings(buffer).results[0]?.warnings).toEqual([]);
  });

  it('does not report clean MARC-8 text', () => {
    const buffer = buildMarc8Record([
      { tag: '260', rawBytes: concatBytes(encodeAscii('  '), subfield('c', [0xc3, 0x31])) },
    ]);
    expect(parseMarcBinaryWithWarnings(buffer).results[0]?.warnings).toEqual([]);
  });

  it('does not throw in strict mode', () => {
    const buffer = buildMarc8Record([
      { tag: '245', rawBytes: concatBytes(encodeAscii('10'), subfield('a', CJK)) },
    ]);
    const { record, warnings } = parseMarcBinaryWithWarnings(buffer, { strict: true }).results[0]!;
    expect(record?.fields).toHaveLength(1);
    expect(warnings).toHaveLength(1);
  });

  it('keeps every field when more fields lose text than maxWarnings allows', () => {
    const fields = Array.from({ length: 150 }, () => ({
      tag: '650',
      rawBytes: concatBytes(encodeAscii(' 0'), subfield('a', CJK)),
    }));
    for (const strict of [false, true]) {
      const { record, warnings } = parseMarcBinaryWithWarnings(buildMarc8Record(fields), { strict })
        .results[0]!;
      expect(record?.fields).toHaveLength(150);
      expect(warnings).toHaveLength(100);
    }
  });
});

describe('letters and marks that MARC-8 splits up differently from Unicode', () => {
  const bytesOf = (text: string) => {
    const { bytes, lossyCount } = unicodeToMarc8WithStats(text);
    return { bytes: [...bytes], lossyCount };
  };

  it.each([
    ['Ơ', [0xac]],
    ['Ư', [0xad]],
    ['ơ', [0xbc]],
    ['ư', [0xbd]],
    ['ứ', [0xe2, 0xbd]], // acute, then the letter with its horn
    ['ợ', [0xf2, 0xbc]],
    ['O\u031b', [0xac]], // the same letter, already decomposed
  ])('writes %s as one ANSEL letter', (text, bytes) => {
    expect(bytesOf(text)).toEqual({ bytes, lossyCount: 0 });
  });

  it('round-trips Vietnamese text', () => {
    const text = 'Người Việt Nam ở nước ngoài, Đường Lâm, Ứng xử, Ước mơ';
    const { bytes, lossyCount } = unicodeToMarc8WithStats(text);
    expect(lossyCount).toBe(0);
    expect(marc8ToUnicode(bytes).normalize('NFC')).toBe(text);
  });

  it.each([
    ['a ligature', 'i\u0361a', [0xeb, 0x69, 0xec, 0x61]],
    ['a double tilde', 'n\u0360g', [0xfa, 0x6e, 0xfb, 0x67]],
    ['the two halves', 'i\ufe20a\ufe21', [0xeb, 0x69, 0xec, 0x61]],
    ['two ligatures in a row', 't\u0361s\u0361a', [0xeb, 0x74, 0xec, 0xeb, 0x73, 0xec, 0x61]],
    ['a ligature over accented letters', 'é\u0361á', [0xe2, 0xeb, 0x65, 0xec, 0xe2, 0x61]],
  ])('writes %s as a left and a right half', (_name, text, bytes) => {
    expect(bytesOf(text)).toEqual({ bytes, lossyCount: 0 });
  });

  it('still counts a ligature with no second letter as lost', () => {
    expect(bytesOf('i\u0361').lossyCount).toBe(1);
  });
});
