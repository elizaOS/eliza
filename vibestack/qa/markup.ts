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

function styleState(style: string) {
  let displayNone = false;
  let displayImportant = false;
  let visibilityHidden: boolean | undefined;
  let visibilityImportant = false;
  for (const declaration of style.replace(/\/\*[\s\S]*?\*\//g, " ").split(";")) {
    const match = /^\s*(display|visibility)\s*:\s*([^!]+?)(?:\s*(!\s*important))?\s*$/i.exec(declaration);
    if (!match) continue;
    const important = !!match[3];
    const value = match[2].trim().toLowerCase();
    if (match[1].toLowerCase() === "display") {
      if (displayImportant && !important) continue;
      displayImportant = important;
      displayNone = value === "none";
    } else {
      if (visibilityImportant && !important) continue;
      visibilityImportant = important;
      visibilityHidden = value === "hidden" || value === "collapse";
    }
  }
  return { displayNone, visibilityHidden };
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
  const visit = (node: DefaultTreeAdapterMap["node"], inactive = false, visibilityHidden = false) => {
    if ("attrs" in node && inertElement.test(node.tagName)) return;
    const attrs = "attrs" in node ? new Map(node.attrs.map((attr) => [attr.name, attr.value])) : undefined;
    const style = attrs?.get("style");
    const state = style ? styleState(style) : undefined;
    const ownInactive = ("attrs" in node && node.attrs.some((a) =>
      a.name === "hidden"
      || (node.tagName === "input" && a.name === "type" && a.value.toLowerCase() === "hidden"))) || !!state?.displayNone;
    const ownVisibilityHidden = state?.visibilityHidden ?? visibilityHidden;
    const hidden = inactive || ownInactive || ownVisibilityHidden;
    if (attrs && "attrs" in node && node.sourceCodeLocation) {
      const loc = node.sourceCodeLocation.attrs;
      const mark = loc?.["data-story"] ?? loc?.["data-quint"];
      if (mark) bind(result, { file, line: mark.startLine, id: attrs.get("data-story") ?? "", quint: attrs.get("data-quint") }, hidden);
    }
    if ("childNodes" in node) for (const child of node.childNodes) visit(child, inactive || ownInactive, ownVisibilityHidden);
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
    if (inertElement.test(name)) return { inactive: true, visibilityHidden: undefined as boolean | undefined };
    const attrs = new Map<string, TS.Node>();
    props(tag.attributes, attrs);
    const flag = attrs.get("hidden");
    if (flag && (ts.isJsxAttribute(flag) || literal(flag))) return { inactive: true, visibilityHidden: undefined as boolean | undefined };
    const type = literal(attrs.get("type"));
    if (name === "input" && typeof type === "string" && type.toLowerCase() === "hidden") return { inactive: true, visibilityHidden: undefined as boolean | undefined };
    const style = new Map<string, TS.Node>();
    props(attrs.get("style"), style);
    const display = literal(style.get("display"));
    const visibility = literal(style.get("visibility"));
    const visibilityWord = typeof visibility === "string"
      ? visibility.trim().toLowerCase().replace(/\s*!\s*important$/, "")
      : undefined;
    return {
      inactive: typeof display === "string" && display.trim().toLowerCase() === "none",
      visibilityHidden: visibilityWord === undefined ? undefined : visibilityWord === "hidden" || visibilityWord === "collapse",
    };
  };
  const visit = (node: TS.Node, inactive = false, visibilityHidden = false) => {
    if (!inactive && (ts.isConditionalExpression(node) || ts.isIfStatement(node))) {
      const condition = literal(ts.isIfStatement(node) ? node.expression : node.condition);
      if (condition !== undefined) {
        const yes = ts.isIfStatement(node) ? node.thenStatement : node.whenTrue;
        const no = ts.isIfStatement(node) ? node.elseStatement : node.whenFalse;
        visit(yes, !condition, visibilityHidden);
        if (no) visit(no, !!condition, visibilityHidden);
        return;
      }
    }
    if (ts.isBinaryExpression(node)) {
      const left = literal(node.left);
      if (left !== undefined && (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && !left
        || node.operatorToken.kind === ts.SyntaxKind.BarBarToken && left)) inactive = true;
    }
    let childInactive = inactive;
    let childVisibilityHidden = visibilityHidden;
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const state = hidden(ts.isJsxElement(node) ? node.openingElement : node);
      childInactive ||= state.inactive;
      if (state.visibilityHidden !== undefined) childVisibilityHidden = state.visibilityHidden;
    }
    const elementHidden = childInactive || childVisibilityHidden;
    if (ts.isJsxAttributes(node)) {
      const attrs = new Map<string, string>();
      let line = 0;
      for (const attr of node.properties) {
        if (!ts.isJsxAttribute(attr)) continue;
        const name = attr.name.getText(source);
        if (name !== "data-story" && name !== "data-quint") continue;
        line = source.getLineAndCharacterOfPosition(attr.getStart(source)).line + 1;
        const value = literal(attr.initializer);
        if (attrs.has(name)) result.errors.push(file + ":" + line + " duplicate " + name);
        attrs.set(name, typeof value === "string" ? value : "");
      }
      if (line) bind(result, { file, line, id: attrs.get("data-story") ?? "", quint: attrs.get("data-quint") }, elementHidden);
    }
    ts.forEachChild(node, (child) => visit(child, childInactive, childVisibilityHidden));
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
