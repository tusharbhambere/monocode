import {
  useCallback,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { copyText } from "../../../platform/tauri/clipboard";
import { openPathWithDefaultApp, revealPath } from "../../../platform/tauri/fs";
import { IS_MAC, IS_WIN } from "../../../platform/tauri/platform";
import { displayPath, prettyCwd } from "../../../shared/lib/paths";
import { REMOTE_PATH_PREFIX } from "../../../shared/lib/remotePaths";
import type { EditorNavigation, OpenFileFn } from "../../search/model/search";
import { locateReference, type LocatedPath } from "../model/fileIndex";
import { ExplorerMenu, type ExplorerMenuItem } from "./ExplorerMenu";
import { FileActionError } from "./FileActionError";

const REVEAL_LABEL = IS_MAC
  ? "Reveal in Finder"
  : IS_WIN
    ? "Reveal in File Explorer"
    : "Open Containing Folder";

const OPEN_FOLDER_LABEL = IS_MAC
  ? "Open in Finder"
  : IS_WIN
    ? "Open in File Explorer"
    : "Open Folder";

type FileLink = {
  path: string;
  navigation?: EditorNavigation;
  isDir?: boolean;
};

type FileLinkMenu = FileLink & {
  x: number;
  y: number;
  missing?: boolean;
  located: Promise<LocatedPath>;
};

export type OpenFileLinkMenu = (event: ReactMouseEvent, link: FileLink) => void;

function menuItems(
  menu: FileLinkMenu,
  canOpenInMonoCode: boolean,
  canCopyRelativePath: boolean,
): ExplorerMenuItem[] {
  // Finder and default apps only reach files that are on this computer.
  const unreachable =
    !!menu.missing || menu.path.startsWith(REMOTE_PATH_PREFIX);
  return [
    ...(menu.isDir
      ? []
      : [
          {
            kind: "item" as const,
            id: "open-monocode",
            label: "Open in MonoCode",
            disabled: !canOpenInMonoCode,
          },
        ]),
    {
      kind: "item",
      id: "open-default",
      label: menu.isDir ? OPEN_FOLDER_LABEL : "Open in Default App",
      disabled: unreachable,
    },
    {
      kind: "item",
      id: "reveal",
      label: REVEAL_LABEL,
      disabled: unreachable,
    },
    { kind: "sep" },
    { kind: "item", id: "copy-path", label: "Copy Path" },
    ...(canCopyRelativePath
      ? [
          {
            kind: "item" as const,
            id: "copy-relative-path",
            label: "Copy Relative Path",
          },
        ]
      : []),
  ];
}

/** A path as shown to people: `~` for home, no connected-machine address. */
export function filePathTitle(path: string): string {
  return path.startsWith(REMOTE_PATH_PREFIX)
    ? path.slice(REMOTE_PATH_PREFIX.length).replace(/^[^/]*/, "")
    : prettyCwd(path);
}

/**
 * The right-click menu for a file or folder shown in a transcript. A reply
 * often shortens a path, so the menu finds the real one first: it names what
 * its actions will act on, and Reveal goes where a click would.
 */
export function useFileLinkMenu({
  cwd,
  onOpenFile,
}: {
  cwd?: string;
  onOpenFile?: OpenFileFn;
}): {
  openFileMenu: OpenFileLinkMenu;
  openFolder: (path: string) => void;
  fileMenu: ReactNode;
} {
  const [menu, setMenu] = useState<FileLinkMenu | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback((id: string, action: Promise<void>) => {
    setError(null);
    void action.catch((cause) => {
      console.error(`Failed to run file-link action ${id}:`, cause);
      setError(
        `Could not ${id === "open-default" ? "open the file in its default app" : id === "open-folder" ? "open the folder" : "complete the file action"}: ${String(cause)}`,
      );
    });
  }, []);

  const openFileMenu = useCallback<OpenFileLinkMenu>(
    (event, link) => {
      event.preventDefault();
      event.stopPropagation();
      const located = locateReference(cwd, link.path);
      setMenu({ ...link, x: event.clientX, y: event.clientY, located });
      void located.then((found) =>
        setMenu((current) =>
          current?.located === located
            ? {
                ...current,
                path: found.path,
                isDir: found.isDir ?? current.isDir,
                missing: found.missing,
              }
            : current,
        ),
      );
    },
    [cwd],
  );

  const openFolder = useCallback(
    (path: string) =>
      run(
        "open-folder",
        locateReference(cwd, path).then((found) =>
          openPathWithDefaultApp(found.path),
        ),
      ),
    [cwd, run],
  );

  const onPick = (id: string) => {
    if (!menu) return;
    const { path, navigation, located } = menu;
    setMenu(null);
    switch (id) {
      case "open-monocode":
        if (navigation) onOpenFile?.(path, navigation);
        else onOpenFile?.(path);
        break;
      case "open-default":
        run(
          id,
          located.then((found) => openPathWithDefaultApp(found.path)),
        );
        break;
      case "reveal":
        run(
          id,
          located.then((found) => revealPath(found.path)),
        );
        break;
      // Copying must stay inside the click for the webview to allow it.
      case "copy-path":
        run(id, copyText(path));
        break;
      case "copy-relative-path":
        run(id, copyText(displayPath(path, cwd)));
        break;
    }
  };

  return {
    openFileMenu,
    openFolder,
    fileMenu: (
      // Portals still bubble through React, so without this a pick would also
      // click the row the file is in.
      <span className="contents" onClick={(event) => event.stopPropagation()}>
        {menu ? (
          <ExplorerMenu
            x={menu.x}
            y={menu.y}
            width={280}
            items={menuItems(menu, !!onOpenFile, !!cwd)}
            ariaLabel="File link actions"
            header={
              <div className="px-2 pt-1 text-[11px] leading-4 text-content/50">
                <span
                  data-file-link-path
                  className="line-clamp-4 font-mono [overflow-wrap:anywhere]"
                >
                  {filePathTitle(menu.path)}
                </span>
                {menu.missing ? <span>Not found on disk</span> : null}
              </div>
            }
            onPick={onPick}
            onClose={() => setMenu(null)}
          />
        ) : null}
        {error ? (
          <FileActionError message={error} onDismiss={() => setError(null)} />
        ) : null}
      </span>
    ),
  };
}
