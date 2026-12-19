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
