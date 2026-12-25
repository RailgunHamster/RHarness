namespace RHarness.Core;

/// <summary>What the Engine reports after a change, by event type.</summary>
public abstract record DomainEvent(string Type, string At);

public sealed record TriggerReceivedEvent(string At, string TriggerId, IReadOnlyList<string> Threads)
    : DomainEvent("trigger.received", At);

public sealed record EvalStartedEvent(string At, string EvalId, string ThreadKey, IReadOnlyList<string> TriggerIds, Strength Strength)
    : DomainEvent("eval.started", At);

public sealed record DecisionRecordedEvent(string At, string DecisionId, string Kind, string ThreadKey)
    : DomainEvent("decision.recorded", At);

public sealed record TicketCreatedEvent(string At, string TicketId, string DecisionId, Strength Strength)
    : DomainEvent("ticket.created", At);

public sealed record TicketResumedEvent(string At, string TicketId, string TriggerId)
    : DomainEvent("ticket.resumed", At);

public sealed record TicketEndedEvent(string At, string TicketId, string By, string Outcome, string? Reason)
    : DomainEvent("ticket.ended", At);

public sealed record AssignmentStartedEvent(string At, string TicketId, string AssignmentId)
    : DomainEvent("assignment.started", At);

public sealed record AssignmentEndedEvent(string At, string TicketId, string AssignmentId, string Reason)
    : DomainEvent("assignment.ended", At);

public sealed record ThreadSubscribedEvent(string At, string ThreadKey, string TicketId)
    : DomainEvent("thread.subscribed", At);

/// <summary>A person dropped every ticket's Subscription, or a ticket's Executor its own, for reason.</summary>
public sealed record ThreadUnsubscribedEvent(string At, string ThreadKey, string TicketId, string By, string? Reason)
    : DomainEvent("thread.unsubscribed", At);

public sealed record TriggerRequeuedEvent(string At, string TriggerId)
    : DomainEvent("trigger.requeued", At);

/// <summary>A person's follow-up that reached tickets and that an earlier version also queued for Eval left the queue.</summary>
public sealed record TriggerFollowupEvent(string At, string TriggerId)
    : DomainEvent("trigger.followup", At);

public sealed record PolicyChangedEvent(string At, string From, string To)
    : DomainEvent("policy.changed", At);
