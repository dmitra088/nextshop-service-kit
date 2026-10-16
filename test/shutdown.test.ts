import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onShutdown } from "../src/index.js";

// SIGBREAK: a real signal on Windows and a plain event name on Linux, so emitting it never reaches vitest's own
// SIGINT/SIGTERM handling on either platform.
const SIGNAL = "SIGBREAK" as const;

async function listeningServer(): Promise<Server> {
  const server = createServer((_req, res) => res.end("ok"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return server;
}

describe("onShutdown", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.removeAllListeners(SIGNAL);
  });

  it("stops the server, runs cleanup, then exits 0", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const server = await listeningServer();
    const cleanup = vi.fn().mockResolvedValue(undefined);
    const logger = { info: vi.fn(), error: vi.fn() };

    onShutdown(server, cleanup, { logger, signals: [SIGNAL] });
    process.emit(SIGNAL, SIGNAL);

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(cleanup).toHaveBeenCalledOnce();
    expect(server.listening).toBe(false);
    expect(logger.info).toHaveBeenCalledWith(`${SIGNAL} received, shutting down`);
  });

  it("exits 1 when cleanup fails", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const logger = { info: vi.fn(), error: vi.fn() };
    onShutdown(await listeningServer(), () => Promise.reject(new Error("pool.end failed")), { logger, signals: [SIGNAL] });
    process.emit(SIGNAL, SIGNAL);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(logger.error).toHaveBeenCalled();
  });

  it("gives up and exits 1 when closing hangs past the timeout", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const logger = { info: vi.fn(), error: vi.fn() };
    onShutdown(await listeningServer(), () => new Promise(() => undefined), { logger, timeoutMs: 50, signals: [SIGNAL] });
    process.emit(SIGNAL, SIGNAL);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
  });
});
