import fs from "node:fs";
import path from "node:path";
import { type DefaultTreeAdapterMap, parse } from "parse5";
import type * as TS from "typescript";
import { isTestFile, packageFiles, tsApi } from "../util.ts";

export interface StoryBinding {
  file: string;
  line: number;
  id: string;
  quint?: string;
}

export interface StoryMarkup {
  bindings: StoryBinding[];
  errors: string[];
  hiddenUi?: Set<string>;
}

export const isPrototype = (file: string) => /(?:^|\/)prototype\//.test(file);

const inertElement = /^(?:head|title|link|style|script|meta|base|template|noscript)$/i;

function displayNone(style: string) {
  let hidden = false;
  let important = false;
  for (const declaration of style.replace(/\/\*[\s\S]*?\*\//g, " ").split(";")) {
    const display = /^\s*display\s*:\s*([^!]+?)(?:\s*(!\s*important))?\s*$/i.exec(declaration);
    if (!display || important && !display[2]) continue;
    important = !!display[2];
    hidden = display[1].trim().toLowerCase() === "none";
  }
  return hidden;
}

function bind(result: StoryMarkup, mark: StoryBinding, hidden: boolean) {
  if (!hidden) result.bindings.push(mark);
  else if (!isPrototype(mark.file)) (result.hiddenUi ??= new Set()).add(mark.id);
}

export function htmlBindings(file: string, text: string, result: StoryMarkup) {
  const doc = parse(text, {
    sourceCodeLocationInfo: true,
    onParseError: (error) => {
      if (error.code === "duplicate-attribute" && /data-(?:story|quint)$/i.test(text.slice(0, error.startOffset))) {
        result.errors.push(file + ":" + error.startLine + " duplicate story or Quint attribute");
      }
    },
  });
  const visit = (node: DefaultTreeAdapterMap["node"], inactive = false) => {
    if ("attrs" in node && inertElement.test(node.tagName)) return;
    const hidden = inactive || "attrs" in node && node.attrs.some((a) =>
      a.name === "hidden" || a.name === "style" && displayNone(a.value)
      || (node.tagName === "input" && a.name === "type" && a.value.toLowerCase() === "hidden"));
    if ("attrs" in node && node.sourceCodeLocation) {
      const attrs = new Map(node.attrs.map((attr) => [attr.name, attr.value]));
      const loc = node.sourceCodeLocation.attrs;
      const mark = loc?.["data-story"] ?? loc?.["data-quint"];
      if (mark) bind(result, { file, line: mark.startLine, id: attrs.get("data-story") ?? "", quint: attrs.get("data-quint") }, hidden);
    }
    if ("childNodes" in node) for (const child of node.childNodes) visit(child, hidden);
  };
  visit(doc);
}

function jsxBindings(file: string, text: string, result: StoryMarkup) {
  const ts = tsApi();
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const unwrap = (node: TS.Node | undefined) => {
    while (node && (ts.isParenthesizedExpression(node) || ts.isJsxExpression(node) || ts.isAsExpression(node)
      || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node))) node = node.expression;
    return node;
  };
  const literal = (node: TS.Node | undefined): string | boolean | undefined => {
    const expr = unwrap(node);
    if (!expr) return undefined;
    if (ts.isStringLiteralLike(expr)) return expr.text;
    if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (expr.kind === ts.SyntaxKind.FalseKeyword || expr.kind === ts.SyntaxKind.NullKeyword) return false;
    if (ts.isNumericLiteral(expr)) return Number(expr.text) !== 0;
    if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken) {
      const value = literal(expr.operand);
      if (value !== undefined) return !value;
    }
    return undefined;
  };
  const props = (node: TS.Node | undefined, values: Map<string, TS.Node>) => {
    const obj = unwrap(node);
    if (!obj || !(ts.isObjectLiteralExpression(obj) || ts.isJsxAttributes(obj))) {
      values.clear();
      return;
    }
    for (const attr of obj.properties) {
      if (ts.isSpreadAssignment(attr) || ts.isJsxSpreadAttribute(attr)) props(attr.expression, values);
      else if (ts.isJsxAttribute(attr)) values.set(attr.name.getText(source), attr.initializer ?? attr);
      else if (ts.isIdentifier(attr.name) || ts.isStringLiteral(attr.name)) {
        if (ts.isPropertyAssignment(attr)) values.set(attr.name.text, attr.initializer);
        else values.delete(attr.name.text);
      }
    }
  };
  const hidden = (tag: TS.JsxOpeningLikeElement) => {
    const name = tag.tagName.getText(source);
    if (inertElement.test(name)) return true;
    const attrs = new Map<string, TS.Node>();
    props(tag.attributes, attrs);
    const flag = attrs.get("hidden");
    if (flag && (ts.isJsxAttribute(flag) || literal(flag))) return true;
    const type = literal(attrs.get("type"));
    if (name === "input" && typeof type === "string" && type.toLowerCase() === "hidden") return true;
    const style = new Map<string, TS.Node>();
    props(attrs.get("style"), style);
    const display = literal(style.get("display"));
    return typeof display === "string" && display.trim().toLowerCase() === "none";
  };
  const visit = (node: TS.Node, inactive = false) => {
    if (!inactive && (ts.isConditionalExpression(node) || ts.isIfStatement(node))) {
      const condition = literal(ts.isIfStatement(node) ? node.expression : node.condition);
      if (condition !== undefined) {
        const yes = ts.isIfStatement(node) ? node.thenStatement : node.whenTrue;
        const no = ts.isIfStatement(node) ? node.elseStatement : node.whenFalse;
        visit(yes, !condition);
        if (no) visit(no, !!condition);
        return;
      }
    }
    if (ts.isBinaryExpression(node)) {
      const left = literal(node.left);
      if (left !== undefined && (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && !left
        || node.operatorToken.kind === ts.SyntaxKind.BarBarToken && left)) inactive = true;
    }
    if (ts.isJsxElement(node) && hidden(node.openingElement) || ts.isJsxSelfClosingElement(node) && hidden(node)) inactive = true;
    if (ts.isJsxAttributes(node)) {
      const attrs = new Map<string, string>();
      let line = 0;
      for (const attr of node.properties) {
        if (!ts.isJsxAttribute(attr)) continue;
        const name = attr.name.getText(source);
        if (name !== "data-story" && name !== "data-quint") continue;
        line = source.getLineAndCharacterOfPosition(attr.getStart(source)).line + 1;
        if (attrs.has(name)) result.errors.push(file + ":" + line + " duplicate " + name);
        attrs.set(name, "");
      }
      // A mark may also arrive through a spread object, as `hidden` already may; the last spelling wins.
      const spread = new Map<string, TS.Node>();
      props(node, spread);
      for (const name of ["data-story", "data-quint"]) {
        const mark = spread.get(name);
        if (!mark) continue;
        if (!line) line = source.getLineAndCharacterOfPosition(mark.getStart(source)).line + 1;
        const value = literal(ts.isJsxAttribute(mark) ? mark.initializer : mark);
        attrs.set(name, typeof value === "string" ? value : "");
      }
      if (line) bind(result, { file, line, id: attrs.get("data-story") ?? "", quint: attrs.get("data-quint") }, inactive);
    }
    ts.forEachChild(node, (child) => visit(child, inactive));
  };
  visit(source);
}

export function readStoryMarkup(root: string, dirs: readonly string[]): StoryMarkup {
  const result: StoryMarkup = { bindings: [], errors: [] };
  const seen = new Set<string>();
  for (const dir of new Set(["", ...dirs])) {
    const base = path.join(root, dir);
    if (!fs.existsSync(base)) continue;
    const files = packageFiles(base, (f) => /\.(?:html?|[cm]?[jt]sx|vibex)$/i.test(f) && !isTestFile(f)
      && !/(?:^|\/)(?:test|tests|qa|e2e|emulators|generated|fixtures)\//.test(f));
    for (const rel of files) {
      const file = dir + rel;
      if (seen.has(file)) continue;
      seen.add(file);
      const prototype = isPrototype(file) && /\.html?$/i.test(file);
      const text = fs.readFileSync(path.join(root, file), "utf8");
      if (!prototype && !/data-(?:story|quint)/i.test(text)) continue;
      const before = result.bindings.length;
      if (/\.html?$/i.test(file)) htmlBindings(file, text, result);
      else jsxBindings(file, text, result);
      if (prototype && result.bindings.length === before) result.errors.push(file + ':1 add data-story to a visible element, for example data-story=\'spec/index.md, "Story: Check out"\'');
    }
  }
  return result;
}
