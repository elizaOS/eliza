import { expect, test } from "vitest";
import { Label } from "../src/components/Label.tsx";

test("a label points at no control named only by spaces", () => {
  const blank = Label({ htmlFor: "   ", children: "Name" }) as { props: Record<string, unknown> };
  expect(blank.props.htmlFor).toBeUndefined();
  const named = Label({ htmlFor: "email", children: "Email" }) as { props: Record<string, unknown> };
  expect(named.props.htmlFor).toBe("email");
  const padded = Label({ htmlFor: " email ", children: "Email" }) as { props: Record<string, unknown> };
  expect(padded.props.htmlFor).toBe("email");
});
