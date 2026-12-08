import type { Infer } from "convex/values";

import { definedProps } from "../shared.js";

import type { Doc } from "./_generated/dataModel.js";
import type {
  linkView,
  messageView,
  ticketView,
  transitionView,
} from "./validators.js";

/**
 * Map a ticket row to its public view. Drops the idempotency key and internal counters.
 *
 * @param t - The ticket row.
 * @returns The view returned by every query.
 */
export function toTicketView(t: Doc<"tickets">): Infer<typeof ticketView> {
  const {
    _creationTime: created,
    _id: ticketId,
    idempotencyKey: key,
    transitionCount: transitions,
    ...view
  } = t;
  return definedProps({ ...view, ticketId });
}

/**
 * Map a message row to its view. Drops the idempotency key.
 *
 * @param m - The message row.
 * @returns The view returned by the message queries.
 */
export function toMessageView(m: Doc<"messages">): Infer<typeof messageView> {
  return definedProps({
    authorKind: m.authorKind,
    authorRef: m.authorRef,
    body: m.body,
    createdAt: m.createdAt,
    data: m.data,
    kind: m.kind,
    messageId: m._id,
    requestedFields: m.requestedFields,
    seq: m.seq,
    ticketId: m.ticketId,
    visibility: m.visibility,
  });
}

/**
 * Map a link row to its view.
 *
 * @param l - The link row.
 * @returns The view returned by the link queries.
 */
export function toLinkView(l: Doc<"links">): Infer<typeof linkView> {
  return definedProps({
    createdAt: l.createdAt,
    createdByRef: l.createdByRef,
    label: l.label,
    linkId: l._id,
    ref: l.ref,
    refKind: l.refKind,
    relation: l.relation,
    ticketId: l.ticketId,
    toTicketId: l.toTicketId,
  });
}

/**
 * Map a transition row to its view.
 *
 * @param t - The transition row.
 * @returns The view returned by the history query.
 */
export function toTransitionView(
  t: Doc<"transitions">,
): Infer<typeof transitionView> {
  return definedProps({
    actorKind: t.actorKind,
    actorRef: t.actorRef,
    at: t.at,
    fromAssigneeRef: t.fromAssigneeRef,
    fromCategory: t.fromCategory,
    fromQueue: t.fromQueue,
    fromState: t.fromState,
    reason: t.reason,
    seq: t.seq,
    ticketId: t.ticketId,
    toAssigneeRef: t.toAssigneeRef,
    toCategory: t.toCategory,
    toQueue: t.toQueue,
    toState: t.toState,
    type: t.type,
  });
}
