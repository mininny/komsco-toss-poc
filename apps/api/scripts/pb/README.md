# Privacy Boost integration spike

One-off scripts that established "what actually works" before `PbPrivacyPort` was
written. Evidence, not production code. Needs the PB local stack (`make dev-up`)
and `.env.pb`.

    set -a && . ./.env.pb && set +a
    cd apps/api && APP_ID=$PB_APP_ID node scripts/pb/04-relay-shield.mjs

| Script                 | What it checked                               | Result                                                                           |
| ---------------------- | --------------------------------------------- | -------------------------------------------------------------------------------- |
| `01-direct-shield.mjs` | SDK happy path (shield/send/unshield/balance) | The PB pool accepts a hooked ERC20, but shield is **submitted by the owner EOA** |
| `02-unshield.mjs`      | Partial withdrawal                            | Full withdrawal fails (fees), partial succeeds. Submitter is the **PB relayer**  |
| `03-audit.mjs`         | Audit queries                                 | EIP-712 + admin key path reached. The auditor must be registered in AuditGateway |
| `04-relay-shield.mjs`  | **Relayed deposit**                           | Notes still belong to the user even when our relayer is the depositor ✅         |
| `05-balance-check.mjs` | Per-account balance and history               | For confirming balances after epoch processing                                   |

Key conclusion: user and merchant wallets need neither gas nor submit rights
(D1/D2 hold).
