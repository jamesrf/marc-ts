/**
 * ISO2709 binary format parser for MARC21 records.
 * Supports UTF-8 encoding with heuristic detection and error recovery.
 */

import type {
  MarcRecord,
  ControlField,
  DataField,
  Subfield,
  ParseOptions,
  ParseResult,
  ParseBatchResult,
  MarcWarning,
  MarcWarningType,
} from './types.js';
import { marc8ToUnicode } from './marc8.js';

// ISO2709 separator characters
const SUBFIELD_DELIMITER = 0x1f; // ASCII 31 (IS1 - Unit Separator)
const FIELD_TERMINATOR = 0x1e; // ASCII 30 (IS2 - Information Separator)
const RECORD_TERMINATOR = 0x1d; // ASCII 29 (IS3 - Group Separator)
const DOS_END_OF_FILE = 0x1a; // Ctrl-Z, left at the end of files by old DOS programs

// Leader constants
const LEADER_LENGTH = 24;
const RECORD_LENGTH_SIZE = 5;
const BASE_ADDRESS_POSITION = 12;
const BASE_ADDRESS_SIZE = 5;
const INDICATOR_COUNT = 2;
const DIRECTORY_ENTRY_LENGTH = 12;
const TAG_LENGTH = 3;
const FIELD_LENGTH_SIZE = 4;

// Shared TextDecoder for performance - safe to reuse as UTF-8 decoding is stateless
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const REPLACEMENT = '\uFFFD';

/**
 * Best-effort decoder used when the primary decode raises. Falls back to a
 * non-fatal UTF-8 decode so callers retain the shape of the record (with
 * U+FFFD where bytes were invalid) rather than losing the field entirely.
 */
function bestEffortDecode(bytes: Uint8Array): string {
  return UTF8_DECODER.decode(bytes);
}

/** Text decoded from a record, and whether any of it was lost (became U+FFFD). */
interface DecodedText {
  readonly text: string;
  readonly lossy: boolean;
}

type TextDecode = (bytes: Uint8Array) => DecodedText;

function decodeMarc8(bytes: Uint8Array): DecodedText {
  const text = marc8ToUnicode(bytes);
  return { text, lossy: text.includes(REPLACEMENT) };
}

function decodeUtf8(bytes: Uint8Array): DecodedText {
  const text = UTF8_DECODER.decode(bytes);
  return { text, lossy: text.includes(REPLACEMENT) && !isValidUtf8(bytes) };
}

