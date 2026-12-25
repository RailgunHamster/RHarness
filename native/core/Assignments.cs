namespace RHarness.Core;

/// <summary>What the Executor and its workers report about the Assignments that run tickets.</summary>
public sealed class Assignments : EnginePart
{
    private const string RecoveryNote =
        "The host restarted during this ticket. Inspect the current worktree, git history and GitHub state before continuing. Do not repeat an already completed external operation. Finish the original assignment and report its status.";

    private readonly Tickets _tickets;
    private readonly Replies _replies;

    public Assignments(EngineOptions options, Tickets tickets, Replies replies) : base(options)
    {
        _tickets = tickets;
        _replies = replies;
    }

    /// <summary>Marks a non-ended assignment running, queues delivery of waiting Inputs, and emits assignment.started.</summary>
    public void Started(string ticketId, string assignmentId)
    {
        var ticket = Require(ticketId);
        var assignment = ticket.Assignments.FirstOrDefault(item => item.Id == assignmentId);
        if (assignment is null || assignment.State == "ended") return;
        assignment.State = "running";
        assignment.StartedAt ??= Now();
        ticket.UpdatedAt = Now();
        Repo.Tickets.Save(ticket);
        if (Model.LiveTicket(ticket) && ticket.Undelivered.Count > 0) Options.Executor.Deliver(ticket, assignment);
        Emit(new AssignmentStartedEvent(Now(), ticketId, assignmentId));
    }

    /// <summary>Marks inputIds delivered on the ticket's running assignment and clears any prior delivery failure.</summary>
    public void Delivered(string ticketId, string assignmentId, IReadOnlyCollection<string> inputIds)
    {
        var ticket = Running(ticketId, assignmentId);
        if (ticket is null) return;
        ticket.Undelivered = ticket.Undelivered.Where(id => !inputIds.Contains(id)).ToList();
        ticket.UpdatedAt = Now();
        Model.RunningAssignment(ticket)!.DeliveredAt = ticket.UpdatedAt;
        foreach (var input in ticket.Inputs)
        {
            if (input.Kind == "trigger" && inputIds.Contains(input.Id))
            {
                if (!input.HasReadAt)
                {
                    input.HasReadAt = true;
                    input.ReadAt = null;
                }
                input.DeliveredTo = assignmentId;
            }
        }
        ticket.Delivery = null;
        Repo.Tickets.Save(ticket);
    }

    /// <summary>Records when the worker's Session of an open ticket took inputIds into a step.</summary>
    public void Read(string ticketId, IReadOnlyCollection<string> inputIds)
    {
        var ticket = Require(ticketId);
        if (!Model.LiveTicket(ticket)) return;
        foreach (var input in ticket.Inputs)
        {
            if (input.Kind == "trigger" && inputIds.Contains(input.Id) && (!input.HasReadAt || string.IsNullOrEmpty(input.ReadAt)))
            {
                input.HasReadAt = true;
                input.ReadAt = Now();
            }
        }
        Repo.Tickets.Save(ticket);
    }

    public void TurnEnded(string ticketId, string assignmentId)
    {
        var ticket = Running(ticketId, assignmentId);
        if (ticket is null) return;
        Model.RunningAssignment(ticket)!.IdleAt = Now();
        Repo.Tickets.Save(ticket);
    }

    public void DeliveryFailed(string ticketId, string assignmentId, string error)
    {
        var ticket = Running(ticketId, assignmentId);
        if (ticket is null) return;
        ticket.Delivery = new DeliveryFailure
        {
            Error = error.Length <= 300 ? error : error[..300],
            At = Now(),
        };
        Repo.Tickets.Save(ticket);
    }

    /// <summary>Handles a running assignment interrupted by a host restart.</summary>
    public void Interrupted(string ticketId, string assignmentId)
    {
        var ticket = Running(ticketId, assignmentId);
        var running = ticket is not null ? Model.RunningAssignment(ticket) : null;
        if (ticket is null || running is null) return;
        var report = running.Report;
        var busy = !string.IsNullOrEmpty(running.DeliveredAt) && report is not null
            && string.CompareOrdinal(running.DeliveredAt, report.At) >= 0;
        var settled = report is not null && report.State is "waiting" or "ready" or "blocked" or "failed" && !busy;
        if (!settled) _tickets.Restart(ticket, running, "hostRestarted", RecoveryNote);
        else if (ticket.Undelivered.Count > 0) Options.Executor.Deliver(ticket, running);
    }

