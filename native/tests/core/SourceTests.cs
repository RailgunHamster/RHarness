using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using RHarness.Core;
using Xunit;

namespace RHarness.Core.Tests;

public class SourceRegistryTests
{
    private static Commands UnusedCommands() => new(() => throw new InvalidOperationException("unused"),
        new Dictionary<string, string?>(), CancellationToken.None);

    private static ChannelRef Channel(string source, string message = "1") => new()
    {
        Source = source,
        Thread = "t1",
        Address = new Dictionary<string, string> { ["message"] = message },
    };

    private static Settings SettingsWithSource(string id, bool enabled, string configJson)
    {
        var settings = SettingsJson.Defaults();
        settings.Sources[id] = new SourceInstance
        {
            Enabled = enabled,
            Config = JsonNode.Parse(configJson)!.AsObject(),
        };
        return settings;
    }

    private static SourceKind AlphaKind() => new()
    {
        Kind = "alpha",
        Health = new List<string> { "alpha/status", "alpha/poll" },
        ParseConfig = node =>
        {
            var obj = node as JsonObject ?? new JsonObject();
            if (obj["bad"] is JsonValue badValue && badValue.GetValue<bool>()) throw new FormatException("bad config");
            return new JsonObject
            {
                ["flag"] = obj["flag"]?.GetValue<string>() ?? "on",
                ["allowed"] = obj["allowed"]?.GetValue<bool>() ?? true,
            };
        },
    };

    [Fact]
    public void RegistersClaimsHealthAndRejectsConflicts()
    {
        var board = new HealthBoard();
        var settings = SettingsJson.Defaults();
        var registry = new SourceRegistry(() => settings, board);
        var alpha = AlphaKind();
        var released = 0;
        var tracked = new SourceRegistry(() => settings, board, _ => () => released++);
        var unregister = tracked.Register(alpha);
        Assert.Equal("starting", board.All["alpha/status"].State);
        Assert.Equal("", board.All["alpha/status"].Detail);
        Assert.Throws<InvalidOperationException>(() => tracked.Register(AlphaKind()));
        var entries = tracked.HealthEntries(new[] { "alpha/status", "missing" });
        Assert.Single(entries);
        unregister();
        Assert.False(board.All.ContainsKey("alpha/status"));
        Assert.False(board.All.ContainsKey("alpha/poll"));
        Assert.Equal(1, released);
        Assert.Null(tracked.Kind("alpha"));
        var again = tracked.Register(alpha);
        Assert.Equal("starting", board.All["alpha/status"].State);
        again();

        var synced = Assert.Throws<InvalidOperationException>(() =>
            tracked.Register(new SourceKind { Kind = "beta", Health = new List<string> { "sync:beta" } }));
        Assert.Contains("sync:beta", synced.Message);
        board.Claim("taken");
        Assert.Throws<InvalidOperationException>(() => board.Claim("taken"));
        var refused = Assert.Throws<InvalidOperationException>(() =>
            tracked.Register(new SourceKind { Kind = "gamma", Health = new List<string> { "taken", "gamma/ok" } }));
        Assert.Contains("which another part reports", refused.Message);
        Assert.False(board.All.ContainsKey("gamma/ok"));
        registry.Register(AlphaKind());
    }

    [Fact]
    public void ListsInstancesIncludesOrphansAndDisablesInvalidConfig()
    {
        var settings = SettingsJson.Defaults();
        var registry = new SourceRegistry(() => settings);
        registry.Register(new SourceKind { Kind = "zeta" });
        registry.Register(AlphaKind());
        settings.Sources["alpha"] = new SourceInstance { Enabled = true, Config = JsonNode.Parse("""{"flag":"x"}""")!.AsObject() };
        settings.Sources["zeta"] = new SourceInstance { Enabled = true, Config = new JsonObject() };
        settings.Sources["orphan"] = new SourceInstance { Enabled = false, Config = JsonNode.Parse("""{"k":1}""")!.AsObject() };
        var instances = registry.Instances();
        Assert.Equal(new[] { "alpha", "zeta", "orphan" }, instances.Select(instance => instance.Id));
        Assert.True(instances[0].Installed);
        Assert.Equal("x", instances[0].Config["flag"]!.GetValue<string>());
        Assert.True(instances[1].Installed);
        Assert.False(instances[2].Installed);
        Assert.Equal("orphan", instances[2].Kind);
        Assert.False(instances[2].Enabled);
        Assert.Equal(1, instances[2].Config["k"]!.GetValue<int>());
        var alpha = registry.Instance("alpha")!;
        Assert.True(alpha.Enabled);
        Assert.Equal("x", alpha.Config["flag"]!.GetValue<string>());
        Assert.Null(registry.Instance("missing"));
        settings.Sources["alpha"] = new SourceInstance { Enabled = true, Config = JsonNode.Parse("""{"bad":true}""")!.AsObject() };
        var disabled = registry.Instance("alpha")!;
        Assert.False(disabled.Enabled);
        Assert.Equal("on", disabled.Config["flag"]!.GetValue<string>());
        var validated = registry.Validate("alpha", true, JsonNode.Parse("""{"flag":"y"}"""));
        Assert.Equal("y", validated.Config["flag"]!.GetValue<string>());
        Assert.Throws<InvalidOperationException>(() => registry.Validate("missing", true, new JsonObject()));
    }

