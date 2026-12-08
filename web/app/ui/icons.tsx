// One 16px stroke icon set. No icon library, no emoji. Icons are decorative:
// the button or link that holds one carries the accessible name.
import type { SVGProps } from "react";

export interface IconProps {
  size?: number;
  className?: string;
}

type SvgBaseProps = SVGProps<SVGSVGElement>;

function base(size: number, className?: string): SvgBaseProps {
  return {
    width: size,
    height: size,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.5,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": true,
    focusable: "false",
    className,
    xmlns: "http://www.w3.org/2000/svg",
  };
}

export function IconDashboard({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <rect x="2" y="2" width="5" height="5" rx="1" />
      <rect x="9" y="2" width="5" height="5" rx="1" />
      <rect x="2" y="9" width="5" height="5" rx="1" />
      <rect x="9" y="9" width="5" height="5" rx="1" />
    </svg>
  );
}

export function IconOpus({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M8 1.5 L9.6 6.4 L14.5 8 L9.6 9.6 L8 14.5 L6.4 9.6 L1.5 8 L6.4 6.4 Z" />
    </svg>
  );
}

export function IconBuilders({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <circle cx="3.2" cy="3.5" r="1.2" />
      <line x1="6" y1="3.5" x2="13.5" y2="3.5" />
      <circle cx="3.2" cy="8" r="1.2" />
      <line x1="6" y1="8" x2="13.5" y2="8" />
      <circle cx="3.2" cy="12.5" r="1.2" />
      <line x1="6" y1="12.5" x2="11" y2="12.5" />
    </svg>
  );
}

export function IconTalk({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M2.5 3.5 h11 v7 h-5.5 l-3.5 2.5 v-2.5 h-2 z" />
    </svg>
  );
}

export function IconDiff({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <line x1="2" y1="4" x2="6" y2="4" />
      <line x1="2" y1="8" x2="6" y2="8" />
      <line x1="2" y1="12" x2="6" y2="12" />
      <line x1="10" y1="4" x2="14" y2="4" />
      <line x1="10" y1="8" x2="14" y2="8" />
      <line x1="10" y1="12" x2="14" y2="12" />
      <line x1="8" y1="2.5" x2="8" y2="13.5" />
    </svg>
  );
}

export function IconUsage({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <line x1="3" y1="13" x2="3" y2="9" />
      <line x1="7" y1="13" x2="7" y2="4" />
      <line x1="11" y1="13" x2="11" y2="7" />
      <line x1="15" y1="13" x2="15" y2="2.5" />
    </svg>
  );
}

export function IconStop({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <rect x="4" y="4" width="8" height="8" rx="1" />
    </svg>
  );
}

export function IconSend({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M14 2 L2 7 L7 8.5 L9 13 Z" />
      <line x1="14" y1="2" x2="7" y2="8.5" />
    </svg>
  );
}

export function IconCheck({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M3 8.5 L6.5 12 L13 4" />
    </svg>
  );
}

export function IconX({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <line x1="3.5" y1="3.5" x2="12.5" y2="12.5" />
      <line x1="12.5" y1="3.5" x2="3.5" y2="12.5" />
    </svg>
  );
}

export function IconCircle({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <circle cx="8" cy="8" r="5.5" />
    </svg>
  );
}

export function IconPlus({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <line x1="8" y1="3" x2="8" y2="13" />
      <line x1="3" y1="8" x2="13" y2="8" />
    </svg>
  );
}

export function IconTrash({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M3 4.5 h10" />
      <path d="M6 4.5 v-1.5 h4 v1.5" />
      <path d="M4.5 4.5 l.7 9 h5.6 l.7 -9" />
      <line x1="6.8" y1="7" x2="6.8" y2="11" />
      <line x1="9.2" y1="7" x2="9.2" y2="11" />
    </svg>
  );
}

export function IconChevron({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M6 3.5 L10.5 8 L6 12.5" />
    </svg>
  );
}

export function IconAlert({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M8 2 L14.5 13.5 H1.5 Z" />
      <line x1="8" y1="6" x2="8" y2="9.5" />
      <line x1="8" y1="12" x2="8" y2="12" />
    </svg>
  );
}

export function IconQuestion({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <circle cx="8" cy="8" r="6" />
      <path d="M6.2 6.2 a1.8 1.8 0 1 1 2.7 1.6 c-.7 .4 -.9 .8 -.9 1.5" />
      <line x1="8" y1="11.3" x2="8" y2="11.3" />
    </svg>
  );
}

export function IconTerminal({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <rect x="2" y="3" width="12" height="10" rx="1" />
      <path d="M4.8 6.5 L7.2 8.5 L4.8 10.5" />
      <line x1="8.5" y1="10.5" x2="11" y2="10.5" />
    </svg>
  );
}

export function IconFile({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M4 2 h5 l3 3 v9 h-8 z" />
      <path d="M9 2 v3 h3" />
    </svg>
  );
}

export function IconPaperclip({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M11.5 5.2 L6.2 10.5 a1.8 1.8 0 0 1 -2.6 -2.6 l5.6 -5.6 a3 3 0 0 1 4.2 4.2 l-5.9 5.9 a4.2 4.2 0 0 1 -5.9 -5.9 l5.2 -5.2" />
    </svg>
  );
}

export function IconSearch({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <circle cx="7" cy="7" r="4" />
      <line x1="10" y1="10" x2="14" y2="14" />
    </svg>
  );
}

export function IconGlobe({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <circle cx="8" cy="8" r="6" />
      <line x1="2" y1="8" x2="14" y2="8" />
      <path d="M8 2 c2.6 2.8 2.6 9.2 0 12 c-2.6 -2.8 -2.6 -9.2 0 -12" />
    </svg>
  );
}

export function IconMerge({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <circle cx="3.5" cy="4" r="1.5" />
      <circle cx="12.5" cy="12" r="1.5" />
      <path d="M3.5 5.5 v3 a4.5 4.5 0 0 0 4.5 4.5 h3" />
    </svg>
  );
}
