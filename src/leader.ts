/**
 * Leader helpers shared by the serializers.
 */

/**
 * The leader for a record written as Unicode text (XML or JSON). Records read from
 * MARC-8 are already decoded, but their leader still has the MARC-8 flag (a blank)
 * at position 9, which would make other software decode the text a second time.
 */
export function unicodeLeader(leader: string): string {
  return leader[9] === ' ' ? `${leader.slice(0, 9)}a${leader.slice(10)}` : leader;
}
