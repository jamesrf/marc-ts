# marc-ts

> TypeScript MARC21 library for Node.js and browsers

[![npm version](https://img.shields.io/npm/v/marc-ts.svg)](https://www.npmjs.com/package/marc-ts)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

## Features

- **Four formats** — ISO2709 binary, MARCXML, MARC-in-JSON, MARCBreaker/marctxt
- **Consistent API** — every format uses `parse*(input) → MarcRecord[]` and `serialize*(records) → output`
- **Functional-style** — all operations return new objects; originals are never mutated
- **Zero dependencies** — no runtime deps, including no XML parser. MARCXML has only 5 element types with no arbitrary nesting, so it's parsed with a lightweight hand-rolled tokenizer instead of a full DOM/SAX library. Works in Node.js and modern browsers.
- **Fully typed** — strict TypeScript throughout

## Installation

```bash
npm install marc-ts
```

## Quick Start

```typescript
import { parseMarcBinary, serializeMarcBinary, title, author } from 'marc-ts';
import { parseMarcXml, serializeMarcXml } from 'marc-ts/xml';
import { parseMarcJson, serializeMarcJsonString } from 'marc-ts/json';
import { parseMarcTxt, serializeMarcTxt } from 'marc-ts/txt';

const records = parseMarcBinary(buffer);
console.log(title(records[0]));

const xmlRecords = parseMarcXml(xmlString);
const xml = serializeMarcXml(xmlRecords);

const jsonRecords = parseMarcJson(jsonString);
const json = serializeMarcJsonString(jsonRecords);

const txtRecords = parseMarcTxt(txtString);
const txt = serializeMarcTxt(txtRecords);
```

## Formats

### ISO2709 Binary (`marc-ts`)

```typescript
import { parseMarcBinary, serializeMarcBinary } from 'marc-ts';
```

#### `parseMarcBinary(buffer, options?): MarcRecord[]`

Splits on `0x1D` record terminators and parses each record. Line breaks, spaces and other padding between records are skipped. Failed records are skipped in lenient mode; `strict: true` throws on the first error.

| Option        | Type      | Default | Description                                           |
| ------------- | --------- | ------- | ----------------------------------------------------- |
| `strict`      | `boolean` | `false` | Throw on fatal parse errors instead of skipping       |
| `maxWarnings` | `number`  | `100`   | Stop collecting warnings after this many (per record) |

Leader byte 9 controls character decoding: `'a'` = UTF-8, `' '` = MARC-8. MARC-8 decoding covers every single-byte set in the [Library of Congress code tables](https://www.loc.gov/marc/specifications/codetables.xml): ANSEL Latin, Greek, Hebrew, Cyrillic and Arabic (basic and extended), Greek symbols, and sub/superscripts. Chinese, Japanese and Korean text (EACC) is not decoded: each character becomes U+FFFD, so prefer UTF-8 sources for CJK catalogs.

Text that can't be decoded, from MARC-8 or from invalid UTF-8, becomes U+FFFD. `parseMarcBinaryWithWarnings` reports it as one `encoding_error` warning per field. This never throws, even with `strict: true`.

Damaged records keep as much as possible in lenient mode, each with a warning:

- If the leader's length is too small, the record is read up to its terminator.
- If a field has the wrong number of indicators, its subfields are kept. A single indicator is taken as the first one; any other number becomes two blanks.
- A subfield delimiter with nothing after it is skipped. This only warns, even with `strict: true`.

#### `parseMarcBinaryWithWarnings(buffer, options?): ParseBatchResult`

Same as `parseMarcBinary`, but returns per-record results with warnings. Failed records appear with `record: null`.

#### `serializeMarcBinary(records, options?): Uint8Array`

| Option        | Type                | Default  | Description                                                         |
| ------------- | ------------------- | -------- | ------------------------------------------------------------------- |
| `encoding`    | `'utf8' \| 'marc8'` | `'utf8'` | Character encoding; `'marc8'` replaces unsupported Unicode with `?` |
| `maxWarnings` | `number`            | `100`    | Stop collecting warnings after this many (per record)               |

The leader's length, base address, encoding flag and fixed positions (`22` at 10-11, `4500` at 20-23) are always written correctly, whatever the record's `leader` says.

Throws if a record can't be written without corrupting it:

- A field is longer than 9,999 bytes, or the record is longer than 99,999 bytes.
- A value contains the separator `0x1D`, or a subfield value contains `0x1F`.
- The leader or a tag isn't ASCII.

With `encoding: 'marc8'`, the ligature U+0361 and double tilde U+0360 are written as the two halves MARC-8 uses. Reading them back gives the Unicode halves (U+FE20-U+FE23).

#### `serializeMarcBinaryWithWarnings(records, options?): SerializeBatchResult`

Same as `serializeMarcBinary`, but returns per-record serialization warnings alongside the bytes.

---

### MARCXML (`marc-ts/xml`)

```typescript
import { parseMarcXml, serializeMarcXml } from 'marc-ts/xml';
```

#### `parseMarcXml(xml): MarcRecord[]`

Accepts `<collection>`, bare `<record>` elements, or namespace-prefixed variants. Returns `[]` for empty input.

#### `serializeMarcXml(records): string`

Produces a full MARCXML `<collection>` document with XML declaration and MARC21 namespace. Leader byte 9 is written as `a` for records read from MARC-8, because the text is Unicode by then. MARC-in-JSON output does the same.

---

### MARC-in-JSON (`marc-ts/json`)

```typescript
import { parseMarcJson, serializeMarcJson, serializeMarcJsonString } from 'marc-ts/json';
```

Implements the [MARC-in-JSON](https://wiki.code4lib.org/MARCJSONification) spec.

#### `parseMarcJson(json): MarcRecord[]`

Accepts a JSON string (array or single object), a `MarcJsonObject[]`, or a single `MarcJsonObject`.

#### `serializeMarcJson(records): MarcJsonObject[]`

#### `serializeMarcJsonString(records): string`

---

### MARCBreaker / marctxt (`marc-ts/txt`)

```typescript
import { parseMarcTxt, serializeMarcTxt } from 'marc-ts/txt';
```

Line-oriented format: one field per line, blank lines between records, `$` for subfield delimiters, `\` for blank indicators.

Reserved characters are escaped: `$` → `{dollar}`, `{` → `{lcub}`, `}` → `{rcub}`, `\` → `{bsol}`.

#### `parseMarcTxt(text): MarcRecord[]`

Follows the Library of Congress [MARCMaker rules](https://www.loc.gov/marc/makrbrkr.html):

- A `\` is read as a blank anywhere in a field, not only in indicators. A real backslash is written `{bsol}`.
- A line that doesn't start with `=` continues the field above it. Nothing is added where the lines meet, so a space between words belongs at the start of the next line.

#### `serializeMarcTxt(records): string`

---

## Convenience Accessors

```typescript
import {
  title,
  titleProper,
  author,
  edition,
  publisher,
  publicationDate,
  isbn,
  issn,
  lccn,
  subjects,
  seriesStatement,
} from 'marc-ts';
```

| Function                  | Source field | Returns                            |
| ------------------------- | ------------ | ---------------------------------- |
| `title(record)`           | 245 $a$b     | Full title with subtitle           |
| `titleProper(record)`     | 245 $a       | Main title only                    |
| `author(record)`          | 100/110 $a   | Main author/creator                |
| `edition(record)`         | 250 $a       | Edition statement                  |
| `publisher(record)`       | 260/264 $b   | Publisher name                     |
| `publicationDate(record)` | 260/264 $c   | Publication date                   |
| `isbn(record)`            | 020 $a       | `string[]` of ISBNs                |
| `issn(record)`            | 022 $a       | ISSN                               |
| `lccn(record)`            | 010 $a       | Library of Congress Control Number |
| `subjects(record)`        | 6XX $a       | `string[]` of subject headings     |
| `seriesStatement(record)` | 490 $a       | Series statement                   |

---

## Field Access

```typescript
import { getField, getFields, getSubfield, getSubfields, getAllSubfields } from 'marc-ts';
import { isControlField, isDataField } from 'marc-ts';
```

```typescript
const field = getField(record, '245'); // first match or undefined
const fields = getFields(record, '650'); // all matches

if (field && isDataField(field)) {
  const a = getSubfield(field, 'a');
  const xs = getSubfields(field, 'x');
  const all = getAllSubfields(field); // [{ code, value }, ...]
}
```

## Wildcard Querying

```typescript
import { getFieldsByPattern, getFirstFieldByPattern } from 'marc-ts';

const subjects = getFieldsByPattern(record, '6..'); // all 6XX fields
```

`.` and `X` each match any single digit.

---

## MARCspec Querying

```typescript
import { getBySpec, getValuesBySpec, parseMarcSpec } from 'marc-ts';

getValuesBySpec(record, '245$a'); // ['The Catcher in the Rye /']
getValuesBySpec(record, '650$a-c'); // subfield range
getValuesBySpec(record, '300[0]$a'); // first occurrence (0-indexed)
getValuesBySpec(record, '300[#]$a'); // last occurrence
getValuesBySpec(record, '245$a/0-2'); // character range -> 'The'
getValuesBySpec(record, '245$a/#-1'); // last two characters
getValuesBySpec(record, '880^1'); // indicator 1
getValuesBySpec(record, 'LDR/6'); // leader character range

const matches = getBySpec(record, '650$x');
// [{ tag: '650', occurrence: 0, subfieldCode: 'x', value: '...' }, ...]

const ast = parseMarcSpec('245$a/0-2'); // parse without evaluating

// Predicate subspecs ("{...}") filter which occurrences match:
getValuesBySpec(record, '020$c{?020$a}'); // keep $c only where a sibling $a exists
getValuesBySpec(record, '020$z{!020$a}'); // keep $z only where no sibling $a exists
getValuesBySpec(record, '020$c{$q=\\paperback|$q=\\hardcover}'); // OR
getValuesBySpec(record, '008/18{LDR/6=\\a}{LDR/7=\\a|LDR/7=\\c}'); // AND (adjacent subspecs)
```

Implements the field/subfield addressing subset of the [MARCspec](https://marcspec.github.io/MARCspec/) standard: tags (incl. `.` wildcards and `LDR`), subfield codes and ranges (`$a-c`), character ranges (`/1-3`), 0-indexed field/subfield occurrences (`[0]`, `[0-2]`), `#` for the last position in either (`/#`, `[1-#]`, and `[#-1]` for the last two), and indicators (`^1`, `^2`). A spec that's syntactically valid but matches nothing returns `[]`.

In a match, `occurrence` counts from 0 among the record's fields with the same tag.

Also implements comparison/predicate subspecs (`{...}`), which filter which occurrences of the attached field/subfield/indicator spec are kept:
- **Operators**: `=` (equal), `!=` (unequal), `~` (includes/substring), `!~` (not includes), `?` (exists), `!` (not exists). `?`/`!` are unary (test the right-hand operand only); the rest compare a left and right operand.
- **Operands** can be a literal string (`\`-escaped — reserved characters `$ { } ! = ~ ? |` must be escaped, and a literal space is written `\s`), or a nested field/subfield/indicator spec, which is cross-referenced against the record. A nested spec can use **abbreviation** shorthand, omitting the tag to inherit it from the spec the subspec is attached to (`020$c{$a}` is shorthand for `020$c{020$a}`). A same-tag or abbreviated reference with no explicit occurrence index is scoped to the *same field occurrence* the outer spec is currently on (e.g. `020$c{?020$a}` checks for a sibling `$a` within the same `020` instance); a different tag, or an explicit index, resolves independently against the whole record.
- Omitting the operator defaults it to `?` (existence), and `left` to the spec's own base (e.g. `020$c{020$a}` is equivalent to `020$c{?020$a}`).
- Multiple `subTermSet`s separated by `|` inside one `{...}` are OR'd together; adjacent `{...}{...}` subspecs are AND'd together.

---

## Field Operations

All operations return new objects — originals are never mutated.

```typescript
import {
  appendField,
  insertFieldBefore,
  insertFieldAfter,
  insertGroupedField,
  removeFields,
  removeField,
  addSubfield,
  removeSubfield,
  replaceSubfield,
} from 'marc-ts';

const r1 = appendField(record, newField);
const r2 = insertFieldBefore(record, '700', newField);
const r3 = insertFieldAfter(record, '245', newField);
const r4 = insertGroupedField(record, newField); // maintains MARC tag order
const r5 = removeFields(record, '650');
const r6 = removeField(record, specificField); // reference equality

const f1 = addSubfield(field, 'b', 'Subtitle');
const f2 = removeSubfield(field, 'x');
const f3 = replaceSubfield(field, 'a', 'New value');
```

---

## Clone and Equality

```typescript
import { cloneRecord, recordsEqual, fieldsEqual } from 'marc-ts';

const copy = cloneRecord(record);
recordsEqual(a, b); // strict field order
recordsEqual(a, b, true); // ignore field order (subfield order still counts)
fieldsEqual(field1, field2);
```

---

## Types

```typescript
import type {
  MarcRecord,
  ControlField,
  DataField,
  Subfield,
  ParseOptions,
  SerializeOptions,
  MarcWarning,
  MarcWarningType,
} from 'marc-ts';
```

---

## Development

Requires Node.js **24** or later.

```bash
npm test            # run tests
npm run build       # compile to dist/
npm run type-check  # TypeScript check without emit
```
