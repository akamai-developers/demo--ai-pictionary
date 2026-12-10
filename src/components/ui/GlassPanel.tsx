import type { ComponentPropsWithoutRef, ElementType } from "react";

type GlassPanelProps<T extends ElementType> = {
  as?: T;
  /**
   * Backdrop blur. Off by default: at 4K a large blurred area costs four
   * times the pixels. Use it only on small panels.
   */
  blur?: boolean;
  className?: string;
} & Omit<ComponentPropsWithoutRef<T>, "as" | "className">;

/** A dark glass surface with a hairline border and a top highlight. */
export function GlassPanel<T extends ElementType = "div">({ as, blur = false, className = "", ...rest }: GlassPanelProps<T>) {
  const Component = (as ?? "div") as ElementType;
  return (
    <Component
      className={[
        "relative rounded-[0.875rem] border border-line bg-surface/75",
        "shadow-[inset_0_1px_0_rgb(255_255_255/0.06),0_1.25rem_3rem_-1.5rem_rgb(0_0_0/0.8)]",
        blur ? "backdrop-blur-md" : "",
        className,
      ].join(" ")}
      {...rest}
    />
  );
}
