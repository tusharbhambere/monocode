import { createRoot } from "react-dom/client";
import type { Block } from "../../src/features/sessions/model/session";
import "../../src/styles/index.css";

const cwd = "/Users/me/work";
const entry = (relative: string, isDir = false) => ({
  name: relative.slice(relative.lastIndexOf("/") + 1),
  path: `${cwd}/${relative}`,
  relative,
  ...(isDir ? { isDir } : {}),
});
const entries = [
  entry("app/docs/guide.md"),
  entry("app/src/main.ts"),
  entry("app/shots/home.png"),
  entry("app", true),
  entry("app/docs", true),
  entry("app/src", true),
];
const calls: { command: string; args: Record<string, unknown> }[] = [];

// Only native IPC is replaced; the transcript, menu and stylesheet are real.
Object.assign(window, {
  fileLinkCalls: calls,
  __TAURI_INTERNALS__: {
    invoke: async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "list_project_files") return entries;
      if (command === "inspect_paths")
        return (args.paths as string[]).flatMap((path) => {
          const found = entries.find((item) => item.path === path);
          return found
            ? [{ path, name: found.name, size: 1, isDir: !!found.isDir }]
            : [];
        });
      if (command === "read_binary_file") {
        if (args.path !== `${cwd}/app/shots/home.png`)
          throw new Error("No such file");
        const canvas = new OffscreenCanvas(320, 200);
        const context = canvas.getContext("2d")!;
        context.fillStyle = "teal";
        context.fillRect(0, 0, 320, 200);
        return (await canvas.convertToBlob()).arrayBuffer();
      }
      if (command === "reveal_path" || command === "open_path_with_default_app") {
        calls.push({ command, args });
        if ((window as { failFileActions?: boolean }).failFileActions)
          throw new Error("Finder did not answer");
        return null;
      }
      throw new Error(`Unexpected command: ${command}`);
    },
    transformCallback: () => 0,
  },
});

const blocks: Block[] = [
  { id: "user", role: "user", text: "Where is the guide?" },
  {
    id: "read",
    role: "tool",
    text: "Read app/src/main.ts",
    tool: {
      kind: "read",
      title: "Read app/src/main.ts",
      status: "completed",
      preview: { kind: "read", path: `${cwd}/app/src/main.ts` },
    },
  } as Block,
  {
    id: "read-image",
    role: "tool",
    text: "Read app/shots/home.png",
    tool: {
      kind: "read",
      title: "Read app/shots/home.png",
      status: "completed",
      preview: { kind: "read", path: `${cwd}/app/shots/home.png` },
    },
  } as Block,
  {
    id: "reply",
    role: "assistant",
    text: "The guide is `docs/guide.md`, beside `app/src/` and [the guide link](docs/guide.md). It is served as `text/markdown`. The screenshot is `shots/home.png`.",
  },
];

// `?live` leaves the turn running, with its steps in their short window.
const live = new URLSearchParams(location.search).has("live");

async function start() {
  const { AgentTranscript } = await import(
    "../../src/features/sessions/ui/AgentTranscript"
  );
  const { loadProjectFiles } = await import(
    "../../src/features/files/model/fileIndex"
  );
  await loadProjectFiles(cwd);
  createRoot(document.getElementById("root")!).render(
    <div className="transcript-composer-fade flex h-full flex-col">
      <AgentTranscript
        blocks={live ? blocks.slice(0, -1) : blocks}
        busy={live}
        cwd={cwd}
        visible
        onOpenFile={(path) =>
          calls.push({ command: "open_file", args: { path } })
        }
        onAddToChat={() => {}}
      />
    </div>,
  );
}

void start();
