// spec/meetings/import.md, "Story: Enforce byte limits, atomic validation before media persistence, and bounded transcript windows"
import type { Driver } from "../../gen/meetings__import.conformance.ts"
import type { CloudImportJob, Event } from "../../gen/meetings__import.ts"
import { CloudImportTracker } from "../../src/zoom-import.vibe"
import { meetingMachineDriver } from "../meeting-driver.ts"

export const driver: Driver = meetingMachineDriver<CloudImportJob, Event>(() => new CloudImportTracker())
export const options = { keys: ["a", "b"] }
