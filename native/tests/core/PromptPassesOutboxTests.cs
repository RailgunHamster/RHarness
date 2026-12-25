using System.Text.Json.Nodes;
using RHarness.Core;
using Xunit;

namespace RHarness.Core.Tests;

public class PromptTests
{
    private static JsonNode ConfigNode(string communication = "c", string scope = "s", string delivery = "d",
        string skills = "{}", string? overrides = null)
    {
        var overridesPart = overrides is null ? "" : $",\"overrides\":{overrides}";
        return JsonNode.Parse(
            $"{{\"communication\":{StoreJson.Serialize(communication)},\"scope\":{StoreJson.Serialize(scope)},\"delivery\":{StoreJson.Serialize(delivery)},\"skills\":{skills}{overridesPart}}}")!;
    }

    private sealed class FakePromptSessions : IPromptSessions
    {
        public List<Notice> Notifications { get; } = new();
        public List<string> Deliveries { get; } = new();
        public void Notify(string name, JsonObject value, string summary) => Notifications.Add(new Notice(name, value, summary));
        public Task<string> Delivery(string prefix)
        {
            Deliveries.Add(prefix);
            return Task.FromResult("delivered");
        }
    }

    [Fact]
    public void BuiltInPartsAndPackagedTextsLoad()
    {
        var parts = Prompts.BuiltInParts();
        Assert.True(parts.ContainsKey("runtime/shared"));
        Assert.Equal(new[] { "{variables}" }, parts["runtime/environment"].Placeholders);
        Assert.Equal(new[] { "{version}", "{mode}", "{rules}" }, parts["runtime/policy"].Placeholders);
        Assert.Equal(new[] { "{version}", "{mode}" }, parts["runtime/policy/none"].Placeholders);
        Assert.Contains("## subscriptions", parts["runtime/subscriptions"].Text);
        Assert.Contains("## CLI usage", parts["skill/github"].Text);
        Assert.Contains("## CLI usage", parts["skill/feishu"].Text);
        Assert.Null(Prompts.BuiltInPart("runtime/missing"));
        Assert.False(string.IsNullOrWhiteSpace(PromptContext.TeamDefaults.Communication));
        Assert.False(string.IsNullOrWhiteSpace(PromptContext.MainAdmissionPolicy));
        Assert.Contains("\n", PromptContext.HandoffPolicy("orchestrator"));
        var skill = SkillFiles.LoadSkill("github");
        Assert.False(string.IsNullOrWhiteSpace(skill.Name));
        Assert.False(string.IsNullOrWhiteSpace(skill.Content));
        Assert.False(string.IsNullOrWhiteSpace(SkillFiles.PromptFile("team/scope")));
        Assert.Equal("it changes fewer than 20 lines (additions plus deletions);", PromptContext.AutoMergeThreshold(20));
    }

    [Fact]
    public void TranscriptEntryKeepsMessagesAndDropsReasoningBlocks()
    {
        var user = JsonNode.Parse("""
            {"type":"user/message","data":{"role":"user","content":[{"type":"text","text":"hi"},{"type":"reasoning","text":"hidden"}]}}
            """);
        var entry = PromptContext.TranscriptEntry(user)!;
        Assert.Equal("user/message", entry["type"]!.GetValue<string>());
        Assert.Equal("user", entry["message"]!["role"]!.GetValue<string>());
        Assert.Single(entry["message"]!["content"]!.AsArray());
        var assistant = JsonNode.Parse("""
            {"type":"assistant/message","data":{"message":{"role":"assistant","content":[{"type":"reasoning"},{"type":"text","text":"ok"}]}}}
            """);
        var assistantEntry = PromptContext.TranscriptEntry(assistant)!;
        Assert.Equal("assistant", assistantEntry["message"]!["role"]!.GetValue<string>());
        Assert.Single(assistantEntry["message"]!["content"]!.AsArray());
        Assert.Null(PromptContext.TranscriptEntry(JsonNode.Parse("""{"type":"usage","data":{}}""")));
    }

