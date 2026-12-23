import type { ModelBadge as Badge } from "../model/models";

/** Account access beside a model's name, such as "CVP: Defense Access". */
export function ModelBadge({
  badge,
  compact = false,
  className = "",
}: {
  badge: Badge;
  /** Show the short form where the full label would not fit. */
  compact?: boolean;
  className?: string;
}) {
  return (
    <span
      title={compact ? `${badge.label} · ${badge.description}` : badge.description}
      className={`shrink-0 whitespace-nowrap rounded-full bg-content/8 px-1.5 text-[10px] leading-4 text-content/60 ${className}`}
    >
      {compact ? badge.short : badge.label}
    </span>
  );
}
