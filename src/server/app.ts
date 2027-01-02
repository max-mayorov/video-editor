import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { access } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import type { Analysis, ApiError, FolderContents, FolderListing, Outing, Proposing, Still } from "../api.ts";
import { Analyses } from "../analysis/analyses.ts";
import { type Claude, ClaudeError } from "../claude/claude.ts";
import { Proposals } from "../proposals/proposals.ts";
import { InvalidSetup, OutingStore } from "../outings/outingStore.ts";
import { listRecordings } from "../recordings/listRecordings.ts";
import { type Stitcher, StitchingError } from "../stitching/stitcher.ts";
import { listFolders, resolveFolder } from "./folders.ts";

export interface AppOptions {
  /** Where picking a folder starts, and what `~` means. */
  homeFolder: string;
  /** The built browser page. */
  pageFolder: string;
  stitcher: Stitcher;
  /** Where the editor keeps what it saves, such as Outings. Never inside a folder of Recordings. */
  dataFolder: string;
  /** Tests give a stand-in, so that they never reach the real Claude API. */
  claude: Claude;
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

export function createApp(
  { homeFolder, pageFolder, dataFolder, stitcher, claude }: AppOptions,
  analyses = new Analyses(dataFolder, stitcher),
  proposals = new Proposals(dataFolder, analyses, claude),
): Hono {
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

  app.get("/api/outings/:id/analysis", async (c) => {
    const outing = await outings.get(c.req.param("id"));
    if (!outing) return c.json<ApiError>({ error: NO_SUCH_OUTING }, 404);
    return c.json<Analysis>(await analyses.get(outing.id));
  });

  app.post("/api/outings/:id/analysis/:action{start|stop}", async (c) => {
    const outing = await outings.get(c.req.param("id"));
    if (!outing) return c.json<ApiError>({ error: NO_SUCH_OUTING }, 404);
    if (c.req.param("action") === "start") await analyses.start(outing.id);
    else await analyses.stop(outing.id);
    return c.json<Analysis>(await analyses.get(outing.id));
  });

  app.get("/api/outings/:id/stills", async (c) => {
    const outing = await outings.get(c.req.param("id"));
    if (!outing) return c.json<ApiError>({ error: NO_SUCH_OUTING }, 404);
    return c.json<Still[]>(await analyses.stills(outing.id));
  });

  app.get("/api/outings/:id/still", async (c) => {
    const outing = await outings.get(c.req.param("id"));
    if (!outing) return c.json<ApiError>({ error: NO_SUCH_OUTING }, 404);
    const { recording = "", seconds } = c.req.query();
    const still = await analyses.picture(outing.id, recording, Number(seconds));
    if (!still) return c.json<ApiError>({ error: "There is no such still" }, 404);
    return c.body(still, 200, { "Content-Type": "image/jpeg", "Cache-Control": "no-store" });
  });

  app.get("/api/outings/:id/proposals", async (c) => {
    const outing = await outings.get(c.req.param("id"));
    if (!outing) return c.json<ApiError>({ error: NO_SUCH_OUTING }, 404);
    return c.json<Proposing>(await proposals.get(outing.id));
  });

  app.post("/api/outings/:id/proposals/start", async (c) => {
    const outing = await outings.get(c.req.param("id"));
    if (!outing) return c.json<ApiError>({ error: NO_SUCH_OUTING }, 404);
    const body = (await c.req.json().catch(() => null)) as { agreedUsd?: unknown } | null;
    await proposals.start(outing.id, body?.agreedUsd);
    return c.json<Proposing>(await proposals.get(outing.id));
  });

  app.use(serveStatic({ root: pageFolder }));

  app.onError((error, c) => {
    if (error instanceof StitchingError) return c.json<ApiError>({ error: error.message }, 500);
    if (error instanceof InvalidSetup) return c.json<ApiError>({ error: error.message }, 400);
    if (error instanceof ClaudeError) return c.json<ApiError>({ error: error.message }, 409);
    const code = "code" in error ? error.code : undefined;
    if (code === "ENOENT") return c.json<ApiError>({ error: missing(c.req.path) }, 404);
    if (code === "ENOTDIR") return c.json<ApiError>({ error: "This is not a folder" }, 400);
    if (code === "EACCES" || code === "EPERM") {
      return c.json<ApiError>({ error: "The editor isn't allowed to read this folder" }, 403);
    }
    if (code === "ENOSPC") return c.json<ApiError>({ error: "There isn't enough room on this Mac" }, 507);
    console.error(error);
    return c.json<ApiError>({ error: "Something went wrong in the editor" }, 500);
  });

  return app;
}

function missing(requestPath: string): string {
  return requestPath === "/api/video" ? "This Recording isn't there any more" : "This folder doesn't exist";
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
