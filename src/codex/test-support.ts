import { readFile } from "node:fs/promises";
import { z } from "zod";

const RequestLogEntrySchema = z.object({
  method: z.string(),
  params: z
    .object({
      includeHidden: z.boolean().optional(),
      limit: z.number().optional(),
      cursor: z.string().optional(),
      model: z.string().optional(),
      effort: z.string().optional(),
    })
    .strict(),
});

export async function readCodexRequestLog(path: string) {
  return (await readFile(path, "utf8"))
    .trim()
    .split("\n")
    .map((line) => {
      const entry: unknown = JSON.parse(line);
      return RequestLogEntrySchema.parse(entry);
    });
}

/** The PID of a `hang-generate` fixture that has started to hang, or undefined until then. */
export async function readHungGenerator(commandLog: string): Promise<number | undefined> {
  const pid = /^ready (\d+)$/m.exec(await readFile(commandLog, "utf8"))?.[1];
  return pid === undefined ? undefined : Number(pid);
}
