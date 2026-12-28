/**
 * Sui Agent Payments settlements, for `get_transaction` / `get_transactions`.
 *
 * The x402 exchange itself is off chain: an API answers HTTP 402, the agent
 * retries with payment evidence, and the service delivers. What lands on
 * chain is the settlement, and it does not look like a transfer. An owner
 * funds a spend-account pool and grants a delegate key a budget, a
 * per-payment cap and an expiry; the delegate signs each payment and the
 * owner signs none of them. A non-refundable spend credits the recipient
 * with no matching debit in balance_changes (the pool object paid), and a
 * refundable one moves the coins pool -> RefundVault, which produces no
 * balance change at all beyond gas. Read from balance_changes alone, the
 * first is money from nowhere and the second never happened, so each
 * settlement event is reported with the pool, grant and delegate that
 * authorised it.
 *
 * The direct `payment::settle` rail is the exception: the payer's own
 * balance is debited, so balance_changes already show both sides. It is
 * reported anyway, because the event is what marks the transfer as an
 * agent payment rather than an ordinary payment to the same address.
 */

import { normalizeSuiAddress, normalizeStructTag } from "@mysten/sui/utils";
import { getNetwork, type SuiNetwork } from "../config.js";

/**
 * The Agent Payments package, per network. Mainnet public beta launched
 * 2026-12-17. Event types carry their defining package, so an upgrade of
 * the package keeps emitting these exact types; a redeploy under a new
 * package id would need a new entry here and in protocols.json.
 */
export const AGENT_PAYMENTS_PACKAGES: Partial<Record<SuiNetwork, string>> = {
  mainnet: "0x7a7f42731c1013e67695c258a25a9fe4152a001c4c98d5fe141c30974387e90e",
};

export interface AgentPaymentEvent {
  /** Full event type, `package::module::Name`. */
  type: string | null | undefined;
  /** Decoded event fields, when they were read. */
  json?: unknown;
}

export interface AgentPaymentRow {
  /**
   * `spend_account`: paid from the owner's pool under a grant, straight to
   * the recipient. `spend_account_refundable`: paid from the pool into a
   * RefundVault the recipient can only collect after the refund window.
   * `direct`: paid from the payer's own balance.
   */
  rail: "spend_account" | "spend_account_refundable" | "direct";
  /** The delegate key that signed, on the spend-account rails. */
  payer: string | null;
  recipient: string | null;
  /** Base units of `coin_type`. */
  amount: string | null;
  coin_type: string | null;
  /** The spend-account pool (Account object) that funded the payment. */
  pool?: string;
  /** The grant that authorised the delegate, with its budget and expiry. */
  grant?: string;
  policy_id?: string;
  /** Refundable rail only: the vault holding the coins until release. */
  vault?: string;
  /** Refundable rail only: where a refund returns, the pool owner's side. */
  refund_to?: string;
  /** Refundable rail only: refund decision / release deadlines, epoch ms. */
  decide_by_ms?: string;
  release_at_ms?: string;
  pool_remaining?: string;
  session_spent?: string;
}

const SETTLEMENT_EVENTS: Record<string, AgentPaymentRow["rail"]> = {
  "spend_account::PaymentMade": "spend_account",
  "spend_account::RefundableSpendSettled": "spend_account_refundable",
  "payment::PaymentMade": "direct",
};

function str(v: unknown): string | null {
  return typeof v === "string" && v ? v : typeof v === "number" ? String(v) : null;
}

function addr(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  try {
    return normalizeSuiAddress(s);
  } catch {
    return s;
  }
}

function coinType(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  // The events spell the coin type without the 0x prefix balance_changes
  // carries; normalize so the two can be joined.
  try {
    return normalizeStructTag(s.startsWith("0x") ? s : `0x${s}`);
  } catch {
    return s;
  }
}

/** The rail an event type settles on, or null when it is not an Agent Payments settlement on this network. */
export function agentPaymentRail(type: string | null | undefined): AgentPaymentRow["rail"] | null {
  const pkg = AGENT_PAYMENTS_PACKAGES[getNetwork()];
  if (!pkg || !type) return null;
  const prefix = `${pkg}::`;
  if (!type.startsWith(prefix)) return null;
  return SETTLEMENT_EVENTS[type.slice(prefix.length)] ?? null;
}

