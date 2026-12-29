/**
 * harness-bridge-opencode — plugin entry.
 *
 * P0 skeleton placeholder. The register() assembly (tools / hooks /
 * observability / lifecycle) lands with the P0 batches:
 *   P0-1  config layer + core domain (ledger / tag resolver / confirm gate / dedup / redact)
 *   P0-2  opencode interaction layer + runner (ACP spawn / headless fallback / retry)
 *   P0-3  tools (oc_run / oc_tasks / oc_status) + hooks + alerts + lost-sweep
 *   P0-4  build + validate + deploy + smoke + end-to-end dispatch verification
 */
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

export default definePluginEntry({
  id: "harness-bridge-opencode",
  name: "harness-bridge-opencode",
  description: "Management and task-orchestration layer for opencode",
  async register() {
    // P0 batches register tools / hooks here.
  },
});
