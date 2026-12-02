import { vendorMarks } from "../lib/vendor-marks";
import type { VendorMark } from "../lib/vendor-marks";
import { cn } from "./ui";

const vendorPatterns: [RegExp, VendorMark][] = [
  [/claude|anthropic/i, "anthropic"],
  [/gemini|gemma|google|palm/i, "google"],
  [/deepseek/i, "deepseek"],
  [/qwen|qwq|tongyi|dashscope/i, "qwen"],
  [/kimi|moonshot/i, "moonshot"],
  [/mistral|mixtral|codestral|devstral|magistral|pixtral/i, "mistral"],
  [/llama|meta-/i, "meta"],
  [/grok|xai/i, "xai"],
  [/minimax|abab/i, "minimax"],
  [/nemotron|nvidia/i, "nvidia"],
  [/doubao|seed-|bytedance/i, "bytedance"],
  [/openrouter/i, "openrouter"],
];

export function vendorOf(model: string): VendorMark | undefined {
  return vendorPatterns.find(([pattern]) => pattern.test(model))?.[1];
}

/** Small vendor logo for a model name; unknown vendors get a monogram tile. */
export function ModelMark({ model, className }: { model: string; className?: string }) {
  const vendor = vendorOf(model);
  if (!vendor) {
    const letter = model.replace(/^.*\//, "").match(/[a-z0-9]/i)?.[0]?.toUpperCase() ?? "?";
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] bg-[var(--surface-muted)] text-[9px] font-bold text-[var(--text-secondary)]",
          className,
        )}
      >
        {letter}
      </span>
    );
  }
  const mark = vendorMarks[vendor];
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      className={cn("size-4 shrink-0", className)}
      fill={mark.color ?? "currentColor"}
      style={mark.color ? undefined : { color: "var(--text)" }}
    >
      <path d={mark.path} />
    </svg>
  );
}

/** Model name with its vendor mark, truncating the name. */
export function ModelName({ model, className }: { model: string; className?: string }) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5", className)}>
      <ModelMark model={model} />
      <span className="truncate">{model}</span>
    </span>
  );
}
