/**
 * Deep cloning and equality checking for MARC records.
 */

import type { MarcRecord, ControlField, DataField } from './types.js';
import { isControlField } from './types.js';

/**
 * Create a deep clone of a MARC record.
 *
 * @param record - The MARC record to clone
 * @returns A new, independent copy of the record
 *
 * @example
 * ```typescript
 * const copy = cloneRecord(record);
 * // Modifying copy will not affect record
 * ```
 */
export function cloneRecord(record: MarcRecord): MarcRecord {
  // Optimized: Pre-allocate arrays for better performance
  const fields = new Array<ControlField | DataField>(record.fields.length);

  for (let i = 0; i < record.fields.length; i++) {
    const field = record.fields[i]!;

    if (isControlField(field)) {
      fields[i] = { tag: field.tag, data: field.data };
    } else {
      // Pre-allocate subfield array
      const subfields = new Array<{ code: string; value: string }>(field.subfields.length);
      for (let j = 0; j < field.subfields.length; j++) {
        const sf = field.subfields[j]!;
        subfields[j] = { code: sf.code, value: sf.value };
      }

      fields[i] = {
        tag: field.tag,
        indicator1: field.indicator1,
        indicator2: field.indicator2,
        subfields: subfields,
      };
    }
  }

  return { leader: record.leader, fields };
}

/**
 * Check if two MARC records are deeply equal.
 *
 * @param a - First record to compare
 * @param b - Second record to compare
 * @param ignoreFieldOrder - If true, records with same fields in different order are considered equal
 * @returns True if records are equal
 *
 * @example
 * ```typescript
 * if (recordsEqual(record1, record2)) {
 *   console.log('Records are identical');
 * }
 *
 * // Ignore field order
 * if (recordsEqual(record1, record2, true)) {
 *   console.log('Records have same content');
 * }
 * ```
 */
export function recordsEqual(a: MarcRecord, b: MarcRecord, ignoreFieldOrder = false): boolean {
  if (a.leader !== b.leader) return false;
  if (a.fields.length !== b.fields.length) return false;

  if (ignoreFieldOrder) {
    const keysA = a.fields.map(fieldKey).sort();
    const keysB = b.fields.map(fieldKey).sort();
    return keysA.every((key, i) => key === keysB[i]);
  }

  for (let i = 0; i < a.fields.length; i++) {
    if (!fieldsEqual(a.fields[i]!, b.fields[i]!)) return false;
  }

  return true;
}

/**
 * Check if two fields are equal.
 *
 * @param a - First field to compare
 * @param b - Second field to compare
 * @returns True if fields are equal
 *
 * @example
 * ```typescript
 * const field1 = getField(record1, '245');
 * const field2 = getField(record2, '245');
 * if (field1 && field2 && fieldsEqual(field1, field2)) {
 *   console.log('Title fields are identical');
 * }
 * ```
 */
export function fieldsEqual(a: ControlField | DataField, b: ControlField | DataField): boolean {
  if (a.tag !== b.tag) return false;

  if (isControlField(a) && isControlField(b)) {
    return a.data === b.data;
  }

  if (!isControlField(a) && !isControlField(b)) {
    if (a.indicator1 !== b.indicator1 || a.indicator2 !== b.indicator2) return false;
    if (a.subfields.length !== b.subfields.length) return false;

    for (let i = 0; i < a.subfields.length; i++) {
      const sfA = a.subfields[i];
      const sfB = b.subfields[i];
      if (!sfA || !sfB) return false;
      if (sfA.code !== sfB.code || sfA.value !== sfB.value) {
        return false;
      }
    }

    return true;
  }

  return false; // One is control field, other is data field
}

/** A string that is the same for two fields exactly when {@link fieldsEqual} is true. */
function fieldKey(field: ControlField | DataField): string {
  return JSON.stringify(
    isControlField(field)
      ? [field.tag, field.data]
      : [
          field.tag,
          field.indicator1,
          field.indicator2,
          field.subfields.map((sf) => [sf.code, sf.value]),
        ]
  );
}
