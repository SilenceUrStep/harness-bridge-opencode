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
import { definePluginEntry } from "openclaw/plugin";

export default definePluginEntry({
  async register() {
    // P0 batches register tools / hooks here.
  },
});
