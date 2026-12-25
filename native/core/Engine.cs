namespace RHarness.Core;

/// <summary>
/// Single transactional entry point for mutating Triggers, Threads, Decisions, Tickets and Assignments.
/// Coordinates Intake, Evals, Tickets, Assignments and Replies inside synchronous repository transactions while queuing
/// side effects through ports.
/// </summary>
public sealed class Engine
{
    private readonly EngineOptions _options;
    private readonly IRepositories _repo;
    private readonly Replies _replies;
    private readonly Tickets _tickets;
    private readonly Assignments _assignments;
    private readonly Evals _evals;
    private readonly Intake _intake;

    public Engine(EngineOptions options)
    {
        _options = options;
        _repo = options.Repo;
        _replies = new Replies(options);
        _tickets = new Tickets(options, _replies);
        _assignments = new Assignments(options, _tickets, _replies);
        _evals = new Evals(options, _tickets);
        _intake = new Intake(options, _tickets);
    }

    // Sources

    /// <summary>A Source's request to take in a Trigger: store it once, fan it out, and queue it for Eval.</summary>
    public string Receive(Trigger trigger) => _repo.Atomic(() => _intake.Receive(trigger));

    /// <summary>A Source's request to make an open ticket follow one of its Threads.</summary>
    public Ticket BindThread(string ticketId, ThreadRef thread, bool own)
        => _repo.Atomic(() => _tickets.Bind(ticketId, thread, own));

    /// <summary>A Source's fact that a Thread closed, such as its pull request's merge, at the time it happened.</summary>
    public void ThreadClosed(ThreadRef thread, string outcome, string at)
    {
        // Normalize source timestamps (such as GitHub whole seconds) to canonical ISO form.
        _repo.Atomic(() => _tickets.ThreadClosed(thread, outcome, JsDate.IsoTime(at)));
    }

    // The clock

    /// <summary>Requeue overdue Evals, start queued ones, and resume ended tickets a person's message reached during a pause.</summary>
    public void EvaluateDue()
    {
        var policy = _options.Policy();
        foreach (var thread in _repo.Threads.Active())
            if (thread.Evaluating is not null) _repo.Atomic(() => _evals.Due(thread, policy));
        if (policy.Paused) return;
        foreach (var ticket in _repo.Tickets.Active())
            if (!Model.LiveTicket(ticket) && ticket.Undelivered.Count > 0) _repo.Atomic(() => _tickets.Wake(ticket.Id));
        foreach (var thread in _repo.Threads.Active())
            if (thread.Pending.Count > 0 && thread.Evaluating is null) _repo.Atomic(() => _evals.Start(thread.Key, policy));
    }

    // The main Session

    /// <summary>The candidate of the Eval that holds a Trigger, or null while no Eval holds it.</summary>
    public Candidate? Candidate(string triggerId) => _evals.Candidate(triggerId);

    /// <summary>Decide a Trigger: the Eval that holds it, or a direct Eval of it alone when none does.</summary>
    public Decision Decide(string triggerId, Outcome outcome) => _repo.Atomic(() => _evals.Decide(triggerId, outcome));

    /// <summary>Attach a Trigger to a ticket that the message points at.</summary>
    public Ticket Attach(string ticketId, string triggerId, string? note = null)
    {
        return _repo.Atomic(() =>
        {
            // A message this ticket's worker handed back is not its work.
            var handedBack = _repo.Triggers.Disposition(triggerId)?.Handbacks?.Any(item => item.TicketId == ticketId) == true;
            if (handedBack) throw new UserError("handedBackHere");
            var trigger = _tickets.Attachable(ticketId, triggerId);
            _evals.Withdraw(trigger);
            _tickets.Attach(ticketId, trigger, note);
            _evals.Routed(triggerId, ticketId);
            _tickets.Wake(ticketId);
            return _repo.Tickets.Get(ticketId)!;
        });
    }

    /// <summary>Ask a running worker that waits in waiting state for its status; any other worker is left alone.</summary>
    public bool RequestStatus(string ticketId) => _repo.Atomic(() => _tickets.RequestStatus(ticketId));

    /// <summary>Queue a message for the Channel its purpose names.</summary>
    public Reply Reply(ReplyRequest request) => _repo.Atomic(() => _replies.Reply(request));

    // People, through the panel or the main Session

    /// <summary>The assessor delivered an Eval's candidate to its Session: the Eval's deadline counts from now.</summary>
    public void CandidateDelivered(string evalId) => _repo.Atomic(() => { _evals.Delivered(evalId, _options.Policy()); });

