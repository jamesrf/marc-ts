/**
 * marc-ts: TypeScript MARC21 library for Node.js and browsers.
 *
 * @packageDocumentation
 */

// Core types
export type {
  MarcRecord,
  ControlField,
  DataField,
  Subfield,
  ParseOptions,
  ParseResult,
  ParseBatchResult,
  SerializeRecordResult,
  SerializeBatchResult,
  MarcWarning,
  MarcWarningType,
} from './types.js';

export { isControlField, isDataField } from './types.js';

// Parsing and serialization
export { parseMarcBinary, parseMarcBinaryWithWarnings } from './parser.js';
export { serializeMarcBinary, serializeMarcBinaryWithWarnings } from './serializer.js';
export type { SerializeOptions } from './serializer.js';

// MARC8 codec (useful for raw byte-level interop)
export { marc8ToUnicode, unicodeToMarc8, unicodeToMarc8WithStats } from './marc8.js';
export type { Marc8EncodeResult } from './marc8.js';

// Convenience accessors
export {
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
} from './convenience.js';

// Field access utilities
export { getField, getFields, getSubfield, getSubfields, getAllSubfields } from './field-utils.js';

// Wildcard querying
export { getFieldsByPattern, getFirstFieldByPattern } from './query.js';

// MARCspec querying
export { getBySpec, getValuesBySpec, parseMarcSpec, MarcSpecParseError } from './marcspec.js';
export type { MarcSpecAst, MarcSpecMatch } from './marcspec.js';

// Field operations (immutable)
export {
  appendField,
  insertFieldBefore,
  insertFieldAfter,
  insertGroupedField,
  removeFields,
  removeField,
  addSubfield,
  removeSubfield,
  replaceSubfield,
} from './field-ops.js';

// Clone and equality
export { cloneRecord, recordsEqual, fieldsEqual } from './clone.js';

// Warnings
export { createWarning } from './warnings.js';
