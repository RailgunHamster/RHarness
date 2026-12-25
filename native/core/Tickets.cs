using System.Globalization;

namespace RHarness.Core;

/// <summary>Tickets: their lifecycle from an accept to their end, their Subscriptions and their Inputs.</summary>
public sealed class Tickets : EnginePart
{
    private readonly Replies _replies;

    public Tickets(EngineOptions options, Replies replies) : base(options)
    {
        _replies = replies;
    }

    private static bool SameChannel(ChannelRef a, ChannelRef b)
    {
        if (a.Source != b.Source || a.Thread != b.Thread || a.Address.Count != b.Address.Count) return false;
        var left = a.Address.GetEnumerator();
        var right = b.Address.GetEnumerator();
        while (left.MoveNext() && right.MoveNext())
        {
            if (left.Current.Key != right.Current.Key || left.Current.Value != right.Current.Value) return false;
        }
        return true;
    }

    /// <summary>Whether an Input is a message no person wrote, such as CI's, a bot's, or the main Session's note.</summary>
    public static bool Automatic(TicketInput? input)
        => input?.Kind == "note" || (input?.Kind == "trigger" && !input.Human);

    /// <summary>Whether a ticket's worker read a Trigger Input before until, its latest report or turn end.</summary>
    private static bool ReadBefore(TicketInput input, string until)
    {
        if (!input.HasReadAt)
        {
            var at = !string.IsNullOrEmpty(input.DeliveredAt) && string.CompareOrdinal(input.DeliveredAt, input.At) > 0
                ? input.DeliveredAt
                : input.At;
            return string.CompareOrdinal(at, until) <= 0;
        }
        return !string.IsNullOrEmpty(input.ReadAt) && string.CompareOrdinal(input.ReadAt, until) < 0;
    }

    private const string StatusRequest =
        "Report the current ticket status with orchestrator_report. This is a status-only request: do not resume implementation or perform external actions.";

    /// <summary>Create the ticket an accept decided, under mandate, with its first Assignment and acknowledgement.</summary>
    public void Create(string id, string decisionId, Mandate mandate, Evaluation evaluation,
        AssessmentOutcome outcome, string at)
    {
        var triggerIds = evaluation.TriggerIds;
        var primaryId = evaluation.Primary ?? triggerIds[^1];
        var primary = string.IsNullOrEmpty(primaryId) ? null : Repo.Triggers.Get(primaryId);
        var origin = new TicketOrigin { TriggerId = primary?.Id ?? triggerIds[0], TriggerIds = new List<string>(triggerIds) };
        var ticket = new Ticket
        {
            Id = id,
            Title = outcome.Title ?? "",
            DecisionId = decisionId,
            Mandate = mandate,
            CreatedAt = at,
            UpdatedAt = at,
            Origin = origin,
        };
        foreach (var triggerId in triggerIds)
        {
            var channel = Repo.Triggers.Get(triggerId)?.Channel;
            if (channel is not null && !ticket.Channels.Any(item => SameChannel(item, channel)))
                ticket.Channels.Add(channel.Clone());
        }
        ticket = Options.PrepareTicket?.Invoke(ticket, outcome) ?? ticket;
        var assignment = NewAssignment(ticket);
        Repo.Tickets.Save(ticket);
        foreach (var triggerId in triggerIds)
            foreach (var reference in Repo.Triggers.Get(triggerId)?.Threads ?? new List<ThreadRef>())
                Subscribe(id, reference);
        if (!string.IsNullOrEmpty(outcome.Acknowledgement) && primary is not null)
            _replies.AcknowledgeAccepted(id, primary, outcome.Acknowledgement);
        Options.Executor.Start(Require(id), assignment);
        Emit(new TicketCreatedEvent(Now(), id, decisionId, mandate.Strength));
    }

    /// <summary>Subscribes an open ticket to thread and records it in ticket.follows.</summary>
    public Ticket Bind(string ticketId, ThreadRef thread, bool own)
    {
        if (!Model.LiveTicket(Require(ticketId))) throw new UserError("ticketEnded");
        Subscribe(ticketId, thread);
        var ticket = Require(ticketId);
        var followed = Model.ThreadKey(thread);
        var follow = ticket.Follows?.FirstOrDefault(item => item.Thread == followed);
        if (follow is not null)
        {
            if (own) follow.Own = true;
            follow.Closed = null;
        }
        else
        {
            ticket.Follows ??= new List<Follow>();
            ticket.Follows.Add(new Follow { Thread = followed, Own = own });
        }
        ticket.UpdatedAt = Now();
        Repo.Tickets.Save(ticket);
        return ticket;
    }

