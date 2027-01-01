import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import type { ApiError, FolderContents, FolderListing } from "../api.ts";
import { listRecordings } from "../recordings/listRecordings.ts";
import { listFolders, resolveFolder } from "./folders.ts";

export interface AppOptions {
  /** Where picking a folder starts, and what `~` means. */
  homeFolder: string;
  /** The built browser page. */
  pageFolder: string;
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

export function createApp({ homeFolder, pageFolder }: AppOptions): Hono {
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

  app.use(serveStatic({ root: pageFolder }));

  app.onError((error, c) => {
    const code = "code" in error ? error.code : undefined;
    if (code === "ENOENT") return c.json<ApiError>({ error: "This folder doesn't exist" }, 404);
    if (code === "ENOTDIR") return c.json<ApiError>({ error: "This is not a folder" }, 400);
    if (code === "EACCES" || code === "EPERM") {
      return c.json<ApiError>({ error: "The editor isn't allowed to read this folder" }, 403);
    }
    console.error(error);
    return c.json<ApiError>({ error: "Something went wrong in the editor" }, 500);
  });

  return app;
}
