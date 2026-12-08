import { useId, useState } from "react";
import type { FormEvent } from "react";
import type { Question } from "../../shared/types.ts";
import { Button } from "./Button.tsx";

export interface QuestionCardProps {
  question: Question;
  builderTitle: string;
  /** Send the answer through the API. Rejects with the server's error text. */
  onAnswer(text: string): Promise<void>;
}

/**
 * One open builder question: who asks, what it asks, its options as fill-in
 * buttons, what it will do if nobody answers, and the answer box.
 */
export function QuestionCard({ question, builderTitle, onAnswer }: QuestionCardProps) {
  const [answer, setAnswer] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = answer.trim();
    if (text.length === 0 || sending) return;
    setSending(true);
    setError(null);
    try {
      await onAnswer(text);
      setAnswer("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSending(false);
    }
  };

  return (
    <article className="question-card">
      <header className="card-head">
        <span className="card-id">{question.task}</span>
        <span className="card-title" title={builderTitle}>
          {builderTitle}
        </span>
      </header>

      <p className="question-text">{question.text}</p>

      {question.options.length > 0 && (
        <div className="question-options">
          {question.options.map((option) => (
            <Button
              key={option}
              variant="ghost"
              size="sm"
              className={answer === option ? "question-option is-selected" : "question-option"}
              aria-pressed={answer === option}
              onClick={() => setAnswer(option)}
            >
              {option}
            </Button>
          ))}
        </div>
      )}

      {question.builderDefault !== undefined && (
        <p className="question-default">If nobody answers: {question.builderDefault}</p>
      )}

      <form className="question-form" onSubmit={submit}>
        <label className="field-label" htmlFor={inputId}>
          Your answer
        </label>
        <div className="question-form-row">
          <input
            id={inputId}
            className="field-input"
            type="text"
            value={answer}
            onChange={(event) => setAnswer(event.target.value)}
            disabled={sending}
          />
          <Button
            type="submit"
            variant="primary"
            size="sm"
            disabled={sending || answer.trim().length === 0}
          >
            Send answer
          </Button>
        </div>
      </form>

      {error !== null && (
        <p className="card-error" role="alert">
          {error}
        </p>
      )}
    </article>
  );
}
