import type { Server } from "node:http";
import type { Logger } from "pino";

export type ShutdownOptions = {
  logger?: Pick<Logger, "info" | "error">;
  /** Exit with code 1 if closing takes longer than this. Default 10 000 ms (Docker waits 10 s before SIGKILL). */
  timeoutMs?: number;
  signals?: NodeJS.Signals[];
};

/**
 * Graceful shutdown on SIGTERM (docker stop) and SIGINT (Ctrl+C): stop accepting connections, let in-flight requests
 * finish, run `cleanup` (close the pg pool, say), then exit 0. A second signal is ignored; a hang past `timeoutMs`
 * exits 1.
 */
export function onShutdown(
  server: Server,
  cleanup?: () => unknown,
  { logger, timeoutMs = 10_000, signals = ["SIGTERM", "SIGINT"] }: ShutdownOptions = {}
): void {
  let closing = false;

  const info = (message: string) => (logger ? logger.info(message) : console.log(message));
  const fail = (error: unknown, message: string) =>
    logger ? logger.error({ err: error }, message) : console.error(message, error);

  const shutdown = (signal: NodeJS.Signals) => {
    if (closing) return;
    closing = true;
    info(`${signal} received, shutting down`);

    const timer = setTimeout(() => {
      fail(undefined, `did not shut down within ${timeoutMs} ms, exiting`);
      process.exit(1);
    }, timeoutMs);
    timer.unref();

    server.close((closeError) => {
      void (async () => {
        let code = 0;
        if (closeError) {
          fail(closeError, "error while closing the HTTP server");
          code = 1;
        }
        try {
          await cleanup?.();
        } catch (error) {
          fail(error, "error during shutdown cleanup");
          code = 1;
        }
        clearTimeout(timer);
        process.exit(code);
      })();
    });
    // Keep-alive sockets with no request in flight would otherwise hold close() open until they time out.
    server.closeIdleConnections();
  };

  for (const signal of signals) process.once(signal, shutdown);
}
