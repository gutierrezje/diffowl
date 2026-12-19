import { Agent, buildConnector } from "undici";

// Undici cannot write the HTTP request until its connector returns the socket.
// Repeat the check for every new connection, including reconnects after idle.
export function createVerifiedTransport(
  port: number,
  verify: (clientPort: number) => Promise<boolean>,
) {
  const connect = buildConnector({ timeout: 5000 });
  const dispatcher = new Agent({
    connect(options, done) {
      if (
        options.protocol !== "http:" ||
        options.hostname !== "127.0.0.1" ||
        Number(options.port || 80) !== port
      ) {
        done(new Error("Unexpected OpenCode endpoint."), null);
        return;
      }
      connect(options, (error, socket) => {
        if (error) {
          done(error, null);
          return;
        }
        const reject = (cause?: Error) => {
          socket.destroy();
          done(new Error("Could not verify the connected OpenCode process.", { cause }), null);
        };
        if (!socket.localPort) return reject();
        void verify(socket.localPort).then((verified) => {
          if (verified && !socket.destroyed) done(null, socket);
          else reject();
        }, reject);
      });
    },
  });
  // Node fetch consumes dispatch(). Its bundled types differ from Undici
  // on unrelated Dispatcher methods such as compose().
  const agent: Pick<NonNullable<RequestInit["dispatcher"]>, "dispatch"> = dispatcher;
  // SAFETY: The concrete Agent above implements the full Undici dispatcher.
  const options = {
    redirect: "error" as const,
    dispatcher: agent as NonNullable<RequestInit["dispatcher"]>,
  };
  // Health probes inspect redirects. Neither probes nor SDK requests may follow them.
  const verifiedFetch: typeof fetch = (input, init) =>
    fetch(input, {
      ...init,
      ...options,
      redirect: init?.redirect === "manual" ? "manual" : "error",
    });
  // The v1 SDK uses fetch for requests but passes RequestInit directly to its SSE stream.
  return { ...options, fetch: verifiedFetch };
}

export type VerifiedTransport = ReturnType<typeof createVerifiedTransport>;