    /// <summary>Record that a Thread open tickets follow closed, and end each one done with its Threads.</summary>
    public void ThreadClosed(ThreadRef thread, string outcome, string at)
    {
        var closed = Model.ThreadKey(thread);
        foreach (var ticket in Repo.Tickets.Open())
        {
            var follow = ticket.Follows?.FirstOrDefault(item => item.Thread == closed && item.Closed is null);
            if (follow is null) continue;
            follow.Closed = new FollowClose { At = at, Outcome = outcome };
            Repo.Tickets.Save(ticket);
            var done = FollowsDone(ticket);
            if (done is null || Unfinished(ticket, at)) continue;
            // Work resumed after the close and finished ends now.
            var resumed = (JsDate.Compare(Model.LatestAssignment(ticket)?.CreatedAt, at) ?? 0) > 0;
            End(ticket.Id, "executor", done.Outcome, resumed ? Now() : done.At);
        }
    }

    /// <summary>How a ticket that follows Threads is done with them.</summary>
    public FollowClose? FollowsDone(Ticket ticket)
    {
        var follows = ticket.Follows ?? new List<Follow>();
        var own = follows.Where(item => item.Own).ToList();
        var counted = own.Count > 0 ? own : follows;
        if (counted.Count == 0 || counted.Any(item => item.Closed is null)) return null;
        return counted.Select(item => item.Closed!).OrderBy(item => item.At, StringComparer.Ordinal).Last();
    }

    /// <summary>The Trigger to attach to a ticket, once the ticket may take it.</summary>
    public Trigger Attachable(string ticketId, string triggerId)
    {
        var trigger = Repo.Triggers.Get(triggerId);
        if (trigger is null) throw new UserError("unknownTrigger");
        LeftToWorkers(trigger);
        var current = Require(ticketId);
        if (current.Ended?.By == "human") throw new UserError("ticketStopped");
        if (!Model.LiveTicket(current) && !Policy().Revalidate(current.Mandate)) throw new UserError("mandateRevoked");
        return trigger;
    }

    /// <summary>Subscribe a ticket to an attached Trigger's Threads and add the Trigger as an Input.</summary>
    public void Attach(string ticketId, Trigger trigger, string? note)
    {
        foreach (var reference in trigger.Threads) Subscribe(ticketId, reference);
        var current = Repo.Triggers.Disposition(trigger.Id) ?? new TriggerDisposition { At = Now() };
        var originalFanout = new List<string>(current.Fanout);
        var hadFanout = originalFanout.Contains(ticketId);
        var originalContext = current.Context;
        var requeued = current.Requeued;
        var followed = originalContext?.Where(id => id != ticketId).ToList();
        if (!hadFanout) originalFanout.Add(ticketId);
        current.Fanout = originalFanout;
        current.Requeued = false;
        current.Context = followed is { Count: > 0 } ? followed : null;
        Repo.Triggers.SaveDisposition(trigger.Id, current);
        var ticket = Require(ticketId);
        var id = Ids.Key("input", ticketId, "trigger", trigger.Id);
        var existing = ticket.Inputs.FirstOrDefault(input => input.Id == id);
        var at = Now();
        TicketInput Input(string inputId) => new()
        {
            Id = inputId,
            Kind = "trigger",
            TriggerId = trigger.Id,
            At = at,
            Note = string.IsNullOrEmpty(note) ? null : note,
            Human = trigger.Human,
        };
        if (existing is null || existing.Kind != "trigger")
        {
            AddInput(ticket, Input(id));
        }
        else if (!string.IsNullOrEmpty(note) && ticket.Undelivered.Contains(id))
        {
            existing.Note = note;
            ticket.UpdatedAt = at;
            Repo.Tickets.Save(ticket);
        }
        else if (requeued || !hadFanout || originalContext?.Contains(ticketId) == true
            || !Model.LiveTicket(ticket))
        {
            AddInput(ticket, Input(Ids.Key("input", ticketId, "trigger", trigger.Id, "attached", at)));
        }
        else if (!string.IsNullOrEmpty(note))
        {
            AddInput(ticket, Input(Ids.Key("input", ticketId, "trigger", trigger.Id, "note", note)));
        }
    }