    [Fact]
    public void ValidatesPolicyPartsAndFallsBackToDefaults()
    {
        var settings = SettingsJson.Defaults();
        var registry = new SourceRegistry(() => settings);
        var kind = new SourceKind
        {
            Kind = "alpha",
            Policy = new SourcePolicyPart
            {
                Parse = node =>
                {
                    var obj = node as JsonObject ?? new JsonObject();
                    if (obj["bad"] is JsonValue badValue && badValue.GetValue<bool>()) throw new FormatException("bad policy");
                    var clone = (JsonObject)obj.DeepClone();
                    clone.Remove("bad");
                    if (!clone.ContainsKey("custom")) clone["custom"] = "dflt";
                    return clone;
                },
                Explicit = new LocalizedText { Zh = "明确", En = "explicit" },
            },
        };
        registry.Register(kind);
        var parts = registry.ValidatePolicy(new Dictionary<string, JsonObject>
        {
            ["alpha"] = JsonNode.Parse("""{"allowed":[{"id":"a"}],"admission":{"row":{"listedUnaddressed":"ignore"}}}""")!.AsObject(),
            ["other"] = JsonNode.Parse("""{"allowed":[],"x":1}""")!.AsObject(),
        });
        Assert.Equal("a", parts["alpha"]["allowed"]![0]!["id"]!.GetValue<string>());
        Assert.Equal("dflt", parts["alpha"]["custom"]!.GetValue<string>());
        Assert.Equal("ignore", parts["alpha"]["admission"]!["row"]!["listedUnaddressed"]!.GetValue<string>());
        Assert.Equal(1, parts["other"]["x"]!.GetValue<int>());
        Assert.False(parts["other"].ContainsKey("custom"));

        settings.Policy.Sources["alpha"] = new SourcePolicy
        {
            Allowed = new List<AllowedEntry> { new() { Id = "a" } },
            Admission = new Dictionary<string, AdmissionRow>
            {
                ["row"] = new AdmissionRow { ListedUnaddressed = "ignore" },
            },
            Extra = new Dictionary<string, JsonElement> { ["bad"] = JsonSerializer.SerializeToElement(true) },
        };
        var part = registry.PolicyPart("alpha", settings)!;
        Assert.Equal("dflt", part["custom"]!.GetValue<string>());
        Assert.Equal("ignore", part["admission"]!["row"]!["listedUnaddressed"]!.GetValue<string>());
        Assert.False(part.ContainsKey("bad"));
        var validSettings = SettingsJson.Defaults();
        validSettings.Policy.Sources["alpha"] = new SourcePolicy
        {
            Allowed = new List<AllowedEntry> { new() { Id = "a" } },
            Admission = new Dictionary<string, AdmissionRow>
            {
                ["row"] = new AdmissionRow { ListedUnaddressed = "ignore" },
            },
        };
        var validPart = registry.PolicyPart("alpha", validSettings)!;
        Assert.Single(validPart["allowed"]!.AsArray());
        Assert.Equal("dflt", validPart["custom"]!.GetValue<string>());
        Assert.Equal("ignore", validPart["admission"]!["row"]!["listedUnaddressed"]!.GetValue<string>());
        var fallback = registry.PolicyPart("alpha")!;
        Assert.Equal("dflt", fallback["custom"]!.GetValue<string>());
        Assert.NotNull(fallback["admission"]);
        Assert.Null(registry.PolicyPart("missing", settings));
    }

