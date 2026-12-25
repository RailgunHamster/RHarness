using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace RHarness.Core;

/// <summary>How strongly a gate admitted the Trigger.</summary>
[JsonConverter(typeof(StrengthJsonConverter))]
public enum Strength
{
    Inferred,
    Explicit,
}

public static class StrengthText
{
    public static string AsText(this Strength strength) => strength == Strength.Explicit ? "explicit" : "inferred";

    public static Strength Parse(string? value) => value == "explicit" ? Strength.Explicit : Strength.Inferred;

    public static Strength Stronger(Strength a, Strength b)
        => a == Strength.Explicit || b == Strength.Explicit ? Strength.Explicit : Strength.Inferred;
}

/// <summary>Actor identity in the source's own vocabulary.</summary>
public sealed record ActorRef(string Source, string Id);

/// <summary>Thread identity; the rule that derives the native id belongs to the source.</summary>
public sealed record ThreadRef(string Source, string Id);

/// <summary>Write-only address on a thread; the address format belongs to the source.</summary>
public sealed class ChannelRef
{
    public string Source { get; set; } = "";
    public string Thread { get; set; } = "";
    public Dictionary<string, string> Address { get; set; } = new();

    public ChannelRef Clone() => new()
    {
        Source = Source,
        Thread = Thread,
        Address = new Dictionary<string, string>(Address),
    };
}

/// <summary>One immutable event produced by a source. Text and meta are untrusted external data.</summary>
public sealed class Trigger
{
    public string Id { get; set; } = "";
    public string Source { get; set; } = "";
    /// <summary>Every thread the trigger belongs to; the first is the primary thread hosting its eval.</summary>
    public List<ThreadRef> Threads { get; set; } = new();
    public ActorRef Actor { get; set; } = new("", "");
    public bool Human { get; set; }
    /// <summary>Source-declared: "mention" or "direct".</summary>
    public string? Addressed { get; set; }
    public string At { get; set; } = "";
    public string Text { get; set; } = "";
    public ChannelRef? Channel { get; set; }
    public string? Url { get; set; }
    public JsonObject Meta { get; set; } = new();

    public Trigger Clone() => new()
    {
        Id = Id,
        Source = Source,
        Threads = new List<ThreadRef>(Threads),
        Actor = Actor,
        Human = Human,
        Addressed = Addressed,
        At = At,
        Text = Text,
        Channel = Channel?.Clone(),
        Url = Url,
        Meta = JsonTools.Clone(Meta),
    };
}

public sealed class Handback
{
    public string TicketId { get; set; } = "";
    public string Reason { get; set; } = "";
    public string At { get; set; } = "";

    public Handback Clone() => new() { TicketId = TicketId, Reason = Reason, At = At };
}

/// <summary>Where a trigger went after intake.</summary>
public sealed class TriggerDisposition
{
    public Reason? Filtered { get; set; }
    public string? EvalId { get; set; }
    public string? DecisionId { get; set; }
    public List<string> Fanout { get; set; } = new();
    public List<string>? Context { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public bool Requeued { get; set; }
    public List<Handback>? Handbacks { get; set; }
    public List<string>? Acked { get; set; }
    public string At { get; set; } = "";

    public TriggerDisposition Clone() => new()
    {
        Filtered = Filtered?.Clone(),
        EvalId = EvalId,
        DecisionId = DecisionId,
        Fanout = new List<string>(Fanout),
        Context = Context is null ? null : new List<string>(Context),
        Requeued = Requeued,
        Handbacks = Handbacks is null ? null : Handbacks.Select(h => h.Clone()).ToList(),
        Acked = Acked is null ? null : new List<string>(Acked),
        At = At,
    };
}

/// <summary>An admission observation recorded on a Mandate basis; mode is omitted when unknown ({}).</summary>
public sealed class MandateObservation
{
    [JsonPropertyName("mode")] public string? Mode { get; set; }