    /// <summary>Ask a running worker whose latest report is waiting for a status report.</summary>
    public bool RequestStatus(string ticketId)
    {
        var ticket = Require(ticketId);
        if (!Model.LiveTicket(ticket) || Model.RunningAssignment(ticket)?.Report?.State != "waiting") return false;
        AddInput(ticket, new TicketInput
        {
            Id = $"status:{ticketId}:{ticket.UpdatedAt}",
            Kind = "text",
            Text = StatusRequest,
            At = Now(),
        });
        return true;
    }

    /// <summary>Stops a ticket on behalf of a human, ending any active assignments.</summary>
    public Ticket Stop(string ticketId, string? reason)
    {
        End(ticketId, "human", "stopped", Now(), reason);
        return Require(ticketId);
    }

    /// <summary>Ends the stalled assignment of a retryable open ticket and starts a new one.</summary>
    public Ticket Retry(string ticketId)
    {
        var ticket = Require(ticketId);
        var latest = Model.LatestAssignment(ticket);
        if (!Stage.CanRetry(ticket) || latest is null) throw new UserError("notRetryable");
        EndAssignment(ticket, latest, "retried");
        RequeueUntaken(ticket, latest);
        var assignment = NewAssignment(ticket);
        ticket.UpdatedAt = Now();
        Repo.Tickets.Save(ticket);
        Options.Executor.Stop(ticket, latest, "retried");
        Options.Executor.Start(ticket, assignment);
        return ticket;
    }

    /// <summary>Drops a ticket's Subscription to a Thread its worker found unrelated.</summary>
    public void MarkUnrelated(string ticketId, string thread, string reason)
    {
        var ticket = Require(ticketId);
        if (Source(ticket)?.Threads.Any(reference => Model.ThreadKey(reference) == thread) == true)
            throw new UserError("sourceThread");
        if (ticket.Follows?.Any(item => item.Thread == thread) == true) throw new UserError("followedThread");
        if (Repo.Threads.Get(thread)?.Subscriptions.Contains(ticketId) != true) throw new UserError("notFollowing");
        DropSubscriptions(thread, "executor", ticketId, reason);
        foreach (var trigger in TriggersOf(ticket))
        {
            if (trigger.Threads.Any(reference => Model.ThreadKey(reference) == thread) && Owners(trigger).Contains(ticketId))
                HandBack(ticketId, trigger, reason);
        }
    }

    /// <summary>Tell each open ticket a Policy change bears on how it does, oldest first.</summary>
    public void PolicyChanged(string from, string to, IReadOnlyDictionary<string, PolicyEffect> effects)
    {
        var at = Now();
        foreach (var ticket in Repo.Tickets.Open().OrderBy(ticket => ticket.CreatedAt, StringComparer.Ordinal))
        {
            if (effects.TryGetValue(ticket.Id, out var effect) && effect is not null)
            {
                AddInput(ticket, new TicketInput
                {
                    Id = Ids.Key("input", ticket.Id, "policy", from, to, at),
                    Kind = "policy-changed",
                    From = from,
                    To = to,
                    At = at,
                    Effect = effect,
                });
            }
        }
    }

    /// <summary>Drop a Thread's Subscriptions, every ticket's or only ticketId's.</summary>
    public bool DropSubscriptions(string thread, string by, string? ticketId = null, string? reason = null)
    {
        var current = Repo.Threads.Get(thread);
        var tickets = current?.Subscriptions.Where(id => ticketId is null || id == ticketId).ToList() ?? new List<string>();
        if (current is null || tickets.Count == 0) return false;
        current.Subscriptions = current.Subscriptions.Where(id => !tickets.Contains(id)).ToList();
        Repo.Threads.Save(current);
        foreach (var id in tickets)
        {
            var ticket = Repo.Tickets.Get(id);
            if (ticket?.Follows?.Any(item => item.Thread == thread) != true) continue;
            ticket.Follows = ticket.Follows.Where(item => item.Thread != thread).ToList();
            if (ticket.Follows.Count == 0) ticket.Follows = null;
            Repo.Tickets.Save(ticket);
        }
        foreach (var id in tickets)
            Emit(new ThreadUnsubscribedEvent(Now(), current.Key, id, by, string.IsNullOrEmpty(reason) ? null : reason));
        return true;
    }