    [Fact]
    public void PolicySectionFillsVersionModeAndEnabledRules()
    {
        var settings = new Settings
        {
            Eval = new EvalConfig { Mode = "auto" },
            Policy = new PolicyConfig
            {
                Rules = new List<RuleEntry>
                {
                    new() { Id = "r1", Name = "Hello\nWorld", Enabled = true, Instruction = "Do\nthis" },
                    new() { Id = "r2", Name = "Off", Enabled = false, Instruction = "no" },
                },
            },
        };
        var section = Prompts.PolicySection(settings, Prompts.DefaultPrompts());
        Assert.Equal("runtime/policy", section.Key);
        Assert.Contains($"Policy version {PolicyRules.PolicyVersion(settings)}; accept mode auto.", section.Text);
        Assert.Contains("- Hello World (r1): Do this", section.Text);
        Assert.DoesNotContain("(r2)", section.Text);
        settings.Policy.Rules = new List<RuleEntry>
        {
            new() { Id = "r2", Name = "Off", Enabled = false, Instruction = "no" },
        };
        var none = Prompts.PolicySection(settings);
        Assert.Equal("runtime/policy/none", none.Key);
        Assert.Contains("No rule is enabled", none.Text);
        Assert.Contains("accept mode auto.", none.Text);
    }

    [Fact]
    public void ComposesPromptSectionsInOrderWithEnvironmentAndPolicy()
    {
        var config = Prompts.DefaultPrompts();
        config.Communication = "Say hi";
        var variables = new List<Variable>
        {
            new()
            {
                Key = "DSH_SUPERAGENT_TICKET",
                Value = "t\"1",
                Description = new LocalizedText { En = "The ticket id" },
                Owner = "executor",
            },
        };
        var environment = Prompts.EnvironmentSection(config, variables);
        Assert.Contains("- DSH_SUPERAGENT_TICKET = \"t\\\"1\": The ticket id.", environment);
        Assert.Equal("Execution environment: dsh-superagent is waiting for setup; the management panel names what is missing.",
            Prompts.EnvironmentSection(config, null));
        var policy = new PromptPolicySection { Key = "runtime/policy", Text = "POLICY-TEXT" };
        var orchestrator = Prompts.ComposePrompt(config, "orchestrator", environment, policy);
        Assert.Contains("## Communication\nSay hi", orchestrator);
        Assert.EndsWith(environment + "\n\nPOLICY-TEXT", orchestrator);
        Assert.Contains(PromptContext.MainAdmissionPolicy, orchestrator);
        Assert.StartsWith(PromptContext.SharedPrompt, orchestrator);
        var worker = Prompts.ComposePrompt(config, "worker", environment);
        Assert.DoesNotContain(PromptContext.MainAdmissionPolicy, worker);
        Assert.EndsWith(environment, worker);
        Assert.StartsWith(PromptContext.SharedPrompt, worker);
        var parts = Prompts.PromptParts(config, "orchestrator", environment, policy);
        Assert.Contains(parts, part => part is { Name: "runtime/policy", Kind: "generated", Text: "POLICY-TEXT" });
        Assert.Contains(parts, part => part is { Name: "communication", Kind: "team", Heading: "## Communication" });
        var workerParts = Prompts.PromptParts(config, "worker");
        Assert.DoesNotContain(workerParts, part => part.Name == "runtime/admission");
        Assert.DoesNotContain(workerParts, part => part.Name == "runtime/policy");
        var emptyTeam = Prompts.DefaultPrompts();
        emptyTeam.Communication = "";
        emptyTeam.Scope = "";
        emptyTeam.Delivery = "";
        Assert.DoesNotContain(Prompts.PromptParts(emptyTeam, "worker"), part => part.Kind == "team");
    }

    [Fact]
    public void ComposesTeamSkillsAndSourceSkills()
    {
        var config = Prompts.DefaultPrompts();
        config.Skills["mine"] = "my skill";
        Assert.Equal("my skill", Prompts.ComposeSkill(config, "mine"));
        Assert.Equal("", Prompts.ComposeSkill(config, "absent"));
        var parts = Prompts.BuiltInParts();
        Assert.Equal(parts["skill/feishu"].Text, Prompts.ComposeSkill(config, "feishu"));
        Assert.Equal(parts["skill/github"].Text, Prompts.ComposeSkill(config, "github"));
        var overrideConfig = Prompts.DefaultPrompts();
        overrideConfig.Overrides = new Dictionary<string, PromptOverrideConfig>
        {
            ["skill/github"] = new() { Text = "custom github", Base = "b" },
        };
        Assert.Equal("custom github", Prompts.ComposeSkill(overrideConfig, "github"));
    }

