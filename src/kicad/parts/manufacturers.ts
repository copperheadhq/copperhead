/**
 * Who makes a part, and which part an MPN names (change
 * add-structured-part-specs, design D14, D15). Names are compared through one
 * alias table and always written as the user wrote them; a maker the table
 * does not know is compared as written and is never a finding, since a table
 * that blocked on its own gaps would teach people to misspell into it.
 */

import type { PartIdentity } from '../bom-export.js';

/** Canonical maker → other names and acquired brands sold under it. */
const MAKERS: Readonly<Record<string, readonly string[]>> = {
  'Texas Instruments': ['TI', 'National Semiconductor', 'Burr-Brown'],
  'Analog Devices': ['ADI', 'Analog Devices Inc', 'Linear Technology', 'LTC', 'Maxim Integrated', 'Maxim', 'Maxim Integrated Products', 'Analog Devices Inc/Maxim Integrated', 'Dallas Semiconductor'],
  onsemi: ['ON Semiconductor', 'ON Semi', 'Fairchild', 'Fairchild Semiconductor'],
  'Microchip Technology': ['Microchip', 'Atmel', 'Micrel', 'Microsemi', 'SMSC'],
  'Infineon Technologies': ['Infineon', 'International Rectifier', 'IR', 'Cypress', 'Cypress Semiconductor'],
  STMicroelectronics: ['ST', 'STM'],
  Nexperia: ['Nexperia USA'],
  'NXP Semiconductors': ['NXP', 'NXP USA', 'Freescale', 'Freescale Semiconductor'],
  'Diodes Incorporated': ['Diodes', 'Diodes Inc', 'Zetex', 'Pericom'],
  'Renesas Electronics': ['Renesas', 'Intersil', 'IDT', 'Integrated Device Technology', 'Dialog Semiconductor', 'Dialog'],
  Yageo: ['YAGEO Corp', 'YAGEO Group'],
  'Murata Electronics': ['Murata', 'Murata Manufacturing'],
  'Samsung Electro-Mechanics': ['Samsung', 'SEMCO'],
  TDK: ['TDK Corporation', 'EPCOS'],
  'Taiyo Yuden': [],
  KEMET: ['Kemet Electronics'],
  Vishay: ['Vishay Dale', 'Vishay Intertechnology', 'Vishay Siliconix', 'Siliconix', 'Vishay General Semiconductor'],
  Panasonic: ['Panasonic Electronic Components'],
  'Würth Elektronik': ['Wurth Elektronik', 'Wurth', 'Würth'],
  'Espressif Systems': ['Espressif'],
  Littelfuse: ['Littelfuse Inc'],
  Bourns: ['Bourns Inc'],
  'UNI-ROYAL': ['UniOhm', 'Uniroyal', 'Uniroyal Elec'],
};

/** Case, accents, punctuation and a trailing company form carry no identity. */
const fold = (s: string): string =>
  s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\./g, '')
    .replace(/,/g, ' ')
    .trim()
    // "Co., Ltd." is two of them
    .replace(/(\s+(incorporated|inc|corporation|corp|coltd|co|company|ltd|limited|llc|gmbh|ag|nv|sa|plc))+$/, '')
    .replace(/[^\p{L}\p{N}]/gu, '');

const BY_NAME: ReadonlyMap<string, string> = new Map(Object.entries(MAKERS).flatMap(([canon, names]) => [canon, ...names].map((n) => [fold(n), canon] as const)));

/** The canonical maker of a name, or the name as written when the table does not know it. */
/** The whole table, canonical name to its other names: an input of the verification policy digest. */
export const manufacturerTable = (): Readonly<Record<string, readonly string[]>> => MAKERS;

export const canonicalManufacturer = (name: string): string => BY_NAME.get(fold(name)) ?? name.trim();

/**
 * Every name the maker of `name` goes by: its canonical name and the aliases
 * and brands the table lists, or just `name` when the table does not know it.
 * The supplier and web checks (add-part-verification) look for these on a page.
 */
export function manufacturerNames(name: string): string[] {
  const canon = canonicalManufacturer(name);
  const listed = MAKERS[canon];
  return listed ? [canon, ...listed] : [name.trim()];
}

/** One maker, whatever the spelling or the brand it bought. */
export const sameManufacturer = (a: string, b: string): boolean => manufacturerKey(a) === manufacturerKey(b);
export const manufacturerKey = (name: string): string => fold(canonicalManufacturer(name)) || name.trim().toLowerCase();

/**
 * An MPN as a part identity: NFKC, no whitespace, uppercase. It never folds
 * `O`/`0` or `I`/`1` and never strips a suffix: both tell real parts apart
 * (`TPS2829DBVR` is packaging, `TPD4E001R` is a pinout), so no rule is safe.
 * Everything that groups or compares parts by MPN uses this one key.
 */
export const mpnKey = (mpn: string): string => mpn.normalize('NFKC').replace(/\s+/g, '').toUpperCase();

/** A key under which MPNs that only look alike are equal: for a warning, never for identity. */
export const lookalikeKey = (mpn: string): string => mpnKey(mpn).replace(/O/g, '0').replace(/[IL]/g, '1');

/** How a version 2 manifest tells parts apart: what its exports group order lines by. */
export const PART_IDENTITY: PartIdentity = { mpn: mpnKey, maker: manufacturerKey };