    [Fact]
    public async Task ChannelScopesLinksSendFindRepliesAndEnvironment()
    {
        var settings = SettingsWithSource("alpha", true, """{"flag":"on","allowed":true}""");
        var registry = new SourceRegistry(() => settings);
        var kind = new SourceKind
        {
            Kind = "alpha",
            ParseConfig = AlphaKind().ParseConfig,
            Channel = new SourceChannel
            {
                Allowed = (address, config) => config["allowed"]!.GetValue<bool>(),
                Send = (host, message) => Task.FromResult("sent:" + message.Id),
                Link = (address, links) => new ChannelLink
                {
                    Url = "https://example/" + address["message"]!.GetValue<string>(),
                    Label = new LocalizedText { Zh = "链接", En = "link" },
                },
            },
            Scope = (meta, config) => ScopeResult.Listen(true, meta["row"]?.GetValue<string>()),
            Find = query => new FindResult
            {
                Threads = new List<string> { "alpha:" + query },
                Terms = new List<string> { "term1" },
            },
            RepliesTo = trigger => "reply-" + trigger.Id,
            ThreadContext = new SourceThreadContext
            {
                MessageId = trigger => "msg-" + trigger.Id,
                Read = (commands, trigger, part, cursor, config, signal) => Task.FromResult(new ContextPart
                {
                    Messages = new List<ContextMessage>
                    {
                        new() { Id = "m1", Text = config["flag"]!.GetValue<string>() },
                    },
                    Next = cursor is null ? "c2" : null,
                }),
                Images = text => new List<string>(),
            },
            Environment = new SourceEnvironment
            {
                Variables = new[]
                {
                    new VariableSpec { Key = "ALPHA_X", Description = new LocalizedText { En = "x" } },
                },
                Values = input => new Dictionary<string, string> { ["ALPHA_X"] = input.Config["flag"]!.GetValue<string>() },
            },
            Health = new List<string> { "alpha/ready" },
        };
        registry.Register(kind);
        registry.Register(new SourceKind
        {
            Kind = "beta",
            Find = query => new FindResult
            {
                Threads = new List<string> { "alpha:" + query, "beta:" + query },
                Terms = new List<string> { "term1", "term2" },
            },
        });
        Assert.True(registry.ChannelAllowed(Channel("alpha")));
        var disabledSettings = SettingsWithSource("alpha", true, """{"allowed":false}""");
        var disabledRegistry = new SourceRegistry(() => disabledSettings);
        disabledRegistry.Register(kind);
        Assert.False(disabledRegistry.ChannelAllowed(Channel("alpha")));
        var offSettings = SettingsWithSource("alpha", false, """{"allowed":true}""");
        var offRegistry = new SourceRegistry(() => offSettings);
        offRegistry.Register(kind);
        Assert.False(offRegistry.ChannelAllowed(Channel("alpha")));
        Assert.False(registry.ChannelAllowed(Channel("missing")));

        var scope = registry.Scope("alpha", JsonNode.Parse("""{"row":"r"}""")!.AsObject());
        Assert.True(scope.Listened);
        Assert.True(scope.Observed);
        Assert.Equal("r", scope.Row);
        var filtered = offRegistry.Scope("alpha", new JsonObject());
        Assert.False(filtered.Listened);
        Assert.Equal("source_disabled", filtered.Reason);
        var missingStored = registry.Scope("gamma", new JsonObject());
        Assert.True(missingStored.Listened);
        Assert.False(missingStored.Observed);
        var missingInstalled = offRegistry.Scope("gamma", new JsonObject());
        Assert.True(missingInstalled.Listened);
        var storedOnly = offRegistry.Scope("gamma", new JsonObject());
        offSettings.Sources["gamma"] = new SourceInstance { Enabled = true, Config = new JsonObject() };
        var uninstalled = offRegistry.Scope("gamma", new JsonObject());
        Assert.False(uninstalled.Listened);
        Assert.Equal("source_not_installed", uninstalled.Reason);

        Assert.Equal("sent:m1", await registry.SendAsync(new OutboundMessage
        {
            Id = "m1",
            Channel = Channel("alpha"),
            Text = "hi",
            Kind = "reply",
        }, UnusedCommands()));
        Assert.Equal("waiting", await registry.SendAsync(new OutboundMessage { Id = "m2", Channel = Channel("nope") }, UnusedCommands()));
        Assert.Equal("gone", await registry.SendAsync(new OutboundMessage { Id = "m3", Channel = Channel("beta") }, UnusedCommands()));

        var link = registry.Link(Channel("alpha", "7"), new ChannelLinks());
        Assert.Equal("https://example/7", link.Url);
        Assert.Equal("link", link.Label.En);
        var fallbackLink = registry.Link(Channel("nope"), new ChannelLinks());
        Assert.Equal("", fallbackLink.Url);
        Assert.Equal("nope", fallbackLink.Label.Zh);

        var found = registry.Find("q");
        Assert.Equal(new[] { "alpha:q", "beta:q" }, found.Threads);
        Assert.Equal(new[] { "term1", "term2" }, found.Terms);
        Assert.Equal("reply-1", registry.RepliesTo(Harness.MakeTrigger("1", trigger => trigger.Source = "alpha")));
        Assert.Null(registry.RepliesTo(Harness.MakeTrigger("1", trigger => trigger.Source = "beta")));

        var declarations = registry.Declarations();
        var declaration = Assert.Single(declarations);
        Assert.Equal("alpha", declaration.Kind);
        Assert.Equal("ALPHA_X", declaration.Variables.Single().Key);
        var environments = registry.Environments();
        var environment = Assert.Single(environments);
        Assert.Equal("alpha", environment.Kind.Kind);
        Assert.Equal("on", environment.Config["flag"]!.GetValue<string>());
        Assert.Empty(offRegistry.Environments());

        var trigger = Harness.MakeTrigger("1", item => item.Source = "alpha");
        var context = registry.ThreadContextFor(trigger)!;
        Assert.Equal("msg-1", context.MessageId);
        var page = await context.Read(UnusedCommands(), "thread", null);
        Assert.Equal("m1", page.Messages[0].Id);
        Assert.Equal("on", page.Messages[0].Text);
        Assert.Equal("c2", page.Next);
        Assert.Empty(context.Images("no images"));
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            context.Image(null, UnusedCommands(), new ContextMessageRef { Id = "m1" }, "k", "/tmp", CancellationToken.None));
        Assert.Null(registry.ThreadContextFor(Harness.MakeTrigger("1", item => item.Source = "beta")));
    }
}