    [Fact]
    public void ValidateNormalizesOverridesAndRejectsBadConfigurations()
    {
        using var temp = new TempDir();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var prompts = new Prompts(store, () => 100_000, () => null, () => false);
        Assert.Null(prompts.Validate(ConfigNode()).Overrides);
        var withOverride = prompts.Validate(ConfigNode(overrides: "{\"runtime/subscriptions\":{\"text\":\"Custom subscriptions\"}}"));
        Assert.Equal("Custom subscriptions", withOverride.Overrides!["runtime/subscriptions"].Text);
        Assert.Equal(Prompts.BuiltInBase(Prompts.BuiltInParts()["runtime/subscriptions"].Text),
            withOverride.Overrides["runtime/subscriptions"].Base);
        var builtInText = StoreJson.Serialize(Prompts.BuiltInParts()["runtime/subscriptions"].Text);
        var sameAsBuiltIn = prompts.Validate(ConfigNode(overrides: $"{{\"runtime/subscriptions\":{{\"text\":{builtInText}}}}}"));
        Assert.Null(sameAsBuiltIn.Overrides);
        var unknown = Assert.Throws<UserError>(() => prompts.Validate(ConfigNode(overrides: "{\"nope/x\":{\"text\":\"hi\"}}")));
        Assert.Equal("unknownPromptPart", unknown.Code);
        var empty = Assert.Throws<UserError>(() => prompts.Validate(ConfigNode(overrides: "{\"runtime/subscriptions\":{\"text\":\"   \"}}")));
        Assert.Equal("promptPartEmpty", empty.Code);
        var missing = Assert.Throws<UserError>(() => prompts.Validate(ConfigNode(overrides: "{\"runtime/policy\":{\"text\":\"hello\"}}")));
        Assert.Equal("promptPlaceholders", missing.Code);
        Assert.Contains("{version}", missing.Values["placeholders"]);
        Assert.Throws<FormatException>(() => prompts.Validate(ConfigNode(skills: "{\"feishu\":\"x\"}")));
        Assert.Throws<FormatException>(() => prompts.Validate(ConfigNode(skills: "{\"Bad\":\"x\"}")));
        Assert.Throws<FormatException>(() => prompts.Validate(ConfigNode(overrides: "{\"runtime/subscriptions\":{\"text\":\"x\",\"other\":1}}")));
        Assert.Throws<FormatException>(() => prompts.Validate(ConfigNode(skills: "{\"a\":1}")));
        var extra = JsonNode.Parse("""{"communication":"c","scope":"s","delivery":"d","skills":{},"extra":1}""")!;
        Assert.Throws<FormatException>(() => prompts.Validate(extra));
        var limited = new Prompts(store, () => 5, () => null, () => false);
        var tooLong = Assert.Throws<UserError>(() => limited.Validate(ConfigNode()));
        Assert.Equal("promptTooLong", tooLong.Code);
    }

    [Fact]
    public void ValidateDropsRemovedPartOnlyWhenSavedVersionHoldsIt()
    {
        using var temp = new TempDir();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var prompts = new Prompts(store, () => 100_000, () => null, () => false);
        store.Set(Kv.Prompts.Version(1), new PromptVersion
        {
            Revision = 1,
            PreviousRevision = 0,
            SavedAt = "at",
            Source = "panel",
            Config = new PromptConfig
            {
                Communication = "c",
                Scope = "s",
                Delivery = "d",
                Skills = new Dictionary<string, string>(),
                Overrides = new Dictionary<string, PromptOverrideConfig>
                {
                    ["gone/part"] = new() { Text = "kept text", Base = "b" },
                },
            },
        });
        store.Set(Kv.Prompts.Revision, 1);
        var kept = prompts.Validate(ConfigNode(overrides: "{\"gone/part\":{\"text\":\"kept text\"}}"));
        Assert.Null(kept.Overrides);
        var other = Assert.Throws<UserError>(() => prompts.Validate(ConfigNode(overrides: "{\"still/gone\":{\"text\":\"x\"}}")));
        Assert.Equal("unknownPromptPart", other.Code);
        var changes = prompts.DefaultChanged(new PromptConfig
        {
            Communication = "c",
            Scope = "s",
            Delivery = "d",
            Skills = new Dictionary<string, string>(),
            Overrides = new Dictionary<string, PromptOverrideConfig> { ["gone/part"] = new() { Text = "kept text", Base = "b" } },
        });
        var change = Assert.Single(changes);
        Assert.True(change.Removed);
        Assert.Equal("gone/part", change.Part);
        Assert.Equal("b", change.Base);
    }

