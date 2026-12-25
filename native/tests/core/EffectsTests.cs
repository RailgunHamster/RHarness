using System.Collections.Concurrent;
using RHarness.Core;
using Xunit;

namespace RHarness.Core.Tests;

public class EffectsTests
{
    private static (long Attempts, string Error, long Due, long Generation) EffectRow(Store store, string kind, string key)
    {
        using var command = store.Db.CreateCommand();
        command.CommandText = "SELECT attempts, error, due, generation FROM effect WHERE kind = @kind AND key = @key";
        command.Parameters.AddWithValue("@kind", kind);
        command.Parameters.AddWithValue("@key", key);
        using var reader = command.ExecuteReader();
        Assert.True(reader.Read());
        return (reader.GetInt64(0), reader.GetString(1), reader.GetInt64(2), reader.GetInt64(3));
    }

    [Fact]
    public async Task RunsEnqueuedEffectsOnlyAfterStartAndDeletesThemOnSuccess()
    {
        using var temp = new TempDir();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var board = new HealthBoard();
        var ran = new List<string>();
        var effects = new Effects(store, board);
        effects.Handle("reply", new EffectHandler
        {
            Run = (payload, key) =>
            {
                ran.Add($"{key}:{payload["text"]!.GetValue<string>()}");
                return Task.CompletedTask;
            },
        });
        effects.Enqueue("reply", "r1", new { text = "hi" });
        await effects.IdleAsync();
        Assert.Empty(ran);
        Assert.True(effects.Pending("reply", "r1"));
        effects.Start();
        await effects.IdleAsync("reply");
        Assert.Equal(new[] { "r1:hi" }, ran);
        Assert.False(effects.Pending("reply", "r1"));
        Assert.Equal("ready", board.All["reply"].State);
        Assert.Equal("Nothing waiting", board.All["reply"].Detail);
    }

    [Fact]
    public async Task RetriesWithBackoffAndReportsHealthAfterRepeatedFailures()
    {
        using var temp = new TempDir();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var board = new HealthBoard();
        long now = 10_000;
        var effects = new Effects(store, board, () => now);
        effects.Handle("launch", new EffectHandler
        {
            Run = (_, _) => throw new InvalidOperationException("boom"),
            RetryInitialMs = 100,
            RetryMaxMs = 1000,
        });
        effects.Enqueue("launch", "a1", new { ticketId = "t" });
        effects.Start();
        await effects.IdleAsync("launch");
        var row = EffectRow(store, "launch", "a1");
        Assert.Equal(1, row.Attempts);
        Assert.Contains("boom", row.Error);
        Assert.Equal(now + 100, row.Due);
        Assert.Equal("ready", board.All["launch"].State);

        now += 100;
        await effects.IdleAsync("launch");
        row = EffectRow(store, "launch", "a1");
        Assert.Equal(2, row.Attempts);
        Assert.Equal(now + 200, row.Due);

        now += 200;
        await effects.IdleAsync("launch");
        row = EffectRow(store, "launch", "a1");
        Assert.Equal(3, row.Attempts);
        Assert.Equal(now + 400, row.Due);
        Assert.Equal("error", board.All["launch"].State);
        Assert.Contains("1 waiting since", board.All["launch"].Detail);
        Assert.Contains("the last failure:", board.All["launch"].Detail);
        Assert.Contains("boom", board.All["launch"].Detail);
    }

    [Fact]
    public async Task LaterReschedulesWithoutCountingAFailure()
    {
        using var temp = new TempDir();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var board = new HealthBoard();
        long now = 5_000;
        var effects = new Effects(store, board, () => now);
        effects.Handle("delivery", new EffectHandler
        {
            Run = (_, _) => throw new Later(),
            RetryInitialMs = 55,
            RetryMaxMs = 1000,
        });
        effects.Enqueue("delivery", "d1", new { ticketId = "t" });
        effects.Start();
        await effects.IdleAsync("delivery");
        var row = EffectRow(store, "delivery", "d1");
        Assert.Equal(0, row.Attempts);
        Assert.Equal("", row.Error);
        Assert.Equal(now + 55, row.Due);
        Assert.True(effects.Pending("delivery", "d1"));
        Assert.Equal("ready", board.All["delivery"].State);
    }