    /// <summary>Add an Input once (idempotently) and ask the Executor to deliver it, or launch again a pending Assignment.</summary>
    public void AddInput(Ticket ticket, TicketInput input)
    {
        if (ticket.Inputs.Any(existing => existing.Id == input.Id)) return;
        ticket.Inputs.Add(input);
        ticket.UpdatedAt = Now();
        // Hold back automated inputs while the worker is waiting on a person.
        var held = Model.LiveTicket(ticket) && Automatic(input) && Model.WaitsForPerson(ticket);
        if (!held) ticket.Undelivered.Add(input.Id);
        Repo.Tickets.Save(ticket);
        if (!Model.LiveTicket(ticket) || held) return;
        var running = Model.RunningAssignment(ticket);
        var latest = Model.LatestAssignment(ticket);
        if (running is not null) Options.Executor.Deliver(ticket, running);
        else if (latest?.State == "pending" && !Model.WaitsForPerson(ticket)) Options.Executor.Start(ticket, latest);
    }

    /// <summary>Resume an ended ticket under its unchanged Mandate when a person's message waits for it.</summary>
    public void Wake(string ticketId)
    {
        var ticket = Repo.Tickets.Get(ticketId);
        if (ticket is null || Model.LiveTicket(ticket) || ticket.Ended?.By == "human" || ticket.Undelivered.Count == 0) return;
        var policy = Policy();
        if (policy.Paused) return;
        if (!policy.Revalidate(ticket.Mandate))
        {
            Refuse(ticket);
            return;
        }
        // Only a human's message resumes an ended ticket.
        var first = ticket.Undelivered
            .Select(id => ticket.Inputs.FirstOrDefault(input => input.Id == id))
            .FirstOrDefault(input => input?.Kind == "trigger" && input.Human);
        if (first?.Kind != "trigger") return;
        var at = Now();
        ticket.Ended = null;
        ticket.UpdatedAt = at;
        var assignment = NewAssignment(ticket);
        // Prepend the resumed marker so it is delivered ahead of the waiting messages.
        var resumed = new TicketInput
        {
            Id = Ids.Key("input", ticket.Id, "resumed", first.TriggerId!),
            Kind = "resumed",
            TriggerId = first.TriggerId,
            At = at,
        };
        ticket.Inputs.Add(resumed);
        ticket.Undelivered.Insert(0, resumed.Id);
        Repo.Tickets.Save(ticket);
        Options.Executor.Start(ticket, assignment);
        Emit(new TicketResumedEvent(Now(), ticketId, first.TriggerId!));
    }

    /// <summary>The Triggers of a ticket's trigger Inputs, or of those of them whose Input ids are ids.</summary>
    private List<Trigger> TriggersOf(Ticket ticket, IEnumerable<string>? ids = null)
    {
        var wanted = ids?.ToHashSet();
        var result = new List<Trigger>();
        foreach (var input in ticket.Inputs)
        {
            if (input.Kind != "trigger") continue;
            if (wanted is not null && !wanted.Contains(input.Id)) continue;
            if (string.IsNullOrEmpty(input.TriggerId)) continue;
            var trigger = Repo.Triggers.Get(input.TriggerId);
            if (trigger is not null) result.Add(trigger);
        }
        return result;
    }

    /// <summary>Whether a ticket's worker took a person's message up, by acknowledging or answering it.</summary>
    private bool TakenUp(Ticket ticket, Trigger trigger)
    {
        var acked = Repo.Triggers.Disposition(trigger.Id)?.Acked;
        return acked is not null ? acked.Contains(ticket.Id) : Options.Outbox.Status(Ids.Key("ack", trigger.Id)) is not null;
    }

    /// <summary>The person's messages among a ticket's Inputs ids that it decides and its worker did not take up.</summary>
    private List<Trigger> Untaken(Ticket ticket, IReadOnlyCollection<string> ids)
        => TriggersOf(ticket, ids).Where(trigger => Owners(trigger).Contains(ticket.Id) && !TakenUp(ticket, trigger)).ToList();

