import { expect, test } from "vitest"
import { findStories, type QaStory } from "../stories.ts"

test("an exact slug query matches however its case is spelled, and only that story", () => {
  const story = (slug: string, title: string) => ({ id: `spec/index.md, "${title}"`, slug, title, spec: "spec/index.md" }) as QaStory
  const stories = [
    story("index--create-item", "Story: Create item"),
    story("index--create-item-2", "Story: Create item 2"),
  ]
  expect(findStories(stories, "INDEX--CREATE-ITEM").map((s) => s.slug)).toEqual(["index--create-item"])
  expect(findStories(stories, "index--create-item").map((s) => s.slug)).toEqual(["index--create-item"])
})
