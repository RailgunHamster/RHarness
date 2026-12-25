namespace RHarness.Core;

public sealed class WindowEntry
{
    public ContextMessage Message { get; set; } = null!;
    public int Position { get; set; }
    public int OmittedBefore { get; set; }
}

public sealed class ThreadWindowResult
{
    public List<WindowEntry> Entries { get; set; } = new();
    public bool SourceFound { get; set; }
    public int LoadedMessages { get; set; }
    public int OmittedAfter { get; set; }
}

public sealed class AdmissionContextResult
{
    public List<ContextMessage> Messages { get; set; } = new();
    public ThreadWindowResult Window { get; set; } = new();
    public bool Complete { get; set; }
    public string? Next { get; set; }
    public string? Status { get; set; }
}

/// <summary>Bounded thread message window loaded for admission assessments.</summary>
public static class AdmissionContexts
{
    /// <summary>Selects the first five thread messages plus five messages on either side of sourceId, recording omitted gap counts.</summary>
    public static ThreadWindowResult ThreadWindow(IReadOnlyList<ContextMessage> messages, string sourceId)
    {
        var trigger = -1;
        for (var index = 0; index < messages.Count; index++)
            if (messages[index].Id == sourceId)
            {
                trigger = index;
                break;
            }
        var entries = new List<WindowEntry>();
        var previous = -1;
        for (var index = 0; index < messages.Count; index++)
        {
            if (!(index < 5 || (trigger >= 0 && Math.Abs(index - trigger) <= 5))) continue;
            entries.Add(new WindowEntry
            {
                Message = messages[index],
                Position = index + 1,
                OmittedBefore = index - previous - 1,
            });
            previous = index;
        }
        return new ThreadWindowResult
        {
            Entries = entries,
            SourceFound = trigger >= 0,
            LoadedMessages = messages.Count,
            OmittedAfter = messages.Count - previous - 1,
        };
    }

    /// <summary>
    /// Reads up to maxPages of a trigger's thread and builds the bounded message window around the trigger; counts
    /// describe only this loaded snapshot, and status reports fallback modes such as chat_neighbours.
    /// </summary>
    public static async Task<AdmissionContextResult> ReadAsync(TriggerContext context, Commands commands, int maxPages)
    {
        var messages = new List<ContextMessage>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var cursors = new HashSet<string>(StringComparer.Ordinal);
        string? next = null;
        string? status = null;
        var more = true;
        for (var page = 0; more && page < maxPages; page++)
        {
            var result = await context.Read(commands, "thread", next).ConfigureAwait(false);
            foreach (var message in result.Messages)
                if (seen.Add(message.Id)) messages.Add(message);
            status ??= result.Status;
            next = result.Next;
            more = next is not null;
            if (next is not null && !cursors.Add(next))
                throw new InvalidOperationException("Thread pagination repeated a cursor; context is incomplete");
        }
        return new AdmissionContextResult
        {
            Messages = messages,
            Window = ThreadWindow(messages, context.MessageId),
            Complete = !more,
            Next = more ? next : null,
            Status = status,
        };
    }
}
