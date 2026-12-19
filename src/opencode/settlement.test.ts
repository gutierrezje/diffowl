import { afterEach, describe, expect, it, vi } from "vitest";
import { extractSessionMessageResult, normalizeOpenCodeEvent } from "./client.js";
import { createReviewSettlementCoordinator, type ReconciliationResult } from "./settlement.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("createReviewSettlementCoordinator", () => {
  it.each([{ messageId: "repair", model: "new/model" }, { messageId: "repair" }])(
    "attributes a reconciled repair only to its accepted message %j",
    async (source) => {
      vi.useFakeTimers();
      const outcome = deferred<string>();
      const resolve = vi.fn(outcome.resolve);
      const text = 'FINAL_REVIEW_JSON\n{"summary":"repair","findings":[]}';
      const coordinator = createCoordinator(outcome, {
        resolve,
        reconcile: async () => ({ kind: "text", text, ...source }),
      });
      coordinator.acceptAssistantMessage({
        text: "earlier partial response",
        error: undefined,
        messageId: "old",
        model: "old/model",
      });
      await vi.advanceTimersByTimeAsync(1000);
      await expect(outcome.promise).resolves.toBe(text);
      expect(resolve).toHaveBeenCalledWith(text, source);
    },
  );

  it.each(["stream", "poll"])(
    "remembers a tool step identified by the %s across channels",
    async (channel) => {
      vi.useFakeTimers();
      const outcome = deferred<string>();
      const toolText = 'FINAL_REVIEW_JSON\n{"summary":"TOOL","findings":[]}';
      const finalText = 'FINAL_REVIEW_JSON\n{"summary":"FINAL","findings":[]}';
      const snapshot = deferred<ReconciliationResult>();
      const coordinator = createCoordinator(outcome, { reconcile: () => snapshot.promise });
      await vi.advanceTimersByTimeAsync(1000);
      if (channel === "stream") {
        coordinator.acceptAssistantMessage({
          messageId: "step",
          intermediate: true,
          text: undefined,
          error: undefined,
        });
      }
      const info = { role: "assistant", id: "step", parentID: "prompt" };
      snapshot.resolve(
        extractSessionMessageResult(
          {
            data: [
              {
                info: channel === "poll" ? { ...info, finish: "tool-calls" } : info,
                parts: [{ type: "text", text: toolText }],
              },
            ],
          },
          { promptId: "prompt" },
        ),
      );
      await vi.advanceTimersByTimeAsync(0);
      coordinator.acceptText(toolText, { messageId: "step" });
      coordinator.acceptText(finalText, { messageId: "final" });
      await expect(outcome.promise).resolves.toBe(finalText);
    },
  );

  it.each(["stream", "poll"])(
    "keeps the ordering cursor of a newer tool step from the %s",
    async (channel) => {
      vi.useFakeTimers();
      const outcome = deferred<string>();
      const text = 'FINAL_REVIEW_JSON\n{"summary":"OLD","findings":[]}';
      const final = 'FINAL_REVIEW_JSON\n{"summary":"FINAL","findings":[]}';
      const snapshot = deferred<ReconciliationResult>();
      const coordinator = createCoordinator(outcome, { reconcile: () => snapshot.promise });
      await vi.advanceTimersByTimeAsync(1000);
      if (channel === "stream") {
        coordinator.acceptAssistantMessage({
          messageId: "B",
          createdAt: 2,
          intermediate: true,
          text: undefined,
          error: undefined,
        });
        snapshot.resolve({ kind: "text", messageId: "A", createdAt: 1, text });
      } else {
        snapshot.resolve(
          extractSessionMessageResult(
            {
              data: [
                {
                  info: {
                    role: "assistant",
                    id: "B",
                    parentID: "prompt",
                    time: { created: 2 },
                    finish: "tool-calls",
                  },
                  parts: [],
                },
              ],
            },
            { promptId: "prompt" },
          ),
        );
      }
      await vi.advanceTimersByTimeAsync(0);
      coordinator.acceptText(text, { messageId: "A", createdAt: 1 });
      coordinator.acceptText(final, { messageId: "C", createdAt: 3 });
      await expect(outcome.promise).resolves.toBe(final);
    },
  );

  it.each(["poll", "stream"])(
    "remembers an unordered %s tool step without displacing the active reply",
    async (channel) => {
      vi.useFakeTimers();
      const outcome = deferred<string>();
      const oldText = 'FINAL_REVIEW_JSON\n{"summary":"TOOL","findings":[]}';
      const final = 'FINAL_REVIEW_JSON\n{"summary":"FINAL","findings":[]}';
      const snapshot = deferred<ReconciliationResult>();
      const coordinator = createCoordinator(outcome, { reconcile: () => snapshot.promise });
      await vi.advanceTimersByTimeAsync(1000);
      coordinator.acceptText("partial", { messageId: "B" });
      if (channel === "stream") {
        coordinator.acceptAssistantMessage({
          messageId: "A",
          intermediate: true,
          error: undefined,
          text: undefined,
        });
        snapshot.resolve({ kind: "empty" });
      } else snapshot.resolve({ kind: "intermediate", messageId: "A" });
      await vi.advanceTimersByTimeAsync(0);
      expect(coordinator.acceptText(oldText, { messageId: "A" })).toBe(false);
      expect(coordinator.acceptText(final, { messageId: "B" })).toBe(true);
      await expect(outcome.promise).resolves.toBe(final);
    },
  );

  it.each(["stream", "poll", "text"])(
    "uses late %s timing for a known tool step without accepting its text",
    async (channel) => {
      vi.useFakeTimers();
      const outcome = deferred<string>();
      const tool = 'FINAL_REVIEW_JSON\n{"summary":"TOOL","findings":[]}';
      const final = 'FINAL_REVIEW_JSON\n{"summary":"FINAL","findings":[]}';
      const coordinator = createCoordinator(outcome, {
        reconcile: async () => ({ kind: "intermediate", messageId: "step", createdAt: 3 }),
      });
      coordinator.acceptText("partial", { messageId: "first", createdAt: 1 });
      const step = { messageId: "step", intermediate: true, text: undefined, error: undefined };
      coordinator.acceptAssistantMessage(step);
      if (channel === "stream") coordinator.acceptAssistantMessage({ ...step, createdAt: 3 });
      else if (channel === "poll") await vi.advanceTimersByTimeAsync(1000);
      else coordinator.acceptText(tool, { messageId: "step", createdAt: 3 });
      expect(coordinator.acceptText(tool, { messageId: "step", createdAt: 3 })).toBe(false);
      expect(coordinator.acceptText(tool, { messageId: "old", createdAt: 2 })).toBe(false);
      expect(coordinator.acceptText(final, { messageId: "last", createdAt: 4 })).toBe(true);
      await expect(outcome.promise).resolves.toBe(final);
    },
  );

  it.each(["stream", "poll"])(
    "ignores a displaced untimed tool error from the %s",
    async (channel) => {
      vi.useFakeTimers();
      const outcome = deferred<string>();
      const error = new Error("late tool failure");
      const final = 'FINAL_REVIEW_JSON\n{"summary":"FINAL","findings":[]}';
      const coordinator = createCoordinator(outcome, {
        reconcile: async () => ({ kind: "review-error", messageId: "step", error }),
      });
      coordinator.acceptAssistantMessage({
        messageId: "step",
        intermediate: true,
        text: undefined,
        error: undefined,
      });
      coordinator.acceptText("partial", { messageId: "answer" });
      if (channel === "stream")
        coordinator.acceptAssistantMessage({ messageId: "step", text: undefined, error });
      else await vi.advanceTimersByTimeAsync(1000);
      coordinator.acceptText(final, { messageId: "answer" });
      await expect(outcome.promise).resolves.toBe(final);
    },
  );

  it.each(["stream", "poll"])(
    "reports an undisplaced untimed tool failure from the %s",
    async (channel) => {
      vi.useFakeTimers();
      const outcome = deferred<string>();
      const error = new Error("current tool failure");
      const coordinator = createCoordinator(outcome, {
        reconcile: async () => ({ kind: "review-error", messageId: "step", error }),
      });
      coordinator.acceptText("partial", { messageId: "answer" });
      coordinator.acceptAssistantMessage({
        messageId: "step",
        intermediate: true,
        text: undefined,
        error: undefined,
      });
      const rejection = expect(outcome.promise).rejects.toBe(error);
      if (channel === "stream")
        coordinator.acceptAssistantMessage({ messageId: "step", text: undefined, error });
      else await vi.advanceTimersByTimeAsync(1000);
      expect(coordinator.isSettled()).toBe(true);
      await rejection;
    },
  );

  it("orders a displaced message when its first tool metadata includes a timestamp", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const coordinator = createCoordinator(outcome);
    const final = 'FINAL_REVIEW_JSON\n{"summary":"FINAL","findings":[]}';
    coordinator.acceptText("step prefix", { messageId: "step" });
    coordinator.acceptText("older prefix", { messageId: "answer", createdAt: 1 });
    coordinator.acceptAssistantMessage({
      messageId: "step",
      createdAt: 3,
      intermediate: true,
      text: undefined,
      error: undefined,
    });
    expect(coordinator.acceptText(final, { messageId: "answer", createdAt: 1 })).toBe(false);
    expect(coordinator.acceptText(final, { messageId: "last", createdAt: 4 })).toBe(true);
    await expect(outcome.promise).resolves.toBe(final);
  });

  it.each(["stream", "poll"])(
    "uses comparable timestamps for displaced %s errors regardless of step metadata",
    async (channel) => {
      vi.useFakeTimers();
      for (const intermediate of [true, false]) {
        for (const createdAt of [1, 3]) {
          const outcome = deferred<string>();
          const error = new Error("late failure");
          const coordinator = createCoordinator(outcome, {
            reconcile: async () =>
              extractSessionMessageResult(
                {
                  data: [
                    {
                      info: {
                        role: "assistant",
                        parentID: "prompt",
                        id: "late",
                        finish: intermediate ? "tool-calls" : "stop",
                        time: { created: createdAt },
                        error: { message: error.message },
                      },
                      parts: [],
                    },
                  ],
                },
                { promptId: "prompt" },
              ),
          });
          coordinator.acceptText("partial", { messageId: "late" });
          coordinator.acceptText("reply", { messageId: "answer", createdAt: 2 });
          const observed = outcome.promise.catch((cause: Error) => cause.message);
          if (channel === "stream")
            coordinator.acceptAssistantMessage({
              messageId: "late",
              createdAt,
              intermediate,
              text: undefined,
              error,
            });
          else await vi.advanceTimersByTimeAsync(1000);
          const final = 'FINAL_REVIEW_JSON\n{"summary":"FINAL","findings":[]}';
          coordinator.acceptText(final, { messageId: "answer", createdAt: 2 });
          if (createdAt > 2) expect(await observed).toContain(error.message);
          else expect(await observed).toBe(final);
        }
      }
    },
  );

  it("combines a streamed finish with the same message's earlier persisted text at deadline", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const text = 'FINAL_REVIEW_JSON\n{"summary":"FINAL","findings":[]}';
    const coordinator = createCoordinator(outcome, {
      reconcile: async () => ({ kind: "text", messageId: "A", completed: false, text }),
    });
    coordinator.acceptAssistantMessage({
      messageId: "A",
      completed: true,
      text: undefined,
      error: undefined,
    });
    coordinator.timeout();
    await expect(outcome.promise).resolves.toBe(text);
  });

  it.each(["idle", "close"])(
    "reconciles unfinished history after %s even when the first text arrives late",
    async (event) => {
      vi.useFakeTimers();
      for (const initial of ["missing marker", undefined]) {
        const outcome = deferred<string>();
        const coordinator = createCoordinator(outcome, {
          reconcile: async () => ({
            kind: "text",
            messageId: "A",
            completed: false,
            text: "missing",
          }),
        });
        coordinator.acceptAssistantMessage({
          messageId: "A",
          completed: true,
          text: initial,
          error: undefined,
        });
        if (event === "idle") coordinator.setSessionIdle(true, true);
        else coordinator.finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(coordinator.isSettled()).toBe(true);
        await expect(outcome.promise).resolves.toBe(initial ?? "missing");
      }
    },
  );

  it.each(["idle", "close"])("refreshes a poll started before terminal %s", async (event) => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const poll = deferred<ReconciliationResult>();
    const text = 'FINAL_REVIEW_JSON\n{"summary":"FINAL","findings":[]}';
    const reconcile = vi
      .fn<() => Promise<ReconciliationResult>>()
      .mockReturnValueOnce(poll.promise)
      .mockResolvedValue({ kind: "text", messageId: "A", completed: true, text });
    const coordinator = createCoordinator(outcome, { reconcile });
    coordinator.acceptText("FINAL", { messageId: "A", completed: false });
    await vi.advanceTimersByTimeAsync(1000);
    coordinator.acceptText("FINAL", { messageId: "A", completed: true });
    if (event === "idle") coordinator.setSessionIdle(true, true);
    else coordinator.finish();
    poll.resolve({ kind: "empty" });
    await vi.advanceTimersByTimeAsync(0);
    expect(reconcile).toHaveBeenCalledTimes(2);
    await expect(outcome.promise).resolves.toBe(text);
  });

  it("passes an unmarked completed reply to validation after the event stream closes", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const coordinator = createCoordinator(outcome, {
      reconcile: async () => ({
        kind: "text",
        messageId: "A",
        completed: true,
        text: "missing marker",
      }),
    });
    coordinator.acceptText("missing", { messageId: "A", completed: false });
    coordinator.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.isSettled()).toBe(true);
    await expect(outcome.promise).resolves.toBe("missing marker");
  });

  it.each([true, false])(
    "keeps completed stored text until idle unless superseded=%s",
    async (superseded) => {
      vi.useFakeTimers();
      const outcome = deferred<string>();
      const coordinator = createCoordinator(outcome, {
        reconcile: async () => ({
          kind: "text",
          messageId: "A",
          createdAt: 1,
          completed: true,
          text: "malformed",
        }),
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(coordinator.isSettled()).toBe(false);
      if (superseded) coordinator.acceptText("still streaming", { messageId: "B", createdAt: 2 });
      coordinator.setSessionIdle(true);
      expect(coordinator.isSettled()).toBe(!superseded);
      if (superseded) coordinator.release();
      else await expect(outcome.promise).resolves.toBe("malformed");
    },
  );

  it("uses the model of the streamed message whose text completes", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const resolve = vi.fn(outcome.resolve);
    const coordinator = createCoordinator(outcome, { resolve });
    const text = 'FINAL_REVIEW_JSON\n{"summary":"ok","findings":[]}';
    coordinator.acceptAssistantMessage({
      text: undefined,
      error: undefined,
      messageId: "msg",
      model: "provider/model",
    });
    coordinator.acceptText(text, { messageId: "msg" });
    await expect(outcome.promise).resolves.toBe(text);
    expect(resolve).toHaveBeenCalledWith(text, { messageId: "msg", model: "provider/model" });
  });

  it("rejects immediately when SSE reports an error", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const coordinator = createCoordinator(outcome);
    const assertion = expect(outcome.promise).rejects.toThrow("SSE failed");

    coordinator.reject(new Error("SSE failed"));

    await assertion;
  });

  it("prioritizes an assistant error over complete cached text", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const resolveSpy = vi.fn(outcome.resolve);
    const rejectSpy = vi.fn(outcome.reject);
    const onAbort = vi.fn();
    const coordinator = createReviewSettlementCoordinator({
      timeoutMs: 5000,
      reconciliationIntervalMs: 1000,
      reconcile: async () => ({ kind: "empty" }),
      onAbort,
      resolve: resolveSpy,
      reject: rejectSpy,
    });
    const error = new Error("assistant failed");

    coordinator.acceptAssistantMessage({
      text: 'FINAL_REVIEW_JSON\n{"summary":"cached","findings":[]}',
      error,
    });

    await expect(outcome.promise).rejects.toBe(error);
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(rejectSpy).toHaveBeenCalledTimes(1);
    expect(onAbort).toHaveBeenCalledTimes(1);
  });

  it("rejects when reconciliation reports an error", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    createCoordinator(outcome, {
      reconcile: async () => ({ kind: "review-error", error: new Error("persisted failure") }),
    });
    const assertion = expect(outcome.promise).rejects.toThrow("persisted failure");

    await vi.advanceTimersByTimeAsync(1000);

    await assertion;
  });

  it("reports the last reconciliation transport error when the review times out", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const reconciliationError = new Error("messages endpoint unavailable");
    createCoordinator(outcome, {
      timeoutMs: 2000,
      reconcile: async () => ({ kind: "transport-error", error: reconciliationError }),
    });
    const assertion = expect(outcome.promise).rejects.toMatchObject({
      message: "Review timed out. Last session reconciliation error: messages endpoint unavailable",
      cause: reconciliationError,
    });

    await vi.advanceTimersByTimeAsync(2000);

    await assertion;
  });

  it("clears a stale reconciliation error after the endpoint recovers", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const reconcile = vi
      .fn()
      .mockResolvedValueOnce({
        kind: "transport-error",
        error: new Error("temporary messages failure"),
      })
      .mockResolvedValue({ kind: "text", text: 'FINAL_REVIEW_JSON\n{"summary":' });
    createCoordinator(outcome, {
      timeoutMs: 2500,
      reconcile,
    });
    const assertion = outcome.promise.catch((error) => error);

    await vi.advanceTimersByTimeAsync(2500);

    const error = await assertion;
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error("Expected a timeout error.");
    expect(error.message).toBe("Review timed out.");
    expect(error.cause).toBeUndefined();
  });

  it("resolves complete reconciled review text", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const text = 'FINAL_REVIEW_JSON\n{"summary":"ok","findings":[]}';
    createCoordinator(outcome, {
      reconcile: async () => ({ kind: "text", text }),
    });

    await vi.advanceTimersByTimeAsync(1000);

    await expect(outcome.promise).resolves.toBe(text);
  });

  it("does not re-notify for unchanged reconciled text", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const onText = vi.fn();
    const text = 'FINAL_REVIEW_JSON\n{"summary":';
    const coordinator = createCoordinator(outcome, {
      onText,
      reconcile: async () => ({ kind: "text", text }),
    });

    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);

    expect(onText).toHaveBeenCalledTimes(1);
    coordinator.release();
  });

  it("keeps a longer SSE buffer over a shorter reconciled snapshot", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const sseText = 'FINAL_REVIEW_JSON\n{"summary":"longer incomplete';
    const reconciledText = 'FINAL_REVIEW_JSON\n{"summary":';
    const coordinator = createCoordinator(outcome, {
      reconcile: async () => ({ kind: "text", text: reconciledText }),
    });

    coordinator.acceptText(sseText, { messageId: "message-1" });
    await vi.advanceTimersByTimeAsync(1000);

    coordinator.finish();

    await expect(outcome.promise).resolves.toBe(sseText);
  });

  it.each([
    { id: "late", time: { created: 10 } },
    { id: "before", time: { created: 20 } },
    { id: "untimed", time: null },
  ])("keeps the newer polled response through delayed events from $id", async ({ id, time }) => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const latest = 'FINAL_REVIEW_JSON\n{"summary":"new","findings":[]}';
    const info = {
      role: "assistant",
      sessionID: "s",
      providerID: "provider",
      id: "current",
      modelID: "new",
      time: { created: 20 },
    };
    let text = "in progress";
    const resolve = vi.fn(outcome.resolve);
    const coordinator = createCoordinator(outcome, {
      resolve,
      reconcile: async () =>
        extractSessionMessageResult(
          {
            data: [
              {
                info: { ...info, parentID: "prompt", finish: text === latest ? "stop" : "" },
                parts: [{ type: "text", text }],
              },
            ],
          },
          { promptId: "prompt" },
        ),
    });
    await vi.advanceTimersByTimeAsync(1000);
    const event = normalizeOpenCodeEvent({
      payload: {
        type: "message.updated",
        properties: { info: { ...info, id, time, modelID: "old" } },
      },
    });
    if (event?.type !== "assistant-message") throw new Error("Expected assistant metadata.");
    coordinator.acceptAssistantMessage({ ...event, text: undefined, error: undefined });
    expect(coordinator.hasResponse()).toBe(true);
    coordinator.acceptText(latest.replace("new", "old"), event);
    coordinator.acceptAssistantMessage({
      ...event,
      text: undefined,
      error: new Error("old failure"),
    });
    expect(coordinator.isSettled()).toBe(false);
    text = latest;
    await vi.advanceTimersByTimeAsync(1000);
    expect(resolve).toHaveBeenCalledWith(latest, { messageId: "current", model: "provider/new" });
    await expect(outcome.promise).resolves.toBe(latest);
  });

  it.each(["text", "error"] as const)(
    "keeps superseded %s out of every later poll and stream update",
    async (kind) => {
      vi.useFakeTimers();
      const outcome = deferred<string>();
      const snapshot = deferred<ReconciliationResult>();
      const coordinator = createCoordinator(outcome, { reconcile: () => snapshot.promise });
      void outcome.promise.catch(() => {});
      const obsolete = 'FINAL_REVIEW_JSON\n{"summary":"old","findings":[]}';
      coordinator.acceptText("first partial", { messageId: "first" });
      await vi.advanceTimersByTimeAsync(1000);
      coordinator.acceptText("second partial", { messageId: "second" });
      snapshot.resolve(
        kind === "text"
          ? { kind: "text", messageId: "first", model: "old/model", text: obsolete }
          : persistedFailure("first"),
      );
      await vi.advanceTimersByTimeAsync(2000);
      expect(coordinator.isSettled()).toBe(false);
      expect(coordinator.acceptText(obsolete, { messageId: "first" })).toBe(false);
      const latest = 'FINAL_REVIEW_JSON\n{"summary":"new","findings":[]}';
      expect(coordinator.acceptText(latest, { messageId: "second" })).toBe(true);
      await expect(outcome.promise).resolves.toBe(latest);
    },
  );

  it.each(["assistant", "transport"] as const)(
    "retains a current %s failure when the stream advances during the last poll",
    async (kind) => {
      vi.useFakeTimers();
      const outcome = deferred<string>();
      const snapshot = deferred<ReconciliationResult>();
      const coordinator = createCoordinator(outcome, {
        timeoutMs: 1500,
        reconcile: () => snapshot.promise,
      });
      coordinator.acceptText("first partial", { messageId: "first" });
      await vi.advanceTimersByTimeAsync(1500);
      coordinator.acceptText("second partial", { messageId: "second" });
      const assertion = expect(outcome.promise).rejects.toThrow(
        kind === "assistant"
          ? "OpenCode session failed: second failed"
          : "Last session reconciliation error: offline",
      );
      snapshot.resolve(
        kind === "assistant"
          ? persistedFailure("second")
          : { kind: "transport-error", error: new Error("offline") },
      );
      await assertion;
    },
  );

  it("prefers same-length canonical reconciled text over provisional SSE text", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const provisional = 'FINAL_REVIEW_JSON\n{"summary":"bad","findings":[]';
    const canonical = 'FINAL_REVIEW_JSON\n{"summary":"ok","findings":[]}';
    const resolveSpy = vi.fn(outcome.resolve);
    const coordinator = createReviewSettlementCoordinator({
      timeoutMs: 5000,
      reconciliationIntervalMs: 1000,
      reconcile: async () => ({ kind: "text", text: canonical }),
      onAbort: vi.fn(),
      resolve: resolveSpy,
      reject: outcome.reject,
    });

    expect(provisional).toHaveLength(canonical.length);
    coordinator.acceptText(provisional, { messageId: "message-1" });

    await vi.advanceTimersByTimeAsync(1000);

    expect(resolveSpy).toHaveBeenCalledWith(canonical);
    await expect(outcome.promise).resolves.toBe(canonical);
  });

  it("rejects partial reconciled text as a timeout", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    createCoordinator(outcome, {
      timeoutMs: 2000,
      reconcile: async () => ({ kind: "text", text: 'FINAL_REVIEW_JSON\n{"summary":' }),
    });
    const assertion = expect(outcome.promise).rejects.toThrow("Review timed out.");

    await vi.advanceTimersByTimeAsync(2000);

    await assertion;
  });

  it("resolves accumulated text when the event stream finishes with a response", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const coordinator = createCoordinator(outcome);
    const partial = 'FINAL_REVIEW_JSON\n{"summary":';
    coordinator.acceptText(partial);

    coordinator.finish();

    await expect(outcome.promise).resolves.toBe(partial);
  });

  it("rejects when the event stream finishes with no response", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const coordinator = createCoordinator(outcome);
    const assertion = expect(outcome.promise).rejects.toThrow(
      "OpenCode event stream ended before a complete review was received.",
    );

    coordinator.finish();

    await assertion;
  });

  it.each([
    { kind: "empty" },
    persistedFailure("old"),
    { kind: "text", text: 'FINAL_REVIEW_JSON\n{"summary":"old","findings":[]}' },
  ] satisfies ReconciliationResult[])(
    "refreshes a late pre-deadline $kind snapshot",
    async (stale) => {
      vi.useFakeTimers();
      const outcome = deferred<string>();
      const poll = deferred<ReconciliationResult>();
      const text = 'FINAL_REVIEW_JSON\n{"summary":"saved","findings":[]}';
      const reconcile = vi
        .fn<() => Promise<ReconciliationResult>>()
        .mockReturnValueOnce(poll.promise)
        .mockResolvedValue({ kind: "text", text });
      createCoordinator(outcome, { timeoutMs: 1500, reconcile });

      await vi.advanceTimersByTimeAsync(1500);
      expect(reconcile).toHaveBeenCalledTimes(1);
      poll.resolve(stale);
      await expect(outcome.promise).resolves.toBe(text);
      expect(reconcile).toHaveBeenCalledTimes(2);
    },
  );

  it.each([false, true])(
    "checks the original poll cursor if the final read fails, stream advanced = %s",
    async (advanced) => {
      vi.useFakeTimers();
      const outcome = deferred<string>();
      const poll = deferred<ReconciliationResult>();
      const text = 'FINAL_REVIEW_JSON\n{"summary":"saved","findings":[]}';
      const reconcile = vi
        .fn<() => Promise<ReconciliationResult>>()
        .mockReturnValueOnce(poll.promise)
        .mockResolvedValue({ kind: "transport-error", error: new Error("offline") });
      const coordinator = createCoordinator(outcome, { timeoutMs: 1500, reconcile });
      coordinator.acceptText("partial", { messageId: "first" });
      await vi.advanceTimersByTimeAsync(1500);
      if (advanced) coordinator.acceptText("new partial", { messageId: "second" });
      poll.resolve({ kind: "text", messageId: "untimed", text });
      if (advanced)
        await expect(outcome.promise).rejects.toThrow("Last session reconciliation error: offline");
      else await expect(outcome.promise).resolves.toBe(text);
      expect(reconcile).toHaveBeenCalledTimes(2);
    },
  );

  it("preserves a timeout that fires during in-flight reconciliation", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const reconciliation =
      deferred<
        Awaited<ReturnType<Parameters<typeof createReviewSettlementCoordinator>[0]["reconcile"]>>
      >();
    createCoordinator(outcome, {
      timeoutMs: 1500,
      reconcile: () => reconciliation.promise,
    });
    const assertion = expect(outcome.promise).rejects.toThrow("Review timed out.");

    await vi.advanceTimersByTimeAsync(1500);
    reconciliation.resolve({ kind: "text", text: 'FINAL_REVIEW_JSON\n{"summary":' });
    await assertion;
  });

  it("settles only once when SSE wins a reconciliation race", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const reconciliation =
      deferred<
        Awaited<ReturnType<Parameters<typeof createReviewSettlementCoordinator>[0]["reconcile"]>>
      >();
    const resolveSpy = vi.fn(outcome.resolve);
    const rejectSpy = vi.fn(outcome.reject);
    const coordinator = createReviewSettlementCoordinator({
      timeoutMs: 5000,
      reconciliationIntervalMs: 1000,
      reconcile: () => reconciliation.promise,
      onAbort: vi.fn(),
      resolve: resolveSpy,
      reject: rejectSpy,
    });

    await vi.advanceTimersByTimeAsync(1000);
    coordinator.reject(new Error("SSE failed"));
    reconciliation.resolve({
      kind: "text",
      text: 'FINAL_REVIEW_JSON\n{"summary":"too late","findings":[]}',
    });
    await Promise.resolve();

    await expect(outcome.promise).rejects.toThrow("SSE failed");
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(rejectSpy).toHaveBeenCalledTimes(1);
  });

  it("settles only once when SSE resolution wins a reconciliation race", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const reconciliation =
      deferred<
        Awaited<ReturnType<Parameters<typeof createReviewSettlementCoordinator>[0]["reconcile"]>>
      >();
    const resolveSpy = vi.fn(outcome.resolve);
    const rejectSpy = vi.fn(outcome.reject);
    const coordinator = createReviewSettlementCoordinator({
      timeoutMs: 5000,
      reconciliationIntervalMs: 1000,
      reconcile: () => reconciliation.promise,
      onAbort: vi.fn(),
      resolve: resolveSpy,
      reject: rejectSpy,
    });
    const text = 'FINAL_REVIEW_JSON\n{"summary":"SSE wins","findings":[]}';

    await vi.advanceTimersByTimeAsync(1000);
    coordinator.resolve(text);
    reconciliation.resolve({
      kind: "review-error",
      error: new Error("too late"),
    });
    await Promise.resolve();

    await expect(outcome.promise).resolves.toBe(text);
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(rejectSpy).not.toHaveBeenCalled();
  });

  it("does not abort on a successful resolve", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const onAbort = vi.fn();
    const coordinator = createCoordinator(outcome, { onAbort });
    const text = 'FINAL_REVIEW_JSON\n{"summary":"ok","findings":[]}';

    expect(coordinator.acceptText(text)).toBe(true);

    await expect(outcome.promise).resolves.toBe(text);
    expect(onAbort).not.toHaveBeenCalled();
  });

  it("aborts only when the attempt is rejected", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const onAbort = vi.fn();
    const coordinator = createCoordinator(outcome, { onAbort });

    coordinator.reject(new Error("Review timed out."));

    await expect(outcome.promise).rejects.toThrow("Review timed out.");
    expect(onAbort).toHaveBeenCalledTimes(1);
  });

  it("stops timers without resolving or rejecting when released", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const resolveSpy = vi.fn(outcome.resolve);
    const rejectSpy = vi.fn(outcome.reject);
    const onAbort = vi.fn();
    const coordinator = createReviewSettlementCoordinator({
      timeoutMs: 1000,
      reconciliationIntervalMs: 1000,
      reconcile: async () => ({ kind: "empty" }),
      onAbort,
      resolve: resolveSpy,
      reject: rejectSpy,
    });

    coordinator.release();
    await vi.advanceTimersByTimeAsync(5000);

    expect(coordinator.isSettled()).toBe(true);
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(rejectSpy).not.toHaveBeenCalled();
    expect(onAbort).not.toHaveBeenCalled();
  });

  it("reports hasResponse only after the current attempt has text", () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const coordinator = createCoordinator(outcome);

    expect(coordinator.hasResponse()).toBe(false);
    coordinator.acceptText("partial");
    expect(coordinator.hasResponse()).toBe(true);
  });

  it("replaces the buffer when a new message id is shorter", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const coordinator = createCoordinator(outcome);
    const replacement = 'FINAL_REVIEW_JSON\n{"summary":"ok","findings":[]}';

    expect(
      coordinator.acceptText('FINAL_REVIEW_JSON\n{"summary":"this is a long incomplete', {
        messageId: "msg-1",
      }),
    ).toBe(false);
    expect(coordinator.acceptText(replacement, { messageId: "msg-2" })).toBe(true);

    await expect(outcome.promise).resolves.toBe(replacement);
  });

  it("keeps length-monotonic updates for the same message id", () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const onText = vi.fn();
    const coordinator = createCoordinator(outcome, { onText });

    coordinator.acceptText('FINAL_REVIEW_JSON\n{"summary":"longer incomplete', {
      messageId: "msg-1",
    });
    coordinator.acceptText('FINAL_REVIEW_JSON\n{"s"', { messageId: "msg-1" });

    expect(onText).toHaveBeenLastCalledWith('FINAL_REVIEW_JSON\n{"summary":"longer incomplete');
    expect(coordinator.hasResponse()).toBe(true);
    expect(coordinator.isSettled()).toBe(false);
  });

  it("ignores text received after settlement", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const onText = vi.fn();
    const coordinator = createCoordinator(outcome, { onText });

    coordinator.reject(new Error("SSE failed"));

    expect(coordinator.acceptText('FINAL_REVIEW_JSON\n{"summary":"too late","findings":[]}')).toBe(
      false,
    );
    expect(onText).not.toHaveBeenCalled();
    await expect(outcome.promise).rejects.toThrow("SSE failed");
  });
});

function persistedFailure(id: string) {
  const error = { data: { message: `${id} failed` } };
  return extractSessionMessageResult(
    { data: [{ info: { role: "assistant", id, parentID: "prompt", error } }] },
    { promptId: "prompt" },
  );
}

function createCoordinator(
  outcome: ReturnType<typeof deferred<string>>,
  overrides: Partial<Parameters<typeof createReviewSettlementCoordinator>[0]> = {},
) {
  return createReviewSettlementCoordinator({
    timeoutMs: 5000,
    reconciliationIntervalMs: 1000,
    reconcile: async () => ({ kind: "empty" }),
    onAbort: vi.fn(),
    resolve: outcome.resolve,
    reject: outcome.reject,
    ...overrides,
  });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: Error | string | null) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
