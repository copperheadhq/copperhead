/**
 * Write-time secret redaction for transcripts and summaries (AC-4.1), and the
 * fail-closed scan for evidence and committed files (add-part-verification D14).
 * Patterns are deliberately broad: losing a few characters of log fidelity
 * beats leaking a key.
 */
const PATTERNS: RegExp[] = [
  // At the start of a token any sk- run is a key. Glued to a word it is a key
  // only when it is long and holds a digit, as generated keys do: otherwise
  // "mask-defined", "risk-free" and "task-P" lost their tails, which also
  // broke review quotations that must survive verbatim, while a key printed
  // as "vsk-..." must still go.
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]+|sk-(?=[A-Za-z_-]*[0-9])[A-Za-z0-9_-]{16,}/g,
  // Auth schemes are case-insensitive (RFC 7235 §2.1), and the token charset has
  // to include base64's +, / and = or the match stops at the first one and the
  // tail of the secret gets written out verbatim.
  /Bearer\s+[A-Za-z0-9._+/=-]{16,}/gi,
  // Registry and forge tokens: a transcript that quotes a publish command or a
  // failing CI log can carry these just as easily as a model API key.
  // npm also issues UUID-shaped tokens, so the charset allows dashes.
  /npm_[A-Za-z0-9-]{36,}/g,
  /gh[pousr]_[A-Za-z0-9]{36,}/g,
  /github_pat_[A-Za-z0-9_]{22,}/g,
  // Gemini and Groq keys: same idea as sk- above, just a different prefix.
  // Real keys are AIza + 35 chars, but AIzaSy (the common fifth/sixth pair)
  // isn't the only prefix Google issues - match on AIza alone so other
  // Google keys aren't left unredacted.
  /AIza[A-Za-z0-9_-]{20,}/g,
  /gsk_[A-Za-z0-9]{20,}/g,
];

/**
 * Credential env vars whose names the suffix rule below misses (an `_ID` is a
 * credential too when the source signs with it), plus the provider keys, so the
 * literal value of each is a secret wherever it appears (add-part-verification
 * D14, shared with add-part-research-tools D9).
 */
export const CREDENTIAL_ENV_NAMES: readonly string[] = [
  'LCSC_API_KEY',
  'LCSC_API_SECRET',
  'JLCPCB_APP_ID',
  'JLCPCB_ACCESS_KEY',
  'JLCPCB_SECRET_KEY',
  'DIGIKEY_CLIENT_ID',
  'DIGIKEY_CLIENT_SECRET',
  'NEXAR_CLIENT_ID',
  'NEXAR_CLIENT_SECRET',
  'BRAVE_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
];

/** Any env var whose name ends like this holds a secret. */
const SECRET_NAME = /_(KEY|SECRET|TOKEN)$/i;

/**
 * Values shorter than this are not treated as secrets by value: `FOO_TOKEN=1`
 * or `X_KEY=true` would otherwise blank every `1` or `true` in a transcript and
 * refuse every page that contains the word. Real credentials are far longer.
 */
export const MIN_SECRET_VALUE_LENGTH = 8;

/**
 * The literal secret values in `env`: every var named `*_KEY`, `*_SECRET` or
 * `*_TOKEN`, every name in CREDENTIAL_ENV_NAMES, and every name in `extraNames`
 * (the credentials a configured source or provider names). Longest first, so a
 * value that contains another is replaced whole.
 */
export function secretValues(
  env: NodeJS.ProcessEnv = process.env,
  extraNames: readonly string[] = [],
): string[] {
  const named = new Set([...CREDENTIAL_ENV_NAMES, ...extraNames]);
  const values = new Set<string>();
  for (const [name, raw] of Object.entries(env)) {
    if (!raw || !(SECRET_NAME.test(name) || named.has(name))) continue;
    const value = raw.trim();
    if (value.length >= MIN_SECRET_VALUE_LENGTH) values.add(value);
  }
  return [...values].sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
}

/**
 * Replace every secret in `text` with a marker: the patterns above, then the
 * literal values (by default those of the current environment). For local,
 * gitignored prose only (transcripts, run summaries); anything committed or
 * stored byte-for-byte goes through assertNoSecret instead.
 */
export function redactSecrets(text: string, values: readonly string[] = secretValues()): string {
  let out = text;
  for (const re of PATTERNS) out = out.replace(re, '[REDACTED]');
  for (const value of values) {
    for (const form of valueForms(value)) if (out.includes(form)) out = out.split(form).join('[REDACTED]');
  }
  return out;
}

/** A value as written raw and as it appears inside a JSON string (a transcript line is JSON). */
function valueForms(value: string): string[] {
  const escaped = JSON.stringify(value).slice(1, -1);
  return escaped === value ? [value] : [value, escaped];
}

/**
 * The patterns a fail-closed write refuses on. They are the patterns above with
 * the bare `sk-` alternative left out: third-party bytes (a fetched page, a
 * supplier response) carry `sk-SK` locale tags and words like `sk-hynix`, and a
 * refusal there would block the page rather than lose a few log characters. A
 * generated key is still caught: it is long and holds a digit.
 */
const STRICT_PATTERNS: RegExp[] = [
  /sk-(?=[A-Za-z_-]*[0-9])[A-Za-z0-9_-]{16,}/,
  /Bearer\s+[A-Za-z0-9._+/=-]{16,}/i,
  /npm_[A-Za-z0-9-]{36,}/,
  /gh[pousr]_[A-Za-z0-9]{36,}/,
  /github_pat_[A-Za-z0-9_]{22,}/,
  /AIza[A-Za-z0-9_-]{20,}/,
  /gsk_[A-Za-z0-9]{20,}/,
];

/** A write was refused because the bytes held a secret (D14: fail closed). */
export class SecretRefusedError extends Error {
  constructor(
    readonly where: string,
    readonly kind: 'pattern' | 'value',
  ) {
    super(
      `refused to write ${where}: it contains ${kind === 'value' ? 'the value of a configured credential' : 'something shaped like a secret key or token'}. Nothing was written.`,
    );
    this.name = 'SecretRefusedError';
  }
}

/** Which kind of secret `data` holds, or null. Bytes are read one byte per char, so no pattern is lost to decoding. */
export function findSecret(
  data: string | Uint8Array,
  values: readonly string[] = secretValues(),
): 'pattern' | 'value' | null {
  const text = typeof data === 'string' ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('latin1');
  const bytes = typeof data === 'string' ? null : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  for (const value of values) {
    for (const form of valueForms(value)) {
      if (bytes ? bytes.includes(Buffer.from(form, 'utf8')) : text.includes(form)) return 'value';
    }
  }
  for (const re of STRICT_PATTERNS) if (re.test(text)) return 'pattern';
  return null;
}

/**
 * Refuse a write of `data` to `where` when it holds a secret. For evidence
 * objects, index lines, the verification record and every committed file:
 * evidence must stay byte-for-byte or its hash breaks, so it cannot be
 * redacted, and a committed file becomes public, so refusing is the safe side.
 */
export function assertNoSecret(
  data: string | Uint8Array,
  where: string,
  values: readonly string[] = secretValues(),
): void {
  const kind = findSecret(data, values);
  if (kind) throw new SecretRefusedError(where, kind);
}