    [Fact]
    public void SavesRevisionsKeepsBuiltInBasesAndComputesHistory()
    {
        using var temp = new TempDir();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var prompts = new Prompts(store, () => 100_000, () => null, () => false);
        Assert.Equal(0, prompts.Current().Revision);
        Assert.Equal("defaults", prompts.Current().Source);
        var first = prompts.Save(ConfigNode("c1"), 0, "panel");
        Assert.Equal(1, first.Revision);
        Assert.Equal(0, first.PreviousRevision);
        Assert.Equal("panel", first.Source);
        Assert.False(string.IsNullOrEmpty(first.SavedAt));
        Assert.Equal("c1", prompts.Current().Config.Communication);
        Assert.Equal(0, prompts.Version(0).Revision);
        Assert.Equal("defaults", prompts.Version(0).Source);
        var conflict = Assert.Throws<PromptConflict>(() => prompts.Save(ConfigNode("c2"), 0, "panel"));
        Assert.Contains("Prompt version changed to 1", conflict.Message);
        var second = prompts.Save(ConfigNode("c2"), 1, "tool");
        Assert.Equal(2, second.Revision);
        Assert.Equal(1, second.PreviousRevision);
        var unknown = Assert.Throws<UserError>(() => prompts.Version(99));
        Assert.Equal("unknownPromptRevision", unknown.Code);
        var history = prompts.History(0, 20);
        Assert.Equal(new[] { 2, 1, 0 }, history.Revisions.Select(entry => entry.Revision));
        Assert.Null(history.NextOffset);
        Assert.Equal(new[] { "communication" }, history.Revisions[0].Changed);
        Assert.Equal(new[] { "communication", "scope", "delivery" }, history.Revisions[1].Changed);
        Assert.Empty(history.Revisions[2].Changed);
        var page = prompts.History(0, 1);
        Assert.Equal(new[] { 2 }, page.Revisions.Select(entry => entry.Revision));
        Assert.Equal(1, page.NextOffset);
        var last = prompts.History(2, 1);
        Assert.Equal(new[] { 0 }, last.Revisions.Select(entry => entry.Revision));
        Assert.Null(last.NextOffset);
        Assert.Empty(prompts.History(5, 1).Revisions);
    }

    [Fact]
    public void OverrideBaseRecordsBuiltInTextAndDefaultChangesReportUpgrades()
    {
        using var temp = new TempDir();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var prompts = new Prompts(store, () => 100_000, () => null, () => false);
        var builtInText = Prompts.BuiltInParts()["runtime/subscriptions"].Text;
        var saved = prompts.Save(ConfigNode(overrides: "{\"runtime/subscriptions\":{\"text\":\"Custom\"}}"), 0, "panel");
        var @base = saved.Config.Overrides!["runtime/subscriptions"].Base!;
        Assert.Equal(Prompts.BuiltInBase(builtInText), @base);
        Assert.True(store.TryGet<string>(Kv.Prompts.BuiltIn(@base), out var kept));
        Assert.Equal(builtInText, kept);
        Assert.Empty(prompts.DefaultChanged(saved.Config));
        store.Set(Kv.Prompts.BuiltIn("oldbase"), "old built-in");
        var config = new PromptConfig
        {
            Communication = "",
            Scope = "",
            Delivery = "",
            Skills = new Dictionary<string, string>(),
            Overrides = new Dictionary<string, PromptOverrideConfig>
            {
                ["runtime/subscriptions"] = new() { Text = "Custom", Base = "oldbase" },
                ["gone/part"] = new() { Text = "x", Base = "gonebase" },
            },
        };
        var changes = prompts.DefaultChanged(config);
        var subscription = changes.Single(change => change.Part == "runtime/subscriptions");
        Assert.Equal("oldbase", subscription.Base);
        Assert.Equal("old built-in", subscription.Previous);
        Assert.False(subscription.Removed);
        var gone = changes.Single(change => change.Part == "gone/part");
        Assert.True(gone.Removed);
        Assert.Equal("gonebase", gone.Base);
    }

