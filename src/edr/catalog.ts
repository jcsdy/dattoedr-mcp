/**
 * The instance's own API description (/explorer/swagger.json). Datto doesn't publish a reference,
 * and names differ between versions, so this is how field names and newer models are looked up.
 */
import { edrRequest } from "./client.js";

interface Swagger {
  paths?: Record<string, Record<string, unknown>>;
  definitions?: Record<string, { properties?: Record<string, { type?: string; format?: string }> }>;
}

export interface Catalog {
  models: string[];
  /** Paths and their HTTP methods. */
  paths: Record<string, string[]>;
  definitions: NonNullable<Swagger["definitions"]>;
}

const CACHE_MS = 10 * 60_000;
let cached: { expires: number; catalog: Catalog } | undefined;

export const modelOf = (path: string) => path.replace(/^\/+/, "").split("/")[0];

export async function getCatalog(signal?: AbortSignal): Promise<Catalog> {
  if (cached && cached.expires > Date.now()) return cached.catalog;
  const swagger = await edrRequest<Swagger>({ path: "/explorer/swagger.json", signal });
  const paths = Object.fromEntries(
    Object.entries(swagger?.paths ?? {}).map(([path, methods]) => [
      path,
      Object.keys(methods)
        .filter(m => m !== "parameters")
        .map(m => m.toUpperCase())
    ])
  );
  const catalog: Catalog = {
    models: [...new Set(Object.keys(paths).map(modelOf))].filter(Boolean).sort((a, b) => a.localeCompare(b)),
    paths,
    definitions: swagger?.definitions ?? {}
  };
  if (catalog.models.length === 0) throw new Error("Datto EDR's API description lists no models.");
  cached = { expires: Date.now() + CACHE_MS, catalog };
  return catalog;
}

/** Finds the path name of a model that is documented nowhere else, e.g. Organizations or Organization. */
export async function resolveModel(name: string, signal?: AbortSignal): Promise<string> {
  const { models } = await getCatalog(signal);
  const wanted = name.toLowerCase();
  const found = [`${wanted}s`, wanted].map(n => models.find(m => m.toLowerCase() === n)).find(Boolean);
  if (found) return found;
  const related = models.filter(m => m.toLowerCase().includes(wanted));
  throw new Error(
    `This Datto EDR instance has no ${name} endpoint. ` +
      (related.length > 0
        ? `Related models: ${related.join(", ")}. Read them with datto_edr_raw_request.`
        : "List what it does have with datto_edr_list_api_models.")
  );
}