    /// <summary>Records a worker status report on an open ticket's current assignment.</summary>
    public Ticket Report(string ticketId, WorkerReport report)
    {
        var ticket = Require(ticketId);
        if (!Model.LiveTicket(ticket)) throw new UserError("ticketEnded");
        var questionTruthy = report.HasQuestion && !string.IsNullOrEmpty(report.Question);
        if (questionTruthy && (report.State == "ready" || !string.IsNullOrEmpty(report.Answers)))
            throw new UserError("questionWithResult");
        if (!string.IsNullOrEmpty(report.AskedBy) && !questionTruthy) throw new UserError("askerWithoutQuestion");
        bool Person(string? id, bool channel)
        {
            if (string.IsNullOrEmpty(id)) return false;
            var trigger = Repo.Triggers.Get(id);
            return trigger?.Human == true && (!channel || trigger.Channel is not null) && Reaches(ticket, trigger, false);
        }
        if (!string.IsNullOrEmpty(report.AskedBy) && !Person(report.AskedBy, true)) throw new UserError("notAsker");
        if (!string.IsNullOrEmpty(report.Answers) && !Person(report.Answers, false)) throw new UserError("notAnswerable");
        var assignment = Model.RunningAssignment(ticket) ?? Model.LatestAssignment(ticket);
        if (assignment is null) throw new UserError("unknownAssignment");
        if (assignment.State == "ended") throw new UserError("assignmentEnded");
        var at = Now();
        var previous = ticket.Attention;
        Attention Ask(string question) => new()
        {
            Id = Ids.Key("attention", ticketId, question, at),
            Question = question,
            TriggerId = string.IsNullOrEmpty(report.AskedBy) ? null : report.AskedBy,
        };
        var asked = questionTruthy && report.Question != previous?.Question ? Ask(report.Question!) : previous;
        var attention = (report.HasQuestion && report.Question is null) || report.State == "ready" ? null : asked;
        ticket.Attention = attention;
        // A replaced or cleared attention question withdraws any pending unsent reply for the previous question.
        if (previous is not null && previous.Id != attention?.Id) _replies.WithdrawAttention(previous.Id);
        assignment.Report = new AssignmentReport { State = report.State, Summary = report.Summary, At = at };
        ticket.UpdatedAt = at;
        if (!string.IsNullOrEmpty(report.Answers) && ticket.Answers?.Contains(report.Answers) != true)
        {
            ticket.Answers ??= new List<string>();
            ticket.Answers.Add(report.Answers);
        }
        if (!string.IsNullOrEmpty(report.Answers)) TakeUp(ticketId, report.Answers);
        if (report.State is "blocked" or "failed")
            ticket.Undelivered = ticket.Undelivered
                .Where(id => !Tickets.Automatic(ticket.Inputs.FirstOrDefault(input => input.Id == id))).ToList();
        Repo.Tickets.Save(ticket);
        // A ticket that follows Threads ends with them: a ready report ends it only once followsDone holds.
        var ready = ticket.Follows is null || ticket.Follows.Count == 0
            ? "completed"
            : _tickets.FollowsDone(ticket)?.Outcome;
        var outcome = report.State == "dropped"
            ? (_tickets.FollowsDone(ticket)?.Outcome ?? "dropped")
            : report.State == "ready" ? ready : null;
        if (outcome is not null) _tickets.End(ticketId, "executor", outcome, at);
        return Require(ticketId);
    }

    /// <summary>The ticket, while it is open and assignmentId runs it.</summary>
    private Ticket? Running(string ticketId, string assignmentId)
    {
        var ticket = Require(ticketId);
        return Model.LiveTicket(ticket) && Model.RunningAssignment(ticket)?.Id == assignmentId ? ticket : null;
    }
}
