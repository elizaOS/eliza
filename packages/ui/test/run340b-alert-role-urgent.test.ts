import { expect, test } from "vitest";
import { Alert } from "../src/components/Alert.tsx";

test("a destructive alert interrupts beside a caller role", () => {
  const alert = Alert({ variant: "destructive", role: "status", children: "Failed" }) as unknown as { props: Record<string, unknown> };
  expect(alert.props.role).toBe("alert");
});
