import { requestWithUi } from "@/api/requestWithUi";
import { isHttpError } from "@/platform/http/errors";

export interface RoleAssociation { name: string; file: string; key: string; found: boolean; }

const opts = { showLoader: false, suppressErrorMessage: true };
const validFile = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256;

async function roleKey(name: string, file: string): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([name, file]));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return "role-" + Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function readRoleInventory(signal?: AbortSignal): Promise<RoleAssociation[]> {
  const [mapping, listing] = await Promise.all([
    requestWithUi<unknown>({ url: "/admin_api/agents/map", signal }, opts),
    requestWithUi<unknown>({ url: "/admin_api/agents", signal }, opts),
  ]);
  if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) throw Error("invalid role mapping");
  const files: unknown = Array.isArray(listing) ? listing : (listing && typeof listing === "object" ? (listing as { files?: unknown }).files : undefined);
  if (!Array.isArray(files) || !files.every(validFile)) throw Error("invalid role file list");
  const fileSet = new Set(files);
  return Promise.all(Object.entries(mapping).map(async ([name, file]) => {
    if (!name.trim() || name.length > 256 || !validFile(file)) throw Error("invalid role association");
    return { name, file, key: await roleKey(name, file), found: fileSet.has(file) };
  }));
}

export function classifyRoleRead(error: unknown): "forbidden" | "uncollected" | "error" {
  if (isHttpError(error) && (error.status === 401 || error.status === 403)) return "forbidden";
  if (isHttpError(error) && error.status === 501) return "uncollected";
  return "error";
}