const NOTE =
  "Each entry is a Sui Agent Payments settlement (the x402 rail): an agent paid for an API call in this transaction. On the spend_account rails the coins came from the owner's funded pool under the named grant — budget, per-payment cap and expiry enforced on chain — and `payer` is the delegate key that signed; the pool owner did not sign this transaction, so the spend is delegated within the grant's limits, not by itself evidence of a stolen key. Balance changes do not show the pool's debit, and on the refundable rail they show no coin movement at all: the amount sits in `vault` until `release_at_ms`, and a refund before then returns it to `refund_to`, so the recipient has not necessarily received it. On the direct rail the payer's own balance paid, and balance_changes show both sides. Whether the owner meant the agent to buy this is a separate question, answered off chain; the grant object named here carries the budget, cap, expiry and delegate it authorised.";

const FAILED_NOTE =
  "This transaction failed, so none of these Agent Payments settlements happened: a failed transaction moves nothing but gas. An entry here names a pool and grant the sender tried to spend under, which is a lead about the sender, not a payment.";

const UNREAD_NOTE =
  "This transaction carries Sui Agent Payments settlement events, but their decoded fields were not read, so who was paid, how much, and from which pool are unknown here — not absent. Re-read without the event-field cap to see them.";

/**
 * `agent_payments` and its note, or an empty object when no settlement
 * event is present. Events whose fields were not read still count: the
 * settlement is reported as unread rather than dropped, since dropping it
 * would read as no payment.
 */
export function agentPayments(
  events: AgentPaymentEvent[],
  succeeded: boolean,
): Record<string, unknown> {
  const settlements = events
    .map((e) => ({ rail: agentPaymentRail(e.type), json: e.json }))
    .filter((e): e is { rail: AgentPaymentRow["rail"]; json: unknown } => e.rail !== null);
  if (settlements.length === 0) return {};

  // The refundable settlement's vault terms ride a companion VaultOpened
  // event in the same transaction; join it by vault id.
  const pkg = AGENT_PAYMENTS_PACKAGES[getNetwork()];
  const vaults = new Map<string, Record<string, unknown>>();
  for (const e of events) {
    if (e.type !== `${pkg}::refund_vault::VaultOpened`) continue;
    const j = (e.json ?? {}) as Record<string, unknown>;
    const vault = addr(j.vault);
    if (vault) vaults.set(vault, j);
  }

  let unread = 0;
  const rows: AgentPaymentRow[] = [];
  for (const { rail, json } of settlements) {
    const j = (json ?? null) as Record<string, unknown> | null;
    if (!j || typeof j !== "object") {
      unread++;
      continue;
    }
    const vault = rail === "spend_account_refundable" ? addr(j.vault) : null;
    const opened = vault ? vaults.get(vault) : undefined;
    rows.push({
      rail,
      payer: addr(j.payer),
      recipient: addr(j.recipient),
      amount: str(j.amount),
      coin_type: coinType(j.coin_type),
      ...(str(j.pool) ? { pool: addr(j.pool)! } : {}),
      ...(str(j.grant) ? { grant: addr(j.grant)! } : {}),
      ...(str(j.policy_id) ? { policy_id: str(j.policy_id)! } : {}),
      ...(vault ? { vault } : {}),
      ...(opened && str(opened.refund_to) ? { refund_to: addr(opened.refund_to)! } : {}),
      ...(opened && str(opened.decide_by_ms) ? { decide_by_ms: str(opened.decide_by_ms)! } : {}),
      ...(opened && str(opened.release_at_ms) ? { release_at_ms: str(opened.release_at_ms)! } : {}),
      ...(str(j.pool_remaining) ? { pool_remaining: str(j.pool_remaining)! } : {}),
      ...(str(j.session_spent) ? { session_spent: str(j.session_spent)! } : {}),
    });
  }

  return {
    ...(rows.length ? { agent_payments: rows } : {}),
    agent_payments_note: succeeded ? NOTE : FAILED_NOTE,
    ...(succeeded ? {} : { agent_payments_executed: false }),
    ...(unread ? { agent_payments_unread: unread, agent_payments_unread_note: UNREAD_NOTE } : {}),
  };
}
