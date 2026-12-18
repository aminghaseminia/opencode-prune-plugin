import type { Cleanup, Context } from "@opencode/plugin/promise/plugin"
import { PruneRpc } from "./rpc.js"
import type { PruneSessionApi } from "./rpc.js"
import { createPruneHandlers } from "./server.js"

/**
 * `Plugin.define` is an identity helper. Exporting a plain object keeps the
 * plugin from importing the SDK at runtime, so OpenCode's own copy is the only
 * one loaded.
 */
const define = <T>(value: T): T => value

export default define({
  id: "prune",

  async setup(ctx: Context): Promise<Cleanup> {
    // The server context is a superset of the session methods the handlers use.
    const registration = await ctx.rpc.register(
      PruneRpc,
      createPruneHandlers(ctx.session as unknown as PruneSessionApi),
    )
    return async () => {
      await registration.dispose()
    }
  },
})
