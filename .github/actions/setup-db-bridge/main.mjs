#!/usr/bin/env node

import { redactTunnelSecrets } from '../../../scripts/lib/db-ws-tunnel-client.mjs';
import { runSetupDbBridgeMain } from '../../../scripts/lib/setup-db-bridge-action.mjs';

runSetupDbBridgeMain({ env: process.env })
  .then((res) => {
    process.exit(res?.exitCode ?? 1);
  })
  .catch((err) => {
    console.error('[setup-db-bridge] Fatal error:', redactTunnelSecrets(err?.message || String(err)));
    process.exit(1);
  });
