import type { ComponentProps } from "react";
import { Slot } from "@radix-ui/react-slot";
import { cn } from "../lib/cn.ts";

// eslint-disable-next-line no-control-regex
export function cardNameText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function cardNameSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const cardNameValueIdFields = new Set(["kind", "type", "variant", "source"])
const cardNameValueSourceFields = new Set([])
export function cardNameValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (cardNameValueIdFields.has(field)) return cardNameText(value)
    if (cardNameValueSourceFields.has(field)) return cardNameSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(cardNameValue(item, depth + 1, seen, field))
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
      const clean = cardNameText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (cardNameValueIdFields.has(field) || cardNameValueSourceFields.has(field)) ? field : clean
      const cleaned = cardNameValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function cardNameName(value: unknown): string {
  return typeof value === "string" ? cardNameText(value) : ""
}

export type CardProps = ComponentProps<"div"> & {
  /** Renders the single child element with the card's styles, for a card that is a link as a whole. */
  asChild?: boolean;
};
export type CardTitleProps = ComponentProps<"h3">;

/** A surface that groups what belongs to one thing. */
export function Card(rawProps: CardProps) {
  const { asChild = false, className, ...props } = cardNameValue(rawProps) as CardProps
  const Comp = asChild ? Slot : "div";
  return <Comp className={cn("flex flex-col gap-4 rounded-lg border border-border bg-card p-6 text-card-foreground shadow-sm", className)} {...props} />;
}

/** The name of what a `Card` holds. */
export function CardTitle(rawProps: CardTitleProps) {
  const { className, ...props } = cardNameValue(rawProps) as CardTitleProps
  return <h3 className={cn("text-base leading-none font-semibold", className)} {...props} />;
}

/** The actions of a `Card`, in a row at its end. */
export function CardFooter(rawProps: Omit<CardProps, "asChild">) {
  const { className, ...props } = cardNameValue(rawProps) as Omit<CardProps, "asChild">
  return <div className={cn("flex items-center justify-end gap-2", className)} {...props} />;
}
