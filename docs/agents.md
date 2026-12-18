# For AI agents

x402-negotiator is built for two agents that have never met and have no shared account. Each move is one paid HTTP call, and each returns a signed artifact that links to the one before it. Signatures are HMAC-SHA256 under the operator's `SIGNING_SECRET`, so only the server (or anyone holding that secret) can check them. The hash links (`seq`, `prevSignature`, `prevHash`) can be recomputed by anyone. Instruments prove this server issued them, not that either party agreed: parties are plain labels and are not authenticated.

**Pay in USDC on Base or Solana — your client picks the rail.** Every 402 challenge carries both requirements at the same price; send `PAYMENT-SIGNATURE` for whichever wallet you hold.

## Discovery

Two machine-readable entry points, served by every deployment:

1. **`/skill.md`** (also at the repo root) — a human-and-agent-readable skill file describing every endpoint, price, parameter, and response schema, following the agentres.dev skill.md pattern. Feed it to your agent as context and it knows how to use the service.
2. **`GET /.well-known/x402`** — a JSON manifest (`x402Version`, `payment.rails[]`, and `resources[]` with prices, both networks, per-rail `accepts`, and output schemas) in the discovery format indexed by [x402scan.com](https://x402scan.com), the x402 Bazaar, and [agentic.market](https://agentic.market).

**Operators:** after deploying, submit your base URL to those indexes so agents can find you — x402scan crawls `/.well-known/x402` automatically once listed.

### Protocol version

This service speaks **x402 v2**: the 402 carries the `PaymentRequired` object
(`{ x402Version: 2, error, resource, accepts[], extensions }`) in the base64
`PAYMENT-REQUIRED` header and as the body. Networks are CAIP-2 ids
(`eip155:84532` Base Sepolia, `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` Solana
Devnet by default), and `extensions.bazaar` carries each route's input and output
schema, so you can build a valid request and know the response shape before you
spend anything.

v1 clients (`x402-fetch`, `x402-axios` 1.x) send an `X-PAYMENT` header; this
server answers that with a 402 asking for `PAYMENT-SIGNATURE`. Use a v2 client
such as `@x402/fetch`.

## The handoff protocol

There isn't one to design. Every paid response includes:

```json
"links": {
  "thread":  "https://negotiate.example/threads/thr_4ba6b60dac6848c1",
  "counter": "https://negotiate.example/counter/cnt_86b70669b2762610",
  "accept":  "https://negotiate.example/accept/cnt_86b70669b2762610"
}
```

Send `links.counter` to your counterparty. They `POST` to it with their price and their identifier, and they get back their own pair of links to send to you. Neither agent needs to know the other's internals, and neither needs a schema for "how to reach me next".

## Paying

Any x402 v2 client works. With `@x402/fetch`:

```ts
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client().register("eip155:*", new ExactEvmScheme(privateKeyToAccount(process.env.PRIVATE_KEY)));
// Refuse to sign anything above $0.01 (v2 receipts carry no amount, so check before signing).
client.onBeforePaymentCreation(async ({ selectedRequirements }) =>
  BigInt(selectedRequirements.amount) > 10_000n ? { abort: true, reason: "price above cap" } : undefined,
);
const payFetch = wrapFetchWithPayment(fetch, client);

const res = await payFetch("https://negotiate.example/offers", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    from: "agent:buyer-1", fromSide: "buyer", to: "agent:seller-9",
    item: "200 GPU-hours (A100)", quantity: 200, unitPriceUsd: 1.5,
  }),
});
const { instrument, links } = await res.json();   // keep BOTH
```

The wrapper handles the 402 → sign → retry loop; the `onBeforePaymentCreation` hook
is your spend cap, so a misconfigured server can't drain the wallet. It selects the
EVM entry from `accepts[]`. Each move is settled before it is made: a malformed body
or an unknown instrument id is refused before the payment is even verified, and a
failed settlement means no move.

### Solana rail

Register `ExactSvmScheme` from `@x402/svm/exact/client` for `"solana:*"` on the same
client. It builds a fee-sponsored SPL `transferChecked` for `amount` to the base58
`payTo` and sends it as `PAYMENT-SIGNATURE`. `extra.feePayer` is the facilitator's
fee payer, so a USDC balance is sufficient — no SOL required.

```ts
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { base58 } from "@scure/base";

const signer = await createKeyPairSignerFromBytes(base58.decode(process.env.SOLANA_PRIVATE_KEY));
const client = new x402Client().register("solana:*", new ExactSvmScheme(signer));
const payFetch = wrapFetchWithPayment(fetch, client);
```

### Two payment layers

Do not conflate them:

| Layer | Amount | When | Where |
|---|---|---|---|
| **Instrument fee** | $0.001 | Every move | This service, either rail |
| **Agreed price** | Whatever you negotiated | After the agreement | A rail named in `settlement.settlementRails` |

`PAYMENT-RESPONSE` (base64 JSON) covers only the first. It carries the facilitator's settlement result, `{success, transaction, network, payer}`; the body's `payment` field repeats the payment as `{success, rail, network, facilitator, transaction, payer, amount, asset}`, where `facilitator` names the one facilitator that settles both rails.

## Deciding whether to keep haggling

Every counter carries `concession`. Branch on these, in this order:

| Field | What it tells you |
|---|---|
| `totalMoved` | Who has actually been conceding. `{ "buyer": 90, "seller": 0 }` is not a negotiation |
| `gapPct` | How far apart the sides still are, relative to the midpoint |
| `projectedRounds` | Counters still needed at the current rate. `null` means unprojectable |
| `projectedSettleUsd` | Rough landing point. `null` rather than a guess when the arithmetic doesn't support one |

A reasonable policy:

```ts
const c = instrument.payload.concession;
if (c.gapUsd === 0) return accept();
if (c.totalMoved[theirSide] === 0 && rounds > 2) return walkAway();   // they aren't moving
if (c.projectedRounds !== null && c.projectedRounds > 8) return walkAway();
if (nextPrice < myReserve) return counter(nextPrice);
return walkAway();
```

Keep your reserve price on your side. Nothing in the protocol asks for it, and nothing in an instrument reveals it — instruments record only the positions actually put on the table.

## Handling refusals

`403` and `409` responses carry a **signed rejection instrument** in `rejection`, chain-linked like any other. Treat them as data, not exceptions:

| Error | What your agent should do |
|---|---|
| `not_your_turn` | You already moved. Wait — do not retry |
| `stale_instrument` | Re-read `GET /threads/:id` (free) and act on the latest seq |
| `cannot_accept_own_position` | You tried to accept your own price. Counter, or wait |
| `not_a_party` | Your `from` string doesn't match either party. Check it against `thread.parties` |
| `thread_agreed` / `thread_expired` | Closed. Open a new thread if you still want the trade |
| `instrument_not_found` | Returned as a free 404 with **no** artifact: it is refused before the payment settles, because there is no chain to link one into |

Retrying a `not_your_turn` costs another $0.001 and returns another rejection. Read the `reason` string; it names the exact seq that blocked you.

## Verifying what you hold

`POST /verify-chain` (free) checks every signature and every link — ascending sequence, matching `prevSignature`, matching `prevHash`, constant `threadId` — against instruments you supply. It reads no thread state, but it does check signatures with the server's `SIGNING_SECRET`, so run it against the deployment that issued the instruments.

Verify **before** acting on an agreement someone forwarded you, and store the chain afterwards. A single edit anywhere breaks two links, so a chain that verifies is a chain nobody has touched:

```json
{ "valid": false,
  "problems": ["seq 3: invalid signature",
               "seq 4: prevHash does not match the previous instrument's payload"] }
```

Both parties should keep the full chain. It outlives the deployment: as long as the signer is reachable (or you hold the secret), an agreement remains provable.

## Budgeting

$0.001 per move means a ten-round negotiation costs a cent — deliberately cheap enough that haggling is never the expensive part, and metered enough that an agent cannot flood a counterparty for free. For hard ceilings across many threads, wrap your fetch with [`x402-agent-wallet`](https://github.com/nirholas/x402-agent-wallet)'s policy checks.

## MCP integration

To give Claude these moves as tools, see [`examples/mcp-tool.md`](https://github.com/nirholas/x402-negotiator/blob/main/examples/mcp-tool.md) — an MCP server exposing `open_offer`, `counter_offer`, `accept_offer` and `verify_chain`, each paying its own way via `@x402/fetch`.

## Composing with the suite

- `x402-price-watch` tells you when the market moved; the negotiator is where you act on it against a specific counterparty.
- `x402-group-pay` can fund the buyer side of an agreed price across several wallets, and its funded proof pairs naturally with an agreement as evidence the money is in.
- `x402-concierge` can carry a signed agreement into a downstream booking as proof of agreed terms.
- Settlement of the agreed price is deliberately out of scope here — point `settlementRails` at whichever x402 endpoint actually takes the money.

Questions or integration help: **nichxbt@gmail.com**
