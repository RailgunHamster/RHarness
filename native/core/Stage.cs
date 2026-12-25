namespace RHarness.Core;

/// <summary>High-level execution stage of a ticket: waiting on a person, working, idle, or ended.</summary>
public sealed class TicketStage
{
    /// <summary>person | working | idle | ended</summary>
    public string Stage { get; set; } = "";
    /// <summary>delivery | answer | review | blocked | failed | queued</summary>
    public string? Action { get; set; }
}

/// <summary>Ticket stage classification and retry eligibility (docs/003).</summary>
public static class Stage
{
    /// <summary>The rows of the docs/003 table in order; the first matching row wins.</summary>
    public static TicketStage TicketStageOf(Ticket ticket)
    {
        if (ticket.Ended is not null) return new TicketStage { Stage = "ended" };
        if (ticket.Delivery is not null) return new TicketStage { Stage = "person", Action = "delivery" };
        if (ticket.Attention is not null) return new TicketStage { Stage = "person", Action = "answer" };
        var assignment = Model.LatestAssignment(ticket);
        var report = assignment?.Report?.State;
        if (report == "ready") return new TicketStage { Stage = "person", Action = "review" };
        if (report is "blocked" or "failed" && Model.WaitsForPerson(ticket))
            return new TicketStage { Stage = "person", Action = report };
        if (assignment is null || assignment.State == "pending") return new TicketStage { Stage = "working", Action = "queued" };
        if (report == "waiting" || assignment.State == "ended") return new TicketStage { Stage = "idle" };
        return new TicketStage { Stage = "working" };
    }

    /// <summary>True when an open ticket is stalled on a blocked/failed report without a newer human follow-up, or has a failed delivery.</summary>
    public static bool CanRetry(Ticket ticket)
        => ticket.Ended is null && (Model.WaitsForPerson(ticket) || ticket.Delivery is not null);
}