    [Fact]
    public async Task PreviewComposesBothRolesAndSavePromptsNotifiesOutsideToolCalls()
    {
        using var temp = new TempDir();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var prompts = new Prompts(store, () => 100_000, () => new List<Variable>(), () => false);
        var sessions = new FakePromptSessions();
        var configNode = ConfigNode(skills: "{\"mine\":\"skill body\"}");
        var preview = prompts.Preview(configNode);
        Assert.False(string.IsNullOrWhiteSpace(preview.Orchestrator));
        Assert.False(string.IsNullOrWhiteSpace(preview.Worker));
        Assert.Equal("skill body", preview.Skills["mine"]);
        Assert.Contains("github", preview.Skills.Keys);
        Assert.DoesNotContain("feishu", preview.Skills.Keys);
        Assert.NotEmpty(preview.Parts.Orchestrator);
        Assert.NotEmpty(preview.Parts.Worker);
        Assert.False(string.IsNullOrWhiteSpace(preview.Scope));
        var result = await PromptSaves.SavePromptsAsync(store, prompts, sessions, configNode, 0, "panel");
        Assert.Equal(1, result.Revision);
        Assert.Equal("next-request", result.Effect);
        Assert.Equal("delivered", result.ContextDelivery);
        var notification = Assert.Single(sessions.Notifications);
        Assert.Equal("prompts", notification.Name);
        Assert.Equal(1, notification.Value["prompt_config_saved"]!.GetValue<int>());
        Assert.Equal(new[] { "prompts" }, sessions.Deliveries);
        var toolResult = await PromptSaves.SavePromptsAsync(store, prompts, sessions, ConfigNode("c2"), 1, "tool");
        Assert.Equal(2, toolResult.Revision);
        Assert.Single(sessions.Notifications);
    }
}

public class PassesTests
{
    private sealed class PassesHostStub : IPassesHost
    {
        public Engine Engine { get; init; } = null!;
        public Effects Effects { get; init; } = null!;
        public IHealthEntry Health { get; init; } = null!;
        public CancellationToken Lifetime { get; init; }
        public bool ConfiguredFlag { get; init; } = true;
        public bool ClosingFlag { get; set; }
        public bool Configured() => ConfiguredFlag;
        public bool Closing() => ClosingFlag;
    }

    [Fact]
    public async Task ReceivesTriggersPumpsEvaluationsAndRejectsWhileClosing()
    {
        using var temp = new TempDir();
        var harness = new Harness();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var board = new HealthBoard();
        var effects = new Effects(store, board);
        var health = board.Claim("runtime", new Health { State = "starting", Detail = "boot" });
        var host = new PassesHostStub
        {
            Engine = harness.Engine,
            Effects = effects,
            Health = health,
        };
        var passes = new Passes(host);
        Assert.Equal("stored", passes.Receive(Harness.MakeTrigger("1")));
        await passes.IdleAsync();
        Assert.Single(harness.Assessor.Requests);
        Assert.Equal("starting", health.Get()!.State);
        health.Set(new Health { State = "error", Detail = "old" });
        Assert.Equal("stored", passes.Receive(Harness.MakeTrigger("3")));
        await passes.IdleAsync();
        Assert.Equal("ready", health.Get()!.State);
        Assert.Equal("duplicate", passes.Receive(Harness.MakeTrigger("1")));
        host.ClosingFlag = true;
        var error = Assert.Throws<InvalidOperationException>(() => passes.Receive(Harness.MakeTrigger("2")));
        Assert.Equal("Orchestrator is stopping", error.Message);
        await passes.StopAsync();
    }

