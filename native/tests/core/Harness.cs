using System.Text.Json.Nodes;
using RHarness.Core;

namespace RHarness.Core.Tests;

public sealed class PolicyStub : IPolicy
{
    public string Version { get; set; } = "v1";
    public bool Paused { get; set; }
    public int EvalTimeoutMs { get; set; } = 60_000;
    public Func<Trigger, Thread, IReadOnlyList<Ticket>, GateResult>? GateOverride { get; set; }
    public Func<Mandate, bool>? RevalidateOverride { get; set; }
    public Func<IReadOnlyList<string>, bool>? AdmitsOverride { get; set; }

    public GateResult Gate(Trigger trigger, Thread thread, IReadOnlyList<Ticket> tickets)
    {
        if (GateOverride is not null) return GateOverride(trigger, thread, tickets);
        if (!trigger.Human) return GateResult.Reject("not human");
        if (trigger.Actor.Id == "alice") return GateResult.Admit(Strength.Explicit, new MandateBasis { Via = "listed" });
        if (thread.Subscriptions.Count > 0)
            return GateResult.Admit(Strength.Inferred, new MandateBasis { Via = "followup" });
        return GateResult.Reject("not a member");
    }

    public bool Revalidate(Mandate mandate) => RevalidateOverride?.Invoke(mandate) ?? Version != "revoked";

    public bool AdmitsInferred(IReadOnlyList<string> rules) => AdmitsOverride?.Invoke(rules) ?? rules.Count > 0;
}

public sealed class ScopeStub : ISourceScope
{
    public Func<string, JsonObject, ScopeResult>? ScopeFn { get; set; }

    public ScopeResult Scope(string source, JsonObject meta)
    {
        if (ScopeFn is not null) return ScopeFn(source, meta);
        if (meta.TryGetPropertyValue("blocked", out var blocked) && blocked?.GetValue<bool>() == true)
            return ScopeResult.Filter("chat not allowed");
        return ScopeResult.Listen(false);
    }
}

public sealed class OutboxStub : IOutbox
{
    public List<OutboundMessage> Sent { get; } = new();
    public List<string> Withdrawn { get; } = new();

    public void Send(OutboundMessage message)
    {
        if (!Sent.Any(item => item.Id == message.Id)) Sent.Add(message);
    }

    public ReplyStatus? Status(string id) => Sent.Any(item => item.Id == id) ? ReplyStatus.Pending : null;

    public void Withdraw(string id) => Withdrawn.Add(id);
}

public sealed class ExecutorStub : IExecutor
{
    public List<(Ticket Ticket, Assignment Assignment)> Launches { get; } = new();
    public List<(string TicketId, string AssignmentId)> StartCalls { get; } = new();
    public HashSet<string> PendingDeliveries { get; } = new();
    public List<(string TicketId, string AssignmentId)> DeliverCalls { get; } = new();
    public List<(string TicketId, string AssignmentId, string Reason)> Stops { get; } = new();

    public void Start(Ticket ticket, Assignment assignment)
    {
        Launches.Add((ticket, assignment));
        StartCalls.Add((ticket.Id, assignment.Id));
    }

    public void Deliver(Ticket ticket, Assignment assignment)
    {
        DeliverCalls.Add((ticket.Id, assignment.Id));
        PendingDeliveries.Add(ticket.Id);
    }

    public void Stop(Ticket ticket, Assignment assignment, string reason)
        => Stops.Add((ticket.Id, assignment.Id, reason));
}

public sealed class AssessorStub : IAssessor
{
    public List<Candidate> Requests { get; } = new();
    public List<string> Released { get; } = new();

    public void Request(Candidate candidate) => Requests.Add(candidate);

    public void Release(string evalId) => Released.Add(evalId);
}

/// <summary>Port of the TypeScript core-engine test harness.</summary>
public sealed class Harness
{
    public static readonly ActorRef Member = new("chat", "alice");
    public static readonly ActorRef Guest = new("chat", "guest");

