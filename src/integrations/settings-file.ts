import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";

export const JsonValueSchema = z.json();
export const JsonObjectSchema = z.record(z.string(), JsonValueSchema);
export const JsonArraySchema = z.array(JsonValueSchema);

export type JsonValue = z.output<typeof JsonValueSchema>;
export type JsonObject = z.output<typeof JsonObjectSchema>;
export type JsonArray = z.output<typeof JsonArraySchema>;

export class AgentSettingsError extends Error {
  override name = "AgentSettingsError";
}

/** Read a user-owned JSON settings file. A missing file is empty; a malformed one is an error. */
export async function readSettings(settingsPath: string): Promise<JsonObject> {
  let content: string | null;
  try {
    content = await readOptionalFile(settingsPath);
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    throw new AgentSettingsError(`Could not read ${settingsPath}: ${failure.message}`);
  }
  if (content === null) return {};

  let value: JsonValue;
  try {
    value = JSON.parse(content);
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    throw new AgentSettingsError(`Could not parse ${settingsPath}: ${failure.message}`);
  }
  const parsed = JsonObjectSchema.safeParse(value);
  if (!parsed.success) {
    throw new AgentSettingsError(`Expected a JSON object in ${settingsPath}.`);
  }
  return parsed.data;
}

/** The object at `key`, created when missing. Changes to it change `parent`. */
export function childObject(parent: JsonObject, key: string, path: string): JsonObject {
  const parsed = JsonObjectSchema.safeParse(parent[key] === undefined ? {} : parent[key]);
  if (!parsed.success)
    throw new AgentSettingsError(`Expected "${key}" to be an object in ${path}.`);
  parent[key] = parsed.data;
  return parsed.data;
}

/** The array at `key`, created when missing. Changes to it change `parent`. */
export function childArray(parent: JsonObject, key: string, path: string): JsonArray {
  const parsed = JsonArraySchema.safeParse(parent[key] === undefined ? [] : parent[key]);
  if (!parsed.success) throw new AgentSettingsError(`Expected "${key}" to be an array in ${path}.`);
  parent[key] = parsed.data;
  return parsed.data;
}

export async function writeSettings(path: string, settings: JsonObject): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, `${JSON.stringify(settings, null, 2)}\n`);
}

/**
 * These files are user-owned and hand-edited, and installers rewrite them wholesale. Writing in
 * place truncates first, so an interrupted write — a crash, a full disk, a killed terminal —
 * leaves the user with a truncated or empty file rather than the one they wrote. Renaming over the
 * target is atomic on POSIX, so a reader sees either the old file or the new one.
 *
 * The temp file is deliberately a sibling: rename is only atomic within a filesystem, and a temp
 * directory can be on a different one.
 */
export async function writeFileAtomic(path: string, content: string): Promise<void> {
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tempPath, content, "utf-8");
  try {
    await rename(tempPath, path);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

export async function readOptionalFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf-8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}
