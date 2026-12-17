import { createRequire } from "node:module";
import { QuintLexer } from "@informalsystems/quint/dist/src/generated/QuintLexer.js";
import { AnnotatedOperDefContext, DeprecatedOperDefContext, OperContext, QuintParser } from "@informalsystems/quint/dist/src/generated/QuintParser.js";

type Tokens = ConstructorParameters<typeof QuintParser>[0] & {
  fill(): void;
  getTokens(): ReturnType<QuintLexer["nextToken"]>[];
};

interface ParserRuntime {
  CharStreams: { fromString(text: string): ConstructorParameters<typeof QuintLexer>[0] };
  CommonTokenStream: new (lexer: QuintLexer) => Tokens;
}

interface Span {
  begin: number;
  end: number;
  firstToken: number;
  lastToken: number;
}

let cachedRuntime: ParserRuntime | undefined;
function parserRuntime(): ParserRuntime {
  if (!cachedRuntime) {
    const quintRequire = createRequire(import.meta.resolve("@informalsystems/quint/package.json"));
    cachedRuntime = quintRequire("antlr4ts") as ParserRuntime;
  }
  return cachedRuntime;
}

// eslint-disable-next-line no-control-regex
export function witnessText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\^@-\^_\u007f-\^_]/gu, "").trim()
}

export function witnessGuides(guides: readonly string[]): string[] {
  // Guides that differ only by spelling are one guide: dedupe after
  // normalisation, so a decorated duplicate no longer makes ordinarySource
  // refuse on a size mismatch.
  return [...new Set(guides.map((guide) => witnessText(guide)).filter(Boolean))]
}

export function ordinarySource({ source, module, guides }: { source: string; module: string; guides: readonly string[] }): string | undefined {
  module = witnessText(module);
  guides = witnessGuides(guides);
  const wanted = new Set(guides);
  if (!wanted.size || wanted.size !== guides.length || guides.some((name) => !/^\w+$/.test(name))) return;
  const { CharStreams, CommonTokenStream } = parserRuntime();
  let recovered = false;
  const errors = { syntaxError() { recovered = true; } };
  const lexer = new QuintLexer(CharStreams.fromString(source));
  lexer.removeErrorListeners();
  lexer.addErrorListener(errors);
  const tokens = new CommonTokenStream(lexer);
  const parser = new QuintParser(tokens);
  parser.removeErrorListeners();
  parser.addErrorListener(errors);
  const modules = parser.modules().module();
  tokens.fill();
  const own = modules[0];
  if (recovered || modules.length !== 1 || !own || own.qualId().text !== module) return;

  let offset = 0;
  const utf16 = [offset];
  for (const character of source) utf16.push(offset += character.length);
  const spans: Span[] = [];
  const found = new Set<string>();
  for (const documented of own.documentedDeclaration()) {
    const declaration = documented.declaration();
    if (!(declaration instanceof OperContext)) continue;
    const op = declaration.operDef();
    if (!(op instanceof AnnotatedOperDefContext || op instanceof DeprecatedOperDefContext)) continue;
    const name = witnessText(op.normalCallName().text);
    if (!wanted.has(name)) continue;
    if (documented.DOCCOMMENT().length || found.has(name) || op.qualifier().text !== "pureval" || !op.expr() || !op.stop) return;
    const begin = utf16[declaration.start.startIndex];
    const end = utf16[op.stop.stopIndex + 1];
    if (begin === undefined || end === undefined || end <= begin || (spans.at(-1)?.end ?? 0) > begin) return;
    found.add(name);
    spans.push({ begin, end, firstToken: declaration.start.tokenIndex, lastToken: op.stop.tokenIndex });
  }
  if (found.size !== wanted.size) return;

  const mentionsGuide = new RegExp(`\\b(?:${guides.join("|")})\\b`);
  const ignored = new Set([QuintLexer.STRING, QuintLexer.DOCCOMMENT, QuintLexer.LINE_COMMENT, QuintLexer.COMMENT]);
  for (const token of tokens.getTokens()) {
    if (ignored.has(token.type) || !token.text || !mentionsGuide.test(token.text)) continue;
    if (!spans.some(({ firstToken, lastToken }) => token.tokenIndex >= firstToken && token.tokenIndex <= lastToken)) return;
  }

  let cursor = 0;
  let projected = "";
  for (const { begin, end } of spans) {
    projected += source.slice(cursor, begin) + source.slice(begin, end).replace(/[^\n\r]/g, " ");
    cursor = end;
  }
  return projected + source.slice(cursor);
}
