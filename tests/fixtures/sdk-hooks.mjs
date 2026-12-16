// Module resolution hook for sdk-loader.mjs. The extension tries the newer SDK name first
// (@microsoft/copilot-sdk); M365_TEST_SDK_NAME picks which of the two names resolves.
export async function resolve(specifier, context, next) {
  const name = process.env.M365_TEST_SDK_NAME || '@github/copilot-sdk/extension'
  if (specifier === name) return { url: new URL('./fake-sdk.mjs', import.meta.url).href, shortCircuit: true }
  return next(specifier, context)
}