    /// <summary>A ticket that ended, or cannot resume, lets go of the messages its worker never received, waiting, and left.</summary>
    private void LetGo(string ticketId, List<Trigger> waiting, List<Trigger> left)
    {
        foreach (var trigger in waiting.Concat(left))
        {
            var disposition = Repo.Triggers.Disposition(trigger.Id);
            if (disposition?.Fanout.Contains(ticketId) == true)
            {
                disposition.Fanout = disposition.Fanout.Where(id => id != ticketId).ToList();
                Repo.Triggers.SaveDisposition(trigger.Id, disposition);
            }
        }
        foreach (var trigger in left)
        {
            var disposition = Repo.Triggers.Disposition(trigger.Id);
            var decision = !string.IsNullOrEmpty(disposition?.DecisionId) ? Repo.Decisions.Get(disposition!.DecisionId!) : null;
            // The main Session that stopped this ticket on the message decides the rest of it itself, unless a ticket handed it back.
            var stopped = decision?.Kind == "stop" && decision.TicketId == ticketId
                && disposition?.Handbacks is not { Count: > 0 };
            var decided = decision is not null && (Model.Settled(decision) || stopped);
            if (Owners(trigger).Count == 0 && disposition?.Acked is not { Count: > 0 } && !decided) QueueForEval(trigger);
        }
    }

    /// <summary>An ended ticket that cannot resume takes none of the messages that waited for it.</summary>
    private void Refuse(Ticket ticket)
    {
        var waiting = TriggersOf(ticket, ticket.Undelivered);
        var left = Untaken(ticket, ticket.Undelivered);
        ticket.Undelivered.Clear();
        Repo.Tickets.Save(ticket);
        LetGo(ticket.Id, waiting, left);
    }

    /// <summary>Replace a ticket's running Assignment with a new one that receives note first.</summary>
    public void Restart(Ticket ticket, Assignment running, string reason, string note)
    {
        EndAssignment(ticket, running, reason);
        RequeueUntaken(ticket, running);
        var assignment = NewAssignment(ticket);
        var at = Now();
        var input = new TicketInput
        {
            Id = Ids.Key("input", ticket.Id, "restart", assignment.Id),
            Kind = "text",
            Text = note,
            At = at,
        };
        ticket.Inputs.Add(input);
        ticket.Undelivered.Add(input.Id);
        ticket.UpdatedAt = at;
        Repo.Tickets.Save(ticket);
        Options.Executor.Start(ticket, assignment);
    }

    /// <summary>Put back, ahead of what waits, the Trigger Inputs delivered to replaced that no step of its worker took.</summary>
    private void RequeueUntaken(Ticket ticket, Assignment replaced)
    {
        var untaken = ticket.Inputs
            .Where(input => input.Kind == "trigger" && input.HasReadAt && input.ReadAt is null
                && input.DeliveredTo == replaced.Id && !ticket.Undelivered.Contains(input.Id))
            .Select(input => input.Id)
            .ToList();
        for (var index = untaken.Count - 1; index >= 0; index--) ticket.Undelivered.Insert(0, untaken[index]);
    }

    /// <summary>End a ticket with its outcome and let go of messages it can no longer hand back.</summary>
    public void End(string ticketId, string by, string outcome, string? at = null, string? reason = null)
    {
        var ticket = Require(ticketId);
        if (!Model.LiveTicket(ticket)) return;
        var stopping = ticket.Assignments.Where(assignment => assignment.State != "ended").ToList();
        var endingAt = at ?? Now();
        var why = !string.IsNullOrEmpty(reason) && reason != outcome ? reason : null;
        var until = Model.ReadUntil(ticket);
        var waiting = TriggersOf(ticket, ticket.Undelivered);
        var leftIds = ticket.Inputs
            .Where(input => input.Kind == "trigger" && (!ReadBefore(input, until) || ticket.Undelivered.Contains(input.Id)))
            .Select(input => input.Id)
            .ToList();
        var left = Untaken(ticket, leftIds);
        // An end dated earlier, such as a PR's merge, does not move the ticket's last change back.
        ticket.Ended = new TicketEnded { At = endingAt, By = by, Outcome = outcome, Reason = why };
        ticket.Undelivered.Clear();
        ticket.UpdatedAt = Now();
        ticket.Attention = null;
        ticket.Delivery = null;
        // The Assignments the end stops end with it; the ticket's end says why.
        foreach (var assignment in stopping)
        {
            assignment.State = "ended";
            assignment.EndedAt = endingAt;
        }
        Repo.Tickets.Save(ticket);
        LetGo(ticketId, waiting, left);
        Emit(new TicketEndedEvent(Now(), ticketId, by, outcome, why));
        foreach (var assignment in stopping) Options.Executor.Stop(ticket, assignment, !string.IsNullOrEmpty(reason) ? reason : outcome);
    }

