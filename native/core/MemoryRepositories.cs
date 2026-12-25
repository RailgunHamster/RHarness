namespace RHarness.Core;

/// <summary>
/// In-memory implementation of the Repositories port backed by cloned Map entries so caller mutations do not affect stored
/// state. Provides snapshot-based atomic rollback and matches the ordering semantics of the SQLite store for Engine tests.
/// </summary>
public sealed class MemoryRepositories : IRepositories
{
    private readonly Dictionary<string, Trigger> _triggerRows = new();
    private readonly Dictionary<string, TriggerDisposition> _dispositions = new();
    private readonly Dictionary<string, Thread> _threadRows = new();
    private readonly Dictionary<string, Ticket> _ticketRows = new();
    private readonly Dictionary<string, Decision> _decisionRows = new();

    public MemoryRepositories()
    {
        Triggers = new TriggerRepository(this);
        Threads = new ThreadRepository(this);
        Tickets = new TicketRepository(this);
        Decisions = new DecisionRepository(this);
    }

    public T Atomic<T>(Func<T> work)
    {
        var triggers = new Dictionary<string, Trigger>(_triggerRows);
        var dispositions = new Dictionary<string, TriggerDisposition>(_dispositions);
        var threads = new Dictionary<string, Thread>(_threadRows);
        var tickets = new Dictionary<string, Ticket>(_ticketRows);
        var decisions = new Dictionary<string, Decision>(_decisionRows);
        try
        {
            return work();
        }
        catch
        {
            Restore(_triggerRows, triggers);
            Restore(_dispositions, dispositions);
            Restore(_threadRows, threads);
            Restore(_ticketRows, tickets);
            Restore(_decisionRows, decisions);
            throw;
        }
    }

    private static void Restore<T>(Dictionary<string, T> target, Dictionary<string, T> snapshot)
    {
        target.Clear();
        foreach (var (key, value) in snapshot) target[key] = value;
    }

    public ITriggerRepository Triggers { get; }
    public IThreadRepository Threads { get; }
    public ITicketRepository Tickets { get; }
    public IDecisionRepository Decisions { get; }

    private sealed class TriggerRepository(MemoryRepositories owner) : ITriggerRepository
    {
        public Trigger? Get(string id) => owner._triggerRows.TryGetValue(id, out var value) ? value.Clone() : null;

        public void Save(Trigger trigger) => owner._triggerRows[trigger.Id] = trigger.Clone();

        public TriggerDisposition? Disposition(string id)
            => owner._dispositions.TryGetValue(id, out var value) ? value.Clone() : null;

        public void SaveDisposition(string id, TriggerDisposition value) => owner._dispositions[id] = value.Clone();
    }

    private sealed class ThreadRepository(MemoryRepositories owner) : IThreadRepository
    {
        public Thread? Get(string key) => owner._threadRows.TryGetValue(key, out var value) ? value.Clone() : null;

        public void Save(Thread thread) => owner._threadRows[thread.Key] = thread.Clone();

        public IReadOnlyList<Thread> List() => owner._threadRows.Values.Select(thread => thread.Clone()).ToList();

        public IReadOnlyList<Thread> Active()
            => List().Where(thread => thread.Pending.Count > 0 || thread.Evaluating is not null).ToList();
    }

    private sealed class TicketRepository(MemoryRepositories owner) : ITicketRepository
    {
        public Ticket? Get(string id) => owner._ticketRows.TryGetValue(id, out var value) ? value.Clone() : null;

        public void Save(Ticket ticket) => owner._ticketRows[ticket.Id] = ticket.Clone();

        /// <summary>Newest first, matching the SQLite Store's order.</summary>
        public IReadOnlyList<Ticket> List()
            => owner._ticketRows.Values.Reverse().Select(ticket => ticket.Clone()).ToList();

        public IReadOnlyList<Ticket> Open() => List().Where(ticket => ticket.Ended is null).ToList();

        public IReadOnlyList<Ticket> Active()
            => List().Where(ticket => ticket.Undelivered.Count > 0
                || Model.LatestAssignment(ticket)?.State is "pending" or "running").ToList();
    }

    private sealed class DecisionRepository(MemoryRepositories owner) : IDecisionRepository
    {
        public Decision? Get(string id) => owner._decisionRows.TryGetValue(id, out var value) ? value.Clone() : null;

        public void Save(Decision decision) => owner._decisionRows[decision.Id] = decision.Clone();

        public IReadOnlyList<Decision> ByThread(string key)
            => owner._decisionRows.Values.Where(decision => decision.ThreadKey == key).Select(decision => decision.Clone()).ToList();
    }
}
