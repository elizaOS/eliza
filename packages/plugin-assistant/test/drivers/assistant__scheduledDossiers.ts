// spec/assistant/scheduledDossiers.md, "Story: Prepare my day once, after I am up"
import type { Driver, Options } from "../../gen/assistant__scheduledDossiers.conformance.ts";
import type { DossierSnapshot } from "../../gen/assistant__scheduledDossiers.ts";
import { dossierState, dossierStep } from "../../src/dossier.vibe";
import { assistantStoreDriver } from "./_assistant-harness.ts";

export const driver: Driver<DossierSnapshot> & AsyncDisposable = assistantStoreDriver(dossierStep, dossierState);
export const options: Options<DossierSnapshot> = { keys: ["dossier-a", "dossier-b"] };
