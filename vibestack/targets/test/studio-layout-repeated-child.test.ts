import { describe, expect, it } from "vitest";
import { buildHierarchy, splitComponents } from "../../studio/src/page/componentsModel.ts";

describe("layout children", () => {
  const index = (children: string[]) =>
    ({
      components: [
        { id: "parent", name: "Parent", children, props: [], stories: [] },
        { id: "a", name: "A", props: [], stories: [] },
        { id: "b", name: "B", props: [], stories: [] },
      ],
    }) as never;

  it("counts a repeated child once", () => {
    const repeated = index(["A", "A"]);
    expect(splitComponents(repeated).layouts).toEqual([]);
    expect(buildHierarchy(repeated).parentOf.size).toBe(0);
    const distinct = index(["A", "B"]);
    expect(splitComponents(distinct).layouts.map((row) => row.component.name)).toEqual(["Parent"]);
    expect(buildHierarchy(distinct).parentOf.get("A")?.name).toBe("Parent");
  });
});
