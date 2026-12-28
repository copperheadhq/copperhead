/**
 * KiCad keeps some characters out of a name by writing them as a word in braces: the "/" in the label
 * `VPP/MCLR` is stored as `VPP{slash}MCLR`, because "/" separates the parts of a sheet path. KiCad turns
 * the words back into characters when it names a net, and `kicad-cli sch export netlist` writes
 * `VPP/MCLR` for the stored label. This is the same table, so a lookup shows, and matches, the name
 * the person who drew the schematic typed.
 *
 * Checked against `kicad-cli` 10.0.8: exactly these fourteen words are turned back, and only in lower
 * case. `{semicolon}`, `{amp}`, an unknown word (`{foo}`), `{SLASH}`, the overbar notation `~{RST}`, the
 * subscript `IO_{2}` and an unfinished `A{slash` stay as written; `A{{slash}}B` is `A{/}B`. `{return}`
 * (a line break) is dropped from the netlist name, so it is here too.
 *
 * Only the names of nets are written this way. KiCad does not decode a pin name (`A{slash}B` stays that in
 * the netlist), so a pin name is never run through this.
 */
const ESCAPES = new Map<string, string>([
  ['slash', '/'],
  ['backslash', '\\'],
  ['dblquote', '"'],
  ['quote', "'"],
  ['brace', '{'],
  ['colon', ':'],
  ['comma', ','],
  ['lt', '<'],
  ['gt', '>'],
  ['bar', '|'],
  ['space', ' '],
  ['dollar', '$'],
  ['tab', '\t'],
  ['return', ''],
]);

/** The name as KiCad shows it: `VPP{slash}MCLR` is `VPP/MCLR`. A name with no escape is returned as it is. */
export function unescapeNetName(name: string): string {
  return name.replace(/\{([a-z]+)\}/g, (whole, word: string) => ESCAPES.get(word) ?? whole);
}