    public MandateObservation Clone() => new() { Mode = Mode };
}

/// <summary>How the gate admitted the Trigger a Mandate came from.</summary>
public sealed class MandateBasis
{
    public string? Source { get; set; }
    public JsonObject? Scope { get; set; }
    public string? Row { get; set; }
    public string? Sender { get; set; }
    public List<string>? Rules { get; set; }
    /// <summary>addressed | followup | admission | listed | bot</summary>
    public string Via { get; set; } = "";
    public string? Addressed { get; set; }
    public string? Authority { get; set; }
    public string? Cell { get; set; }
    [JsonPropertyName("observation")] public MandateObservation? Observation { get; set; }

    [JsonIgnore]
    public bool HasObservation
    {
        get => Observation is not null;
        set { if (value) Observation ??= new MandateObservation(); else Observation = null; }
    }

    [JsonIgnore]
    public string? ObservationMode
    {
        get => Observation?.Mode;
        set { Observation ??= new MandateObservation(); Observation.Mode = value; }
    }

    public MandateBasis Clone() => new()
    {
        Source = Source,
        Scope = JsonTools.CloneOrNull(Scope),
        Row = Row,
        Sender = Sender,
        Rules = Rules is null ? null : new List<string>(Rules),
        Via = Via,
        Addressed = Addressed,
        Authority = Authority,
        Cell = Cell,
        Observation = Observation?.Clone(),
    };
}

/// <summary>Immutable authorization produced by an accept decision.</summary>
public sealed class Mandate
{
    public Strength Strength { get; set; }
    public string PolicyVersion { get; set; } = "";
    public MandateBasis Basis { get; set; } = new();
    public ActorRef Actor { get; set; } = new("", "");
    public string Scope { get; set; } = "";

    public Mandate Clone() => new()
    {
        Strength = Strength,
        PolicyVersion = PolicyVersion,
        Basis = Basis.Clone(),
        Actor = Actor,
        Scope = Scope,
    };
}

/// <summary>Active trigger evaluation on a thread; at most one exists per thread.</summary>
public sealed class Evaluation
{
    public string Id { get; set; } = "";
    public string ThreadKey { get; set; } = "";
    public List<string> TriggerIds { get; set; } = new();
    public string? Primary { get; set; }
    public Strength Strength { get; set; }
    public ActorRef Actor { get; set; } = new("", "");
    public MandateBasis Basis { get; set; } = new();
    public string PolicyVersion { get; set; } = "";
    public string StartedAt { get; set; } = "";
    public string? Delivered { get; set; }
    public string Deadline { get; set; } = "";
    public string? PausedAt { get; set; }

    public Evaluation Clone() => new()
    {
        Id = Id,
        ThreadKey = ThreadKey,
        TriggerIds = new List<string>(TriggerIds),
        Primary = Primary,
        Strength = Strength,
        Actor = Actor,
        Basis = Basis.Clone(),
        PolicyVersion = PolicyVersion,
        StartedAt = StartedAt,
        Delivered = Delivered,
        Deadline = Deadline,
        PausedAt = PausedAt,
    };
}

/// <summary>Thread aggregate: consistency boundary of eval, holder of subscriptions and decision history.</summary>
public sealed class Thread
{
    public string Key { get; set; } = "";
    public ThreadRef Ref { get; set; } = new("", "");
    public string CreatedAt { get; set; } = "";
    public string? LastAt { get; set; }
    public List<string> Subscriptions { get; set; } = new();
    public List<string>? Context { get; set; }
    public List<string> Correlated { get; set; } = new();
    public List<string> Pending { get; set; } = new();
    public Evaluation? Evaluating { get; set; }
    public int? Expired { get; set; }
    public JsonObject Meta { get; set; } = new();

