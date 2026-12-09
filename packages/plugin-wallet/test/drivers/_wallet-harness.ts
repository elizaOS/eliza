import { rm } from "node:fs/promises";

export async function clearWalletEntities(entities: Map<string, { readonly dir: string }>): Promise<void> {
  for (const entity of entities.values()) {
    await rm(entity.dir, { recursive: true, force: true });
  }
  entities.clear();
}
