using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace RHarness.Core;

/// <summary>Gate admission result: either inadmissible with a reason code, or admissible with strength and MandateBasis.</summary>
public sealed class GateResult
{
    public bool Admissible { get; set; }
    public string? Reason { get; set; }
    public Strength Strength { get; set; }
    public MandateBasis? Basis { get; set; }

    public static GateResult Reject(string reason) => new() { Admissible = false, Reason = reason };

    public static GateResult Admit(Strength strength, MandateBasis basis)
        => new() { Admissible = true, Strength = strength, Basis = basis };
}

/// <summary>Whether a Source receives a Trigger; observed when it also receives messages not addressed to the agent.</summary>
public sealed class ScopeResult
{
    public bool Listened { get; set; }
    public bool Observed { get; set; }
    public string? Row { get; set; }
    public string? Reason { get; set; }

    public static ScopeResult Listen(bool observed, string? row = null)
        => new() { Listened = true, Observed = observed, Row = row };

    public static ScopeResult Filter(string reason)
        => new() { Listened = false, Reason = reason };
}

/// <summary>Source configuration as the domain sees it: listening scope per trigger.</summary>
public interface ISourceScope
{
    ScopeResult Scope(string source, JsonObject meta);
}

/// <summary>Versioned rules; gate decides who may originate work.</summary>
public interface IPolicy
{
    string Version { get; }
    bool Paused { get; }
    int EvalTimeoutMs { get; }
    GateResult Gate(Trigger trigger, Thread thread, IReadOnlyList<Ticket> tickets);
    bool Revalidate(Mandate mandate);
    bool AdmitsInferred(IReadOnlyList<string> rules);
}

/// <summary>What the assessor receives: bounded facts, never authority.</summary>
public sealed class Candidate
{
    public string EvalId { get; set; } = "";
    public Thread Thread { get; set; } = new();
    public List<Trigger> Triggers { get; set; } = new();
    public Strength Strength { get; set; }
    public string PolicyVersion { get; set; } = "";
    public List<Ticket> Tickets { get; set; } = new();
}

/// <summary>Semantic judgement outcome; request queues the assessment idempotently per evalId.</summary>
public class AssessmentOutcome
{
    /// <summary>ignore | unavailable | accept | stop</summary>
    public string Kind { get; set; } = "";
    public ReasonSpec Reason { get; set; }
    public JsonObject? Audit { get; set; }
    // accept
    public string? Title { get; set; }
    public string? Scope { get; set; }
    public string? Acknowledgement { get; set; }
    public List<string>? Rules { get; set; }
    public string? Name { get; set; }
    public string? Note { get; set; }
    // stop
    public string? TicketId { get; set; }
}

/// <summary>An outcome for the Eval that holds a Trigger; evalId names the Eval it was judged for.</summary>
public sealed class Outcome : AssessmentOutcome
{
    public string? EvalId { get; set; }
}

public interface IAssessor
{
    void Request(Candidate candidate);
    /// <summary>Called whenever an eval ends, decided or not, so the assessor drops what it kept for it.</summary>
    void Release(string evalId) { }
}

/// <summary>Executes assignments; every method only queues work, which reports back through the Engine.</summary>
public interface IExecutor
{
    void Start(Ticket ticket, Assignment assignment);
    void Deliver(Ticket ticket, Assignment assignment);
    void Stop(Ticket ticket, Assignment assignment, string reason);
}

/// <summary>A message for a Channel; ticketId names the Ticket it is for, when there is one.</summary>
public class OutboundMessage
{
    public string Id { get; set; } = "";
    public ChannelRef Channel { get; set; } = new();
    public string Text { get; set; } = "";
    /// <summary>acknowledgement | reply | notice</summary>
    public string Kind { get; set; } = "";
    public string? TicketId { get; set; }
}

[JsonConverter(typeof(ReplyStatusJsonConverter))]
public enum ReplyStatus
{
    Pending,
    Sent,
    Dropped,
}

