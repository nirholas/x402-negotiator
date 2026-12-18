// Dual-rail x402 v2 paywall — USDC on Base (EVM) *and* USDC on Solana (SVM).
//
// One middleware, `paywall(routePrices, opts)`, that:
//
//   1. Answers an unpaid request with `402`: the x402 v2 `PaymentRequired`
//      object in the `PAYMENT-REQUIRED` header (base64) and as the JSON body,
//      with an `accepts` array holding BOTH rails (CAIP-2 networks), so the
//      client pays with whichever wallet it has.
//   2. On a retry carrying `PAYMENT-SIGNATURE`, decodes the v2 payload, matches
//      it to the requirement it was built for, runs the route's precheck (free
//      refusals), and verifies it with the facilitator. One facilitator settles
//      both rails.
//   3. Settles, per route, either after the handler answered below 400 (the
//      v2 default: an error is never charged) or, for routes listed in
//      `settleFirst`, before the handler runs. The receipt goes back in
//      `PAYMENT-RESPONSE`.
//
// The protocol details (headers, CAIP-2, asset addresses, Solana fee payer,
// Bazaar extension) live in `./x402.ts`, built on the official `@x402/*`
// packages. A rail whose payTo is invalid, or that the facilitator cannot
// settle, is left out of `accepts` and logged, rather than crashing the server.

import type { NextFunction, Request, RequestHandler, Response } from "express";
import * as x402 from "./x402.js";

export { DEFAULT_EVM_PAY_TO, DEFAULT_SOLANA_PAY_TO } from "./x402.js";

