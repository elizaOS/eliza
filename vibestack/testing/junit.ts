export interface ParsedJunitTestCase {
  readonly classname: string;
  readonly name: string;
  readonly file?: string;
  readonly status: "passed" | "failed" | "skipped";
  readonly durationMs: number;
  readonly failureMessages: readonly string[];
}

function decodeXmlEntities(text: string): string {
  const cdata: string[] = [];
  const held = text.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_match, body: string) => {
    cdata.push(body);
    return `\u0000${cdata.length - 1}\u0000`;
  });
  return held
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#([0-9]+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&")
    .replace(/\u0000(\d+)\u0000/g, (_match, at: string) => cdata[Number(at)] ?? "");
}

function parseXmlAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of rawAttrs.matchAll(attrRe)) {
    const key = match[1]!;
    const val = match[2] ?? match[3] ?? "";
    attrs[key] = decodeXmlEntities(val);
  }
  return attrs;
}

/** Zero-dependency JUnit / xUnit XML parser shared by pytest, Swift, and Gradle QA runners. */
export function parseJunitXml(xml: string): ParsedJunitTestCase[] {
  const cases: ParsedJunitTestCase[] = [];
  const testcaseRe = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;

  for (const match of xml.matchAll(testcaseRe)) {
    const attrs = parseXmlAttributes(match[1] ?? "");
    const body = match[2] ?? "";
    const classname = attrs.classname ?? "";
    const name = attrs.name ?? "test";
    const file = attrs.file;
    const rawTime = attrs.time ? Number.parseFloat(attrs.time) : 0;
    const durationMs = Number.isFinite(rawTime) && rawTime >= 0 ? Math.round(rawTime * 1000) : 0;

    const failureMessages: string[] = [];
    let status: "passed" | "failed" | "skipped" = "passed";

    const failRe = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/g;
    for (const fMatch of body.matchAll(failRe)) {
      status = "failed";
      const fAttrs = parseXmlAttributes(fMatch[2] ?? "");
      const msg = (fAttrs.message ?? "").trim();
      const inner = decodeXmlEntities((fMatch[3] ?? "").trim()).trim();
      const combined = [msg, inner].filter(Boolean).join("\n");
      if (combined) failureMessages.push(combined);
      else failureMessages.push(`${classname ? `${classname}.` : ""}${name} failed`);
    }

    if (status !== "failed" && /<skipped\b/.test(body)) {
      status = "skipped";
    }

    cases.push({
      classname,
      name,
      ...(file ? { file } : {}),
      status,
      durationMs,
      failureMessages,
    });
  }

  return cases;
}
