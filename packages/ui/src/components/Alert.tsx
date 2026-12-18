import type { ComponentProps } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../lib/cn.ts";

// eslint-disable-next-line no-control-regex
export function alertNameText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function alertNameSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const alertNameValueIdFields = new Set(["variant", "kind", "type", "source"])
const alertNameValueSourceFields = new Set([])
export function alertNameValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (alertNameValueIdFields.has(field)) return alertNameText(value)
    if (alertNameValueSourceFields.has(field)) return alertNameSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(alertNameValue(item, depth + 1, seen, field))
    return items
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const plain: Record<string, unknown> = {}
    seen.set(value, plain)
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const clean = alertNameText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (alertNameValueIdFields.has(field) || alertNameValueSourceFields.has(field)) ? field : clean
      const cleaned = alertNameValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function alertNameName(value: unknown): string {
  return typeof value === "string" ? alertNameText(value) : ""
}

const alertVariants = cva("rounded-md border-l-4 bg-muted px-4 py-3 text-sm text-foreground", {
  variants: { variant: { info: "border-border", ok: "border-ok", warn: "border-warn", destructive: "border-destructive" } },
  defaultVariants: { variant: "info" },
});

export type AlertProps = ComponentProps<"div"> & VariantProps<typeof alertVariants>;

/** A message about what just happened. `warn` and `destructive` interrupt a screen reader; the others wait their turn. */
export function Alert(rawProps: AlertProps) {
  const { variant: rawVariant, className, ...props } = alertNameValue(rawProps) as AlertProps;
  const variant = rawVariant === undefined ? undefined : alertNameText(rawVariant) as typeof rawVariant;
  const urgent = variant === "warn" || variant === "destructive";
  return <div role={urgent ? "alert" : "status"} className={cn(alertVariants({ variant }), className)} {...props} />;
}
