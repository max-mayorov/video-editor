import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { Analyses } from "../analysis/analyses.ts";
import { Proposals } from "../proposals/proposals.ts";
import { type AppOptions, createApp } from "./app.ts";

export interface RunningServer {
  url: string;
  address: AddressInfo;
  close(): Promise<void>;
}

/**
 * Starts the app so that only this computer can reach it, and goes on with analyses that were interrupted.
 * Port 0 picks a free port.
 */
export function startServer(options: AppOptions & { port: number }): Promise<RunningServer> {
  const analyses = new Analyses(options.dataFolder, options.stitcher);
  const proposals = new Proposals(options.dataFolder, analyses, options.claude);
  return new Promise((resolve, reject) => {
    const server = serve(
      { fetch: createApp(options, analyses, proposals).fetch, hostname: "127.0.0.1", port: options.port },
      (address) => {
        // Only now, because the editor may turn out to be running already.
        analyses.resume().catch((error: unknown) => {
          console.error("Interrupted analyses can't go on", error);
        });
        proposals.resume().catch((error: unknown) => {
          console.error("Finding Moments can't go on", error);
        });
        resolve({
          url: `http://127.0.0.1:${address.port}`,
          address,
          close: async () => {
            await new Promise<void>((done, failed) => {
              server.close((error) => {
                if (error) failed(error);
                else done();
              });
            });
            await Promise.all([analyses.interrupt(), proposals.interrupt()]);
          },
        });
      },
    );
    server.once("error", reject);
  });
}
