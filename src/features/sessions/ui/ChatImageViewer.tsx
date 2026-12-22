import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { basename, readBinaryFile } from "../../../platform/tauri/fs";
import { ImageLightbox } from "../../../shared/ui/ImageLightbox";
import { locateReference } from "../../files/model/fileIndex";
import { isImagePath, sniffDocumentImageMime } from "../../files/model/filePreview";
import type { OpenFileFn } from "../../search/model/search";

type ShowImage = (path: string, fallback: () => void) => void;

const ShowImageContext = createContext<ShowImage | null>(null);

/**
 * Shows the images a chat names over the chat itself, whichever agent named
 * them. One viewer serves the whole transcript, because the row that opened it
 * can fold away or be trimmed while the image is still being looked at.
 */
export function ChatImageViewer({
  cwd,
  visible,
  children,
}: {
  cwd?: string;
  visible: boolean;
  children: ReactNode;
}) {
  const [image, setImage] = useState<{ url: string; name: string } | null>(
    null,
  );
  // Only the latest click may open the viewer or fall back to a tab.
  const request = useRef(0);

  const show = useCallback<ShowImage>(
    (path, fallback) => {
      const id = ++request.current;
      void loadImage(path, cwd).then(
        (blob) => {
          if (id !== request.current) return;
          setImage({ url: URL.createObjectURL(blob), name: basename(path) });
        },
        () => {
          if (id === request.current) fallback();
        },
      );
    },
    [cwd],
  );

  useEffect(() => {
    if (!image) return;
    return () => URL.revokeObjectURL(image.url);
  }, [image]);

  useEffect(() => {
    if (!visible) return;
    return () => {
      request.current += 1;
      setImage(null);
    };
  }, [visible]);

  return (
    <ShowImageContext.Provider value={show}>
      {children}
      {image && visible ? (
        <ImageLightbox
          key={image.url}
          src={image.url}
          alt={image.name}
          onClose={() => setImage(null)}
        />
      ) : null}
    </ShowImageContext.Provider>
  );
}

/**
 * `onOpenFile` for a file named in a chat: an image opens in the chat's viewer,
 * and in a tab only when it cannot be shown there. Outside a chat, and for
 * every other file, it is `onOpenFile` itself.
 */
export function useOpenChatFile(
  onOpenFile: OpenFileFn | undefined,
): OpenFileFn | undefined {
  const show = useContext(ShowImageContext);
  const open = useCallback<OpenFileFn>(
    (path, ...rest) => {
      const openTab = () => onOpenFile?.(path, ...rest);
      // A line number asks for an SVG's source, not its picture.
      if (show && !rest[0] && isChatImage(path)) show(path, openTab);
      else openTab();
    },
    [show, onOpenFile],
  );
  return show && onOpenFile ? open : onOpenFile;
}

/** Whether a chat can show this path as a picture. */
export function isChatImage(path: string): boolean {
  return isImagePath(path) || /\.svg$/i.test(path);
}

/** An image named in a chat, found even when its path was shortened. */
export async function loadImage(
  path: string,
  cwd: string | undefined,
): Promise<Blob> {
  let found = path;
  let bytes: Uint8Array;
  try {
    bytes = await readBinaryFile(path);
  } catch (error) {
    // Agents shorten paths, so look for the file as opening a tab would.
    found = (await locateReference(cwd, path)).path;
    if (found === path) throw error;
    bytes = await readBinaryFile(found);
  }
  const type = sniffDocumentImageMime(found, bytes);
  if (!type) throw new Error("Not an image");
  return new Blob([bytes as BlobPart], { type });
}
