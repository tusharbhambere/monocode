export function MonoCodeLogo({
  variant = "mark",
  className = "h-6 w-6",
}: {
  className?: string;
  variant?: "loader" | "mark" | "settled";
}) {
  return <img data-variant={variant} src="/monocode.png" alt="" className={className} />;
}