public class SourceHealthAndPollTests
{
    private sealed class FakeSourceState : ISourceState
    {
        public T? Get<T>(string key) => default;
        public void Set<T>(string key, T value) { }
        public void Delete(string key) { }
        public IReadOnlyList<string> Keys(string prefix) => Array.Empty<string>();
    }

    private sealed class FakeSourceTickets : ISourceTickets
    {
        public Dictionary<string, Ticket> Tickets { get; } = new();
        public Ticket? Get(string id) => Tickets.TryGetValue(id, out var ticket) ? ticket : null;
        public List<Ticket> Open() => Tickets.Values.Where(Model.LiveTicket).ToList();
        public void BindThread(string id, ThreadRef thread, bool own) { }
        public void ThreadClosed(ThreadRef thread, string outcome, string at) { }
    }

    private sealed class FakeSourceThreads : ISourceThreads
    {
        public List<Thread> Listed { get; } = new();
        public List<(string Key, IReadOnlyDictionary<string, JsonNode?> Patch)> Patches { get; } = new();
        public Thread? Get(string key) => Listed.FirstOrDefault(thread => thread.Key == key);
        public List<Thread> Subscribed(string source) => Listed.ToList();
        public void Describe(string key, ThreadDescription description) { }
        public void Patch(string key, IReadOnlyDictionary<string, JsonNode?> meta) => Patches.Add((key, meta));
    }

    private sealed class FakeSourceContext : ISourceContext
    {
        public Deployment Deployment { get; } = new();
        public Commands Commands { get; set; } = new(() => throw new InvalidOperationException(), new Dictionary<string, string?>(), CancellationToken.None);
        public Task Ready => Task.CompletedTask;
        public bool Configured() => true;
        public SetupProblem? Problem => null;
        public JsonObject? Config(string kind) => null;
        public Task<string> Receive(Trigger trigger) => Task.FromResult("stored");
        public T Atomic<T>(Func<T> work) => work();
        public ISourceState State { get; } = new FakeSourceState();
        public FakeSourceThreads ThreadStore { get; } = new FakeSourceThreads();
        public FakeSourceTickets TicketStore { get; } = new FakeSourceTickets();
        public ISourceThreads Threads => ThreadStore;
        public ISourceTickets Tickets => TicketStore;
        public ISourceTriggers Triggers { get; set; } = null!;
        public void Notify(OutboundMessage message) { }
        public void Report(string entry, Health health) { }
    }

