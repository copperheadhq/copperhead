/**
 * The text every version 2 manifest writer writes (design D19): `parts
 * import` and `draft_bom` both go through here, so a re-save moves no line
 * that did not change. A version 1 manifest, or text that is not one, comes
 * back untouched.
 */

import { fieldsOf, inferCategory, isCategory } from './categories.js';
import { formatManifestJson, refPrefix } from './manifest.js';

export const formatManifest = (json: string): string =>
  formatManifestJson(json, (e) => {
    const stated = typeof e.category === 'string' ? e.category.trim().toLowerCase() : '';
    const category = isCategory(stated) ? stated : inferCategory(refPrefix(String(e.ref).trim()));
    return category ? fieldsOf(category).map((f) => f.name) : [];
  });
