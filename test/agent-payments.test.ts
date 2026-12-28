import { describe, it, expect } from "vitest";
import { agentPayments, AGENT_PAYMENTS_PACKAGES } from "../src/utils/agent-payments.js";

// Event shapes captured from mainnet settlements after the 2026-12-17
// public-beta launch: a refundable spend-account settlement
// (CntGC7RsHcjT4TeDCwCq5FaUodKJpaFeWuRptupxA5j6), a non-refundable one
// (NZSKyUxKzWE1QymBxvSw7sYJ6MnQPKNCGS6gSxmRBK4) and a direct payment
// (4vAKpK7QJTa12iwHcwNkFXU6kWknJztzjrcvtV7wRJZF). Addresses are shortened
// placeholders; field names, types and amounts are as emitted.
const PKG = AGENT_PAYMENTS_PACKAGES.mainnet!;
const USDC = "dba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC";
const a = (n: string) => `0x${n.repeat(64).slice(0, 64)}`;

describe("agentPayments", () => {
  it("decodes a refundable spend-account settlement with its vault terms", () => {
    const out = agentPayments(
      [
        {
          type: `${PKG}::refund_vault::VaultOpened`,
          json: {
            vault: a("f"),
            refund_to: a("a"),
            recipient: a("7"),
            amount: "5000",
            decide_by_ms: "1797534542128",
            release_at_ms: "1797534812128",
            coin_type: USDC,
          },
        },
        {
          type: `${PKG}::spend_account::RefundableSpendSettled`,
          json: {
            vault: a("f"),
            pool: a("e"),
            grant: a("0"),
            policy_id: "2",
            payer: a("1"),
            recipient: a("7"),
            amount: "5000",
            pool_remaining: "42911",
            session_spent: "393360",
            coin_type: USDC,
          },
        },
      ],
      true,
    );
    expect(out.agent_payments).toEqual([
      {
        rail: "spend_account_refundable",
        payer: a("1"),
        recipient: a("7"),
        amount: "5000",
        coin_type: `0x${USDC}`,
        pool: a("e"),
        grant: a("0"),
        policy_id: "2",
        vault: a("f"),
        refund_to: a("a"),
        decide_by_ms: "1797534542128",
        release_at_ms: "1797534812128",
        pool_remaining: "42911",
        session_spent: "393360",
      },
    ]);
    expect(out.agent_payments_note).toContain("has not necessarily received it");
  });

  it("decodes a non-refundable spend-account payment", () => {
    const out = agentPayments(
      [
        {
          type: `${PKG}::spend_account::PaymentMade`,
          json: {
            pool: a("c"),
            grant: a("2"),
            policy_id: "0",
            payer: a("6"),
            recipient: a("b"),
            amount: "4000",
            pool_remaining: "3785",
            session_spent: "8000",
            coin_type: USDC,
          },
        },
      ],
      true,
    );
    const rows = out.agent_payments as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0].rail).toBe("spend_account");
    expect(rows[0].pool).toBe(a("c"));
    expect(rows[0].vault).toBeUndefined();
  });

  it("decodes a direct payment, where balance changes already show both sides", () => {
    const out = agentPayments(
      [
        {
          type: `${PKG}::payment::PaymentMade`,
          json: { payer: a("8"), recipient: a("b"), amount: "4000", coin_type: USDC },
        },
      ],
      true,
    );
    const rows = out.agent_payments as Array<Record<string, unknown>>;
    expect(rows[0]).toEqual({
      rail: "direct",
      payer: a("8"),
      recipient: a("b"),
      amount: "4000",
      coin_type: `0x${USDC}`,
    });
  });

  it("does not match a same-named event from another package", () => {
    const out = agentPayments(
      [
        {
          type: `${a("9")}::spend_account::PaymentMade`,
          json: { payer: a("8"), recipient: a("b"), amount: "4000", coin_type: USDC },
        },
        { type: `${PKG}::offer_exclusion::OfferConsumed`, json: { recipient: a("7") } },
      ],
      true,
    );
    expect(out).toEqual({});
  });

  it("reports a settlement whose fields were not read as unread, not absent", () => {
    const out = agentPayments([{ type: `${PKG}::spend_account::PaymentMade` }], true);
    expect(out.agent_payments).toBeUndefined();
    expect(out.agent_payments_unread).toBe(1);
    expect(out.agent_payments_unread_note).toContain("not absent");
  });

  it("marks settlements in a failed transaction as not executed", () => {
    const out = agentPayments(
      [
        {
          type: `${PKG}::payment::PaymentMade`,
          json: { payer: a("8"), recipient: a("b"), amount: "4000", coin_type: USDC },
        },
      ],
      false,
    );
    expect(out.agent_payments_executed).toBe(false);
    expect(out.agent_payments_note).toContain("none of these");
  });
});