    private static Thread ThreadOf(string key, string createdAt, string? lastAt, params string[] subscriptions) => new()
    {
        Key = key,
        Ref = new ThreadRef("chat", key),
        CreatedAt = createdAt,
        LastAt = lastAt,
        Subscriptions = subscriptions.ToList(),
        Pending = new List<string>(),
        Correlated = new List<string>(),
        Meta = new JsonObject(),
    };

    [Fact]
    public void HealthTemplatesFillValuesAndKeepCodes()
    {
        var health = SourceHealth.Make("error", "pollFailures", new Dictionary<string, string> { ["count"] = "3", ["error"] = "boom" });
        Assert.Equal("error", health.State);
        Assert.Equal("3 consecutive failed polls; last: boom", health.Detail);
        Assert.Equal("pollFailures", health.Code);
        Assert.Equal("3", health.Values!["count"]);
        var off = SourceHealth.Make("paused", "sourceOff");
        Assert.Equal("Off", off.Detail);
        Assert.Null(off.Values);
        Assert.Throws<InvalidOperationException>(() => SourceHealth.Make("ready", "nope"));
    }

    [Fact]
    public void PolledUsesLiveTicketsActivityAndTheHorizon()
    {
        var ctx = new FakeSourceContext();
        var now = (long)JsDate.Parse("2026-09-23T00:00:00.000Z")!.Value;
        var live = new Ticket { Id = "live", Ended = null };
        ctx.TicketStore.Tickets["live"] = live;
        var liveThread = ThreadOf("chat:t1", "2020-01-01T00:00:00Z", null, "live");
        Assert.True(SourcePoll.Polled(ctx, liveThread, now));
        var endedThread = ThreadOf("chat:t2", "2020-01-01T00:00:00Z", null, "ended");
        ctx.TicketStore.Tickets["ended"] = new Ticket { Id = "ended", Ended = new TicketEnded { At = "2020-01-02T00:00:00Z", By = "executor", Outcome = "completed" } };
        Assert.False(SourcePoll.Polled(ctx, endedThread, now));
        var recent = ThreadOf("chat:t3", "2020-01-01T00:00:00Z", "2026-09-10T00:00:00Z");
        Assert.True(SourcePoll.Polled(ctx, recent, now));
        var endedRecently = ThreadOf("chat:t4", "2020-01-01T00:00:00Z", null, "recent-ended");
        ctx.TicketStore.Tickets["recent-ended"] = new Ticket { Id = "recent-ended", Ended = new TicketEnded { At = "2026-09-10T00:00:00Z", By = "executor", Outcome = "completed" } };
        Assert.True(SourcePoll.Polled(ctx, endedRecently, now));
        var never = ThreadOf("chat:t5", "not a date", null);
        Assert.False(SourcePoll.Polled(ctx, never, now));
    }

    [Fact]
    public async Task PollThreadsPatchesErrorsAndClearsThemOnSuccess()
    {
        var ctx = new FakeSourceContext();
        var threads = ctx.ThreadStore;
        ctx.TicketStore.Tickets["live"] = new Ticket { Id = "live", Ended = null };
        threads.Listed.Add(ThreadOf("chat:t1", "2020-01-01T00:00:00Z", null, "live"));
        threads.Listed.Add(ThreadOf("chat:t2", "2020-01-01T00:00:00Z", null));
        var polledKeys = new List<string>();
        await SourcePoll.PollThreadsAsync(ctx, "chat", () => false, thread =>
        {
            polledKeys.Add(thread.Key);
            if (polledKeys.Count == 1) throw new InvalidOperationException("offline");
            return Task.CompletedTask;
        });
        Assert.Equal(new[] { "chat:t1" }, polledKeys);
        var failure = Assert.Single(threads.Patches);
        Assert.Equal("chat:t1", failure.Key);
        Assert.Contains("offline", failure.Patch["pollError"]!.GetValue<string>());
        threads.Patches.Clear();
        await SourcePoll.PollThreadsAsync(ctx, "chat", () => false, _ => Task.CompletedTask);
        var success = Assert.Single(threads.Patches);
        Assert.True(success.Patch.ContainsKey("pollError"));
        Assert.Null(success.Patch["pollError"]);
        threads.Patches.Clear();
        var stop = false;
        await SourcePoll.PollThreadsAsync(ctx, "chat", () => stop, _ =>
        {
            stop = true;
            throw new InvalidOperationException("stopped");
        });
        Assert.Empty(threads.Patches);
    }

