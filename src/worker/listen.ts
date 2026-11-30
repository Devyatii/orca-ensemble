// Serving the `agent-team` socket. On Windows it is a named pipe, which can't be removed like a stale Unix socket: while
// a worker Orca is replacing still holds it, a new worker's listen fails with EADDRINUSE, so it keeps trying.
import type { Server } from "node:net";

/**
 * Listens on a socket or pipe, trying again while another process holds it: every `delayMs` for `attempts` tries, then
 * says so once and keeps trying ten times slower, so a late release is still taken. Closing the server ends the tries.
 * Any other error is logged.
 */
export function listenRetrying(server: Server, path: string, log: (message: string) => void, attempts = 20, delayMs = 500): void {
  let tries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  server.once("close", () => {
    closed = true;
    clearTimeout(timer);
  });
  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EADDRINUSE" || server.listening) {
      log(`agent-team socket: ${String(error)}`);
      return;
    }
    tries += 1;
    if (tries === attempts) log(`agent-team socket: ${path} is still in use by another process; still trying`);
    if (!closed) timer = setTimeout(() => closed || server.listen(path), tries >= attempts ? delayMs * 10 : delayMs);
  });
  server.listen(path);
}