    [Fact]
    public async Task OrderedKindHoldsLaterRowsBehindTheOldest()
    {
        using var temp = new TempDir();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var board = new HealthBoard();
        long now = 1_000;
        var runs = new ConcurrentQueue<string>();
        var failedOnce = false;
        var effects = new Effects(store, board, () => now);
        effects.Handle("ordered", new EffectHandler
        {
            Ordered = true,
            Limit = () => 5,
            RetryInitialMs = 50,
            RetryMaxMs = 100,
            Run = (_, key) =>
            {
                runs.Enqueue(key);
                if (key == "k1" && !failedOnce)
                {
                    failedOnce = true;
                    throw new InvalidOperationException("fail once");
                }
                return Task.CompletedTask;
            },
        });
        effects.Enqueue("ordered", "k1", new { x = 1 });
        effects.Enqueue("ordered", "k2", new { x = 2 });
        effects.Start();
        await effects.IdleAsync("ordered");
        Assert.Equal(new[] { "k1" }, runs.ToArray());
        Assert.True(effects.Pending("ordered", "k2"));
        now += 50;
        await effects.IdleAsync("ordered");
        Assert.Equal(new[] { "k1", "k1", "k2" }, runs.ToArray());
        Assert.False(effects.Pending("ordered"));
    }

    [Fact]
    public async Task LimitCapsConcurrentAttempts()
    {
        using var temp = new TempDir();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var board = new HealthBoard();
        var effects = new Effects(store, board);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var sync = new object();
        var started = 0;
        var current = 0;
        var most = 0;
        effects.Handle("reply", new EffectHandler
        {
            Limit = () => 2,
            Run = async (_, _) =>
            {
                Interlocked.Increment(ref started);
                var running = Interlocked.Increment(ref current);
                lock (sync) most = Math.Max(most, running);
                await release.Task;
                Interlocked.Decrement(ref current);
            },
        });
        foreach (var key in new[] { "a", "b", "c" }) effects.Enqueue("reply", key, new { });
        effects.Start();
        var idle = effects.IdleAsync("reply");
        for (var attempt = 0; attempt < 300 && Volatile.Read(ref started) < 2; attempt++) await Task.Delay(10);
        Assert.Equal(2, Volatile.Read(ref started));
        Assert.True(effects.Pending("reply", "c"));
        release.SetResult();
        await idle;
        Assert.Equal(3, Volatile.Read(ref started));
        Assert.Equal(2, most);
        Assert.False(effects.Pending("reply"));
    }

    [Fact]
    public async Task CoalescesEnqueuesByKindAndKey()
    {
        using var temp = new TempDir();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var board = new HealthBoard();
        var effects = new Effects(store, board);
        var seen = new ConcurrentQueue<string>();
        effects.Handle("relay", new EffectHandler
        {
            Run = (payload, _) =>
            {
                seen.Enqueue(payload["text"]!.GetValue<string>());
                return Task.CompletedTask;
            },
        });
        effects.Enqueue("relay", "r", new { text = "v1" });
        effects.Enqueue("relay", "r", new { text = "v2" });
        Assert.Equal(1, EffectRow(store, "relay", "r").Generation);
        effects.Start();
        await effects.IdleAsync("relay");
        Assert.Equal(new[] { "v2" }, seen.ToArray());
    }

    [Fact]
    public async Task RequeueWhileRunningKeepsTheNewerPayload()
    {
        using var temp = new TempDir();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var board = new HealthBoard();
        var effects = new Effects(store, board);
        var seen = new ConcurrentQueue<string>();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        effects.Handle("relay", new EffectHandler
        {
            Run = async (payload, _) =>
            {
                var text = payload["text"]!.GetValue<string>();
                seen.Enqueue(text);
                if (text == "first")
                {
                    started.TrySetResult();
                    await release.Task;
                }
            },
        });
        effects.Enqueue("relay", "r", new { text = "first" });
        effects.Start();
        var idle = effects.IdleAsync("relay");
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        effects.Enqueue("relay", "r", new { text = "second" });
        Assert.Equal(1, EffectRow(store, "relay", "r").Generation);
        release.SetResult();
        await idle.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(new[] { "first", "second" }, seen.ToArray());
        Assert.False(effects.Pending("relay", "r"));
    }

    [Fact]
    public async Task CancelRemovesPendingRowsAndDuplicateHandlersThrow()
    {
        using var temp = new TempDir();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var board = new HealthBoard();
        var effects = new Effects(store, board);
        effects.Handle("reply", new EffectHandler());
        Assert.Throws<InvalidOperationException>(() => effects.Handle("reply", new EffectHandler()));
        effects.Enqueue("reply", "x", new { text = "hi" });
        Assert.True(effects.Pending("reply"));
        effects.Cancel("reply", "x");
        Assert.False(effects.Pending("reply"));
        Assert.Equal("ready", board.All["reply"].State);
        await effects.IdleAsync();
    }
}
