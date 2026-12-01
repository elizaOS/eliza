// spec/agent/plugins/bundle.md, "An excluded package never ships"
import encoding from "encoding";

export function legacyCharsets(): boolean {
  try {
    return typeof encoding.convert === "function";
  } catch {
    return false;
  }
}