    [Fact]
    public async Task CursorAndPauseHelpersFollowTheContract()
    {
        Assert.Equal("2026-09-23T00:00:00.000Z", SourcePoll.CursorAt("2026-09-23T00:00:05.000Z"));
        Assert.Throws<InvalidOperationException>(() => SourcePoll.CursorAt("not a date"));
        await SourcePoll.PauseAsync(1, new CancellationToken(canceled: true));
        await SourcePoll.PauseAsync(1, CancellationToken.None);
        using var source = new CancellationTokenSource();
        source.Cancel();
        await SourcePoll.PauseAsync(10_000, source.Token);
    }

    [Fact]
    public void ThreadWindowSelectsFirstFiveAndNeighbours()
    {
        var messages = Enumerable.Range(1, 20).Select(index => new ContextMessage
        {
            Id = "m" + index,
            From = "alice",
            At = "at",
            Text = "text " + index,
        }).ToList();
        var window = AdmissionContexts.ThreadWindow(messages, "m10");
        Assert.True(window.SourceFound);
        Assert.Equal(20, window.LoadedMessages);
        Assert.Equal(15, window.Entries.Count);
        Assert.Equal(1, window.Entries[0].Position);
        Assert.Equal(0, window.Entries[0].OmittedBefore);
        Assert.Equal(20 - 15 + 0, window.OmittedAfter);
        var missing = AdmissionContexts.ThreadWindow(messages, "missing");
        Assert.False(missing.SourceFound);
        Assert.Equal(5, missing.Entries.Count);
        Assert.Equal(15, missing.OmittedAfter);
    }

    [Fact]
    public async Task AdmissionContextReadsPagesDedupesAndRejectsRepeatedCursors()
    {
        var calls = new List<string?>();
        var pages = new Queue<ContextPart>(new[]
        {
            new ContextPart
            {
                Messages = new List<ContextMessage> { new() { Id = "m1" }, new() { Id = "m2" } },
                Next = "c2",
                Status = "chat_neighbours",
            },
            new ContextPart
            {
                Messages = new List<ContextMessage> { new() { Id = "m2" }, new() { Id = "m3" } },
                Next = null,
            },
        });
        var context = new TriggerContext
        {
            MessageId = "m3",
            Read = (commands, part, cursor) =>
            {
                calls.Add(cursor);
                return Task.FromResult(pages.Dequeue());
            },
        };
        var result = await AdmissionContexts.ReadAsync(context, new Commands(() => throw new InvalidOperationException(),
            new Dictionary<string, string?>(), CancellationToken.None), 5);
        Assert.Equal(new[] { "m1", "m2", "m3" }, result.Messages.Select(message => message.Id));
        Assert.True(result.Complete);
        Assert.Null(result.Next);
        Assert.Equal("chat_neighbours", result.Status);
        Assert.True(result.Window.SourceFound);
        Assert.Equal(new string?[] { null, "c2" }, calls);

        var repeats = new TriggerContext
        {
            MessageId = "m1",
            Read = (commands, part, cursor) => Task.FromResult(new ContextPart
            {
                Messages = new List<ContextMessage> { new() { Id = "m1" } },
                Next = "c2",
            }),
        };
        await Assert.ThrowsAsync<InvalidOperationException>(() => AdmissionContexts.ReadAsync(repeats,
            new Commands(() => throw new InvalidOperationException(), new Dictionary<string, string?>(), CancellationToken.None), 5));

        var single = new TriggerContext
        {
            MessageId = "m1",
            Read = (commands, part, cursor) => Task.FromResult(new ContextPart
            {
                Messages = new List<ContextMessage> { new() { Id = "m1" } },
                Next = "more",
            }),
        };
        var limited = await AdmissionContexts.ReadAsync(single,
            new Commands(() => throw new InvalidOperationException(), new Dictionary<string, string?>(), CancellationToken.None), 1);
        Assert.False(limited.Complete);
        Assert.Equal("more", limited.Next);
    }
}

