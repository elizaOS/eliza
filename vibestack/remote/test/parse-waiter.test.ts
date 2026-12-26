import { describe, expect, it } from "vitest";
import { parseWaiter } from "../box.ts";

describe("waiting run file parsing", () => {
  it("trusts no waiter whose numbers admission cannot use", () => {
    expect(parseWaiter('{"pid":42,"bytes":-1000000000,"started":1700000000000}')).toBeNull();
    expect(parseWaiter('{"pid":42,"bytes":1e999,"started":1700000000000}')).toBeNull();
    expect(parseWaiter('{"pid":42,"bytes":"8589934592","started":1700000000000}')).toBeNull();
    expect(parseWaiter('{"pid":42,"bytes":8589934592,"started":0}')).toBeNull();
    expect(parseWaiter('{"pid":0,"bytes":8589934592,"started":1700000000000}')).toBeNull();
    expect(parseWaiter('{"pid":42.5,"bytes":8589934592,"started":1700000000000}')).toBeNull();
    expect(parseWaiter("not json")).toBeNull();
    expect(parseWaiter('{"pid":42,"bytes":8589934592,"started":1700000000000}'))
      .toEqual({ pid: 42, bytes: 8589934592, started: 1700000000000 });
    expect(parseWaiter('{"pid":42,"bytes":0,"started":1700000000000}'))
      .toEqual({ pid: 42, bytes: 0, started: 1700000000000 });
  });
});
