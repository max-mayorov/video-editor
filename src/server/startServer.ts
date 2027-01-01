import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { type AppOptions, createApp } from "./app.ts";

export interface RunningServer {
  url: string;
  address: AddressInfo;
  close(): Promise<void>;
}

/** Starts the app so that only this computer can reach it. Port 0 picks a free port. */
export function startServer(options: AppOptions & { port: number }): Promise<RunningServer> {
  return new Promise((resolve, reject) => {
    const server = serve(
      { fetch: createApp(options).fetch, hostname: "127.0.0.1", port: options.port },
      (address) => {
        resolve({
          url: `http://127.0.0.1:${address.port}`,
          address,
          close: () =>
            new Promise((done, failed) => {
              server.close((error) => {
                if (error) failed(error);
                else done();
              });
            }),
        });
      },
    );
    server.once("error", reject);
  });
}