    public Thread Clone() => new()
    {
        Key = Key,
        Ref = Ref,
        CreatedAt = CreatedAt,
        LastAt = LastAt,
        Subscriptions = new List<string>(Subscriptions),
        Context = Context is null ? null : new List<string>(Context),
        Correlated = new List<string>(Correlated),
        Pending = new List<string>(Pending),
        Evaluating = Evaluating?.Clone(),
        Expired = Expired,
        Meta = JsonTools.Clone(Meta),
    };
}

/// <summary>Outcome of one eval, recorded on the thread.</summary>
public sealed class Decision
{
    public string Id { get; set; } = "";
    public string EvalId { get; set; } = "";
    public string ThreadKey { get; set; } = "";
    public List<string> TriggerIds { get; set; } = new();
    public string PolicyVersion { get; set; } = "";
    public string At { get; set; } = "";
    /// <summary>ignore | accept | reopen | stop | unavailable</summary>
    public string Kind { get; set; } = "";
    public List<Reason> Reason { get; set; } = new();
    public Strength Strength { get; set; }
    public string? TicketId { get; set; }
    public Mandate? Mandate { get; set; }
    public JsonObject? Audit { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public bool Dismissed { get; set; }

    public Decision Clone() => new()
    {
        Id = Id,
        EvalId = EvalId,
        ThreadKey = ThreadKey,
        TriggerIds = new List<string>(TriggerIds),
        PolicyVersion = PolicyVersion,
        At = At,
        Kind = Kind,
        Reason = Reason.Select(r => r.Clone()).ToList(),
        Strength = Strength,
        TicketId = TicketId,
        Mandate = Mandate?.Clone(),
        Audit = JsonTools.CloneOrNull(Audit),
        Dismissed = Dismissed,
    };
}

public sealed class AssignmentReport
{
    /// <summary>progress | waiting | ready | blocked | failed | dropped</summary>
    public string State { get; set; } = "";
    public string Summary { get; set; } = "";
    public string At { get; set; } = "";

    public AssignmentReport Clone() => new() { State = State, Summary = Summary, At = At };
}

/// <summary>Binding between a ticket and one executor instance.</summary>
public sealed class Assignment
{
    public string Id { get; set; } = "";
    /// <summary>pending | running | ended</summary>
    public string State { get; set; } = "";
    public string CreatedAt { get; set; } = "";
    public string? StartedAt { get; set; }
    public string? EndedAt { get; set; }
    public string? EndedReason { get; set; }
    public AssignmentReport? Report { get; set; }
    public string? DeliveredAt { get; set; }
    public string? IdleAt { get; set; }

    public Assignment Clone() => new()
    {
        Id = Id,
        State = State,
        CreatedAt = CreatedAt,
        StartedAt = StartedAt,
        EndedAt = EndedAt,
        EndedReason = EndedReason,
        Report = Report?.Clone(),
        DeliveredAt = DeliveredAt,
        IdleAt = IdleAt,
    };
}

public sealed class PolicyRuleChange
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    /// <summary>changed | disabled</summary>
    public string Change { get; set; } = "";
    public string? Instruction { get; set; }

    public PolicyRuleChange Clone() => new() { Id = Id, Name = Name, Change = Change, Instruction = Instruction };
}

/// <summary>How a Policy change bears on a ticket.</summary>
public sealed class PolicyEffect
{
    public List<PolicyRuleChange>? Rules { get; set; }
    public bool? Proactive { get; set; }
    public bool? RequesterAllowed { get; set; }
    public ActorRef? Requester { get; set; }

    public PolicyEffect Clone() => new()
    {
        Rules = Rules is null ? null : Rules.Select(r => r.Clone()).ToList(),
        Proactive = Proactive,
        RequesterAllowed = RequesterAllowed,
        Requester = Requester,
    };
}

/// <summary>An input to a ticket: a trigger, a policy change, a reopen, a resume, text or a note.</summary>
[JsonConverter(typeof(TicketInputJsonConverter))]
public sealed class TicketInput
{
    public string Id { get; set; } = "";
    /// <summary>trigger | policy-changed | reopen | resumed | text | note</summary>
    public string Kind { get; set; } = "";
    public string At { get; set; } = "";
    // trigger
    public string? TriggerId { get; set; }
    public string? Note { get; set; }
    public bool Human { get; set; }
    public bool Context { get; set; }
    /// <summary>Distinguishes an unrecorded readAt from an explicit null (delivered, not yet read).</summary>
    public bool HasReadAt { get; set; }
    public string? ReadAt { get; set; }
    public string? DeliveredTo { get; set; }
    public string? DeliveredAt { get; set; }
    // policy-changed
    public string? From { get; set; }
    public string? To { get; set; }
    public PolicyEffect? Effect { get; set; }
    // reopen
    public string? DecisionId { get; set; }
    // text / note
    public string? Text { get; set; }

