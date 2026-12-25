using System.Text.Json.Nodes;

namespace RHarness.Core;

/// <summary>Shared polling helpers for subscribed threads, overlap-safe cursors and timer-friendly delays.</summary>
public static class SourcePoll
{
    /// <summary>How long a subscribed Thread with no live Ticket continues to be polled after its last Trigger or Ticket end.</summary>
    public const long PollHorizonMs = 14L * 24 * 3600 * 1000;

    /// <summary>True when a subscribed thread has a live ticket or recent activity/completion within PollHorizonMs.</summary>
    public static bool Polled(ISourceContext ctx, Thread thread, long now)
    {
        var tickets = thread.Subscriptions.Select(id => ctx.Tickets.Get(id)).ToList();
        if (tickets.Any(ticket => ticket is not null && Model.LiveTicket(ticket))) return true;
        var times = new List<double>();
        void AddTime(string? iso)
        {
            var parsed = JsDate.Parse(iso);
            if (parsed is not null) times.Add(parsed.Value);
        }
        AddTime(thread.LastAt ?? thread.CreatedAt);
        foreach (var ticket in tickets) AddTime(ticket?.Ended?.At ?? "");
        if (times.Count == 0) return false;
        return now - times.Max() < PollHorizonMs;
    }

    /// <summary>Steps a poll start timestamp back by 5 seconds so late-arriving remote events are not missed.</summary>
    public static string CursorAt(string started)
    {
        var parsed = JsDate.Parse(started) ?? throw new InvalidOperationException("Invalid time value");
        return JsDate.ToIso((long)Math.Floor(parsed - 5000));
    }

    /// <summary>
    /// Polls each subscribed Thread of source within the horizon independently; records failures on the Thread as
    /// pollError (unless stopped) and clears pollError on success.
    /// </summary>
    public static async Task PollThreadsAsync(ISourceContext ctx, string source, Func<bool> stopped, Func<Thread, Task> poll,
        Func<Thread, bool>? skip = null)
    {
        foreach (var thread in ctx.Threads.Subscribed(source))
        {
            if (stopped()) return;
            if ((skip is not null && skip(thread)) || !Polled(ctx, thread, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())) continue;
            try
            {
                await poll(thread).ConfigureAwait(false);
                ctx.Threads.Patch(thread.Key, new Dictionary<string, JsonNode?> { ["pollError"] = null });
            }
            catch (Exception error)
            {
                if (stopped()) return;
                var text = $"{error.GetType().Name}: {error.Message}";
                ctx.Threads.Patch(thread.Key, new Dictionary<string, JsonNode?> { ["pollError"] = JsonValue.Create(text) });
            }
        }
    }

    /// <summary>Waits ms or until signal aborts.</summary>
    public static async Task PauseAsync(int milliseconds, CancellationToken signal)
    {
        if (signal.IsCancellationRequested) return;
        try
        {
            await Task.Delay(milliseconds, signal).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            // Aborted: resolve like the TypeScript helper.
        }
    }
}
