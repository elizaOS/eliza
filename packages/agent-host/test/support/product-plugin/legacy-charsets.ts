// spec/agent/plugins/bundle.md, "An excluded package never ships"
export async function legacyCharsets(): Promise<boolean> {
  try {
    const { default: encoding } = await import("encoding");
    return typeof encoding.convert === "function";
  } catch {
    return false;
  }
}
