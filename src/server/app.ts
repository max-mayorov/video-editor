import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { access } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import type { ApiError, FolderContents, FolderListing } from "../api.ts";
import { listRecordings } from "../recordings/listRecordings.ts";
import { type Stitcher, StitchingError } from "../stitching/stitcher.ts";
import { listFolders, resolveFolder } from "./folders.ts";

export interface AppOptions {
  /** Where picking a folder starts, and what `~` means. */
  homeFolder: string;
  /** The built browser page. */
  pageFolder: string;
  stitcher: Stitcher;
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

export function createApp({ homeFolder, pageFolder, stitcher }: AppOptions): Hono {
  const app = new Hono();

  // The app only listens on this Mac, but a website could point its own domain name at
  // 127.0.0.1 and then read the user's folders. Such requests carry that domain as their host.
  app.use(async (c, next) => {
    if (!LOCAL_HOSTS.has(new URL(c.req.url).hostname)) {
      return c.json<ApiError>({ error: "The editor can only be used on this computer" }, 403);
    }
    await next();
  });

  app.get("/api/folders", async (c) => {
    const path = resolveFolder(c.req.query("path"), homeFolder);
    return c.json<FolderListing>(await listFolders(path));
  });

  app.get("/api/recordings", async (c) => {
    const folder = c.req.query("folder");
    if (!folder) return c.json<ApiError>({ error: "No folder was chosen" }, 400);
    return c.json<FolderContents>(await listRecordings(resolveFolder(folder, homeFolder)));
  });

  app.get("/api/video", async (c) => {
    const { folder, recording } = c.req.query();
    const start = Number(c.req.query("start") ?? 0);
    if (!folder || !recording || basename(recording) !== recording || !(start >= 0 && start < Infinity)) {
      return c.json<ApiError>({ error: "No Recording was chosen" }, 400);
    }
    const path = join(resolveFolder(folder, homeFolder), recording);
    await access(path);
    const { type, video } = await stitcher.stitch(path, start);
    c.req.raw.signal.addEventListener("abort", () => video.destroy());
    if (c.req.raw.signal.aborted) video.destroy();
    return c.body(Readable.toWeb(video) as ReadableStream<Uint8Array<ArrayBuffer>>, 200, {
      "Content-Type": type,
      "Cache-Control": "no-store",
    });
  });

  app.use(serveStatic({ root: pageFolder }));

  app.onError((error, c) => {
    if (error instanceof StitchingError) return c.json<ApiError>({ error: error.message }, 500);
    const code = "code" in error ? error.code : undefined;
    if (code === "ENOENT") return c.json<ApiError>({ error: missing(c.req.path) }, 404);
    if (code === "ENOTDIR") return c.json<ApiError>({ error: "This is not a folder" }, 400);
    if (code === "EACCES" || code === "EPERM") {
      return c.json<ApiError>({ error: "The editor isn't allowed to read this folder" }, 403);
    }
    console.error(error);
    return c.json<ApiError>({ error: "Something went wrong in the editor" }, 500);
  });

  return app;
}

function missing(requestPath: string): string {
  return requestPath === "/api/video" ? "This Recording isn't there any more" : "This folder doesn't exist";
}