    [Fact]
    public async Task PumpWaitsWhileUnconfigured()
    {
        using var temp = new TempDir();
        var harness = new Harness();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var board = new HealthBoard();
        var effects = new Effects(store, board);
        var host = new PassesHostStub
        {
            Engine = harness.Engine,
            Effects = effects,
            Health = board.Claim("runtime"),
            ConfiguredFlag = false,
        };
        var passes = new Passes(host);
        Assert.Equal("stored", passes.Receive(Harness.MakeTrigger("1")));
        await passes.IdleAsync();
        Assert.Empty(harness.Assessor.Requests);
        await passes.PumpAsync();
        Assert.Empty(harness.Assessor.Requests);
        await passes.StopAsync();
        // A closed stop waits for running passes and the timer never starts again.
        await passes.StopAsync();
        passes.Start();
        await passes.StopAsync();
    }
}

public class OutboxTests
{
    private sealed class FakeOutboxSources : IOutboxSources
    {
        public Func<string, bool> Enabled { get; set; } = _ => true;
        public Func<ChannelRef, bool> Allowed { get; set; } = _ => true;
        public Func<OutboundMessage, Task<string>> SendFn { get; set; } = _ => Task.FromResult("sent");
        public List<OutboundMessage> Sent { get; } = new();
        public bool InstanceEnabled(string source) => Enabled(source);
        public bool ChannelAllowed(ChannelRef channel) => Allowed(channel);
        public Task<string> Send(OutboundMessage message, Commands commands, object? state)
        {
            Sent.Add(message);
            return SendFn(message);
        }
    }

    private static Commands UnusedCommands() => new(() => throw new InvalidOperationException("unused"),
        new Dictionary<string, string?>(), CancellationToken.None);

    private static ChannelRef ChannelOf(string source, string thread, string message)
        => new() { Source = source, Thread = thread, Address = new Dictionary<string, string> { ["message"] = message } };

    [Fact]
    public async Task SendsOnceAndSettlesReceiptWithTheReplyEffect()
    {
        using var temp = new TempDir();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var board = new HealthBoard();
        var effects = new Effects(store, board);
        var sources = new FakeOutboxSources();
        var outbox = new Outbox(new OutboxHost
        {
            Store = store,
            Effects = effects,
            Sources = sources,
            Commands = UnusedCommands(),
        });
        effects.Start();
        var message = new OutboundMessage
        {
            Id = "m1",
            Channel = ChannelOf("chat", "t1", "1"),
            Text = "hello",
            Kind = "reply",
            TicketId = "t1",
        };
        outbox.Send(message);
        outbox.Send(message);
        Assert.Equal(ReplyStatus.Pending, outbox.Status("m1"));
        await outbox.SentAsync();
        Assert.Single(sources.Sent);
        Assert.Equal(ReplyStatus.Sent, outbox.Status("m1"));
    }

    [Fact]
    public async Task PausedOutboxHoldsMessagesAndWithdrawCancelsThem()
    {
        using var temp = new TempDir();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var board = new HealthBoard();
        var effects = new Effects(store, board);
        var sources = new FakeOutboxSources();
        var paused = true;
        var outbox = new Outbox(new OutboxHost
        {
            Store = store,
            Effects = effects,
            Sources = sources,
            Commands = UnusedCommands(),
            Paused = () => paused,
        });
        effects.Start();
        outbox.Send(new OutboundMessage { Id = "m1", Channel = ChannelOf("chat", "t1", "1"), Text = "first", Kind = "reply" });
        await outbox.SentAsync();
        Assert.Equal(ReplyStatus.Pending, outbox.Status("m1"));
        Assert.Empty(sources.Sent);
        paused = false;
        await outbox.SentAsync();
        Assert.Equal(ReplyStatus.Sent, outbox.Status("m1"));
        Assert.Single(sources.Sent);

        paused = true;
        outbox.Send(new OutboundMessage { Id = "m2", Channel = ChannelOf("chat", "t1", "2"), Text = "second", Kind = "reply" });
        await outbox.SentAsync();
        outbox.Withdraw("m2");
        Assert.Null(outbox.Status("m2"));
        paused = false;
        await outbox.SentAsync();
        Assert.Single(sources.Sent);
    }