    public TicketInput Clone() => new()
    {
        Id = Id,
        Kind = Kind,
        At = At,
        TriggerId = TriggerId,
        Note = Note,
        Human = Human,
        Context = Context,
        HasReadAt = HasReadAt,
        ReadAt = ReadAt,
        DeliveredTo = DeliveredTo,
        DeliveredAt = DeliveredAt,
        From = From,
        To = To,
        Effect = Effect?.Clone(),
        DecisionId = DecisionId,
        Text = Text,
    };
}

public sealed class TicketOrigin
{
    public string TriggerId { get; set; } = "";
    public List<string> TriggerIds { get; set; } = new();

    public TicketOrigin Clone() => new() { TriggerId = TriggerId, TriggerIds = new List<string>(TriggerIds) };
}

public sealed class Execution
{
    public string Name { get; set; } = "";
    public string Directory { get; set; } = "";
    public string Assignment { get; set; } = "";

    public Execution Clone() => new() { Name = Name, Directory = Directory, Assignment = Assignment };
}

public sealed class DeliveryFailure
{
    public string Error { get; set; } = "";
    public string At { get; set; } = "";

    public DeliveryFailure Clone() => new() { Error = Error, At = At };
}

public sealed class Attention
{
    public string Id { get; set; } = "";
    public string Question { get; set; } = "";
    public string? TriggerId { get; set; }

    public Attention Clone() => new() { Id = Id, Question = Question, TriggerId = TriggerId };
}

public sealed class FollowClose
{
    /// <summary>merged | closed</summary>
    public string Outcome { get; set; } = "";
    public string At { get; set; } = "";

    public FollowClose Clone() => new() { Outcome = Outcome, At = At };
}

public sealed class Follow
{
    public string Thread { get; set; } = "";
    public bool Own { get; set; }
    public FollowClose? Closed { get; set; }

    public Follow Clone() => new() { Thread = Thread, Own = Own, Closed = Closed?.Clone() };
}

public sealed class TicketEnded
{
    public string At { get; set; } = "";
    /// <summary>executor | human</summary>
    public string By { get; set; } = "";
    /// <summary>completed | merged | closed | dropped | stopped</summary>
    public string Outcome { get; set; } = "";
    public string? Reason { get; set; }

    public TicketEnded Clone() => new() { At = At, By = By, Outcome = Outcome, Reason = Reason };
}

/// <summary>Ticket aggregate: an authorized work item with its assignments, channels, thread bindings and inputs.</summary>
public sealed class Ticket
{
    public string Id { get; set; } = "";
    public string Title { get; set; } = "";
    public string DecisionId { get; set; } = "";
    public Mandate Mandate { get; set; } = new();
    public List<ChannelRef> Channels { get; set; } = new();
    public TicketEnded? Ended { get; set; }
    public Attention? Attention { get; set; }
    public List<Assignment> Assignments { get; set; } = new();
    public List<TicketInput> Inputs { get; set; } = new();
    public List<string> Undelivered { get; set; } = new();
    public List<Follow>? Follows { get; set; }
    public List<string>? Answers { get; set; }
    public string CreatedAt { get; set; } = "";
    public string UpdatedAt { get; set; } = "";
    public TicketOrigin Origin { get; set; } = new();
    public Execution? Execution { get; set; }
    public DeliveryFailure? Delivery { get; set; }

    public Ticket Clone() => new()
    {
        Id = Id,
        Title = Title,
        DecisionId = DecisionId,
        Mandate = Mandate.Clone(),
        Channels = Channels.Select(c => c.Clone()).ToList(),
        Ended = Ended?.Clone(),
        Attention = Attention?.Clone(),
        Assignments = Assignments.Select(a => a.Clone()).ToList(),
        Inputs = Inputs.Select(i => i.Clone()).ToList(),
        Undelivered = new List<string>(Undelivered),
        Follows = Follows is null ? null : Follows.Select(f => f.Clone()).ToList(),
        Answers = Answers is null ? null : new List<string>(Answers),
        CreatedAt = CreatedAt,
        UpdatedAt = UpdatedAt,
        Origin = Origin.Clone(),
        Execution = Execution?.Clone(),
        Delivery = Delivery?.Clone(),
    };
}

/// <summary>Domain invariants that several Engine parts share.</summary>
public static class Model
{
    public static string ThreadKey(ThreadRef reference) => reference.Source + ":" + reference.Id;

