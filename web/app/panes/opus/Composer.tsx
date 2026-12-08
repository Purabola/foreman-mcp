import { useId, useState } from "react";
import type { FormEvent } from "react";
import { Button } from "../../ui/Button.tsx";

export interface ComposerProps {
  placeholder: string;
  /** Send the text through the API. The error text is shown above the box. */
  onSend(text: string): Promise<void>;
}

/**
 * The message box. Enter sends, Shift+Enter writes a new line, and Send is
 * disabled while a message is in flight. A failed send keeps the text.
 */
export function Composer({ placeholder, onSend }: ComposerProps) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();

  const send = async () => {
    const value = text.trim();
    if (value.length === 0 || sending) return;
    setSending(true);
    setError(null);
    try {
      await onSend(value);
      setText((current) => (current === text ? "" : current));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSending(false);
    }
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void send();
  };

  return (
    <form className="composer" onSubmit={submit}>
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
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          void send();
        }}
      />
      <div className="composer-foot">
        <span className="composer-hint">Enter to send, Shift+Enter for a new line</span>
        <Button type="submit" variant="primary" size="sm" disabled={sending}>
          Send
        </Button>
      </div>
    </form>
  );
}