/** Tells U+FFFD that is really in the source apart from U+FFFD standing in for bad bytes. */
function isValidUtf8(bytes: Uint8Array): boolean {
  try {
    STRICT_UTF8_DECODER.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Format a byte slice as a short hex preview for warning messages.
 * Truncates long sequences so warnings stay readable.
 */
function bytesPreview(bytes: Uint8Array, max = 16): string {
  const slice = bytes.slice(0, max);
  const hex = Array.from(slice, (b) => b.toString(16).padStart(2, '0')).join(' ');
  return bytes.length > max ? `${hex} … (${bytes.length} bytes)` : hex;
}

/**
 * Internal representation of a directory entry.
 */
interface DirectoryEntry {
  tag: string;
  fieldLength: number;
  startingPosition: number;
}

function parseMarcRecord(buffer: Uint8Array, options: ParseOptions = {}): ParseResult {
  const strict = options.strict ?? false;
  const maxWarnings = options.maxWarnings ?? 100;
  const warnings: MarcWarning[] = [];

  // Validate minimum record length
  if (buffer.length < LEADER_LENGTH + 1) {
    // Leader + terminator
    const warning = createWarning('truncated_record', `Record too short: ${buffer.length} bytes`);
    if (strict) throw new Error(warning.message);
    warnings.push(warning);
    return { record: null, warnings };
  }

  // Parse leader
  const leader = decodeLeader(buffer);
  if (!validateLeader(leader, warnings, strict)) {
    if (strict || warnings.length >= maxWarnings) {
      return { record: null, warnings };
    }
  }

  // Extract record length from Leader positions 00-04
  const recordLength = parseInt(leader.substring(0, 5), 10);
  if (isNaN(recordLength) || recordLength > buffer.length) {
    const warning = createWarning(
      'invalid_leader',
      `Invalid record length in leader: ${leader.substring(0, 5)}`
    );
    if (strict) throw new Error(warning.message);
    warnings.push(warning);
    // Continue with actual buffer length
  } else if (recordLength < buffer.length) {
    // The leader is wrong: the record really ends at its terminator, which is
    // where the buffer ends. Cutting it at the declared length would drop fields.
    const warning = createWarning(
      'truncated_record',
      `Buffer is longer than the record length declared in the leader: ` +
        `leader says ${recordLength}, buffer is ${buffer.length} bytes. ` +
        `The whole record was read.`
    );
    if (strict) throw new Error(warning.message);
    warnings.push(warning);
  }

  // Extract base address from Leader positions 12-16
  const baseAddress = parseInt(leader.substring(12, 17), 10);
  if (isNaN(baseAddress)) {
    const warning = createWarning(
      'invalid_leader',
      `Invalid base address in leader: ${leader.substring(12, 17)}`
    );
    if (strict) throw new Error(warning.message);
    warnings.push(warning);
    return { record: null, warnings };
  }

  // Parse directory (starts at byte 24, ends at first FIELD_TERMINATOR)
  const directoryStart = LEADER_LENGTH;
  const directoryEnd = buffer.indexOf(FIELD_TERMINATOR, directoryStart);
  if (directoryEnd === -1) {
    const warning = createWarning('invalid_directory', 'Directory terminator not found');
    if (strict) throw new Error(warning.message);
    warnings.push(warning);
    return { record: null, warnings };
  }

  const directoryBytes = buffer.slice(directoryStart, directoryEnd);
  const directoryEntries = parseDirectory(directoryBytes, warnings, strict, maxWarnings);

  if (directoryEntries.length === 0) {
    const warning = createWarning('invalid_directory', 'No directory entries found');
    if (strict) throw new Error(warning.message);
    warnings.push(warning);
    return { record: null, warnings };
  }

  // Select decoder based on leader byte 9: ' ' = MARC8, 'a' = UTF-8
  const isMarc8 = leader[9] === ' ';
  if (leader[9] !== ' ' && leader[9] !== 'a') {
    const warning = createWarning(
      'invalid_leader',
      `Leader position 9 (encoding flag) is '${leader[9]}'; expected 'a' (UTF-8) or ' ' (MARC-8). Defaulting to UTF-8.`
    );
    if (strict) throw new Error(warning.message);
    warnings.push(warning);
  }

  // Problems that leave the record's structure intact, such as text that can't be
  // decoded, are collected apart from `warnings`: they never throw in strict mode,
  // and they must not count towards the maxWarnings limit that stops parsing, or
  // fields would be dropped.
  const notices: MarcWarning[] = [];

  // Parse fields using directory entries
  const fields = parseFields(
    buffer,
    directoryEntries,
    baseAddress,
    isMarc8 ? decodeMarc8 : decodeUtf8,
    warnings,
    notices,
    strict,
    maxWarnings
  );

  return {
    record: { leader, fields },
    warnings: [...warnings, ...notices.slice(0, Math.max(0, maxWarnings - warnings.length))],
  };
}

/** True for the bytes some exports put between records: line breaks, padding, and DOS EOF. */
function isBetweenRecords(byte: number): boolean {
  return (
    byte === 0x0a ||
    byte === 0x0d ||
    byte === 0x20 ||
    byte === 0x09 ||
    byte === 0x00 ||
    byte === DOS_END_OF_FILE
  );
}

/** The number held by `count` digits at `start`, or undefined if they aren't all digits. */
function readDigits(buffer: Uint8Array, start: number, count: number): number | undefined {
  let value = 0;
  for (let i = start; i < start + count; i++) {
    const digit = (buffer[i] ?? 0) - 0x30;
    if (digit < 0 || digit > 9) return undefined;
    value = value * 10 + digit;
  }
  return value;
}

/** True if a leader starts here: its base address points just past the end of a directory. */
function isLeaderAt(buffer: Uint8Array, start: number): boolean {
  const baseAddress = readDigits(buffer, start + BASE_ADDRESS_POSITION, BASE_ADDRESS_SIZE);
  return baseAddress !== undefined && buffer[start + baseAddress - 1] === FIELD_TERMINATOR;
}

/**
 * Skip the bytes between records, starting at `start`. Returns where the next
 * record begins, or `end` if nothing is left.
 */
function skipBetweenRecords(buffer: Uint8Array, start: number, end: number): number {
  let next = start;
  while (next < end && isBetweenRecords(buffer[next]!)) next++;
  if (next === start || next === end) return next;

  // A leader normally starts with its five-digit length. If that was left blank or
  // is damaged, its first bytes can look like padding, so go back to where the
  // leader really starts. No more than the bytes before its position 10 can be blank.
  if (readDigits(buffer, next, RECORD_LENGTH_SIZE) === undefined) {
    for (let i = next; i >= Math.max(start, next - 10); i--) {
      if (isLeaderAt(buffer, i)) return i;
    }
  }
  return next;
}

/** Split a stream at each record terminator, leaving out the bytes between records. */
function* splitRecords(buffer: Uint8Array): Generator<Uint8Array> {
  const hasByteOrderMark = buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  let position = hasByteOrderMark ? 3 : 0;

  while (position < buffer.length) {
    const terminator = buffer.indexOf(RECORD_TERMINATOR, position);
    // The last record may have no terminator.
    const end = terminator === -1 ? buffer.length : terminator + 1;
    const start = skipBetweenRecords(buffer, position, end);
    if (start < end) yield buffer.slice(start, end);
    position = end;
  }
}

/**
 * Parse a concatenated ISO2709 binary stream into an array of MARC records.
 *
 * Each record ends with 0x1D (RECORD_TERMINATOR). Line breaks, spaces and other
 * padding between records are skipped. Records that can't be parsed are left
 * out; use {@link parseMarcBinaryWithWarnings} to see them.
 *
 * @param buffer - Binary data containing one or more concatenated MARC records
 * @param options - Parsing options forwarded to the per-record parser
 * @returns Array of successfully parsed MARC records
 */
export function parseMarcBinary(buffer: Uint8Array, options?: ParseOptions): MarcRecord[] {
  const records: MarcRecord[] = [];
  for (const bytes of splitRecords(buffer)) {
    const { record } = parseMarcRecord(bytes, options);
    if (record) records.push(record);
  }
  return records;
}

/**
 * Parse a concatenated ISO2709 binary stream, returning per-record
 * parse results including any warnings.
 *
 * Unlike {@link parseMarcBinary}, records that fail to parse are
 * included in the results array (with `record: null`) so callers
 * can inspect their warnings.
 */
export function parseMarcBinaryWithWarnings(
  buffer: Uint8Array,
  options?: ParseOptions
): ParseBatchResult {
  const results: ParseResult[] = [];
  for (const bytes of splitRecords(buffer)) {
    results.push(parseMarcRecord(bytes, options));
  }
  return { results };
}

/**
 * Decode the leader from the buffer.
 */
function decodeLeader(buffer: Uint8Array): string {
  const leaderBytes = buffer.slice(0, LEADER_LENGTH);
  return UTF8_DECODER.decode(leaderBytes);
}

/**
 * Validate the leader and add warnings if needed.
 */
function validateLeader(leader: string, warnings: MarcWarning[], strict: boolean): boolean {
  if (leader.length !== LEADER_LENGTH) {
    const warning = createWarning(
      'invalid_leader',
      `Leader length is ${leader.length}, expected ${LEADER_LENGTH}`
    );
    if (strict) throw new Error(warning.message);
    warnings.push(warning);
    return false;
  }

  // Check indicator count (position 10) should be '2'
  if (leader[10] !== '2') {
    const warning = createWarning(
      'invalid_leader',
      `Leader position 10 (indicator count) is '${leader[10]}', expected '2'`
    );
    // This is a warning but not fatal, continue parsing
    warnings.push(warning);
  }

  // Check subfield code length (position 11) should be '2'
  if (leader[11] !== '2') {
    const warning = createWarning(
      'invalid_leader',
      `Leader position 11 (subfield code length) is '${leader[11]}', expected '2'`
    );
    // This is a warning but not fatal, continue parsing
    warnings.push(warning);
  }

  return true;
}

/**
 * Parse the directory section into entries.
 */
function parseDirectory(
  directoryBytes: Uint8Array,
  warnings: MarcWarning[],
  strict: boolean,
  maxWarnings: number
): DirectoryEntry[] {
  const entries: DirectoryEntry[] = [];

  for (let i = 0; i < directoryBytes.length; i += DIRECTORY_ENTRY_LENGTH) {
    if (warnings.length >= maxWarnings) {
      warnings.push(
        createWarning(
          'truncated_record',
          `Directory parsing halted after reaching maxWarnings limit (${maxWarnings}); ` +
            `remaining ${directoryBytes.length - i} bytes of directory not parsed.`
        )
      );
      break;
    }

    if (i + DIRECTORY_ENTRY_LENGTH > directoryBytes.length) {
      // Partial entry, skip
      break;
    }

    const entryBytes = directoryBytes.slice(i, i + DIRECTORY_ENTRY_LENGTH);
    const entryStr = UTF8_DECODER.decode(entryBytes);

    const tag = entryStr.substring(0, TAG_LENGTH);
    const fieldLengthStr = entryStr.substring(TAG_LENGTH, TAG_LENGTH + FIELD_LENGTH_SIZE);
    const startingPositionStr = entryStr.substring(
      TAG_LENGTH + FIELD_LENGTH_SIZE,
      DIRECTORY_ENTRY_LENGTH
    );

    const fieldLength = parseInt(fieldLengthStr, 10);
    const startingPosition = parseInt(startingPositionStr, 10);

    if (isNaN(fieldLength) || isNaN(startingPosition)) {
      const warning = createWarning(
        'invalid_directory',
        `Invalid directory entry for tag ${tag}: length=${fieldLengthStr}, position=${startingPositionStr}`
      );
      if (strict) throw new Error(warning.message);
      warnings.push(warning);
      continue;
    }

    entries.push({ tag, fieldLength, startingPosition });
  }

  return entries;
}

/**
 * Parse all fields using directory entries.
 */
function parseFields(
  buffer: Uint8Array,
  directoryEntries: DirectoryEntry[],
  baseAddress: number,
  decodeBytes: TextDecode,
  warnings: MarcWarning[],
  notices: MarcWarning[],
  strict: boolean,
  maxWarnings: number
): (ControlField | DataField)[] {
  const fields: (ControlField | DataField)[] = [];

  for (const entry of directoryEntries) {
    if (warnings.length >= maxWarnings) {
      warnings.push(
        createWarning(
          'truncated_record',
          `Field parsing halted after reaching maxWarnings limit (${maxWarnings}); ` +
            `not all directory entries were processed.`,
          undefined,
          entry.tag
        )
      );
      break;
    }

    const start = baseAddress + entry.startingPosition;
    const end = start + entry.fieldLength - 1; // -1 for field terminator

    // Bounds check
    if (start >= buffer.length || end > buffer.length) {
      const warning = createWarning(
        'invalid_field',
        `Field ${entry.tag} out of bounds: start=${start}, end=${end}, buffer length=${buffer.length}`,
        start,
        entry.tag
      );
      if (strict) throw new Error(warning.message);
      warnings.push(warning);
      continue;
    }

    // Verify the byte at `end` is actually the field terminator. If it isn't,
    // the directory's fieldLength was off or the record is malformed — emit a
    // warning and use the full declared span so we don't silently drop the
    // last real byte of data.
    let fieldBytes: Uint8Array;
    if (buffer[end] !== FIELD_TERMINATOR) {
      const warning = createWarning(
        'invalid_field',
        `Field ${entry.tag} does not end with a field terminator at byte ${end} ` +
          `(found 0x${(buffer[end] ?? 0).toString(16).padStart(2, '0')}); ` +
          `using the full declared length without stripping a terminator byte.`,
        start,
        entry.tag
      );
      if (strict) throw new Error(warning.message);
      warnings.push(warning);
      fieldBytes = buffer.slice(start, start + entry.fieldLength);
    } else {
      fieldBytes = buffer.slice(start, end);
    }

    // Control field (00X): no indicators, just data
    if (entry.tag.startsWith('00')) {
      try {
        const { text, lossy } = decodeBytes(fieldBytes);
        fields.push({ tag: entry.tag, data: text });
        if (lossy) notices.push(lossWarning(entry.tag, start, decodeBytes));
      } catch (error) {
        const warning = createWarning(
          'encoding_error',
          `Failed to decode control field ${entry.tag}: ` +
            `${error instanceof Error ? error.message : String(error)}. ` +
            `Raw bytes (hex): ${bytesPreview(fieldBytes)}.`,
          start,
          entry.tag
        );
        if (strict) throw new Error(warning.message);
        warnings.push(warning);
        // Preserve the field shape with a best-effort decode so callers retain
        // the record's structure rather than losing the field entirely.
        fields.push({ tag: entry.tag, data: bestEffortDecode(fieldBytes) });
      }
      continue;
    }

    // Data field (01X-9XX): indicators + subfields
    const firstDelimiter = fieldBytes.indexOf(SUBFIELD_DELIMITER);
    if (firstDelimiter === -1 && fieldBytes.length < INDICATOR_COUNT) {
      const warning = createWarning(
        'invalid_field',
        `Data field ${entry.tag} too short for indicators: ${fieldBytes.length} bytes`,
        start,
        entry.tag
      );
      if (strict) throw new Error(warning.message);
      warnings.push(warning);
      continue;
    }

    try {
      const { indicator1, indicator2, warning } = parseIndicators(
        fieldBytes,
        firstDelimiter,
        start,
        entry.tag
      );
      if (warning) {
        if (strict) throw new Error(warning.message);
        warnings.push(warning);
      }

      const { subfields, lossyCodes, hasEmpty } = parseSubfields(
        firstDelimiter === -1 ? new Uint8Array() : fieldBytes.slice(firstDelimiter),
        decodeBytes,
        entry.tag,
        warnings,
        strict,
        maxWarnings
      );
      if (lossyCodes.length > 0) {
        notices.push(lossWarning(entry.tag, start, decodeBytes, lossyCodes));
      }
      if (hasEmpty) {
        notices.push(
          createWarning(
            'invalid_field',
            `Field ${entry.tag} has a subfield delimiter with no subfield after it; it was skipped.`,
            start,
            entry.tag
          )
        );
      }

      fields.push({
        tag: entry.tag,
        indicator1,
        indicator2,
        subfields,
      });
    } catch (error) {
      const warning = createWarning(
        'invalid_field',
        `Failed to parse data field ${entry.tag}: ${error instanceof Error ? error.message : String(error)}`,
        start,
        entry.tag
      );
      if (strict) throw new Error(warning.message);
      warnings.push(warning);
    }
  }

  return fields;
}

/** Warning for a field (and the subfields, if any) whose text could not all be decoded. */
function lossWarning(
  tag: string,
  position: number,
  decodeBytes: TextDecode,
  codes: readonly string[] = []
): MarcWarning {
  const where = codes.length > 0 ? ` ${codes.map((code) => `$${code}`).join(', ')}` : '';
  const encoding = decodeBytes === decodeMarc8 ? 'MARC-8' : 'UTF-8';
  return createWarning(
    'encoding_error',
    `Field ${tag}${where} has text that could not be decoded from ${encoding}; ` +
      `it was replaced with U+FFFD.`,
    position,
    tag
  );
}

/**
 * Read the two indicators in front of the first subfield delimiter. If there are
 * more or fewer, the field's text is still good, so only the indicators are
 * replaced: a single one is kept as the first indicator, and the rest are blank.
 */
function parseIndicators(
  fieldBytes: Uint8Array,
  firstDelimiter: number,
  position: number,
  tag: string
): { indicator1: string; indicator2: string; warning?: MarcWarning } {
  const indicator1 = String.fromCharCode(fieldBytes[0] ?? 0);
  const indicator2 = String.fromCharCode(fieldBytes[1] ?? 0);

  if (firstDelimiter === INDICATOR_COUNT) return { indicator1, indicator2 };

  if (firstDelimiter === -1) {
    // Nothing but indicators is an empty field. Anything more has no place to go.
    const rest = fieldBytes.slice(INDICATOR_COUNT);
    if (rest.length === 0) return { indicator1, indicator2 };
    const warning = createWarning(
      'invalid_field',
      `Expected subfield delimiter in field ${tag}, which has none; its text was dropped. ` +
        `Raw bytes (hex): ${bytesPreview(rest)}.`,
      position,
      tag
    );
    return { indicator1, indicator2, warning };
  }

  const found = fieldBytes.slice(0, firstDelimiter);
  const warning = createWarning(
    'invalid_field',
    `Field ${tag} has ${found.length} indicator(s), expected ${INDICATOR_COUNT}; ` +
      `the missing or unclear ones were set to blank. ` +
      `Found (hex): ${found.length > 0 ? bytesPreview(found) : 'none'}.`,
    position,
    tag
  );
  return { indicator1: found.length === 1 ? indicator1 : ' ', indicator2: ' ', warning };
}

/**
 * Parse the subfields of a data field, from its first delimiter on. `lossyCodes`
 * lists the codes of subfields whose text could not all be decoded, and `hasEmpty`
 * tells whether a delimiter with nothing after it was skipped.
 */
function parseSubfields(
  subfieldBytes: Uint8Array,
  decodeBytes: TextDecode,
  tag: string,
  warnings: MarcWarning[],
  strict: boolean,
  maxWarnings: number
): { subfields: Subfield[]; lossyCodes: string[]; hasEmpty: boolean } {
  const subfields: Subfield[] = [];
  const lossyCodes: string[] = [];
  let hasEmpty = false;
  let i = 0;

  while (i < subfieldBytes.length) {
    if (warnings.length >= maxWarnings) {
      warnings.push(
        createWarning(
          'truncated_record',
          `Subfield parsing halted after reaching maxWarnings limit (${maxWarnings}) ` +
            `in field ${tag}; not all subfields were processed.`,
          undefined,
          tag
        )
      );
      break;
    }

    i++; // Skip delimiter

    if (i >= subfieldBytes.length || subfieldBytes[i] === SUBFIELD_DELIMITER) {
      hasEmpty = true;
      continue;
    }

    // Next byte is subfield code
    const code = String.fromCharCode(subfieldBytes[i] ?? 0);
    i++;

    // Value extends until next delimiter or end
    const valueStart = i;
    while (i < subfieldBytes.length && subfieldBytes[i] !== SUBFIELD_DELIMITER) {
      i++;
    }

    const valueBytes = subfieldBytes.slice(valueStart, i);
    try {
      const { text, lossy } = decodeBytes(valueBytes);
      subfields.push({ code, value: text });
      if (lossy && !lossyCodes.includes(code)) lossyCodes.push(code);
    } catch (error) {
      const warning = createWarning(
        'encoding_error',
        `Failed to decode subfield ${tag}$${code}: ` +
          `${error instanceof Error ? error.message : String(error)}. ` +
          `Raw bytes (hex): ${bytesPreview(valueBytes)}.`,
        undefined,
        tag
      );
      if (strict) throw new Error(warning.message);
      warnings.push(warning);
      // Preserve the subfield shape so callers don't lose data structure.
      subfields.push({ code, value: bestEffortDecode(valueBytes) });
    }
  }

  return { subfields, lossyCodes, hasEmpty };
}

/**
 * Create a warning object.
 */
function createWarning(
  type: MarcWarningType,
  message: string,
  position?: number,
  tag?: string
): MarcWarning {
  return { type, message, position, tag };
}
