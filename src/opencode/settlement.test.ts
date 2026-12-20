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

  const final = 'FINAL_REVIEW_JSON\n{"summary":"FINAL","findings":[]}';
  const stale = 'FINAL_REVIEW_JSON\n{"summary":"OLD","findings":[]}';
  const step = { messageId: "step", intermediate: true, text: undefined, error: undefined };

  it.each(["stream", "poll"])(
    "a tool step identified by the %s cannot supply an answer on either channel",
    async (channel) => {
      vi.useFakeTimers();
      for (const hasReply of [false, true]) {
        const outcome = deferred<string>();
        const info = {
          role: "assistant",
          id: "step",
          parentID: "prompt",
          finish: channel === "poll" ? "tool-calls" : "stop",
        };
        const pending = deferred<ReconciliationResult>();
        const coordinator = createCoordinator(outcome, { reconcile: () => pending.promise });
        await vi.advanceTimersToNextTimerAsync();
        // A poll can describe the tool after the stream has already moved to the answer.
        if (hasReply) coordinator.acceptText("partial", { messageId: "answer" });
        if (channel === "stream") coordinator.acceptAssistantMessage(step);
        pending.resolve(
          extractSessionMessageResult(
            { data: [{ info, parts: [{ type: "text", text: stale }] }] },
            { promptId: "prompt" },
          ),
        );
        await vi.advanceTimersByTimeAsync(0);
        coordinator.acceptText(stale, { messageId: "step" });
        coordinator.acceptText(final, { messageId: "answer" });
        await expect(outcome.promise).resolves.toBe(final);
      }
    },
  );

  it.each(["stream", "poll", "text"])(
    "late tool timing from %s rules out older answers without publishing the tool text",
    async (channel) => {
      vi.useFakeTimers();
      for (const knownTool of [false, true]) {
        const outcome = deferred<string>();
        const timed = { messageId: "step", createdAt: 3 };
        const coordinator = createCoordinator(outcome, {
          reconcile: async () =>
            channel === "poll"
              ? { kind: "intermediate", ...timed }
              : { kind: "text", messageId: "old", createdAt: 2, text: stale },
        });
        if (!knownTool) coordinator.acceptText("step prefix", { messageId: "step" });
        coordinator.acceptText("partial", { messageId: "first", createdAt: 1 });
        if (knownTool || channel === "text") coordinator.acceptAssistantMessage(step);
        if (channel === "stream") coordinator.acceptAssistantMessage({ ...step, ...timed });
        if (channel === "text") coordinator.acceptText(stale, timed);
        await vi.advanceTimersToNextTimerAsync();
        coordinator.acceptText(stale, timed);
        coordinator.acceptText(stale, { messageId: "old", createdAt: 2 });
        coordinator.acceptText(final, { messageId: "last", createdAt: 4 });
        await expect(outcome.promise).resolves.toBe(final);
      }
    },
  );

  it.each(["stream", "poll"])(
    "only current failures from the %s can end an attempt",
    async (channel) => {
      vi.useFakeTimers();
      const error = new Error("step failure");
      for (const { beforeAnswer, createdAt, expected } of [
        { beforeAnswer: true, createdAt: undefined, expected: final },
        { beforeAnswer: false, createdAt: undefined, expected: error.message },
        { beforeAnswer: true, createdAt: 1, expected: final },
        { beforeAnswer: true, createdAt: 3, expected: error.message },
      ]) {
        for (const finish of ["tool-calls", "stop"]) {
          const outcome = deferred<string>();
          const observed = outcome.promise.catch((cause: Error) => cause.message);
          const timestamp = createdAt === undefined ? {} : { time: { created: createdAt } };
          const info = {
            role: "assistant",
            id: "step",
            parentID: "prompt",
            finish,
            error: { message: error.message },
            ...timestamp,
          };
          const coordinator = createCoordinator(outcome, {
            reconcile: async () =>
              extractSessionMessageResult({ data: [{ info, parts: [] }] }, { promptId: "prompt" }),
          });
          const answerTime = createdAt === undefined ? {} : { createdAt: 2 };
          const timing = createdAt === undefined ? {} : { createdAt };
          if (beforeAnswer) coordinator.acceptAssistantMessage(step);
          coordinator.acceptText("partial", { messageId: "answer", ...answerTime });
          if (!beforeAnswer) coordinator.acceptAssistantMessage(step);
          if (channel === "stream")
            coordinator.acceptAssistantMessage({
              ...step,
              ...timing,
              intermediate: finish === "tool-calls",
              error,
            });
          else await vi.advanceTimersToNextTimerAsync();
          coordinator.acceptText(final, { messageId: "answer" });
          expect(await observed, JSON.stringify({ beforeAnswer, createdAt, finish })).toContain(
            expected,
          );
        }
      }
    },
  );

  it("combines streamed completion and persisted text at the deadline", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const coordinator = createCoordinator(outcome, {
      reconcile: async () => ({ kind: "text", messageId: "A", completed: false, text: final }),
    });
    coordinator.acceptText("", { messageId: "A", completed: true });
    coordinator.timeout();
    await expect(outcome.promise).resolves.toBe(final);
  });

  it.each(["idle", "close"])("recovers the finished answer across %s", async (event) => {
    vi.useFakeTimers();
    for (const { stream, stored, expected } of [
      { stream: "missing marker", stored: "missing", expected: "missing marker" },
      { stream: "", stored: "missing", expected: "missing" },
    ]) {
      const outcome = deferred<string>();
      const coordinator = createCoordinator(outcome, {
        reconcile: async () => ({ kind: "text", messageId: "A", completed: false, text: stored }),
      });
      coordinator.acceptText(stream, { messageId: "A", completed: true });
      if (event === "idle") coordinator.setSessionIdle(true);
      else coordinator.finish();
      await expect(outcome.promise).resolves.toBe(expected);
    }
  });

  it.each(["idle", "close"])(
    "can recover a suffix saved after a poll began but before %s",
    async (event) => {
      vi.useFakeTimers();
      const outcome = deferred<string>();
      const pending = deferred<ReconciliationResult>();
      let history = pending.promise;
      const coordinator = createCoordinator(outcome, { reconcile: () => history });
      coordinator.acceptText("FINAL", { messageId: "A", completed: false });
      await vi.advanceTimersToNextTimerAsync();
      coordinator.acceptText("FINAL", { messageId: "A", completed: true });
      history = Promise.resolve({ kind: "text", messageId: "A", completed: true, text: final });
      if (event === "idle") coordinator.setSessionIdle(true);
      else coordinator.finish();
      pending.resolve({ kind: "empty" });
      await expect(outcome.promise).resolves.toBe(final);
    },
  );

  const finished = {
    messageId: "A",
    createdAt: 2,
    completed: true,
    error: undefined,
    text: "FINAL",
  };
  const metadata = { ...finished, text: undefined };
  const unfinished = { ...finished, completed: false, text: "FINAL_REVIEW" };
  const empty = { kind: "empty" } as const;
  const saved = { kind: "text", messageId: "A", completed: true, text: final } as const;
  const replaced = { ...saved, text: stale };
  const shorter = { ...saved, completed: false, text: "FINAL" };
  const older = { ...replaced, messageId: "old", createdAt: 1 };
  const tool = { kind: "intermediate", messageId: "tool", createdAt: 1 } as const;

  it.each([
    { boundary: "idle", initial: finished, read: replaced },
    { boundary: "timeout", initial: finished, read: replaced },
    { boundary: "idle", initial: finished, read: empty },
    { boundary: "timeout", initial: finished, read: empty },
    { boundary: "idle then timeout", initial: finished, read: replaced },
    { boundary: "idle", initial: metadata, read: empty },
    { boundary: "timeout", initial: undefined, read: empty },
    { boundary: "idle", initial: metadata, read: older },
    { boundary: "idle", initial: metadata, read: tool },
    { boundary: "idle", initial: metadata, read: shorter },
    { boundary: "timeout", initial: unfinished, read: empty },
    { boundary: "timeout", initial: unfinished, read: { ...shorter, text: unfinished.text } },
  ])(
    "recovers the current reply across $boundary when the stream advances during $read.kind history (case $#)",
    async ({ boundary, initial, read }) => {
      vi.useFakeTimers();
      const outcome = deferred<string>();
      const pending = deferred<ReconciliationResult>();
      const idle = deferred<ReconciliationResult>();
      let history = pending.promise;
      const coordinator = createCoordinator(outcome, { reconcile: () => history });
      if (initial) coordinator.acceptAssistantMessage(initial);
      if (boundary === "timeout") coordinator.timeout();
      else coordinator.setSessionIdle(true);
      coordinator.acceptText("FINAL_REVIEW", {
        messageId: "A",
        completed: initial?.completed === false,
      });
      history = boundary === "idle then timeout" ? idle.promise : Promise.resolve(saved);
      pending.resolve(read);
      if (boundary === "idle then timeout") {
        await vi.advanceTimersByTimeAsync(0);
        history = Promise.resolve(saved);
        coordinator.timeout();
        idle.resolve(empty);
      }
      await expect(outcome.promise).resolves.toBe(final);
    },
  );

  it.each(["idle", "timeout"])(
    "does not use A's finish for a newer B across %s",
    async (boundary) => {
      vi.useFakeTimers();
      const outcome = deferred<string>();
      const pending = deferred<ReconciliationResult>();
      let history = pending.promise;
      const coordinator = createCoordinator(outcome, { reconcile: () => history });
      coordinator.acceptText("partial A", { messageId: "A", createdAt: 1, completed: false });
      if (boundary === "timeout") coordinator.timeout();
      else await vi.advanceTimersToNextTimerAsync();
      coordinator.acceptText("partial A", { messageId: "A", createdAt: 1, completed: true });
      if (boundary === "idle") coordinator.setSessionIdle(true);
      const answer = { ...saved, messageId: "B", createdAt: 2 };
      history = Promise.resolve(
        boundary === "idle" ? { kind: "transport-error", error: new Error("offline") } : answer,
      );
      const assertion = expect(outcome.promise).resolves.toBe(final);
      pending.resolve({
        ...answer,
        completed: false,
        text: boundary === "idle" ? "partial B" : final,
      });
      await vi.advanceTimersByTimeAsync(0);
      if (boundary === "idle") coordinator.acceptText(final, answer);
      await assertion;
    },
  );

  it.each([
    { last: empty, text: "" },
    { last: saved, text: "partial B" },
    { last: saved, text: undefined },
  ])("never falls back to A after the idle read observed B (case $#)", async ({ last, text }) => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const pending = deferred<ReconciliationResult>();
    const idle = deferred<ReconciliationResult>();
    let history = pending.promise;
    const coordinator = createCoordinator(outcome, { reconcile: () => history });
    const assertion = expect(outcome.promise).rejects.toThrow("Review timed out");
    coordinator.acceptAssistantMessage(finished);
    coordinator.setSessionIdle(true);
    coordinator.acceptText("FINAL_REVIEW", { messageId: "A", completed: false });
    history = idle.promise;
    pending.resolve(empty);
    await vi.advanceTimersByTimeAsync(0);
    coordinator.timeout();
    history = Promise.resolve(last);
    const newer = { messageId: "B", createdAt: 3 };
    idle.resolve(
      text === undefined
        ? { ...newer, kind: "intermediate" }
        : { ...newer, kind: "text", text, completed: false },
    );
    await assertion;
  });

  it.each([true, false])(
    "does not infer an empty answer from a failed idle read (recovers=%s)",
    async (recovers) => {
      vi.useFakeTimers();
      const outcome = deferred<string>();
      const offline = { kind: "transport-error", error: new Error("offline") } as const;
      let history: ReconciliationResult = offline;
      const coordinator = createCoordinator(outcome, { reconcile: async () => history });
      coordinator.acceptAssistantMessage(metadata);
      coordinator.setSessionIdle(true);
      if (recovers) history = saved;
      await Promise.all([
        recovers
          ? expect(outcome.promise).resolves.toBe(final)
          : expect(outcome.promise).rejects.toThrow("offline"),
        vi.runAllTimersAsync(),
      ]);
    },
  );

  it("passes a finished stream with no text to validation after the idle read", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const coordinator = createCoordinator(outcome, { reconcile: async () => empty });
    coordinator.acceptAssistantMessage(metadata);
    coordinator.setSessionIdle(true);
    await Promise.all([expect(outcome.promise).resolves.toBe(""), vi.runAllTimersAsync()]);
  });

  it.each(["idle", "close"])(
    "passes a completed invalid reply to validation at %s",
    async (event) => {
      vi.useFakeTimers();
      for (const text of ["missing marker", ""]) {
        const outcome = deferred<string>();
        const coordinator = createCoordinator(outcome, {
          reconcile: async () => ({ ...saved, text }),
        });
        coordinator.acceptText("missing", { messageId: "A", completed: false });
        if (event === "idle") coordinator.setSessionIdle(true);
        else coordinator.finish();
        await Promise.all([expect(outcome.promise).resolves.toBe(text), vi.runAllTimersAsync()]);
      }
    },
  );

  it("does not restore a cleared suffix from unfinished history", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const coordinator = createCoordinator(outcome, {
      reconcile: async () => ({ ...saved, completed: false }),
    });
    coordinator.acceptText("FINAL", unfinished);
    await vi.advanceTimersToNextTimerAsync();
    coordinator.acceptText("FINAL", unfinished);
    coordinator.acceptAssistantMessage(metadata);
    coordinator.setSessionIdle(true);
    await expect(outcome.promise).resolves.toBe("FINAL");
  });

  it.each([true, false])(
    "only delivers the latest completed reply at idle (superseded=%s)",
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
      await vi.advanceTimersToNextTimerAsync();
      const next = { messageId: "B", createdAt: 2 };
      if (superseded) coordinator.acceptText("still streaming", next);
      coordinator.setSessionIdle(true);
      coordinator.acceptText(final, next);
      await expect(outcome.promise).resolves.toBe(superseded ? final : "malformed");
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

  it.each([
    { first: "before", initial: stale, latest: final },
    { first: "during", initial: stale, latest: final },
    { first: "readmitted", initial: stale, latest: final },
    { first: "before", initial: "FINAL", latest: "FINAL_REVIEW" },
    {
      first: "before",
      initial: stale.slice(0, stale.indexOf(',"findings"')),
      latest: "FINAL",
      history: stale,
    },
    {
      first: "before",
      initial: "FINAL_REVIEW_JSON",
      interim: "different draft",
      latest: "FINAL_REVIEW_JSON",
      history: stale,
    },
    {
      first: "before",
      initial: "FINAL_REVIEW_JSON old",
      interim: "FINAL_REVIEW_JSON",
      latest: "FINAL",
      history: stale,
    },
  ])(
    "a poll cannot undo a stream edit (initial=$initial, timing=$first)",
    async ({ first, initial, interim, latest, history = initial }) => {
      vi.useFakeTimers();
      const outcome = deferred<string>();
      const pending = deferred<ReconciliationResult>();
      const coordinator = createCoordinator(outcome, { reconcile: () => pending.promise });
      const update = (text: string) =>
        coordinator.acceptText(text, { messageId: "A", completed: false });
      if (first === "before") update(initial);
      if (first === "readmitted") {
        update(initial);
        coordinator.acceptText("B", { messageId: "B", createdAt: 1, completed: false });
        coordinator.acceptText(initial, { messageId: "A", createdAt: 2, completed: false });
      }
      await vi.advanceTimersToNextTimerAsync();
      if (first === "during") update(initial);
      if (interim) update(interim);
      update(latest);
      pending.resolve({ kind: "text", messageId: "A", completed: true, text: history });
      await vi.advanceTimersByTimeAsync(0);
      expect(coordinator.isSettled()).toBe(false);
      expect(coordinator.acceptText(final, { messageId: "A", completed: true })).toBe(true);
      await expect(outcome.promise).resolves.toBe(final);
    },
  );

  it("an earlier message replacement cannot invalidate a later reply in the same poll", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const pending = deferred<ReconciliationResult>();
    const coordinator = createCoordinator(outcome, { reconcile: () => pending.promise });
    coordinator.acceptText("first", { messageId: "A", createdAt: 1, completed: false });
    await vi.advanceTimersToNextTimerAsync();
    coordinator.acceptText("replaced", { messageId: "A", createdAt: 1, completed: false });
    coordinator.acceptText("FINAL", { messageId: "B", createdAt: 2, completed: false });
    pending.resolve({ kind: "text", messageId: "B", createdAt: 2, completed: true, text: final });
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.isSettled()).toBe(true);
    await expect(outcome.promise).resolves.toBe(final);
  });

  it("recovers a missing suffix unrelated to earlier drafts of the same reply", async () => {
    vi.useFakeTimers();
    const outcome = deferred<string>();
    const coordinator = createCoordinator(outcome, {
      reconcile: async () => ({ kind: "text", messageId: "A", completed: false, text: final }),
    });
    coordinator.acceptText("first draft", { messageId: "A", completed: false });
    coordinator.acceptText("second draft", { messageId: "A", completed: false });
    coordinator.acceptText("FINAL_REVIEW_JSON", { messageId: "A", completed: true });
    coordinator.setSessionIdle(true);
    await expect(outcome.promise).resolves.toBe(final);
  });

  it.each(["missing", "FINAL"])(
    "keeps superseded partial history from overriding a replacement with %s",
    async (replacement) => {
      vi.useFakeTimers();
      const outcome = deferred<string>();
      let history = stale;
      const coordinator = createCoordinator(outcome, {
        reconcile: async () => ({ kind: "text", messageId: "A", completed: false, text: history }),
      });
      coordinator.acceptText("FINAL_REVIEW_JSON old", { messageId: "A", completed: false });
      coordinator.acceptText("FINAL_REVIEW_JSON", { messageId: "A", completed: false });
      coordinator.acceptText(replacement.slice(0, -1), { messageId: "A", completed: false });
      coordinator.acceptText(replacement, { messageId: "A", completed: false });
      coordinator.acceptAssistantMessage({
        messageId: "A",
        text: undefined,
        completed: true,
        error: undefined,
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(coordinator.isSettled()).toBe(false);

      history = replacement + " marker";
      coordinator.setSessionIdle(true);
      await expect(outcome.promise).resolves.toBe(history);
    },
  );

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
