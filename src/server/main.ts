import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeOnThisMac } from "../claude/claudeOnThisMac.ts";
import { stitcherForThisComputer } from "../stitching/stitcherForThisComputer.ts";
import { startServer } from "./startServer.ts";

const port = Number(process.env.PORT ?? 4360);

try {
  const { url } = await startServer({
    homeFolder: homedir(),
    // Where macOS apps keep their own files, well away from any folder of Recordings.
    dataFolder: join(homedir(), "Library", "Application Support", "360 Video Editor"),
    pageFolder: fileURLToPath(new URL("../../dist", import.meta.url)),
    stitcher: stitcherForThisComputer(),
    claude: claudeOnThisMac(),
    port,
  });
  console.log(`The editor is running. Open ${url} in your browser. Press Ctrl+C to stop it.`);
} catch (error) {
  if (error instanceof Error && "code" in error && error.code === "EADDRINUSE") {
    console.error(
      `Port ${port} is already in use. Is the editor already running? To use another: PORT=4361 npm start`,
    );
    process.exit(1);
  }
  throw error;
}
