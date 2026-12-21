import { describe, expect, it } from "vitest";
import { parseListeningTable } from "../box.ts";

const row = (local: string, state: string, inode: string) =>
  ` 0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000 1000 0 ${inode} 1 0000000000000000`;

describe("listening socket table parsing", () => {
  it("reports no port a table row cannot name", () => {
    const table = ["header", row("0100007F:1F90", "0A", "12345"), row("0100007F:ZZZZ", "0A", "12346"),
      row("0100007F:1FFFF", "0A", "12347"), row("0100007F:0000", "0A", "12348"),
      row("0100007F:0050", "01", "12349"), " 0: 0100007F:0050 00000000:0000 0A"].join("\n");
    expect(parseListeningTable(table)).toEqual(new Map([["12345", 8080]]));
  });
});
