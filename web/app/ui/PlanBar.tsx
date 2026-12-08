import { useState } from "react";
import type { ComponentType } from "react";
import type { Plan, PlanStep, PlanStepStatus } from "../../shared/types.ts";
import type { IconProps } from "./icons.tsx";
import { IconAlert, IconCheck, IconChevron, IconCircle, IconX } from "./icons.tsx";
import { Panel } from "./Panel.tsx";

const STATUS_WORD: Record<PlanStepStatus, string> = {
  todo: "todo",
  doing: "doing",
  done: "done",
  blocked: "blocked",
  dropped: "dropped",
};

const STATUS_ICON: Record<PlanStepStatus, ComponentType<IconProps>> = {
  todo: IconCircle,
  doing: IconChevron,
  done: IconCheck,
  blocked: IconAlert,
  dropped: IconX,
};

export interface PlanBarProps {
  plan: Plan;
}

/**
 * The plan: goal, done/total count with percent, one meter segment per step
 * coloured by status, then the steps as chips. Dropped steps stay visible but
 * are left out of the count and the percent.
 */
export function PlanBar({ plan }: PlanBarProps) {
  const [selected, setSelected] = useState<string | null>(null);

  const active = plan.steps.filter((step) => step.status !== "dropped");
  const total = active.length;
  const done = active.filter((step) => step.status === "done").length;
  const percent = total === 0 ? 0 : Math.round((done / total) * 100);
  const selectedStep: PlanStep | undefined = plan.steps.find((step) => step.id === selected);

  const toggle = (step: PlanStep) => {
    setSelected((current) => (current === step.id ? null : step.id));
  };

  return (
    <Panel title="Plan" className="plan-bar">
      <div className="plan-head">
        <p className="plan-goal">{plan.goal}</p>
        <span className="plan-count">
          <span className="plan-fraction">
            {done}/{total}
          </span>
          <span className="plan-percent">{percent}%</span>
        </span>
      </div>

      <div
        className="plan-meter"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-label={`plan progress: ${done} of ${total} steps done`}
      >
        {plan.steps.map((step) => (
          <span
            key={step.id}
            className={`plan-seg plan-seg-${step.status}`}
            title={`${step.title}: ${STATUS_WORD[step.status]}`}
          />
        ))}
      </div>

      <div className="plan-chips">
        {plan.steps.map((step) => {
          const Icon = STATUS_ICON[step.status];
          return (
            <button
              key={step.id}
              type="button"
              className={`plan-chip plan-chip-${step.status}`}
              title={STATUS_WORD[step.status]}
              aria-label={`${step.title}: ${STATUS_WORD[step.status]}`}
              aria-pressed={selected === step.id}
              onClick={() => toggle(step)}
            >
              <Icon size={14} className="plan-chip-icon" />
              <span className="plan-chip-title">{step.title}</span>
            </button>
          );
        })}
      </div>

      {selectedStep !== undefined && selectedStep.note !== undefined && (
        <p className="plan-note">
          <span className="plan-note-step">{selectedStep.title}</span>
          {selectedStep.note}
        </p>
      )}
    </Panel>
  );
}
