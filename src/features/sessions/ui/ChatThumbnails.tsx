import { useMemo } from "react";
import { basename } from "../../../platform/tauri/fs";
import { resolveWorkspaceFileReference } from "../../../shared/lib/paths";
import type { Block } from "../model/session";
import {
  resolveToolCallDisplay,
  toolCallLabel,
  toolCallState,
} from "../model/transcriptActivity";
import { isChatImage, useOpenChatFile } from "./ChatImageViewer";
import { LocalMedia } from "./LocalMedia";

/** The rest of a long list stays reachable through the reply's own links. */
const MAX_REPLY_IMAGES = 8;

type OpenFile = (path: string) => void;

// Large enough to read a screenshot, but always whole on screen. The live
// steps window in index.css is sized to hold one of these and its row.
const LARGE = "w-[44rem] max-h-[55vh]";
/** Two to a row where there is room, so several images stay scannable. */
const PAIRED = "w-[calc(50%-0.25rem)] min-w-72 max-h-[55vh]";

/** The image a finished tool call read or wrote, under its row. */
export function ToolImage({
  block,
  cwd,
  onOpenFile,
}: {
  block: Block;
  cwd?: string;
  onOpenFile?: OpenFile;
}) {
  // Until the call finishes, a written image may be missing or half there.
  if (toolCallState(block) !== "accepted") return null;
  const { action, filePath } = resolveToolCallDisplay(
    toolCallLabel(block, cwd),
    block.tool?.preview,
    cwd,
  );
  if (!filePath || !isChatImage(filePath)) return null;
  if (action !== "Read" && action !== "Write" && action !== "Edit") return null;
  return (
    <Thumbnail
      path={filePath}
      cwd={cwd}
      size={LARGE}
      onOpenFile={onOpenFile}
    />
  );
}

/** The images a finished reply mentions, below it so its prose stays whole. */
export function ReplyImages({
  text,
  cwd,
  onOpenFile,
}: {
  text: string;
  cwd?: string;
  onOpenFile?: OpenFile;
}) {
  const paths = useMemo(() => replyImagePaths(text, cwd), [text, cwd]);
  if (paths.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-wrap gap-x-2">
      {paths.map((path) => (
        <Thumbnail
          key={path}
          path={path}
          cwd={cwd}
          size={paths.length > 1 ? PAIRED : LARGE}
          onOpenFile={onOpenFile}
        />
      ))}
    </div>
  );
}

function Thumbnail({
  path,
  cwd,
  size,
  onOpenFile,
}: {
  path: string;
  cwd?: string;
  size: string;
  onOpenFile?: OpenFile;
}) {
  const open = useOpenChatFile(onOpenFile);
  return (
    <LocalMedia
      path={path}
      cwd={cwd}
      label={basename(path)}
      className={`my-1 ${size}`}
      onOpen={open ? () => open(path) : undefined}
      fallback={null}
    />
  );
}

/** Local images a reply names in inline code, links or image syntax. */
export function replyImagePaths(text: string, cwd?: string): string[] {
  const prose = text.replace(/^ {0,3}(`{3,}|~{3,})[\s\S]*?(?:^ {0,3}\1|$(?![\s\S]))/gm, "");
  const paths = new Set<string>();
  const references = prose.matchAll(
    /`([^`\n]+)`|\]\(\s*(?:<([^>\n]+)>|((?:[^()\s]|\([^()\s]*\))+))/g,
  );
  for (const [, code, bracketed, link] of references) {
    const reference = (code ?? bracketed ?? link).trim();
    if (/^(?!file:)[a-z][a-z0-9+.-]+:\/\//i.test(reference)) continue;
    // A glob or a command that ends in an image is not the image.
    if (code && /[*{}<>|"]|^\S+ -/.test(code)) continue;
    const file = resolveWorkspaceFileReference(reference, cwd);
    if (file && !file.navigation && isChatImage(file.path)) paths.add(file.path);
    if (paths.size === MAX_REPLY_IMAGES) break;
  }
  return [...paths];
}
