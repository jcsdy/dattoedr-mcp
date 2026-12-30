/**
 * Keeps stored credentials out of results. The Datto EDR API can return scan credentials,
 * integration keys and API tokens to a token with enough access, so fields whose name says they
 * hold a secret are hidden, and filters can't be used to guess their values. A secret under an
 * ordinary name, or typed into free text, can't be recognised.
 */
const SECRET_FIELD = /(password|passwd|passphrase|secret|token|api_?key|private_?key|credentials?)$/i;
const TOKEN_IN_TEXT = /(access_token["'\\]*\s*[=:]\s*["'\\]*)[\w-]+/gi;
const HIDDEN = "[hidden]";

/** API models that hold secrets. The raw request tool refuses them. */
export const SECRET_MODEL = /credential|token|password|secret|api_?key|globalvariable/i;

export function hideSecrets(value: unknown): unknown {
  if (typeof value === "string") return value.replace(TOKEN_IN_TEXT, `$1${HIDDEN}`);
  if (Array.isArray(value)) return value.map(hideSecrets);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => {
      const isValue = (typeof child === "string" && child !== "") || typeof child === "number";
      return [key, isValue && SECRET_FIELD.test(key) ? HIDDEN : hideSecrets(child)];
    })
  );
}

/** Throws if a query filters on a secret field, or joins in related records with "include". */
export function assertSafeQuery(value: unknown): void {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    const name = key.split(/[.[\]]/).filter(Boolean);
    if (name.includes("include")) throw new Error('"include" is not supported. Query the related model on its own.');
    if (name.some(part => SECRET_FIELD.test(part))) throw new Error(`Filtering on "${key}" is not allowed: it holds a secret.`);
    assertSafeQuery(child);
  }
}