    /// <summary>Queue a stored Trigger for a fresh Eval, such as a person's replay; returns false while an Eval holds it.</summary>
    public bool Reevaluate(string triggerId) => _repo.Atomic(() => _evals.Reevaluate(triggerId));

    /// <summary>A person dismisses the problem an unavailable Decision shows.</summary>
    public Decision Dismiss(string decisionId) => _repo.Atomic(() => _evals.Dismiss(decisionId));

    /// <summary>Drop every ticket's Subscription to a Thread, until a new Decision subscribes one again.</summary>
    public bool Unsubscribe(string thread) => _repo.Atomic(() => _tickets.DropSubscriptions(thread, "person"));

    /// <summary>A person stops a ticket, which withdraws its Mandate: it ends and receives nothing more.</summary>
    public Ticket StopTicket(string ticketId, string? reason = null) => _repo.Atomic(() => _tickets.Stop(ticketId, reason));

    /// <summary>A person retries a ticket whose worker reported failed or blocked (or whose delivery failed).</summary>
    public Ticket RetryTicket(string ticketId) => _repo.Atomic(() => _tickets.Retry(ticketId));

    // The Executor

    /// <summary>The Executor's fact that an Assignment runs; the Inputs that wait for it go out.</summary>
    public void AssignmentStarted(string ticketId, string assignmentId)
        => _repo.Atomic(() => { _assignments.Started(ticketId, assignmentId); });

    /// <summary>The Executor's fact that Inputs reached the Assignment that runs the ticket.</summary>
    public void InputsDelivered(string ticketId, string assignmentId, IReadOnlyCollection<string> inputIds)
        => _repo.Atomic(() => { _assignments.Delivered(ticketId, assignmentId, inputIds); });

    /// <summary>The Executor's fact that the worker's Session took the messages that carried Inputs into a step.</summary>
    public void InputsRead(string ticketId, IReadOnlyCollection<string> inputIds)
        => _repo.Atomic(() => { _assignments.Read(ticketId, inputIds); });

    /// <summary>The Executor's fact that a turn of the worker of the Assignment that runs the ticket ended.</summary>
    public void TurnEnded(string ticketId, string assignmentId)
        => _repo.Atomic(() => { _assignments.TurnEnded(ticketId, assignmentId); });

    /// <summary>The Executor's fact that delivering Inputs to the Assignment that runs the ticket failed.</summary>
    public void DeliveryFailed(string ticketId, string assignmentId, string error)
        => _repo.Atomic(() => { _assignments.DeliveryFailed(ticketId, assignmentId, error); });

    /// <summary>A worker's request to mark a Thread attached to its ticket unrelated, for reason.</summary>
    public void MarkUnrelated(string ticketId, string thread, string reason)
        => _repo.Atomic(() => { _tickets.MarkUnrelated(ticketId, thread, reason); });

    /// <summary>An Executor's Subscription to a Thread it found related, for context.</summary>
    public bool FollowForContext(string ticketId, ThreadRef thread)
        => _repo.Atomic(() => _tickets.FollowForContext(ticketId, thread));

    /// <summary>A fact the main Session gives an open ticket's Executor.</summary>
    public Ticket Note(string ticketId, string text) => _repo.Atomic(() => _tickets.Note(ticketId, text));

    /// <summary>An Executor's hand-back of a message that reached its ticket but asks for more than it.</summary>
    public bool Handback(string ticketId, string triggerId, string reason)
        => _repo.Atomic(() => _evals.Handback(ticketId, triggerId, reason));

    /// <summary>Record a report on an open ticket's current Assignment.</summary>
    public Ticket Report(string ticketId, WorkerReport report) => _repo.Atomic(() => _assignments.Report(ticketId, report));

    /// <summary>Handles an assignment that was running when the host stopped.</summary>
    public void AssignmentInterrupted(string ticketId, string assignmentId)
        => _repo.Atomic(() => { _assignments.Interrupted(ticketId, assignmentId); });

    // Settings

    /// <summary>The Policy changed: each open ticket in effects is told how the change bears on it.</summary>
    public void PolicyChanged(string from, string to, IReadOnlyDictionary<string, PolicyEffect>? effects = null)
    {
        effects ??= new Dictionary<string, PolicyEffect>();
        _repo.Atomic(() =>
        {
            _tickets.PolicyChanged(from, to, effects);
            _evals.PolicyChanged(from, to);
        });
    }
}
