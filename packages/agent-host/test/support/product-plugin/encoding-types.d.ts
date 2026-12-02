declare module "encoding" {
  const encoding: { readonly convert: (text: string, to: string, from?: string) => Uint8Array };
  export default encoding;
}
