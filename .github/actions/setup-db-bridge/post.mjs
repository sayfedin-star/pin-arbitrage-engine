#!/usr/bin/env node

import { redactTunnelSecrets } from '../../../scripts/lib/db-ws-tunnel-client.mjs';
import { runSetupDbBridgePost } from '../../../scripts/lib/setup-db-bridge-action.mjs';

runSetupDbBridgePost({ env: process.env })
  .then((res) => {
    process.exit(res?.exitCode ?? 0);
  })
  .catch((err) => {
    console.error('[setup-db-bridge:post] Cleanup error:', redactTunnelSecrets(err?.message || String(err)));
    process.exit(0);
  });
