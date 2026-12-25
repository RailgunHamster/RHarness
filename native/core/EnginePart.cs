namespace RHarness.Core;

/// <summary>
/// Base class for Intake, Evals, Tickets, Assignments and Replies providing shared access to repositories, policy, clock,
/// and event emission. Each part mutates its own aggregates and delegates cross-aggregate changes to sibling parts within
/// the transaction opened by Engine.
/// </summary>
public abstract class EnginePart
{
    protected readonly EngineOptions Options;
    protected readonly IRepositories Repo;

    protected EnginePart(EngineOptions options)
    {
        Options = options;
        Repo = options.Repo;
    }

    protected string Now() => Options.Now is not null ? Options.Now() : JsDate.NowIso();

    protected IPolicy Policy() => Options.Policy();

    /// <summary>The tickets whose worker decides a person's follow-up.</summary>
    protected List<string> Owners(Trigger trigger) => Model.FollowupOwners(trigger, Repo);

    /// <summary>Refuse a main-Session routing of a follow-up a ticket's worker still decides.</summary>
    protected void LeftToWorkers(Trigger trigger)
    {
        var owners = Owners(trigger);
        if (owners.Count > 0)
            throw new UserError("workerDecides", new Dictionary<string, string> { ["tickets"] = string.Join(", ", owners) });
    }

    /// <summary>Record that a ticket's worker hands back a Trigger, with why, and queue it for Eval when appropriate.</summary>
    protected bool HandBack(string ticketId, Trigger trigger, string reason)
    {
        var decided = Owners(trigger).Contains(ticketId);
        var disposition = Repo.Triggers.Disposition(trigger.Id) ?? new TriggerDisposition { At = Now() };
        var handbacks = new List<Handback>(disposition.Handbacks ?? new List<Handback>());
        handbacks.Add(new Handback { TicketId = ticketId, Reason = reason, At = Now() });
        disposition.Handbacks = handbacks;
        Repo.Triggers.SaveDisposition(trigger.Id, disposition);
        return decided && Owners(trigger).Count == 0 && QueueForEval(trigger);
    }

    /// <summary>Record that a ticket's worker took a person's message up as within the ticket.</summary>
    protected void TakeUp(string ticketId, string triggerId)
    {
        var disposition = Repo.Triggers.Disposition(triggerId);
        if (disposition is not null && disposition.Acked?.Contains(ticketId) != true)
        {
            var acked = new List<string>(disposition.Acked ?? new List<string>());
            acked.Add(ticketId);
            disposition.Acked = acked;
            Repo.Triggers.SaveDisposition(triggerId, disposition);
        }
    }

    /// <summary>Queue a Trigger on its primary Thread for the next Eval, unless it waits there already or an Eval holds it.</summary>
    protected bool QueueForEval(Trigger trigger)
    {
        var primary = ThreadFor(trigger.Threads[0]);
        if (primary.Pending.Contains(trigger.Id) || primary.Evaluating?.TriggerIds.Contains(trigger.Id) == true) return false;
        primary.Pending.Add(trigger.Id);
        Repo.Threads.Save(primary);
        return true;
    }

    protected void Emit(DomainEvent domainEvent) => Options.Emit?.Invoke(domainEvent);

    protected Ticket Require(string ticketId)
        => Repo.Tickets.Get(ticketId ?? "") ?? throw new UserError("unknownTicket");

    /// <summary>Returns the stored Thread or an unsaved empty Thread aggregate.</summary>
    protected Thread ThreadFor(ThreadRef reference)
    {
        var key = Model.ThreadKey(reference);
        return Repo.Threads.Get(key) ?? new Thread
        {
            Key = key,
            Ref = new ThreadRef(reference.Source, reference.Id),
            CreatedAt = Now(),
        };
    }

    protected List<Ticket> TicketsOnThread(Thread thread)
    {
        var result = new List<Ticket>();
        foreach (var id in thread.Subscriptions)
        {
            var ticket = Repo.Tickets.Get(id);
            if (ticket is not null) result.Add(ticket);
        }
        return result;
    }

    protected Trigger? Source(Ticket ticket) => Repo.Triggers.Get(ticket.Origin.TriggerId);

    protected bool Reaches(Ticket ticket, Trigger trigger, bool context = true)
        => Model.Reached(ticket, trigger, key => Repo.Threads.Get(key), context);
}