public class PanelImagesTests
{
    private static byte[] PngBytes()
    {
        var bytes = new byte[33];
        new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 }.CopyTo(bytes, 0);
        Encoding.ASCII.GetBytes("IHDR").CopyTo(bytes, 12);
        bytes[19] = 1;
        bytes[23] = 1;
        return bytes;
    }

    private static JsonObject ImagePart(string base64, string mediaType = "image/png", string? name = null, string? dataUrl = null)
    {
        var part = new JsonObject
        {
            ["type"] = "image",
            ["mediaType"] = mediaType,
            ["data"] = dataUrl ?? base64,
        };
        if (name is not null) part["name"] = name;
        return part;
    }

    [Fact]
    public void PanelContentValidatesShapeBase64AndImageFormat()
    {
        var png = PngBytes();
        var base64 = Convert.ToBase64String(png);
        var result = PanelImages.PanelContent(new JsonObject
        {
            ["content"] = new JsonArray
            {
                new JsonObject { ["type"] = "text", ["text"] = "  hi  " },
                ImagePart(base64, name: "a/b\\c\u0001.png"),
            },
        });
        Assert.Equal("hi", result.Text);
        Assert.Equal(2, result.Content.Count);
        Assert.Equal("text", result.Content[0].Type);
        Assert.Equal("hi", result.Content[0].Text);
        Assert.Equal("image", result.Content[1].Type);
        Assert.Equal("abc.png", result.Content[1].Name);
        Assert.Equal(base64, result.Content[1].Data);

        var textOnly = PanelImages.PanelContent(new JsonObject { ["text"] = "  hello  " });
        Assert.Equal("hello", textOnly.Text);
        Assert.Single(textOnly.Content);
        Assert.Equal("text", textOnly.Content[0].Type);
        Assert.Equal("hello", textOnly.Content[0].Text);

        var imageOnly = PanelImages.PanelContent(new JsonObject { ["content"] = new JsonArray(ImagePart(base64)) });
        Assert.Equal("[image]", imageOnly.Text);
        Assert.Equal(2, imageOnly.Content.Count);
        Assert.Equal("[image]", imageOnly.Content[0].Text);

        var dataUrl = PanelImages.PanelContent(new JsonObject
        {
            ["content"] = new JsonArray(ImagePart(base64, dataUrl: "data:image/png;base64," + base64)),
        });
        Assert.Equal("image", dataUrl.Content.Single(part => part.Type == "image").Type);

        Assert.Throws<InvalidOperationException>(() => PanelImages.PanelContent(new JsonObject { ["content"] = "nope" }));
        Assert.Throws<InvalidOperationException>(() => PanelImages.PanelContent(new JsonObject { ["text"] = 5 }));
        Assert.Throws<InvalidOperationException>(() => PanelImages.PanelContent(new JsonObject()));
        Assert.Throws<InvalidOperationException>(() => PanelImages.PanelContent(new JsonObject { ["content"] = new JsonArray(ImagePart(base64, mediaType: "image/bmp")) }));
        Assert.Throws<InvalidOperationException>(() => PanelImages.PanelContent(new JsonObject
        {
            ["content"] = new JsonArray(ImagePart(base64, dataUrl: "data:image/jpeg;base64," + base64)),
        }));
        var nonCanonical = Assert.Throws<InvalidOperationException>(() => PanelImages.PanelContent(new JsonObject
        {
            ["content"] = new JsonArray(ImagePart("AB==")),
        }));
        Assert.Contains("canonical", nonCanonical.Message);
        var wrongBytes = Assert.Throws<InvalidOperationException>(() => PanelImages.PanelContent(new JsonObject
        {
            ["content"] = new JsonArray(ImagePart(Convert.ToBase64String(Encoding.ASCII.GetBytes("hello")))),
        }));
        Assert.Contains("do not match", wrongBytes.Message);
        var tooMany = new JsonArray();
        for (var index = 0; index < 9; index++) tooMany.Add(ImagePart(base64));
        var manyError = Assert.Throws<InvalidOperationException>(() => PanelImages.PanelContent(new JsonObject { ["content"] = tooMany }));
        Assert.Contains("at most 8 images", manyError.Message);
    }

    [Fact]
    public async Task StoresReadsAndWiresPanelImagesWithIntegrityChecks()
    {
        using var temp = new TempDir();
        var png = PngBytes();
        var base64 = Convert.ToBase64String(png);
        var content = PanelImages.PanelContent(new JsonObject
        {
            ["text"] = "cover",
            ["content"] = new JsonArray(ImagePart(base64, name: "cover.png")),
        }).Content;
        var stored = await PanelImages.StorePanelContentAsync(temp.FullName, content);
        Assert.Equal("text", stored[0].Type);
        Assert.Equal("cover", stored[0].Text);
        var imagePart = stored.Single(part => part.Type == "image");
        var image = imagePart.Image!;
        Assert.True(image.Id.Length == 64);
        Assert.Equal(33, image.Bytes);
        Assert.Equal("cover.png", image.Name);
        Assert.Equal("image/png", image.MediaType);
        Assert.True(File.Exists(image.Path));
        Assert.True(Path.GetDirectoryName(image.Path)!.EndsWith("panel-images"));
        var bytes = await PanelImages.ReadPanelImageAsync(image);
        Assert.Equal(png, bytes);
        // Storing the same content again verifies the existing immutable file instead of failing.
        var again = await PanelImages.StorePanelContentAsync(temp.FullName, content);
        Assert.Equal(image.Path, again.Single(part => part.Type == "image").Image!.Path);
        var wire = await PanelImages.PanelWireContentAsync(stored);
        var wireImage = wire.Single(part => part.Type == "image");
        Assert.Equal(base64, wireImage.Data);
        Assert.Equal("image/png", wireImage.MediaType);
        Assert.Equal("cover.png", wireImage.Name);
        var triggers = new List<Trigger>
        {
            Harness.MakeTrigger("1", trigger =>
            {
                trigger.Source = "panel";
                trigger.Meta = new JsonObject { ["images"] = new JsonArray(JsonNode.Parse(StoreJson.Serialize(image))) };
            }),
            Harness.MakeTrigger("2", trigger =>
            {
                trigger.Source = "panel";
                trigger.Meta = new JsonObject { ["images"] = new JsonArray(JsonNode.Parse(StoreJson.Serialize(image))) };
            }),
            Harness.MakeTrigger("3", trigger => trigger.Source = "chat"),
        };
        var images = PanelImages.ImagesOf(triggers);
        Assert.Single(images);
        Assert.Equal(image.Id, images[0].Id);
        // A tampered file fails its integrity check.
        await File.WriteAllBytesAsync(image.Path, new byte[] { 1, 2, 3 });
        await Assert.ThrowsAsync<InvalidOperationException>(() => PanelImages.ReadPanelImageAsync(image));
        // Paths outside our content-addressed directory are rejected.
        var escaped = new PanelImage { Id = image.Id, Path = Path.Combine(temp.FullName, image.Id + ".png"), MediaType = "image/png", Bytes = 33 };
        var pathError = await Assert.ThrowsAsync<InvalidOperationException>(() => PanelImages.ReadPanelImageAsync(escaped));
        Assert.Contains("Invalid panel image path", pathError.Message);
        var badRef = new PanelImage { Id = "zz", Path = image.Path, MediaType = "image/png", Bytes = 33 };
        await Assert.ThrowsAsync<InvalidOperationException>(() => PanelImages.ReadPanelImageAsync(badRef));
    }
}

