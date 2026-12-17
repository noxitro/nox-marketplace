// Lets extension.mjs run outside Copilot: `node --import <this file> extension.mjs`.
// The host provides the SDK to its extensions; here it is replaced by fake-sdk.mjs, which
// records what the extension registers.
import { register } from 'node:module'

register('./sdk-hooks.mjs', import.meta.url)
