import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import type { ApiError, FolderContents, FolderListing, Outing } from "../api.ts";
import { InvalidSetup, OutingStore } from "../outings/outingStore.ts";
import { listRecordings } from "../recordings/listRecordings.ts";
import { listFolders, resolveFolder } from "./folders.ts";

export interface AppOptions {
  /** Where picking a folder starts, and what `~` means. */
  homeFolder: string;
  /** The built browser page. */
  pageFolder: string;
  /** Where the editor keeps what it saves, such as Outings. Never inside a folder of Recordings. */
  dataFolder: string;
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

export function createApp({ homeFolder, pageFolder, dataFolder }: AppOptions): Hono {
  const app = new Hono();
  const outings = new OutingStore(dataFolder);

  // The app only listens on this Mac, but a website could point its own domain name at
  // 127.0.0.1 and then read the user's folders. Such requests carry that domain as their host.
  app.use(async (c, next) => {
    if (!LOCAL_HOSTS.has(new URL(c.req.url).hostname)) {
      return c.json<ApiError>({ error: "The editor can only be used on this computer" }, 403);
    }
    // Other websites can send a form or plain text here without asking the browser first, but not JSON.
    const mediaType = c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase();
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && mediaType !== "application/json") {
      return c.json<ApiError>({ error: "The editor only accepts JSON" }, 415);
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

  app.get("/api/outings", async (c) => c.json<Outing[]>(await outings.list()));

  app.post("/api/outings", async (c) => {
    const setup = withResolvedFolder(await c.req.json().catch(() => null), homeFolder);
    return c.json<Outing>(await outings.create(setup), 201);
  });

  app.get("/api/outings/:id", async (c) => {
    const outing = await outings.get(c.req.param("id"));
    return outing ? c.json<Outing>(outing) : c.json<ApiError>({ error: NO_SUCH_OUTING }, 404);
  });

  app.patch("/api/outings/:id", async (c) => {
    const changes = withResolvedFolder(await c.req.json().catch(() => null), homeFolder);
    const outing = await outings.update(c.req.param("id"), changes);
    return outing ? c.json<Outing>(outing) : c.json<ApiError>({ error: NO_SUCH_OUTING }, 404);
  });

  app.use(serveStatic({ root: pageFolder }));

  app.onError((error, c) => {
    if (error instanceof InvalidSetup) return c.json<ApiError>({ error: error.message }, 400);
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

const NO_SUCH_OUTING = "This Outing doesn't exist";

/** Lets a folder in an Outing's setup be given the same ways as everywhere else, such as with `~`. */
function withResolvedFolder(setup: unknown, homeFolder: string): unknown {
  if (typeof setup !== "object" || setup === null || !("folder" in setup)) return setup;
  const { folder } = setup;
  return typeof folder === "string" && folder.trim() !== ""
    ? { ...setup, folder: resolveFolder(folder, homeFolder) }
    : setup;
}
