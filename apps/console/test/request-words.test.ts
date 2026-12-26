// spec/console/index.md, "Story: Reach my running agent only from my own console"; spec/console/index.md, "The proxy adds the bearer only for a same-origin caller holding the console session"
import { expect, it } from "vitest";
import {
  agentProxyPath,
  consolePathname,
  cookieValues,
  FETCH_SITE_WORDS,
  fetchSiteWord,
  isConsoleIndexPath,
  isLoopbackHostHeader,
  isLoopbackPeerAddress,
  isWriteMethodWord,
  READ_METHOD_WORDS,
} from "../src/dev/request-words.vibe";

it("reads fetch-site and method words as exact literals only", () => {
  expect(Object.isFrozen(FETCH_SITE_WORDS)).toBe(true);
  expect(Object.isFrozen(READ_METHOD_WORDS)).toBe(true);
  expect([...FETCH_SITE_WORDS]).toEqual(["same-origin", "same-site", "cross-site"]);
  expect([...READ_METHOD_WORDS]).toEqual(["GET", "HEAD"]);
  expect(fetchSiteWord("same-origin")).toBe("SameOrigin");
  expect(fetchSiteWord("same-site")).toBe("SameSite");
  expect(fetchSiteWord("cross-site")).toBe("CrossSite");
  for (const header of ["Same-Origin", " same-origin", "same-origin ", "same_origin", "none", "", undefined, null, ["same-origin"], 42]) {
    expect(fetchSiteWord(header)).toBe("NoFetchMetadata");
  }
  for (const method of ["GET", "HEAD", undefined]) expect(isWriteMethodWord(method)).toBe(false);
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "get", "head", "GET ", " GET", "", null, 42]) {
    expect(isWriteMethodWord(method)).toBe(true);
  }
});

it("accepts every loopback host spelling a browser or Node peer produces", () => {
  for (const host of [
    "localhost", "localhost:5173", "LOCALHOST:5173", "LocalHost", "localhost.:5173", "localhost.",
    "127.0.0.1", "127.0.0.1:5173", "127.0.0.2:5173", "127.53.0.9",
    "[::1]", "[::1]:5173", "[0:0:0:0:0:0:0:1]:5173", "[::ffff:127.0.0.1]:5173", "[::ffff:7f00:1]",
  ]) {
    expect(isLoopbackHostHeader(host), host).toBe(true);
  }
  for (const peer of ["127.0.0.1", "127.0.0.2", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "::ffff:7f00:0001"]) {
    expect(isLoopbackPeerAddress(peer), peer).toBe(true);
  }
});

it("refuses non-loopback, respelled and garbage-port host words", () => {
  for (const host of [
    "", "example.com", "example.com:5173", "localhost.evil.com", "evil-localhost", "foo.localhost",
    "localhost..", ".localhost", "localhost:", "localhost:0", "localhost:65536", "localhost:evil",
    "localhost:5173:1", "127.0.0.1:evil", "127.1", "127.0.1", "0x7f.0.0.1", "0177.0.0.1",
    "128.0.0.1", "127.0.0.256", "127.0.0.-1", "[::2]", "[::]", "[fe80::1]", "[::ffff:128.0.0.1]",
    "[::1]evil", "[::1]:evil", "[::1]:0", "::1", "localhost@evil.com", "user@localhost",
    " localhost", "localhost ", "local\u200bhost", "ｌocalhost", "localhost/path", "localhost?x",
    undefined, null, 42, ["localhost"],
  ]) {
    expect(isLoopbackHostHeader(host), String(host)).toBe(false);
  }
  for (const peer of ["", "192.168.1.1", "::2", "fe80::1", "::ffff:192.168.1.1", "[::1]", "127.0.0.1:5173", "localhost", undefined, null]) {
    expect(isLoopbackPeerAddress(peer), String(peer)).toBe(false);
  }
});

it("reads every session cookie value under its exact name", () => {
  expect(cookieValues("eliza-console=abc", "eliza-console")).toEqual(["abc"]);
  expect(cookieValues("theme=dark; eliza-console=abc; other=1", "eliza-console")).toEqual(["abc"]);
  expect(cookieValues("eliza-console=stale; eliza-console=fresh", "eliza-console")).toEqual(["stale", "fresh"]);
  expect(cookieValues("eliza-console=a=b=c", "eliza-console")).toEqual(["a=b=c"]);
  expect(cookieValues("eliza-console=", "eliza-console")).toEqual([""]);
  for (const header of ["Eliza-Console=abc", "eliza-console =abc", "eliza-console", "x-eliza-console=abc", "", undefined, null, 42]) {
    expect(cookieValues(header, "eliza-console")).toEqual([]);
  }
});

it("reads console and agent paths in one exact shape", () => {
  expect(consolePathname("/")).toBe("/");
  expect(consolePathname("/index.html?x=1")).toBe("/index.html");
  expect(consolePathname("/agent/api/ping?x=1")).toBe("/agent/api/ping");
  for (const url of ["", "agent/api", "//agent/api", "http://localhost/agent/api", "/agent\\api", "/agent/a b", "/agent/\u200b", "/agent/api#frag", undefined, null, 42]) {
    expect(consolePathname(url), String(url)).toBeUndefined();
  }
  expect(isConsoleIndexPath("/")).toBe(true);
  expect(isConsoleIndexPath("/index.html")).toBe(true);
  for (const path of ["/INDEX.HTML", "/index.html/", "//", "/agent/", undefined]) {
    expect(isConsoleIndexPath(path), String(path)).toBe(false);
  }
  expect(agentProxyPath("/agent/")).toBe("/");
  expect(agentProxyPath("/agent/api/ping")).toBe("/api/ping");
  expect(agentProxyPath("/agent/api/ping?x=1")).toBe("/api/ping?x=1");
  for (const url of ["/agent", "/agent//api", "/AGENT/api", "/agent%2fapi", "//agent/api", "/other/api", undefined]) {
    expect(agentProxyPath(url), String(url)).toBeUndefined();
  }
});