    [Fact]
    public async Task SettlesIgnoredAndGoneChannelsAsDropped()
    {
        using var temp = new TempDir();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var board = new HealthBoard();
        var effects = new Effects(store, board);
        var sources = new FakeOutboxSources { Allowed = _ => false };
        var outbox = new Outbox(new OutboxHost
        {
            Store = store,
            Effects = effects,
            Sources = sources,
            Commands = UnusedCommands(),
        });
        effects.Start();
        outbox.Send(new OutboundMessage { Id = "m1", Channel = ChannelOf("chat", "t1", "1"), Text = "hi", Kind = "reply", TicketId = "t1" });
        await outbox.SentAsync();
        Assert.Equal(ReplyStatus.Dropped, outbox.Status("m1"));
        Assert.Equal("channelIgnored", store.GetReceipt("m1")!.Dropped!.Reason);
        Assert.Empty(sources.Sent);

        sources.Allowed = _ => true;
        sources.SendFn = _ => Task.FromResult("gone");
        outbox.Send(new OutboundMessage { Id = "m2", Channel = ChannelOf("chat", "t1", "2"), Text = "hi", Kind = "reply", TicketId = "t1" });
        await outbox.SentAsync();
        Assert.Equal(ReplyStatus.Dropped, outbox.Status("m2"));
        Assert.Equal("channelGone", store.GetReceipt("m2")!.Dropped!.Reason);
    }

    [Fact]
    public async Task DisabledSourceOrWaitingDeliveryLeavesTheMessagePending()
    {
        using var temp = new TempDir();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var board = new HealthBoard();
        long now = 1_000;
        var effects = new Effects(store, board, () => now);
        var sources = new FakeOutboxSources { Enabled = _ => false };
        var outbox = new Outbox(new OutboxHost
        {
            Store = store,
            Effects = effects,
            Sources = sources,
            Commands = UnusedCommands(),
        });
        effects.Start();
        outbox.Send(new OutboundMessage { Id = "m1", Channel = ChannelOf("chat", "t1", "1"), Text = "hi", Kind = "reply" });
        await outbox.SentAsync();
        Assert.Equal(ReplyStatus.Pending, outbox.Status("m1"));
        Assert.Empty(sources.Sent);
        Assert.True(effects.Pending("reply", "m1"));
        Assert.Equal(0, EffectRow(store).Attempts);
        Assert.Equal(now + 5000, EffectRow(store).Due);
        sources.Enabled = _ => true;
        sources.SendFn = _ => Task.FromResult("waiting");
        now += 10_000;
        await effects.IdleAsync("reply");
        Assert.Equal(ReplyStatus.Pending, outbox.Status("m1"));
        Assert.Equal(0, EffectRow(store).Attempts);
    }

    private static (long Attempts, string Error, long Due, long Generation) EffectRow(Store store)
    {
        using var command = store.Db.CreateCommand();
        command.CommandText = "SELECT attempts, error, due, generation FROM effect WHERE kind = 'reply' AND key = 'm1'";
        using var reader = command.ExecuteReader();
        Assert.True(reader.Read());
        return (reader.GetInt64(0), reader.GetString(1), reader.GetInt64(2), reader.GetInt64(3));
    }

    [Fact]
    public void FeishuRepliesAreCheckedForImLengthBeforeAnyReceiptIsWritten()
    {
        using var temp = new TempDir();
        using var store = new Store(Path.Combine(temp.FullName, "orchestrator.sqlite"));
        var board = new HealthBoard();
        var effects = new Effects(store, board);
        var outbox = new Outbox(new OutboxHost
        {
            Store = store,
            Effects = effects,
            Sources = new FakeOutboxSources(),
            Commands = UnusedCommands(),
        });
        var text = string.Join(" ", Enumerable.Repeat("word", 101));
        var message = new OutboundMessage
        {
            Id = "m1",
            Channel = ChannelOf("feishu", "t1", "1"),
            Text = text,
            Kind = "reply",
        };
        var error = Assert.Throws<InvalidOperationException>(() => outbox.Send(message));
        Assert.Contains("maximum is 100", error.Message);
        Assert.Null(outbox.Status("m1"));
        Assert.False(effects.Pending("reply", "m1"));
        Assert.Equal(101, TextUtil.WordCount(text));
        Assert.Equal(3, TextUtil.WordCount("你好world"));
        Assert.Equal(1, TextUtil.WordCount("don't"));
        Assert.Equal(100, TextUtil.WordCount(string.Join(" ", Enumerable.Repeat("word", 100))));
    }
}
