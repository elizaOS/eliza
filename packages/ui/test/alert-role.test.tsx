import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Alert } from "../src/components/Alert.tsx";

test("an urgent Alert keeps its alert role, and a caller role survives when calm", () => {
  expect(renderToStaticMarkup(<Alert variant="destructive" role="note">Failed</Alert>)).toContain('role="alert"');
  expect(renderToStaticMarkup(<Alert variant="warn" role="status">Careful</Alert>)).toContain('role="alert"');
  expect(renderToStaticMarkup(<Alert role="note">Saved</Alert>)).toContain('role="note"');
  expect(renderToStaticMarkup(<Alert>Saved</Alert>)).toContain('role="status"');
});