/** A request the service can refuse without being paid: the status and JSON body to answer with. */
export interface RoutePrecheckProblem {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Runs for a paid route after the `PAYMENT-SIGNATURE` header parsed and matched
 * a rail, and before the facilitator verifies or settles. Return a problem to
 * answer it for free; return null to go on and take the payment. An unpaid
 * request never reaches it, so discovery still gets the 402.
 */
export type RoutePrecheck = (req: Request, res: Response) => RoutePrecheckProblem | null;

export interface PaywallOptions {
  /** Human name of this service, used in the 402 `resource`. */
  service: string;
  /** Absolute base URL used to build the `resource` URL. */
  baseUrl?: string;
  /** Optional per-route descriptions, keyed exactly like `routePrices`. */
  descriptions?: Record<string, string>;
  /**
   * Optional per-route input/output schemas, keyed exactly like `routePrices`.
   * Each is published as the x402 v2 Bazaar extension (`extensions.bazaar`).
   */
  schemas?: Record<string, RouteSchema>;
  /**
   * Optional per-route prechecks, keyed exactly like `routePrices`. Anything
   * rejectable offline (a bad body, an unknown id) belongs here: it is answered
   * before the payment is even verified.
   */
  prechecks?: Record<string, RoutePrecheck>;
  /**
   * Routes (keyed like `routePrices`) that settle BEFORE the handler runs,
   * instead of after it answers below 400. Only for routes that must know the
   * funds moved before acting; the caller says why.
   */
  settleFirst?: Record<string, boolean>;
}

export interface RailInfo {
  rail: "evm" | "solana";
  /** CAIP-2 network id. */
  network: string;
  payTo: string;
  /** The facilitator that verifies and settles this rail (one for both rails). */
  facilitator: string;
}

/**
 * `"GET /products"` → `"$0.002"`. Keys are `<METHOD> <path>`; a path segment of
 * `*` or `:name` matches any single segment, so `"POST /pools/:id/pay"` covers
 * `POST /pools/pool_abc/pay`.
 */
export type RoutePrices = Record<string, string>;

/**
 * The schema for one paid route: how to call it, and what the 200 body looks
 * like. Published as the x402 v2 Bazaar discovery extension in every 402 so an
 * agent can construct a valid request straight from the challenge, without
 * fetching `openapi.json` first. Generated into `schemas.ts` from the OpenAPI
 * document so spec and runtime cannot drift.
 */
export interface RouteSchema {
  /** `{type:"http", method, queryParams|bodyType+bodyFields, pathParams?}`. */
  input: Record<string, unknown>;
  /** JSON Schema of the 200 response body. */
  output: Record<string, unknown>;
}

/** Which rails this process will advertise. Used for the startup banner. */
export function activeRails(): RailInfo[] {
  return x402.rails().map((r) => ({
    rail: r.rail,
    network: r.network,
    payTo: r.payTo,
    facilitator: x402.facilitatorUrl(),
  }));
}

export function usingSuiteDefaultPayTo(): boolean {
  return x402.usingDefaultPayTo();
}

/** The payment for the current request, kept on `res.locals.x402`. */
export interface PaymentReceipt {
  success: true;
  rail: "evm" | "solana";
  /** CAIP-2 network id. */
  network: string;
  /** The facilitator that verified + settled this payment. */
  facilitator: string;
  /** Settlement tx hash; `null` until settled on routes that settle after the handler. */
  transaction: string | null;
  payer: string | null;
  /** USDC atomic units (6 decimals). */
  amount: string;
  asset: "USDC";
}

/**
 * The payment receipt for the request currently being handled, so a route
 * can fold the rail + tx into the artifact it returns. `null` on free routes.
 */
export function paymentReceipt(res: Response): PaymentReceipt | null {
  return (res.locals?.x402 as PaymentReceipt | undefined) ?? null;
}

/**
 * Match a `<METHOD> <path>` route key against a live request. `*` and `:name`
 * segments are wildcards; everything else must match literally.
 */
function routeMatches(pattern: string, method: string, path: string): boolean {
  const space = pattern.indexOf(" ");
  if (space === -1) return false;
  const patMethod = pattern.slice(0, space).toUpperCase();
  const patPath = pattern.slice(space + 1).trim();
  if (patMethod !== "*" && patMethod !== method.toUpperCase()) return false;

  const want = patPath.split("/").filter(Boolean);
  const got = path.split("/").filter(Boolean);
  if (want.length !== got.length) return false;
  return want.every((seg, i) => seg === "*" || seg.startsWith(":") || seg === got[i]);
}

/** The route key covering this request, or undefined when the route is free. */
function matchRoute(routePrices: RoutePrices, method: string, path: string): string | undefined {
  const exact = `${method.toUpperCase()} ${path}`;
  if (routePrices[exact]) return exact;
  return Object.keys(routePrices).find((k) => routeMatches(k, method, path));
}

function resourceUrl(req: Request, baseUrl?: string): string {
  if (baseUrl) return `${baseUrl.replace(/\/+$/, "")}${req.path}`;
  const proto = (req.headers["x-forwarded-proto"] as string) ?? req.protocol ?? "http";
  return `${proto}://${req.headers.host ?? "localhost"}${req.path}`;
}

/**
 * Express middleware. Routes absent from `routePrices` stay free.
 *
 *   app.use(paywall({ "GET /check": "$0.002" }, { service: "x402-price-watch" }));
 */
export function paywall(routePrices: RoutePrices, opts: PaywallOptions): RequestHandler {
  const describe = (key: string) => opts.descriptions?.[key] ?? `${opts.service}: ${key}`;

  return async function paywallMiddleware(req: Request, res: Response, next: NextFunction) {
    const key = matchRoute(routePrices, req.method, req.path);
    if (!key) return next(); // free route
    const price = routePrices[key];

    let accepts: x402.PaymentRequirements[];
    try {
      accepts = await x402.buildAccepts({ price, maxTimeoutSeconds: 60 });
    } catch (err) {
      res.status(503).json({
        error: "facilitator_unavailable",
        message: `could not reach the x402 facilitator: ${(err as Error).message}`,
      });
      return;
    }
    if (accepts.length === 0) {
      res.status(500).json({
        error: "no_payment_rail",
        message: "No payment rail is configured. Set PAY_TO_ADDRESS and/or SOLANA_PAY_TO_ADDRESS.",
      });
      return;
    }

    const resource: x402.ResourceDescription = {
      url: resourceUrl(req, opts.baseUrl ?? process.env.PUBLIC_BASE_URL),
      description: describe(key),
      mimeType: "application/json",
      serviceName: opts.service,
    };
    const extensions = x402.bazaarExtension(opts.schemas?.[key]);
    const challenge = async (error: string) =>
      x402.sendPaymentRequired(res, await x402.paymentRequired(accepts, resource, error, extensions));

    const payment = x402.readPayment(req);
    if (payment.status === "none") return challenge("PAYMENT-SIGNATURE header is required");
    if (payment.status === "invalid") return challenge(payment.error);

    // ---- Pick the requirement matching the rail the client chose ----
    const requirement = x402.matchRequirement(accepts, payment.payload);
    if (!requirement) {
      return challenge(
        `unsupported rail: this endpoint does not accept ${payment.payload.accepted.scheme} on ${payment.payload.accepted.network} at this price`,
      );
    }

    // ---- Refuse what can be refused for free, before any money moves ----
    const problem = opts.prechecks?.[key]?.(req, res);
    if (problem) {
      res.status(problem.status).json(problem.body);
      return;
    }

    // ---- Verify ----
    let verification: x402.VerifyResponse;
    try {
      verification = await x402.verifyPayment(payment.payload, requirement);
    } catch (err) {
      res.status(502).json({
        error: "facilitator_unreachable",
        message: `could not verify payment: ${(err as Error).message}`,
      });
      return;
    }
    if (!verification.isValid) {
      return challenge(`payment rejected: ${verification.invalidReason ?? "unknown reason"}`);
    }

    const receipt: PaymentReceipt = {
      success: true,
      rail: x402.isSolana(requirement.network) ? "solana" : "evm",
      network: requirement.network,
      facilitator: x402.facilitatorUrl(),
      transaction: null,
      payer: verification.payer ?? null,
      amount: requirement.amount,
      asset: "USDC",
    };
    res.locals.x402 = receipt;
    res.setHeader("Access-Control-Expose-Headers", x402.X402_CORS.exposeHeaders.join(", "));

    if (!opts.settleFirst?.[key]) {
      // ---- v2 default: run the handler, settle only if it answered below 400 ----
      x402.settleOnSuccess(res, payment.payload, requirement, {
        onSettled: (settlement) => {
          receipt.transaction = settlement.transaction;
          receipt.payer = settlement.payer ?? receipt.payer;
        },
      });
      return next();
    }

    // ---- Settle first, then hand off to the route so it can return the artifact ----
    try {
      const settlement = await x402.settlePayment(payment.payload, requirement);
      if (!settlement.success) {
        x402.setPaymentResponse(res, settlement);
        return challenge(`settlement failed: ${settlement.errorReason ?? "unknown reason"}`);
      }
      receipt.transaction = settlement.transaction ?? null;
      receipt.payer = settlement.payer ?? receipt.payer;
      x402.setPaymentResponse(res, settlement);
    } catch (err) {
      res.status(502).json({
        error: "settlement_error",
        message: `could not settle payment: ${(err as Error).message}`,
      });
      return;
    }

    next();
  };
}
