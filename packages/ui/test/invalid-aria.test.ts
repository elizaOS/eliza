import { expect, test } from "vitest";
import { Checkbox } from "../src/components/Checkbox.tsx";
import { Input } from "../src/components/Input.tsx";
import { Textarea } from "../src/components/Textarea.tsx";

test("invalid wins over a passed aria-invalid false", () => {
  for (const element of [
    Input({ invalid: true, "aria-invalid": false }),
    Textarea({ invalid: true, "aria-invalid": false }),
    Checkbox({ invalid: true, "aria-invalid": false }),
  ]) {
    expect((element as { props: Record<string, unknown> }).props["aria-invalid"]).toBe(true);
  }
});
