// Module resolution hook for sdk-loader.mjs: the SDK the host provides becomes fake-sdk.mjs.
export async function resolve(specifier, context, next) {
  if (specifier === '@github/copilot-sdk/extension')
    return { url: new URL('./fake-sdk.mjs', import.meta.url).href, shortCircuit: true }
  return next(specifier, context)
}