public class ThreadDescribeTests
{
    [Fact]
    public void StoreDescribeThreadUpdatesLabelUrlAndFacts()
    {
        using var temp = new TempDir();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var thread = new Thread
        {
            Key = "chat:t1",
            Ref = new ThreadRef("chat", "t1"),
            CreatedAt = "2026-01-01T00:00:00Z",
            Subscriptions = new List<string>(),
            Pending = new List<string>(),
            Correlated = new List<string>(),
            Meta = new JsonObject
            {
                ["facts"] = new JsonObject { ["old"] = new JsonObject { ["value"] = "x" } },
            },
        };
        store.Threads.Save(thread);
        store.DescribeThread("chat:t1", new ThreadDescription
        {
            Label = "Chat",
            Url = "https://example/chat",
            Facts = new Dictionary<string, JsonNode?>
            {
                ["old"] = null,
                ["issue"] = JsonNode.Parse("""{"value":"#1"}"""),
            },
        });
        var meta = store.Threads.Get("chat:t1")!.Meta;
        Assert.Equal("Chat", meta["label"]!.GetValue<string>());
        Assert.Equal("https://example/chat", meta["url"]!.GetValue<string>());
        var facts = meta["facts"]!.AsObject();
        Assert.False(facts.ContainsKey("old"));
        Assert.Equal("#1", facts["issue"]!["value"]!.GetValue<string>());
        store.DescribeThread("missing", new ThreadDescription { Label = "x" });
        // A thread without facts gains an empty facts object.
        var bare = new Thread
        {
            Key = "chat:t2",
            Ref = new ThreadRef("chat", "t2"),
            CreatedAt = "2026-01-01T00:00:00Z",
            Subscriptions = new List<string>(),
            Pending = new List<string>(),
            Correlated = new List<string>(),
            Meta = new JsonObject(),
        };
        store.Threads.Save(bare);
        store.DescribeThread("chat:t2", new ThreadDescription());
        Assert.NotNull(store.Threads.Get("chat:t2")!.Meta["facts"]);
    }
}
