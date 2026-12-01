// 变更追溯：CHANGELOG.md#0914-local20
import { apply as applyBridge } from './vendor/antigravity-bridge/index.js'
import { agySubscriptionProxy, prepareAgySubscriptionProxy } from './lib/index.js'

export { Config, inject, name } from './vendor/antigravity-bridge/index.js'

export async function apply(ctx, config) {
  await prepareAgySubscriptionProxy()
  applyBridge(ctx, config, agySubscriptionProxy)
}