    public MemoryRepositories Repo { get; } = new();
    public PolicyStub Policy { get; } = new();
    public ScopeStub Scope { get; } = new();
    public OutboxStub Outbox { get; } = new();
    public ExecutorStub Executor { get; } = new();
    public AssessorStub Assessor { get; } = new();
    public List<DomainEvent> Events { get; } = new();
    public List<(string TicketId, string InputId)> Delivered { get; } = new();
    public Engine Engine { get; }

    private readonly DateTimeOffset _start = new(2026, 9, 23, 0, 0, 0, TimeSpan.Zero);
    private int _clock;

    public Harness(Func<Ticket, AssessmentOutcome, Ticket>? prepareTicket = null)
    {
        Engine = new Engine(new EngineOptions
        {
            Repo = Repo,
            Policy = () => Policy,
            Scope = Scope,
            Assessor = Assessor,
            Executor = Executor,
            Outbox = Outbox,
            PrepareTicket = prepareTicket,
            Now = () => JsDate.ToIso(_start.ToUnixTimeMilliseconds() + _clock * 1000L),
            Emit = Events.Add,
        });
    }

    public static Trigger MakeTrigger(string id, Action<Trigger>? configure = null)
    {
        var trigger = new Trigger
        {
            Id = id,
            Source = "chat",
            Threads = new List<ThreadRef> { new("chat", "t1") },
            Actor = Member,
            Human = true,
            At = $"2026-09-23T00:00:{id.PadLeft(2, '0')}Z",
            Text = $"message {id}",
            Channel = new ChannelRef { Source = "chat", Thread = "t1", Address = new Dictionary<string, string> { ["message"] = id } },
            Meta = new JsonObject(),
        };
        configure?.Invoke(trigger);
        return trigger;
    }

    public void Tick(int seconds) => _clock += seconds;

    public void Settle(bool launch = true)
    {
        while (true)
        {
            if (launch && Executor.Launches.Count > 0)
            {
                var next = Executor.Launches[0];
                Executor.Launches.RemoveAt(0);
                Engine.AssignmentStarted(next.Ticket.Id, next.Assignment.Id);
                continue;
            }
            if (Executor.PendingDeliveries.Count == 0) return;
            var ticketId = Executor.PendingDeliveries.First();
            Executor.PendingDeliveries.Remove(ticketId);
            var ticket = Repo.Tickets.Get(ticketId)!;
            var assignment = Model.RunningAssignment(ticket);
            if (ticket.Ended is not null || assignment is null) continue;
            foreach (var inputId in ticket.Undelivered.ToList())
            {
                Delivered.Add((ticketId, inputId));
                Engine.InputsDelivered(ticketId, assignment.Id, new[] { inputId });
            }
        }
    }

    public void Pump()
    {
        Engine.EvaluateDue();
        Settle();
    }

    public void Read(string ticketId)
    {
        var ids = Repo.Tickets.Get(ticketId)!.Inputs
            .Where(input => input.Kind == "trigger" && input.HasReadAt && input.ReadAt is null)
            .Select(input => input.Id)
            .ToList();
        Engine.InputsRead(ticketId, ids);
    }

    public Decision Decide(Candidate candidate, Outcome outcome)
    {
        outcome.EvalId = candidate.EvalId;
        return Engine.Decide(candidate.Triggers[0].Id, outcome);
    }

    public Decision Accept(string id = "1", string thread = "t1")
    {
        Engine.Receive(MakeTrigger(id, trigger => trigger.Threads = new List<ThreadRef> { new("chat", thread) }));
        Pump();
        var decision = Decide(Assessor.Requests[^1], new Outcome
        {
            Kind = "accept",
            Title = "Fix",
            Scope = "small",
            Reason = "requested",
            Acknowledgement = "ok",
        });
        Settle();
        return decision;
    }
}
