import { startAppServerPeer, type AppServerPeer } from "./app-server-peer.js";
import { buildCodexEnvironment } from "./environment.js";
import { codexProtocolError } from "./errors.js";
import { gptModelLineVersion, isModelLine, selectLatestStable } from "../review/model-lines.js";
import { getCodexExecutable } from "./runtime.js";
import { isBoolean, isRecord, isText, type CodexJsonObject, type CodexJsonValue } from "./types.js";
import packageJson from "../../package.json" with { type: "json" };

export type CodexModelAvailability =
  | "available"
  | "not-advertised"
  | "ambiguous"
  | "not-chatgpt"
  | "unverified";
export type ModelListParams = { includeHidden: boolean; limit: 100; cursor?: string };
type RequestModelList = (params: ModelListParams) => Promise<CodexJsonValue | undefined>;

type CodexAliasResolution =
  | { kind: "resolved"; model: string; entry: CodexJsonObject }
  | { kind: "unavailable" | "ambiguous" };

export function formatMissingCodexModelWarning(model: string): string {
  if (isModelLine(model)) {
    return `Codex cannot resolve model alias "${model}" for this CLI and ChatGPT account. Choose an explicit model ID with \`codex\` and \`/model\`.`;
  }
  return `Codex does not advertise model "${model}" for this CLI and ChatGPT account. Reviews may fail. Update Codex or open \`codex\` and run \`/model\` to choose an available model.`;
}

export function formatAmbiguousCodexModelWarning(model: string): string {
  return `Codex model alias "${model}" has ambiguous matches. Choose an explicit model ID with \`codex\` and \`/model\`.`;
}

export async function findCodexModel(
  model: string,
  requestModelList: RequestModelList,
): Promise<CodexJsonObject | null> {
  for await (const page of codexModelPages(true, requestModelList)) {
    const selected = page.find(
      (entry) => isRecord(entry) && (entry["id"] === model || entry["model"] === model),
    );
    if (isRecord(selected)) return selected;
  }
  return null;
}

/** Resolve a line using only visible models from every page of this account's catalog. */
export async function resolveCodexModelAlias(
  alias: string,
  requestModelList: RequestModelList,
): Promise<CodexAliasResolution> {
  let native: CodexJsonObject | undefined;
  let nativeAmbiguous = false;
  const candidates: Array<{ id: string; version: bigint[]; entry: CodexJsonObject }> = [];
  for await (const page of codexModelPages(false, requestModelList)) {
    for (const entry of page) {
      if (!isRecord(entry) || !isText(entry["model"]) || !isBoolean(entry["hidden"])) {
        throw codexProtocolError("model/list model or visibility");
      }
      if (entry["hidden"]) continue;
      const model = entry["model"];
      if (model === alias || entry["id"] === alias) {
        if (native !== undefined && native["model"] !== model) nativeAmbiguous = true;
        native = entry;
        continue;
      }
      const version = gptModelLineVersion(model, alias);
      if (version === null) continue;
      candidates.push({ id: model, version, entry });
    }
  }
  if (nativeAmbiguous) return { kind: "ambiguous" };
  if (native !== undefined) return { kind: "resolved", model: alias, entry: native };
  const latest = selectLatestStable(candidates);
  if (latest.kind !== "selected") return latest;
  return { kind: "resolved", model: latest.candidate.id, entry: latest.candidate.entry };
}

async function* codexModelPages(
  includeHidden: boolean,
  requestModelList: RequestModelList,
): AsyncGenerator<CodexJsonValue[]> {
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  while (true) {
    const params: ModelListParams =
      cursor === undefined ? { includeHidden, limit: 100 } : { includeHidden, limit: 100, cursor };
    const response = await requestModelList(params);
    if (!isRecord(response) || !Array.isArray(response["data"])) {
      throw codexProtocolError("model/list.data");
    }
    yield response["data"];
    const nextCursor = response["nextCursor"];
    if (nextCursor === null) return;
    if (!isText(nextCursor) || nextCursor === "" || seenCursors.has(nextCursor)) {
      throw codexProtocolError("model/list.nextCursor");
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
}

/** Check the current account's model catalog without starting a model turn. */
export async function inspectCodexModelAvailability(
  model: string,
): Promise<CodexModelAvailability> {
  let peer: AppServerPeer | undefined;
  try {
    peer = startAppServerPeer({
      executable: getCodexExecutable(),
      args: ["app-server", "--stdio"],
      env: buildCodexEnvironment(),
      extendEnv: false,
    });
    const signal = AbortSignal.timeout(2_500);
    await peer.request(
      "initialize",
      {
        clientInfo: { name: "diffowl", title: "DiffOwl", version: packageJson.version },
        capabilities: null,
      },
      { signal },
    );
    peer.notify("initialized");
    const account = await peer.request("account/read", { refreshToken: false }, { signal });
    const accountValue = isRecord(account) ? account["account"] : undefined;
    if (accountValue === null) return "not-chatgpt";
    if (!isRecord(accountValue) || !isText(accountValue["type"])) return "unverified";
    if (accountValue["type"] !== "chatgpt") return "not-chatgpt";

    const activePeer = peer;
    const requestModelList: RequestModelList = (params) =>
      activePeer.request("model/list", params, { signal });
    if (isModelLine(model)) {
      const resolution = await resolveCodexModelAlias(model, requestModelList);
      if (resolution.kind === "ambiguous") return "ambiguous";
      return resolution.kind === "resolved" ? "available" : "not-advertised";
    }
    const selected = await findCodexModel(model, requestModelList);
    return selected === null ? "not-advertised" : "available";
  } catch {
    return "unverified";
  } finally {
    await peer?.close().catch(() => undefined);
  }
}
