namespace RHarness.Core;

/// <summary>Trigger ingestion, thread correlation, subscription fan-out, and evaluation queuing.</summary>
public sealed class Intake : EnginePart
{
    private readonly Tickets _tickets;

    public Intake(EngineOptions options, Tickets tickets) : base(options)
    {
        _tickets = tickets;
    }

    public string Receive(Trigger received)
    {
        var trigger = received.Clone();
        trigger.At = JsDate.IsoTime(received.At);
        if (trigger.Threads.Count == 0) throw new InvalidOperationException("A trigger must belong to at least one thread");
        if (Repo.Triggers.Get(trigger.Id) is not null) return "duplicate";
        var at = Now();
        var filter = Options.Scope.Scope(trigger.Source, trigger.Meta);
        if (!filter.Listened)
        {
            Repo.Triggers.Save(trigger);
            Repo.Triggers.SaveDisposition(trigger.Id,
                new TriggerDisposition { Filtered = new Reason(filter.Reason ?? ""), At = at });
            return "filtered";
        }
        Repo.Triggers.Save(trigger);
        var keys = trigger.Threads.Select(Model.ThreadKey).ToList();
        // Track reached tickets and whether they were reached only via context threads.
        var reached = new Dictionary<string, (Ticket Ticket, bool Context)>();
        foreach (var reference in trigger.Threads)
        {
            var thread = ThreadFor(reference);
            if (thread.LastAt is null || string.CompareOrdinal(trigger.At, thread.LastAt) > 0) thread.LastAt = trigger.At;
            foreach (var other in keys.Where(other => other != thread.Key))
                if (!thread.Correlated.Contains(other)) thread.Correlated.Add(other);
            foreach (var ticketId in thread.Subscriptions)
            {
                var ticket = Repo.Tickets.Get(ticketId);
                var followed = thread.Context?.Contains(ticketId) == true;
                var resumes = trigger.Human && ticket?.Ended?.By != "human" && !followed;
                if (ticket is null || (!Model.LiveTicket(ticket) && !resumes)) continue;
                var context = followed && (!reached.TryGetValue(ticketId, out var previous) || previous.Context);
                reached[ticketId] = (ticket, context);
            }
            Repo.Threads.Save(thread);
        }
        foreach (var (ticketId, entry) in reached)
        {
            _tickets.AddInput(entry.Ticket, new TicketInput
            {
                Id = Ids.Key("input", ticketId, "trigger", trigger.Id),
                Kind = "trigger",
                TriggerId = trigger.Id,
                At = at,
                Human = trigger.Human,
                Context = entry.Context,
            });
        }
        var fanout = reached.Keys.ToList();
        var contextIds = fanout.Where(id => reached[id].Context).ToList();
        Repo.Triggers.SaveDisposition(trigger.Id, new TriggerDisposition
        {
            Fanout = fanout,
            Context = contextIds.Count > 0 ? contextIds : null,
            At = at,
        });
        // A person's message that no ticket decides, and every bot's, goes to Eval.
        if (Owners(trigger).Count == 0) QueueForEval(trigger);
        foreach (var ticketId in fanout) _tickets.Wake(ticketId);
        Emit(new TriggerReceivedEvent(Now(), trigger.Id, keys));
        return "stored";
    }
}
