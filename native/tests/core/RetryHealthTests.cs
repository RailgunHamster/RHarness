using System.Text.Json.Nodes;
using RHarness.Core;
using Xunit;

namespace RHarness.Core.Tests;

public class RetryHealthTests
{
    private static RetryHealthEvent Event(long seq, string type, double time, JsonNode? data) => new()
    {
        Seq = seq,
        Type = type,
        Time = time,
        Data = data,
    };

    [Fact]
    public void BudgetFailureRecognizesStructuredAndMessageFailuresOnly()
    {
        Assert.True(RetryHealth.BudgetFailure(JsonNode.Parse("""{"type":"budget_exceeded"}""")));
        Assert.True(RetryHealth.BudgetFailure(JsonNode.Parse("""{"code":"budget_exceeded"}""")));
        Assert.True(RetryHealth.BudgetFailure(JsonNode.Parse("""{"message":"{\"error\":{\"type\":\"budget_exceeded\"}}"}""")));
        Assert.True(RetryHealth.BudgetFailure(JsonNode.Parse("""{"message":"Budget has been exceeded!"}""")));
        Assert.True(RetryHealth.BudgetFailure(JsonNode.Parse("""{"message":"Budget has been exceeded: retry later"}""")));
        // 401/403/429 and auth/rate-limit/context codes are never budget failures.
        Assert.False(RetryHealth.BudgetFailure(JsonNode.Parse("""{"status":429,"type":"budget_exceeded"}""")));
        Assert.False(RetryHealth.BudgetFailure(JsonNode.Parse("""{"status":401}""")));
        Assert.False(RetryHealth.BudgetFailure(JsonNode.Parse("""{"code":"RATE_LIMIT","type":"budget_exceeded"}""")));
        Assert.False(RetryHealth.BudgetFailure(JsonNode.Parse("""{"code":"token_limit_exceeded","type":"budget_exceeded"}""")));
        Assert.False(RetryHealth.BudgetFailure(JsonNode.Parse("""{"message":"Budget has been exceeded by mistake"}""")));
        Assert.False(RetryHealth.BudgetFailure(null));
        Assert.False(RetryHealth.BudgetFailure(JsonNode.Parse("[]")));
    }

    [Fact]
    public void ObserveTracksBudgetRetryWaitAndSettlesOnModelReply()
    {
        var health = new RetryHealth();
        health.Observe("s1", Event(1, "turn/start", 1000, JsonNode.Parse("""{"turn":1}""")));
        health.Observe("s1", Event(2, "step/start", 1001, JsonNode.Parse("""{"turn":1,"step":1}""")));
        var failure = JsonNode.Parse("""{"type":"budget_exceeded"}""");
        health.Observe("s1", Event(3, "llm/retry", 2000,
            new JsonObject { ["turn"] = 1, ["step"] = 1, ["retryId"] = "r1", ["provider"] = "anthropic", ["retry"] = 1, ["failure"] = failure!.DeepClone() }));
        var status = health.Get("s1");
        Assert.NotNull(status);
        Assert.Equal("anthropic", status!.Provider);
        Assert.Equal(1, status.Attempts);
        Assert.Equal("1970-01-01T00:00:02.000Z", status.Since);
        Assert.Equal("1970-01-01T00:00:02.000Z", status.LastAt);

        // A retry attempt starting does not recover the wait.
        health.Observe("s1", Event(4, "llm/retry-started", 2100, JsonNode.Parse("""{"turn":1,"step":1}""")));
        Assert.Equal(1, health.Get("s1")!.Attempts);

        // The next retry keeps the original since and advances attempts.
        health.Observe("s1", Event(5, "llm/retry", 3000,
            new JsonObject { ["turn"] = 1, ["step"] = 1, ["retryId"] = "r1", ["provider"] = "anthropic", ["retry"] = 2, ["failure"] = failure!.DeepClone() }));
        Assert.Equal(2, health.Get("s1")!.Attempts);
        Assert.Equal("1970-01-01T00:00:02.000Z", health.Get("s1")!.Since);
        Assert.Equal("1970-01-01T00:00:03.000Z", health.Get("s1")!.LastAt);

        // A lower attempt count for the same chain is ignored.
        health.Observe("s1", Event(6, "llm/retry", 3100,
            new JsonObject { ["turn"] = 1, ["step"] = 1, ["retryId"] = "r1", ["provider"] = "anthropic", ["retry"] = 1, ["failure"] = failure!.DeepClone() }));
        Assert.Equal(2, health.Get("s1")!.Attempts);

        // An assistant message from the same model provider settles the wait.
        health.Observe("s1", Event(7, "assistant/message", 4000,
            JsonNode.Parse("""{"turn":1,"step":1,"message":{"source":{"kind":"model","provider":"anthropic"}}}""")));
        Assert.Null(health.Get("s1"));

        // After settling, a new retry in the same step is ignored until the next step starts.
        health.Observe("s1", Event(8, "llm/retry", 4100,
            new JsonObject { ["turn"] = 1, ["step"] = 1, ["retryId"] = "r2", ["provider"] = "anthropic", ["retry"] = 1, ["failure"] = failure!.DeepClone() }));
        Assert.Null(health.Get("s1"));
        health.Observe("s1", Event(9, "step/start", 4200, JsonNode.Parse("""{"turn":1,"step":2}""")));
        health.Observe("s1", Event(10, "llm/retry", 4300,
            new JsonObject { ["turn"] = 1, ["step"] = 2, ["retryId"] = "r3", ["provider"] = "bad provider!", ["retry"] = 1, ["failure"] = failure!.DeepClone() }));
        Assert.Equal("unknown", health.Get("s1")!.Provider);
        // A non-budget failure clears the active wait.
        health.Observe("s1", Event(11, "llm/retry", 4400,
            new JsonObject { ["turn"] = 1, ["step"] = 2, ["retryId"] = "r3", ["provider"] = "anthropic", ["retry"] = 2, ["failure"] = JsonNode.Parse("""{"status":500}""") }));
        Assert.Null(health.Get("s1"));
    }