    public static bool LiveTicket(Ticket ticket) => ticket.Ended is null;

    public static string? TicketOutcome(Ticket ticket) => ticket.Ended?.Outcome;

    public static Assignment? RunningAssignment(Ticket ticket)
        => ticket.Assignments.FirstOrDefault(assignment => assignment.State == "running");

    public static Assignment? LatestAssignment(Ticket ticket)
        => ticket.Assignments.Count == 0 ? null : ticket.Assignments[^1];

    /// <summary>The latest report any of a ticket's Assignments made.</summary>
    public static AssignmentReport? LatestReport(Ticket ticket)
        => ticket.Assignments.LastOrDefault(assignment => assignment.Report is not null)?.Report;

    /// <summary>Whether a Trigger reached a ticket: it started it, came to it as an Input, or is on a subscribed Thread.</summary>
    public static bool Reached(Ticket ticket, Trigger trigger, Func<string, Thread?> thread, bool context = true)
    {
        if (ticket.Origin.TriggerId == trigger.Id) return true;
        var input = ticket.Inputs.Any(item => item.Kind == "trigger" && item.TriggerId == trigger.Id);
        var subscribed = trigger.Threads.Any(reference =>
        {
            var current = thread(ThreadKey(reference));
            return current is not null && current.Subscriptions.Contains(ticket.Id)
                && (context || current.Context?.Contains(ticket.Id) != true);
        });
        if (subscribed) return true;
        return input && (context || !trigger.Threads.All(reference =>
        {
            var current = thread(ThreadKey(reference));
            return current?.Context?.Contains(ticket.Id) == true;
        }));
    }

    /// <summary>Until when a ticket's worker had a turn to read what reached it.</summary>
    public static string ReadUntil(Ticket ticket, bool progress = true)
    {
        var report = ticket.Assignments.LastOrDefault(assignment =>
            assignment.Report is not null && (progress || assignment.Report.State != "progress"))?.Report;
        var latest = report?.At ?? "";
        foreach (var assignment in ticket.Assignments)
        {
            var idle = assignment.IdleAt ?? "";
            if (string.CompareOrdinal(idle, latest) > 0) latest = idle;
        }
        return latest;
    }

    /// <summary>Whether a ticket waits for a person.</summary>
    public static bool WaitsForPerson(Ticket ticket)
    {
        var report = LatestAssignment(ticket)?.Report;
        if (report?.State is not ("blocked" or "failed")) return false;
        return !ticket.Inputs.Any(input => input.Kind == "trigger" && input.Human && !input.Context && input.At is not null
            && string.CompareOrdinal(input.At, report.At) > 0);
    }

    /// <summary>Whether a Decision settled what a person's message asks for.</summary>
    public static bool Settled(Decision decision)
        => decision.Kind is not ("stop" or "unavailable")
            && !decision.Reason.Any(reason => reason.Code is "stopNotExplicit" or "stopUnknown" or "routed");

    /// <summary>The tickets whose worker decides a person's follow-up.</summary>
    public static List<string> FollowupOwners(Trigger trigger, IRepositories records)
    {
        if (!trigger.Human) return new List<string>();
        var disposition = records.Triggers.Disposition(trigger.Id);
        if (disposition is null || disposition.Requeued) return new List<string>();
        var returned = disposition.Handbacks?.Select(item => item.TicketId).ToHashSet() ?? new HashSet<string>();
        var reached = disposition.Fanout
            .Where(id => !returned.Contains(id) && disposition.Context?.Contains(id) != true).ToList();
        if (reached.Count == 0) return new List<string>();
        if (trigger.Threads.Count == 0) return new List<string>();
        var primary = records.Threads.Get(ThreadKey(trigger.Threads[0]))?.Evaluating;
        if (primary?.TriggerIds.Contains(trigger.Id) == true) return new List<string>();
        return reached.Where(id =>
        {
            var ticket = records.Tickets.Get(id);
            if (ticket is null) return false;
            if (LiveTicket(ticket)) return true;
            return ticket.Ended?.By != "human" && ticket.Inputs.Any(input =>
                input.Kind == "trigger" && input.TriggerId == trigger.Id && ticket.Undelivered.Contains(input.Id));
        }).ToList();
    }
}