    /// <summary>Whether a ticket's work has not finished at a close at at.</summary>
    private bool Unfinished(Ticket ticket, string at)
    {
        var until = Model.ReadUntil(ticket, progress: false);
        var ids = ticket.Inputs
            .Where(input => input.Kind == "trigger" && !ReadBefore(input, until))
            .Select(input => input.Id)
            .ToList();
        var taken = TriggersOf(ticket, ids)
            .Any(trigger => Owners(trigger).Contains(ticket.Id) && TakenUp(ticket, trigger));
        var latest = Model.LatestAssignment(ticket);
        var resumedAfterClose = (JsDate.Compare(latest?.CreatedAt, at) ?? 0) > 0;
        if (taken || !resumedAfterClose) return taken;
        var report = latest?.Report;
        var later = ticket.Inputs.Any(input => input.Kind != "policy-changed"
            && (JsDate.Compare(input.At, report?.At) ?? 0) > 0);
        return report?.State != "ready" || ticket.Undelivered.Count > 0 || later;
    }

    /// <summary>Add a pending Assignment; a failed delivery to the one before it no longer concerns the ticket.</summary>
    private Assignment NewAssignment(Ticket ticket)
    {
        var assignment = new Assignment
        {
            Id = Ids.Key("assignment", ticket.Id, ticket.Assignments.Count.ToString(CultureInfo.InvariantCulture)),
            State = "pending",
            CreatedAt = Now(),
        };
        ticket.Assignments.Add(assignment);
        ticket.Delivery = null;
        return assignment;
    }

    private void EndAssignment(Ticket ticket, Assignment assignment, string reason)
    {
        assignment.State = "ended";
        assignment.EndedAt = Now();
        assignment.EndedReason = reason;
        Emit(new AssignmentEndedEvent(Now(), ticket.Id, assignment.Id, reason));
    }

    /// <summary>Give an open ticket's Executor a fact as a note Input.</summary>
    public Ticket Note(string ticketId, string text)
    {
        var ticket = Require(ticketId);
        if (!Model.LiveTicket(ticket)) throw new UserError("ticketEnded");
        var at = Now();
        AddInput(ticket, new TicketInput
        {
            Id = Ids.Key("input", ticketId, "note", at, text),
            Kind = "note",
            Text = text,
            At = at,
        });
        return Require(ticketId);
    }

    /// <summary>Subscribe an open ticket to a Thread its Executor found related, for context.</summary>
    public bool FollowForContext(string ticketId, ThreadRef reference)
    {
        if (!Model.LiveTicket(Require(ticketId))) throw new UserError("ticketEnded");
        if (ThreadFor(reference).Subscriptions.Contains(ticketId)) return false;
        Subscribe(ticketId, reference);
        var thread = ThreadFor(reference);
        thread.Context ??= new List<string>();
        thread.Context.Add(ticketId);
        Repo.Threads.Save(thread);
        return true;
    }

    /// <summary>Subscribe a ticket to a Thread; later Triggers on it reach the ticket as Inputs.</summary>
    private void Subscribe(string ticketId, ThreadRef reference)
    {
        var thread = ThreadFor(reference);
        if (!thread.Subscriptions.Contains(ticketId))
        {
            thread.Subscriptions.Add(ticketId);
            Emit(new ThreadSubscribedEvent(Now(), thread.Key, ticketId));
        }
        if (thread.Context?.Contains(ticketId) == true)
            thread.Context = thread.Context.Where(id => id != ticketId).ToList();
        Repo.Threads.Save(thread);
    }
}