    [Fact]
    public void ObserveIgnoresOutOfOrderAndInvalidEventsAndTurnEndClears()
    {
        var health = new RetryHealth();
        health.Observe("s1", Event(5, "turn/start", 1000, JsonNode.Parse("""{"turn":1}""")));
        health.Observe("s1", Event(4, "step/start", 900, JsonNode.Parse("""{"turn":1,"step":1}""")));
        health.Observe("s1", Event(-1, "step/start", 900, JsonNode.Parse("""{"turn":1,"step":1}""")));
        health.Observe("s1", Event(6, "step/start", double.NaN, JsonNode.Parse("""{"turn":1,"step":1}""")));
        health.Observe("s1", Event(7, "llm/retry", 2000,
            new JsonObject { ["turn"] = 1, ["step"] = 1, ["retryId"] = "r1", ["provider"] = "p", ["retry"] = 1, ["failure"] = JsonNode.Parse("""{"type":"budget_exceeded"}""") }));
        Assert.NotNull(health.Get("s1"));
        health.Observe("s1", Event(8, "turn/end", 3000, JsonNode.Parse("""{"turn":1}""")));
        Assert.Null(health.Get("s1"));
        Assert.Empty(health.List());
        // Turn/end rejects a stale turn number.
        health.Observe("s1", Event(9, "turn/start", 3100, JsonNode.Parse("""{"turn":2}""")));
        health.Observe("s1", Event(10, "turn/end", 3200, JsonNode.Parse("""{"turn":1}""")));
        health.Observe("s1", Event(11, "step/start", 3300, JsonNode.Parse("""{"turn":2,"step":1}""")));
        health.Observe("s1", Event(12, "llm/retry", 3400,
            new JsonObject { ["turn"] = 2, ["step"] = 1, ["retryId"] = "r2", ["provider"] = "p", ["retry"] = 1, ["failure"] = JsonNode.Parse("""{"type":"budget_exceeded"}""") }));
        Assert.NotNull(health.Get("s1"));
        // Clear hides the status while keeping the seq watermark.
        health.Clear("s1");
        Assert.Null(health.Get("s1"));
        health.Observe("s1", Event(12, "llm/retry", 3500,
            new JsonObject { ["turn"] = 2, ["step"] = 1, ["retryId"] = "r2", ["provider"] = "p", ["retry"] = 5, ["failure"] = JsonNode.Parse("""{"type":"budget_exceeded"}""") }));
        Assert.Null(health.Get("s1"));
    }

    [Fact]
    public void RestoreReplaysAndListReturnsCopies()
    {
        var health = new RetryHealth();
        var failure = JsonNode.Parse("""{"type":"budget_exceeded"}""");
        health.Restore("s1", new[]
        {
            Event(1, "turn/start", 1000, JsonNode.Parse("""{"turn":1}""")),
            Event(2, "step/start", 1001, JsonNode.Parse("""{"turn":1,"step":1}""")),
            Event(3, "llm/retry", 2000,
                new JsonObject { ["turn"] = 1, ["step"] = 1, ["retryId"] = "r1", ["provider"] = "p", ["retry"] = 3, ["failure"] = failure!.DeepClone() }),
        });
        var list = health.List();
        var item = Assert.Single(list);
        Assert.Equal("s1", item.SessionId);
        Assert.Equal(3, item.Attempts);
        item.Attempts = 99;
        Assert.Equal(3, health.Get("s1")!.Attempts);
        // Restore replaces prior state.
        health.Restore("s1", Array.Empty<RetryHealthEvent>());
        Assert.Null(health.Get("s1"));
        Assert.Empty(health.List());
    }
}

public class ModelQueueTests
{
    private sealed class Clock
    {
        public long Now = 1_000_000;
    }

    [Fact]
    public void RejectsInvalidCapacity()
    {
        Assert.Throws<ArgumentException>(() => new ModelQueue(0));
        Assert.Throws<ArgumentException>(() => new ModelQueue(-1));
    }

