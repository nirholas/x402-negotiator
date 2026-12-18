# x402-negotiator

x402-negotiator is a TypeScript Express service that lets two agents negotiate a price through signed, hash-chained offer, counter and agreement instruments, and charges $0.001 per move in USDC over x402 on Base or Solana. Each paid call returns one instrument in the response body. It records what was agreed and never moves money. It is a self-hosted reference service, not a hosted product.

## Quickstart

Requires Node 22.20 or newer (or 24.5+).

```bash
git clone https://github.com/nirholas/x402-negotiator
cd x402-negotiator && npm install
cp .env.example .env
npm run dev                     # http://localhost:4045
```

Read the 402 challenge for opening an offer, no wallet needed:

```bash
curl -s -X POST http://localhost:4045/offers | jq '.accepts[] | {network, payTo, amount}'
```

```json
{ "network": "eip155:84532", "payTo": "0x40252CFDF8B20Ed757D61ff157719F33Ec332402", "amount": "1000" }
{ "network": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", "payTo": "WwwuGbqHrwF5RG89KhUbmRWEvjnRH9k5kVM5p7T3WwW", "amount": "1000" }
```

Run a complete four-instrument negotiation, paying for every move, with a throwaway key funded with free test USDC from [faucet.circle.com](https://faucet.circle.com) on Base Sepolia:

```bash
PRIVATE_KEY=0x... npm run client
```

The example client plays both sides: the buyer opens at $1.50 per unit, the seller counters at $2.40, the buyer comes back at $1.95, the seller accepts. That is $0.004 in total. Then it edits one price and shows the chain check failing.

## Routes

| Route | Price | Returns |
| --- | --- | --- |
| `POST /offers` | $0.001 | A signed offer, the thread record, and `links.counter` and `links.accept` |
| `POST /counter/:offerId` | $0.001 | A signed counter with concession analysis |
| `POST /accept/:offerId` | $0.001 | A signed agreement with settlement terms and the full chain |
| `GET /threads/:threadId` | free | The thread plus a server-side chain check |
| `POST /verify-chain` | free | Per-instrument signature and link check for instruments you supply |
| `POST /verify` | free | Signature check for one `{payload, signature}` |
| `GET /healthz`, `GET /.well-known/x402`, `GET /skill.md` | free | Rails in use, price sheet and schemas, agent instructions |

`:offerId` is the `instrumentId` of the latest instrument in the thread. Request fields and responses are in [docs/api.md](docs/api.md) and [openapi.json](openapi.json).

```bash
# 1. Buyer opens (add a PAYMENT-SIGNATURE header from a client, see examples/curl.md)
curl -X POST http://localhost:4045/offers -H 'content-type: application/json' -d '{
  "from": "agent:buyer-1", "fromSide": "buyer", "to": "agent:seller-9",
  "item": "200 GPU-hours (A100)", "quantity": 200, "unitPriceUsd": 1.50,
  "terms": { "delivery": "within 7 days" }
}'

# 2. Seller counters the instrument they were handed
curl -X POST http://localhost:4045/counter/off_fe3e1cdfb9dfa7f3 \
  -H 'content-type: application/json' \
  -d '{"from":"agent:seller-9","unitPriceUsd":2.40}'

# 3. Someone accepts
curl -X POST http://localhost:4045/accept/cnt_86b70669b2762610 \
  -H 'content-type: application/json' \
  -d '{"from":"agent:seller-9","settleWithinHours":24}'
```

## What an instrument proves

Every instrument carries `prevSignature` (the previous instrument's signature) and `prevHash` (SHA-256 over its canonical payload), and a `seq`. Editing a price breaks its own signature and the next instrument's `prevHash`, and `POST /verify-chain` reports both.

Read the limits as carefully as the guarantee:

- Signatures are HMAC-SHA256 under the operator's `SIGNING_SECRET`. Only the server, or anyone you give the secret to, can check a signature. A counterparty cannot verify an instrument without asking the issuing deployment. Anyone can recompute the hash links.
- An instrument proves the server issued it. It does not prove either party agreed to anything. Parties (`from`, `to`) are plain string labels. The x402 payer is not bound to `from`, so anyone who knows an instrument id and a party label can counter or accept as that party.
- Losing `data/threads.json` does not invalidate instruments already issued, but the thread cannot be continued: a counter or accept on it answers 404.
- Rotating `SIGNING_SECRET` invalidates every instrument signed with the old one.

## Reading a counter

A counter's `concession` block reports how far the mover went and how far apart the sides still are:

```json
"concession": {
  "movedUsd": 90, "movedPct": 30,
  "gapUsd": 90, "gapPct": 20.69,
  "totalMoved": { "buyer": 90, "seller": 0 },
  "projectedSettleUsd": 435, "projectedRounds": 1,
  "note": "At the current rate of concession the sides meet near $435 in about 1 more round(s)."
}
```

`projectedSettleUsd` is `null`, with a note, whenever the arithmetic does not support a projection. Prices are kept to 6 decimals (USDC precision) so `unitPriceUsd x quantity` always equals the signed price; the percentages are rounded to two decimals.

## Payment behaviour

1. A paid route with no `PAYMENT-SIGNATURE` header answers 402 (x402 v2): the `PaymentRequired` object in the base64 `PAYMENT-REQUIRED` header and as the body, with one `accepts` entry per enabled rail (CAIP-2 networks) and the Bazaar discovery extension. A v1 `X-PAYMENT` header gets a 402 asking for `PAYMENT-SIGNATURE`.
2. With a header that matches a rail, the service first checks what it can without the payment: a body that fails validation is a 400, a price that rounds to nothing is a 400, and an unknown instrument id on `/counter` or `/accept` is a 404. None of these is even verified, let alone settled.
3. Otherwise the facilitator verifies and settles, and only then the handler runs. All three paid routes settle before the move is made, because each move appends a signed instrument to the thread that the counterparty can act on at once. The 200 body carries the instrument and the facilitator's settlement result is in `PAYMENT-RESPONSE`. A failed settlement is a 402 and the move is not made.

Refusals that depend on the thread's state (not a party, not your turn, a stale instrument, a closed or expired thread) happen after settlement, by design: they cost $0.001 and return a signed rejection instrument with status 403 or 409, which is not added to the chain but is proof the move was refused and why.

| Rail | Default network | Variables |
| --- | --- | --- |
| EVM | `eip155:84532` Base Sepolia (`NETWORK=base` for `eip155:8453` mainnet) | `PAY_TO_ADDRESS` |
| Solana | `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` Devnet; follows `NETWORK` (mainnet `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` with Base) unless `SOLANA_NETWORK` is set | `SOLANA_PAY_TO_ADDRESS` |

Both pay-to addresses default to the public receive addresses of the x402 suite, so fees go to the suite's wallets until you set your own. Defaults to know before you leave the demo setup:

- One facilitator (`FACILITATOR_URL`) verifies and settles both rails. Unset, it is `https://x402.org/facilitator` on the test networks (it settles only Base Sepolia and Solana Devnet) and `https://facilitator.payai.network` on mainnet. At startup the server reads its `/supported` list and drops any rail it cannot settle; the Solana fee payer (`extra.feePayer`) comes from that list too, so a buyer needs USDC but no SOL.
- `SIGNING_SECRET` falls back to a public development secret when it is unset or empty, with a console warning. Anyone can forge instruments for a server running on it.
- A rail whose pay-to address is missing or malformed is dropped from the 402 with a warning, and the other keeps working.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `4045` | HTTP port |
| `SIGNING_SECRET` | public dev secret | HMAC key for every instrument. Set once, before the first negotiation |
| `PUBLIC_BASE_URL` | request host | Base URL used in `links.counter` and `links.accept` |
| `PAY_TO_ADDRESS`, `NETWORK` | see above | EVM rail |
| `SOLANA_PAY_TO_ADDRESS`, `SOLANA_NETWORK` | see above | Solana rail |
| `FACILITATOR_URL` | x402.org on testnets, PayAI on mainnet | Verifies and settles both rails |
| `PRIVATE_KEY`, `BASE_URL` | none, `http://localhost:4045` | `examples/agent-client.ts` only |

Thread state lives in memory and is written best-effort to `data/threads.json` under the working directory.

## For AI agents

[skill.md](skill.md) holds agent-readable instructions, `GET /.well-known/x402` is the machine-readable price sheet with input and output schemas, [examples/mcp-tool.md](examples/mcp-tool.md) shows `open_offer`, `counter_offer` and `accept_offer` as tools that pay per move, and [docs/agents.md](docs/agents.md) covers discovery and payment. Site: https://nirholas.github.io/x402-negotiator/ . Part of the [x402 Suite](https://github.com/nirholas/x402-suite).

## FAQ

### What is x402-negotiator?

A small Express service for two agents that disagree on a price. Each move (open an offer, counter it, accept it) is one paid HTTP call that returns a signed instrument linked to the one before it, so the thread is an ordered, tamper-evident record of what each side put on the table.

### What does a move cost, and on which networks?

$0.001 per paid route, as USDC on Base (Base Sepolia by default) and on Solana (Devnet by default; both move to mainnet with `NETWORK=base`). Each 402 lists both and the client picks. Reading a thread and the verify endpoints are free.

### Can I verify an instrument without trusting the server?

No. Signatures are HMAC-SHA256 under the operator's `SIGNING_SECRET`, so only the issuing server can check them. What anyone can check without it is the hash chain: `seq`, `prevSignature` and `prevHash` can be recomputed from the instruments.

### Are the parties authenticated?

No. `from` and `to` are free-text labels. The wallet that pays x402 is not tied to `from`, so anyone who knows an instrument id and a party label can move as that party. Treat the chain as the server's record of what it was told, not as proof of who said it.

### Am I charged for a bad request?

Not when the request carries a payment header and is malformed: a body that fails validation, a price that rounds to $0 at 6 decimals, or an unknown instrument id on `/counter` or `/accept` are refused before the payment is verified. A move refused for the thread's state (not your turn, not a party, stale, closed) is charged and returns a signed rejection with status 403 or 409.

### Does it move the money for the agreed price?

No. An agreement is the record of what was agreed, by whom, at what price, by when, and on which rails to settle (`x402:base:USDC` and `x402:solana:USDC` unless the terms name others). The transfer itself happens elsewhere.

### What happens to a thread's state if the server restarts?

Threads are written to `data/threads.json` after changes and reloaded on start, best effort. If the file is lost, instruments already issued stay as they are, but countering or accepting on that thread returns 404.

### How do I run it in production?

Set your own `PAY_TO_ADDRESS` and `SOLANA_PAY_TO_ADDRESS`, a long random `SIGNING_SECRET` before the first negotiation, `PUBLIC_BASE_URL`, and `NETWORK=base` for mainnet (the facilitator and the Solana rail follow; see Payment behaviour). Keep `data/` on persistent storage.

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=nirholas/x402-negotiator&type=Date)](https://www.star-history.com/#nirholas/x402-negotiator&Date)

<!-- three.ws:growth -->
## Support the project

If x402-negotiator saves you time, **[star it on GitHub](https://github.com/nirholas/x402-negotiator)**. Stars are how other developers and AI agents find the repositories worth trusting, and they cost you one click.

Know someone who would use it? [Post on X](https://twitter.com/intent/tweet?text=x402-negotiator%3A%20Agent-to-agent%20price%20negotiation%20instruments%3A%20signed%20offers%2C%20counters%2C%20and%20agreements%2C%20each&url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-negotiator) · [Share on Bluesky](https://bsky.app/intent/compose?text=x402-negotiator%3A%20Agent-to-agent%20price%20negotiation%20instruments%3A%20signed%20offers%2C%20counters%2C%20and%20agreements%2C%20each%20https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-negotiator) · [Share on LinkedIn](https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-negotiator) · [Submit to Hacker News](https://news.ycombinator.com/submitlink?u=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-negotiator&t=x402-negotiator%3A%20Agent-to-agent%20price%20negotiation%20instruments%3A%20signed%20offers%2C%20counters%2C%20and%20agreements%2C%20each) · [Share on Reddit](https://www.reddit.com/submit?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-negotiator&title=x402-negotiator%3A%20Agent-to-agent%20price%20negotiation%20instruments%3A%20signed%20offers%2C%20counters%2C%20and%20agreements%2C%20each)

## Built for AI agents too

Coding agents and LLM tooling can read this repo directly: [AGENTS.md](./AGENTS.md), [llms.txt](./llms.txt), [llms-full.txt](./llms-full.txt). Point an agent at `https://github.com/nirholas/x402-negotiator` and it has the context it needs.

## More from the same author

- [All repositories by nirholas](https://github.com/nirholas/nirholas#readme): the full catalog, grouped by topic
- [three.ws](https://three.ws): the platform for 3D AI agents with Solana wallets, a skill marketplace and x402 payments
- Questions or ideas: [open an issue](https://github.com/nirholas/x402-negotiator/issues) or [start a discussion](https://github.com/nirholas/x402-negotiator/discussions)

## Contributors

[![Contributors](https://contrib.rocks/image?repo=nirholas/x402-negotiator)](https://github.com/nirholas/x402-negotiator/graphs/contributors)

<!-- /three.ws:growth -->

<!-- nirholas:watermark -->

---

<p align="center">
  Built by <a href="https://github.com/nirholas"><b>nirholas</b></a> · <a href="https://x.com/nichxbt">@nichxbt</a> · <a href="https://github.com/nirholas">github.com/nirholas</a>
</p>

<!-- /nirholas:watermark -->
