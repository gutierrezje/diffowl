import { Agent, buildConnector } from "undici";

// Undici cannot write the HTTP request until its connector returns the socket.
// Repeat the check for every new connection, including reconnects after idle.
export function createVerifiedFetch(
  port: number,
  verify: (clientPort: number) => Promise<boolean>,
): typeof fetch {
  const connect = buildConnector({ timeout: 5000 });
  const dispatcher = new Agent({
    connect(options, done) {
      if (
        options.protocol !== "http:" ||
        options.hostname !== "127.0.0.1" ||
        Number(options.port) !== port
      ) {
        done(new Error("Unexpected OpenCode endpoint."), null);
        return;
      }
      connect(options, (error, socket) => {
        if (error) {
          done(error, null);
          return;
        }
        const reject = () => {
          socket.destroy();
          done(new Error("Could not verify the connected OpenCode process."), null);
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
  const transport: Pick<NonNullable<RequestInit["dispatcher"]>, "dispatch"> = dispatcher;
  return (input, init) => {
    const options = { ...init, redirect: "error" as const, dispatcher: transport };
    // SAFETY: The concrete Agent above implements the full Undici dispatcher.
    return fetch(input, options as RequestInit);
  };
}
