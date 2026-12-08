/// <reference types="vite/client" />
import { afterEach, describe, expect, test, vi } from "vitest";

import testSupport, { register } from "../../src/test.js";

import { api, internal } from "./_generated/api.js";
import { drain, events, expectCode, setup } from "./harness_helper.js";
import { parties, tickets } from "./tickets.js";

afterEach(() => {
  vi.useRealTimers();
});

test("published test support exposes registration assets", () => {
  expect(testSupport.register).toBe(register);
  expect(testSupport.schema).toBeDefined();
  expect(testSupport.modules).toBeDefined();
  // Hosts see the default export's keys in this order, as on main.
  expect(Object.keys(testSupport)).toEqual(["register", "schema", "modules"]);
});

describe("the refund example, end to end", () => {
  test("an agent queue and a human queue resolve a refund with a typed result", async () => {
    const t = setup();
    await t.mutation(internal.internal_mutations.syncTickets, {});

    const ticketId = await t.mutation(api.mutations.openRefund, {
      amount: 49,
      conversationId: "conv_7f3",
      currency: "EUR",
      customerRef: "customer:8841",
    });
    const retry = await t.mutation(api.mutations.openRefund, {
      amount: 49,
      conversationId: "conv_7f3",
      currency: "EUR",
      customerRef: "customer:8841",
    });
    expect(retry).toBe(ticketId);

    await drain(t);
    let detail = await t.run((ctx) =>
      tickets.get(ctx, { ticketId, view: "internal" }),
    );
    expect(detail?.ticket).toMatchObject({
      assigneeRef: parties.billing.ref,
      state: "waiting",
      waitingOn: "requester",
    });
    expect(detail?.leaseExpiresAt).toBeUndefined();
    expect(detail?.messages.at(-1)).toMatchObject({
      kind: "input_request",
      requestedFields: ["orderId"],
    });

    expect(
      await t.mutation(api.mutations.answerOrderId, {
        orderId: "A-1042",
        ticketId,
      }),
    ).toBe(true);
    await drain(t);

    detail = await t.run((ctx) => tickets.get(ctx, { ticketId }));
    expect(detail?.ticket).toMatchObject({
      category: "waiting",
      openBlockers: 1,
      waitingOn: "blockers",
    });
    expect(detail?.ticket.fields).toMatchObject({ orderId: "A-1042" });

    const inbox = await t.query(api.queries.approvalsInbox, {
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(inbox).toHaveLength(1);
    expect(inbox[0]?.amount).toBe(49);

    vi.advanceTimersByTime(20 * 60_000);
    await t.mutation(api.mutations.decideApproval, {
      approved: true,
      ticketId: inbox[0]?.ticketId ?? "",
    });
    await drain(t);

    expect(await t.query(api.queries.refundOutcome, { ticketId })).toEqual({
      refunded: true,
      refundId: "re_A-1042",
      state: "resolved",
    });
    const sent = await events(t);
    const types = sent
      .filter((e) => e.ticketId === ticketId)
      .map((e) => e.type);
    expect(types).toEqual([
      "opened",
      "claimed",
      "input_requested",
      "input_provided",
      "held",
      "resumed",
      "resolved",
    ]);
  });

  test("a refused approval resolves the refund as rejected", async () => {
    const t = setup();
    await t.mutation(internal.internal_mutations.syncTickets, {});
    const ticketId = await t.mutation(api.mutations.openRefund, {
      amount: 10,
      conversationId: "c2",
      currency: "USD",
      customerRef: "customer:1",
    });
    await drain(t);
    await t.mutation(api.mutations.answerOrderId, { orderId: "B-7", ticketId });
    await drain(t);
    const [approval] = await t.query(api.queries.approvalsInbox, {
      paginationOpts: { cursor: null, numItems: 10 },
    });
    await t.mutation(api.mutations.decideApproval, {
      approved: false,
      ticketId: approval?.ticketId ?? "",
    });
    await drain(t);
    expect(await t.query(api.queries.refundOutcome, { ticketId })).toEqual({
      refunded: false,
      refundId: undefined,
      state: "resolved",
    });
    const detail = await t.run((ctx) => tickets.get(ctx, { ticketId }));
    expect(detail?.ticket.resolution).toBe("rejected");
  });

  test("the scripted agent and the approver ignore work that is not theirs", async () => {
    const t = setup();
    await t.mutation(internal.internal_mutations.syncTickets, {});
    const missing = await t.run(async (ctx) => {
      const id = await tickets.open(ctx, {
        actor: parties.lead,
        fields: { amount: 1 },
        queue: "approvals",
        title: "x",
      });
      return id;
    });
    await t.mutation(internal.internal_mutations.runBillingAgent, {
      ticketId: missing,
    });
    expect(
      await t.query(api.queries.refundOutcome, { ticketId: missing }),
    ).toBeNull();

    const ticketId = await t.mutation(api.mutations.openRefund, {
      amount: 5,
      conversationId: "c3",
      currency: "EUR",
      customerRef: "customer:2",
    });
    await t.run((ctx) => tickets.claim(ctx, { actor: parties.lead, ticketId }));
    await drain(t);
    await t.mutation(internal.internal_mutations.runBillingAgent, { ticketId });
    const detail = await t.run((ctx) => tickets.get(ctx, { ticketId }));
    expect(detail?.ticket.assigneeRef).toBe(parties.lead.ref);

    await t.run((ctx) =>
      tickets.claim(ctx, { actor: parties.lead, ticketId: missing }),
    );
    await expect(
      t.mutation(api.mutations.decideApproval, {
        approved: true,
        ticketId: missing,
      }),
    ).rejects.toThrow(/TAKEN/);
    await expectCode(
      t.run((ctx) => tickets.get(ctx, { queue: "billing", ticketId: missing })),
      "WRONG_QUEUE",
    );
  });
});
