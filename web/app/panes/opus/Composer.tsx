import {
  forwardRef,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import type { ClipboardEvent, FormEvent } from "react";
import type { Attachment } from "../../../shared/types.ts";
import { Button } from "../../ui/Button.tsx";
import { IconFile, IconPaperclip, IconX } from "../../ui/icons.tsx";

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const OVERSIZE_MESSAGE = "Larger than the 20 MB limit.";
const ATTACHMENTS_ONLY_TEXT = "See the attached files.";

type ChipStatus = "uploading" | "ready" | "error";

interface Chip {
  key: string;
  name: string;
  size: number;
  previewUrl: string | null;
  status: ChipStatus;
  error: string | null;
  attachmentId: string | null;
}

export interface ComposerProps {
  placeholder: string;
  /** Upload one file; resolves with the server's Attachment record. */
  onUpload(file: File): Promise<Attachment>;
  /** Send the text and the ids of the ready attachments. */
  onSend(text: string, attachmentIds: string[]): Promise<void>;
}

/** Lets the pane forward files dropped on the thread to the composer. */
export interface ComposerHandle {
  addFiles(files: File[]): void;
}

function messageOf(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function statusText(chip: Chip): string {
  if (chip.status === "uploading") return "uploading";
  if (chip.status === "ready") return "ready";
  return `error: ${chip.error ?? "upload failed"}`;
}

function AttachmentChip({ chip, onRemove }: { chip: Chip; onRemove: (key: string) => void }) {
  return (
    <li className={`attach-chip is-${chip.status}`}>
      <span className="attach-preview">
        {chip.previewUrl !== null ? (
          <img src={chip.previewUrl} alt="" />
        ) : (
          <IconFile size={16} />
        )}
      </span>
      <span className="attach-info">
        <span className="attach-name" title={chip.name}>
          {chip.name}
        </span>
        <span className="attach-meta">
          <span className="attach-size">{formatSize(chip.size)}</span>
          <span className="attach-status">{statusText(chip)}</span>
        </span>
      </span>
      <button
        type="button"
        className="attach-remove"
        aria-label={`Remove ${chip.name}`}
        onClick={() => onRemove(chip.key)}
      >
        <IconX size={12} />
      </button>
    </li>
  );
}

/**
 * The message box. Enter sends, Shift+Enter writes a new line. Files attach by
 * the paperclip, by paste (images) or by a drop on the pane, upload at once and
 * become chips above the box. Send passes the ready ids and waits for no upload.
 */
export const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer(
  { placeholder, onUpload, onSend },
  ref,
) {
  const [text, setText] = useState("");
  const [chips, setChips] = useState<Chip[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const fileInput = useRef<HTMLInputElement | null>(null);
  const seq = useRef(0);
  const objectUrls = useRef<Set<string>>(new Set());

  const revokeUrl = (url: string) => {
    if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
    objectUrls.current.delete(url);
  };

  useEffect(() => {
    const urls = objectUrls.current;
    return () => {
      for (const url of urls) {
        if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
      }
      urls.clear();
    };
  }, []);

  const addFiles = (files: File[]) => {
    for (const file of files) {
      seq.current += 1;
      const key = `attach-${seq.current}`;
      const isImage = file.type.startsWith("image/");
      let previewUrl: string | null = null;
      if (isImage && typeof URL.createObjectURL === "function") {
        previewUrl = URL.createObjectURL(file);
        objectUrls.current.add(previewUrl);
      }

      if (file.size > MAX_FILE_BYTES) {
        setChips((current) => [
          ...current,
          {
            key,
            name: file.name,
            size: file.size,
            previewUrl,
            status: "error",
            error: OVERSIZE_MESSAGE,
            attachmentId: null,
          },
        ]);
        continue;
      }

      setChips((current) => [
        ...current,
        {
          key,
          name: file.name,
          size: file.size,
          previewUrl,
          status: "uploading",
          error: null,
          attachmentId: null,
        },
      ]);

      void onUpload(file)
        .then((attachment) => {
          setChips((current) =>
            current.map((chip) =>
              chip.key === key
                ? {
                    ...chip,
                    name: attachment.name,
                    size: attachment.size,
                    status: "ready",
                    attachmentId: attachment.id,
                  }
                : chip,
            ),
          );
        })
        .catch((failure: unknown) => {
          setChips((current) =>
            current.map((chip) =>
              chip.key === key
                ? { ...chip, status: "error", error: messageOf(failure) }
                : chip,
            ),
          );
        });
    }
  };

  useImperativeHandle(ref, () => ({ addFiles }));

  const removeChip = (key: string) => {
    const chip = chips.find((item) => item.key === key);
    if (chip !== undefined && chip.previewUrl !== null) revokeUrl(chip.previewUrl);
    setChips((current) => current.filter((item) => item.key !== key));
  };

  const uploading = chips.some((chip) => chip.status === "uploading");
  const readyIds = chips
    .filter((chip) => chip.status === "ready" && chip.attachmentId !== null)
    .map((chip) => chip.attachmentId as string);

  const send = async () => {
    if (sending || uploading) return;
    const raw = text.trim();
    if (raw.length === 0 && readyIds.length === 0) return;
    const value = raw.length === 0 ? ATTACHMENTS_ONLY_TEXT : raw;

    setSending(true);
    setError(null);
    try {
      await onSend(value, readyIds);
      setText((current) => (current.trim() === raw ? "" : current));
      for (const chip of chips) {
        if (chip.previewUrl !== null) revokeUrl(chip.previewUrl);
      }
      setChips([]);
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setSending(false);
    }
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void send();
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const isImage = (file: File | null): file is File =>
      file !== null && file.type.startsWith("image/");
    const pasted = Array.from(event.clipboardData.files).filter(isImage);
    // Some browsers expose a pasted screenshot only through items.
    const fromItems =
      pasted.length > 0
        ? []
        : Array.from(event.clipboardData.items)
            .filter((item) => item.kind === "file")
            .map((item) => item.getAsFile())
            .filter(isImage);
    const images = pasted.length > 0 ? pasted : fromItems;
    if (images.length === 0) return;
    event.preventDefault();
    addFiles(images);
  };

  return (
    <form className="composer" onSubmit={submit}>
      {chips.length > 0 && (
        <ul className="attach-list" aria-label="Attachments">
          {chips.map((chip) => (
            <AttachmentChip key={chip.key} chip={chip} onRemove={removeChip} />
          ))}
        </ul>
      )}

      {error !== null && (
        <p className="composer-error" role="alert">
          {error}
        </p>
      )}

      <label className="opus-sr-only" htmlFor={inputId}>
        Message Opus
      </label>
      <textarea
        id={inputId}
        className="composer-input"
        rows={2}
        value={text}
        placeholder={placeholder}
        onChange={(event) => setText(event.target.value)}
        onPaste={onPaste}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          void send();
        }}
      />

      <div className="composer-foot">
        <div className="composer-tools">
          <Button
            size="sm"
            className="composer-attach"
            aria-label="Attach files"
            onClick={() => fileInput.current?.click()}
          >
            <IconPaperclip size={16} />
          </Button>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            className="composer-file-input"
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              if (files.length > 0) addFiles(files);
              event.target.value = "";
            }}
          />
          <span className="composer-hint">Enter to send, Shift+Enter for a new line</span>
        </div>
        <Button type="submit" variant="primary" size="sm" disabled={sending || uploading}>
          Send
        </Button>
      </div>
    </form>
  );
});