    [Fact]
    public async Task RunsOneTurnPerSlotAndAdmitsWaitingTurnsInOrder()
    {
        var clock = new Clock();
        var queue = new ModelQueue(1, () => clock.Now);
        var firstStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var firstRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var order = new List<string>();

        var first = queue.Run("endpoint", true, CancellationToken.None, async duringTool =>
        {
            order.Add("first");
            firstStarted.TrySetResult();
            await firstRelease.Task;
            return 1;
        });
        await firstStarted.Task;
        var snapshot = Assert.Single(queue.Snapshot());
        Assert.Equal(1, snapshot.Running);
        Assert.Equal(0, snapshot.Queued);

        var second = queue.Run("endpoint", false, CancellationToken.None, _ =>
        {
            order.Add("second");
            return Task.FromResult(2);
        });
        var third = queue.Run("endpoint", true, CancellationToken.None, _ =>
        {
            order.Add("third");
            return Task.FromResult(3);
        });
        Assert.Equal(2, Assert.Single(queue.Snapshot()).Queued);
        // Foreground (third) runs before background (second) even though second queued first.
        firstRelease.TrySetResult();
        Assert.Equal(1, await first);
        Assert.Equal(3, await third);
        Assert.Equal(2, await second);
        Assert.Equal(new[] { "first", "third", "second" }, order);
        Assert.Equal(0, Assert.Single(queue.Snapshot()).Running);
    }

    [Fact]
    public async Task AgedBackgroundTurnGetsThePriorityOfANewInteractiveOne()
    {
        var clock = new Clock();
        var queue = new ModelQueue(1, () => clock.Now);
        var firstStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var firstRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var order = new List<string>();
        var first = queue.Run("endpoint", true, CancellationToken.None, async _ =>
        {
            firstStarted.TrySetResult();
            await firstRelease.Task;
            return 0;
        });
        await firstStarted.Task;
        // Background waits 30s, so a new interactive turn arriving now has the same effective priority.
        var background = queue.Run("endpoint", false, CancellationToken.None, _ =>
        {
            order.Add("background");
            return Task.FromResult(1);
        });
        clock.Now += 30_000;
        var foreground = queue.Run("endpoint", true, CancellationToken.None, _ =>
        {
            order.Add("foreground");
            return Task.FromResult(2);
        });
        firstRelease.TrySetResult();
        await Task.WhenAll(first, background, foreground);
        Assert.Equal(new[] { "background", "foreground" }, order);
    }

    [Fact]
    public async Task ReleasingTheSlotDuringAToolLetsAnotherTurnRun()
    {
        var clock = new Clock();
        var queue = new ModelQueue(1, () => clock.Now);
        var first = queue.Run("endpoint", true, CancellationToken.None, async duringTool =>
        {
            var result = await duringTool.Run(async () =>
            {
                // The tool releases the turn's slot, so another turn can run and finish while the tool works.
                var other = await queue.Run("endpoint", true, CancellationToken.None, _ => Task.FromResult(2));
                return 1 + other;
            });
            return result + 10;
        });
        Assert.Equal(13, await first);
        Assert.Equal(0, Assert.Single(queue.Snapshot()).Running);
    }

    [Fact]
    public async Task CancelledWaiterStopsWaitingWithoutTakingASlot()
    {
        var clock = new Clock();
        var queue = new ModelQueue(1, () => clock.Now);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var first = queue.Run("endpoint", true, CancellationToken.None, async _ =>
        {
            started.TrySetResult();
            await release.Task;
            return 1;
        });
        await started.Task;
        using var cancellation = new CancellationTokenSource();
        var waiting = queue.Run("endpoint", true, cancellation.Token, _ => Task.FromResult(2));
        Assert.Equal(1, Assert.Single(queue.Snapshot()).Queued);
        cancellation.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => waiting);
        Assert.Equal(0, Assert.Single(queue.Snapshot()).Queued);
        release.TrySetResult();
        await first;
        // A pre-cancelled signal never enters the pool.
        using var preCancelled = new CancellationTokenSource();
        preCancelled.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => queue.Run("other", true, preCancelled.Token, _ => Task.FromResult(3)));
        var idle = Assert.Single(queue.Snapshot());
        Assert.Equal(0, idle.Running);
        Assert.Equal(0, idle.Queued);
    }

    [Fact]
    public async Task RateLimitFailureSetsSharedCooldownUntilItPasses()
    {
        var clock = new Clock();
        var queue = new ModelQueue(1, () => clock.Now);
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() => queue.Run<int>("endpoint", true, CancellationToken.None, _ =>
            throw new InvalidOperationException("HTTP 429 Too Many Requests: retry-after: 30")));
        Assert.Contains("429", error.Message);
        var snapshot = Assert.Single(queue.Snapshot());
        Assert.Equal(30_000, snapshot.CooldownMs);
        // While cooling down a turn waits; once the cooldown passes it is admitted.
        var waiting = queue.Run("endpoint", true, CancellationToken.None, _ => Task.FromResult(5));
        Assert.Equal(1, Assert.Single(queue.Snapshot()).Queued);
        clock.Now += 30_000;
        // Trigger a drain by releasing nothing: enqueue a second waiter to cause Drain.
        var second = queue.Run("endpoint", true, CancellationToken.None, _ => Task.FromResult(6));
        Assert.Equal(5, await waiting);
        Assert.Equal(6, await second);
    }
}
