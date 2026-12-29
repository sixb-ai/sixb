// The check's browser scripts, imported as text. Bun's loader reads them; the type checker needs
// telling.
declare module "*.cjs" {
  const text: string
  export default text
}