public static class ReplyStatusText
{
    public static ReplyStatus Parse(string? value) => value switch
    {
        "sent" => ReplyStatus.Sent,
        "dropped" => ReplyStatus.Dropped,
        _ => ReplyStatus.Pending,
    };

    public static string AsText(this ReplyStatus status) => status switch
    {
        ReplyStatus.Sent => "sent",
        ReplyStatus.Dropped => "dropped",
        _ => "pending",
    };
}

/// <summary>The messages queued for Channels; the Engine queues them inside its commands.</summary>
public interface IOutbox
{
    /// <summary>Queue a message idempotently; an id queued before keeps its first message.</summary>
    void Send(OutboundMessage message);
    ReplyStatus? Status(string id);
    void Withdraw(string id);
}

public interface ITriggerRepository
{
    Trigger? Get(string id);
    void Save(Trigger trigger);
    TriggerDisposition? Disposition(string id);
    void SaveDisposition(string id, TriggerDisposition value);
}

public interface IThreadRepository
{
    Thread? Get(string key);
    void Save(Thread thread);
    IReadOnlyList<Thread> List();
    /// <summary>Threads with Triggers queued for Eval or an Eval in progress.</summary>
    IReadOnlyList<Thread> Active();
}

public interface ITicketRepository
{
    Ticket? Get(string id);
    void Save(Ticket ticket);
    IReadOnlyList<Ticket> List();
    IReadOnlyList<Ticket> Open();
    /// <summary>Tickets with undelivered Inputs or a pending or running Assignment, which is always the latest.</summary>
    IReadOnlyList<Ticket> Active();
}

public interface IDecisionRepository
{
    Decision? Get(string id);
    void Save(Decision decision);
    IReadOnlyList<Decision> ByThread(string key);
}

/// <summary>Durable state. Every method is synchronous so Atomic can wrap a unit of work.</summary>
public interface IRepositories
{
    T Atomic<T>(Func<T> work);

    void Atomic(Action work) => Atomic<object?>(() =>
    {
        work();
        return null;
    });

    ITriggerRepository Triggers { get; }
    IThreadRepository Threads { get; }
    ITicketRepository Tickets { get; }
    IDecisionRepository Decisions { get; }
}

/// <summary>Configuration and ports of the domain Engine.</summary>
public sealed class EngineOptions
{
    public required IRepositories Repo { get; init; }
    public required Func<IPolicy> Policy { get; init; }
    public required ISourceScope Scope { get; init; }
    public required IAssessor Assessor { get; init; }
    public required IExecutor Executor { get; init; }
    public required IOutbox Outbox { get; init; }
    public Func<Ticket, AssessmentOutcome, Ticket>? PrepareTicket { get; init; }
    public Func<string>? Now { get; init; }
    public Action<DomainEvent>? Emit { get; init; }
}

/// <summary>What a worker Assignment reports: a worker's report, or the Executor's own.</summary>
public sealed class WorkerReport
{
    /// <summary>progress | waiting | ready | blocked | failed | dropped</summary>
    public string State { get; set; } = "";
    public string Summary { get; set; } = "";
    /// <summary>Distinguishes an omitted question from an explicit null (clear the open question).</summary>
    public bool HasQuestion { get; set; }
    public string? Question { get; set; }
    public string? AskedBy { get; set; }
    public string? Answers { get; set; }
}

/// <summary>A message for a Channel, by purpose.</summary>
public sealed class ReplyRequest
{
    /// <summary>acknowledgement | answer | result | attention</summary>
    public string Purpose { get; set; } = "";
    public string? TicketId { get; set; }
    public string? TriggerId { get; set; }
    public string? Question { get; set; }
    public string Text { get; set; } = "";
}

/// <summary>A queued message: its id, whether it went out, and whether an earlier request had queued it.</summary>
public sealed class Reply
{
    public string Id { get; set; } = "";
    public ReplyStatus Status { get; set; }
    public bool Reused { get; set; }
}
