using System.Text.Json.Nodes;
using RHarness.Core;
using Xunit;

namespace RHarness.Core.Tests;

public sealed class LambdaScope : ISourceScope
{
    private readonly Func<string, JsonObject, ScopeResult> _scope;

    public LambdaScope(Func<string, JsonObject, ScopeResult> scope) => _scope = scope;

    public ScopeResult Scope(string source, JsonObject meta) => _scope(source, meta);
}

public class PolicyGateTests
{
    private static Trigger TriggerOf(string source, string actor, bool human = true, string? addressed = null, JsonObject? meta = null)
        => new()
        {
            Id = "t1",
            Source = source,
            Threads = new List<ThreadRef> { new(source, "x") },
            Actor = new ActorRef(source, actor),
            Human = human,
            Addressed = addressed,
            At = "",
            Text = "hi",
            Meta = meta ?? new JsonObject(),
        };

    private static SettingsPolicy PolicyOf(Settings settings, Func<string, JsonObject, ScopeResult>? scope = null)
        => new(settings, new LambdaScope(scope ?? ((_, _) => ScopeResult.Listen(false))));

    private static readonly Settings FeishuAndGithub = SettingsJson.Parse("""
    {"policy":{"sources":{"feishu":{"allowed":[{"id":"ou_alice","name":"Alice"}]},"github":{"allowed":[{"id":"Alice"}]}}}}
    """);

    [Fact]
    public void GrantsExplicitStrengthWhenAllowedSenderAddressed()
    {
        var policy = PolicyOf(FeishuAndGithub, (_, _) => ScopeResult.Listen(false, "oc_team"));
        var gate = policy.Gate(
            TriggerOf("feishu", "ou_alice", true, "mention", new JsonObject { ["chatId"] = "oc_team" }),
            new Thread { Key = "feishu:x" }, Array.Empty<Ticket>());
        Assert.True(gate.Admissible);
        Assert.Equal(Strength.Explicit, gate.Strength);
        Assert.Equal("addressed", gate.Basis!.Via);
        Assert.Equal("feishu", gate.Basis.Source);
        Assert.Equal("Alice", gate.Basis.Sender);
        Assert.Equal("mention", gate.Basis.Addressed);
        Assert.Equal("oc_team", gate.Basis.Scope!["chatId"]!.GetValue<string>());
        // GitHub logins compare without case; the entry's id names the sender when it has no display name.
        var github = policy.Gate(
            TriggerOf("github", "alice", true, "mention"),
            new Thread { Key = "github:1" }, Array.Empty<Ticket>());
        Assert.True(github.Admissible);
        Assert.Equal("Alice", github.Basis!.Sender);
        Assert.Equal("github", github.Basis.Source);
    }

    [Fact]
    public void ChecksEachSourcesOwnList()
    {
        var policy = PolicyOf(FeishuAndGithub, (_, _) => ScopeResult.Listen(false));
        var gate = policy.Gate(TriggerOf("github", "ou_alice", true, "mention"),
            new Thread { Key = "github:1" }, Array.Empty<Ticket>());
        Assert.False(gate.Admissible);
        Assert.Equal("not_a_member", gate.Reason);
        Assert.NotNull(PolicyRules.AllowedSender(FeishuAndGithub, new ActorRef("github", "ALICE")));
        Assert.Null(PolicyRules.AllowedSender(FeishuAndGithub, new ActorRef("feishu", "Alice")));
        Assert.True(PolicyRules.AnyoneAllowed(FeishuAndGithub));
        Assert.False(PolicyRules.AnyoneAllowed(SettingsJson.Defaults()));
    }

    [Fact]
    public void AssessesFollowupsOnThreadsWithTickets()
    {
        var settings = SettingsJson.Parse("""
        {"eval":{"mode":"auto"},"policy":{"sources":{"feishu":{"allowed":[{"id":"ou_alice","name":"Alice"}]}}}}
        """);
        var policy = PolicyOf(settings, (_, _) => ScopeResult.Listen(false, "oc_team"));
        var thread = new Thread { Key = "feishu:x", Subscriptions = new List<string> { "ticket" } };
        var guest = policy.Gate(TriggerOf("feishu", "ou_guest", true, null, new JsonObject { ["chatId"] = "oc_team" }),
            thread, Array.Empty<Ticket>());
        Assert.True(guest.Admissible);
        Assert.Equal(Strength.Inferred, guest.Strength);
        Assert.Equal("followup", guest.Basis!.Via);
        var owner = policy.Gate(TriggerOf("feishu", "ou_alice", true, null, new JsonObject { ["chatId"] = "oc_team" }),
            thread, Array.Empty<Ticket>());
        Assert.True(owner.Admissible);
        Assert.Equal(Strength.Explicit, owner.Strength);
        Assert.Equal("followup", owner.Basis!.Via);
        Assert.Equal("Alice", owner.Basis.Sender);
        // Tickets on a thread count as participants too.
        var github = PolicyOf(settings, (_, _) => ScopeResult.Listen(false)).Gate(
            TriggerOf("github", "someone"), new Thread { Key = "github:x" },
            new[] { new Ticket { Id = "ticket" } });
        Assert.True(github.Admissible);
        Assert.Equal(Strength.Inferred, github.Strength);
        // A Thread a ticket follows only for context lends no follow-up.
        var context = new Thread
        {
            Key = "feishu:x",
            Subscriptions = new List<string> { "ticket" },
            Context = new List<string> { "ticket" },
        };
        var contextGate = policy.Gate(TriggerOf("feishu", "ou_guest", true, null, new JsonObject { ["chatId"] = "oc_team" }),
            context, new[] { new Ticket { Id = "ticket" } });
        Assert.False(contextGate.Admissible);
    }

    [Fact]
    public void InfersStrengthForObservedAllowedSendersUnlessEvalIsOff()
    {
        var settings = SettingsJson.Parse("""
        {"eval":{"mode":"auto"},"policy":{"sources":{"feishu":{"allowed":[{"id":"ou_alice"}]}}}}
        """);
        var policy = PolicyOf(settings, (_, _) => ScopeResult.Listen(true, "oc_111"));
        var observed = TriggerOf("feishu", "ou_alice", true, null, new JsonObject { ["chatId"] = "oc_111" });
        var gate = policy.Gate(observed, new Thread { Key = "feishu:x" }, Array.Empty<Ticket>());
        Assert.True(gate.Admissible);
        Assert.Equal(Strength.Inferred, gate.Strength);
        Assert.Equal("admission", gate.Basis!.Via);
        Assert.Equal("listedUnaddressed", gate.Basis.Cell);
        Assert.True(gate.Basis.HasObservation);
        Assert.Equal("auto", gate.Basis.ObservationMode);
        settings.Eval.Mode = "off";
        var offGate = PolicyOf(settings, (_, _) => ScopeResult.Listen(true, "oc_111"))
            .Gate(observed, new Thread { Key = "feishu:x" }, Array.Empty<Ticket>());
        Assert.False(offGate.Admissible);
        Assert.Equal("no_mention", offGate.Reason);
    }

    [Fact]
    public void AdmitsNoDirectMessageFromAnUnlistedSenderNotEvenAsFollowUp()
    {
        var policy = PolicyOf(FeishuAndGithub, (_, _) => ScopeResult.Listen(false, "direct"));
        var gate = policy.Gate(TriggerOf("feishu", "ou_guest", true, "direct", new JsonObject { ["chatId"] = "p2p" }),
            new Thread { Key = "feishu:x", Subscriptions = new List<string> { "ticket" } }, Array.Empty<Ticket>());
        Assert.False(gate.Admissible);
        Assert.Equal("not_a_member", gate.Reason);
    }

    [Fact]
    public void RejectsAutomatedMessagesUnknownSendersAndUnaddressedAllowedSenders()
    {
        var policy = PolicyOf(FeishuAndGithub, (_, _) => ScopeResult.Listen(false, "oc_team"));
        var automated = policy.Gate(TriggerOf("feishu", "ou_alice", human: false, addressed: "mention"),
            new Thread { Key = "feishu:x" }, Array.Empty<Ticket>());
        Assert.False(automated.Admissible);
        Assert.Equal("not_human", automated.Reason);
        var unknown = policy.Gate(TriggerOf("feishu", "ou_guest", true, "mention"),
            new Thread { Key = "feishu:x" }, Array.Empty<Ticket>());
        Assert.False(unknown.Admissible);
        Assert.Equal("not_a_member", unknown.Reason);
        var unaddressed = policy.Gate(TriggerOf("feishu", "ou_alice"), new Thread { Key = "feishu:x" }, Array.Empty<Ticket>());
        Assert.False(unaddressed.Admissible);
        Assert.Equal("no_mention", unaddressed.Reason);
    }

    [Fact]
    public void AdmissionTableDecidesUnlistedMentionsAndReceivesOnlyWhereObserved()
    {
        var explicitSettings = SettingsJson.Parse("""
        {"eval":{"mode":"off"},"policy":{"sources":{"feishu":{"admission":{"oc_team":{"unlistedAddressed":"explicit"}}}}}}
        """);
        var policy = PolicyOf(explicitSettings, (_, _) => ScopeResult.Listen(false, "oc_team"));
        var gate = policy.Gate(TriggerOf("feishu", "ou_stranger", true, "mention", new JsonObject { ["chatId"] = "oc_team" }),
            new Thread { Key = "feishu:x" }, Array.Empty<Ticket>());
        Assert.True(gate.Admissible);
        Assert.Equal(Strength.Explicit, gate.Strength);
        Assert.Equal("admission", gate.Basis!.Via);
        Assert.Equal("unlistedAddressed", gate.Basis.Cell);
        Assert.Equal("oc_team", gate.Basis.Row);
        Assert.Equal("mention", gate.Basis.Addressed);

        var ignoredSettings = SettingsJson.Parse("""
        {"eval":{"mode":"auto"},"policy":{"sources":{"feishu":{"allowed":[{"id":"ou_alice"}],"admission":{"oc_111":{"listedUnaddressed":"ignore"}}}}}}
        """);
        var ignored = PolicyOf(ignoredSettings, (_, _) => ScopeResult.Listen(true, "oc_111")).Gate(
            TriggerOf("feishu", "ou_alice", true, null, new JsonObject { ["chatId"] = "oc_111" }),
            new Thread { Key = "feishu:x" }, Array.Empty<Ticket>());
        Assert.False(ignored.Admissible);
        Assert.Equal("admission_ignored", ignored.Reason);

        // A chat that receives only mentions receives no unaddressed message, so the table is never read.
        var mentionsOnly = SettingsJson.Parse("""
        {"eval":{"mode":"auto"},"policy":{"sources":{"feishu":{"allowed":[{"id":"ou_alice"}],"admission":{"oc_team":{"listedUnaddressed":"inferred"}}}}}}
        """);
        var unread = PolicyOf(mentionsOnly, (_, _) => ScopeResult.Listen(false, "oc_team")).Gate(
            TriggerOf("feishu", "ou_alice", true, null, new JsonObject { ["chatId"] = "oc_team" }),
            new Thread { Key = "feishu:x" }, Array.Empty<Ticket>());
        Assert.False(unread.Admissible);
        Assert.Equal("no_mention", unread.Reason);
    }

    [Fact]
    public void KeepsFollowupsOutsideTheTableWhenEvalIsOn()
    {
        var settings = SettingsJson.Parse("""
        {"eval":{"mode":"auto"},"policy":{"sources":{"feishu":{"admission":{"oc_111":{"listedUnaddressed":"ignore","unlistedUnaddressed":"ignore"}}}}}}
        """);
        var policy = PolicyOf(settings, (_, _) => ScopeResult.Listen(true, "oc_111"));
        var thread = new Thread { Key = "feishu:x", Subscriptions = new List<string> { "ticket" } };
        var owner = policy.Gate(TriggerOf("feishu", "ou_alice", true, null, new JsonObject { ["chatId"] = "oc_111" }),
            thread, Array.Empty<Ticket>());
        Assert.True(owner.Admissible);
        Assert.Equal(Strength.Inferred, owner.Strength);
        Assert.Equal("followup", owner.Basis!.Via);
        var guest = policy.Gate(TriggerOf("feishu", "ou_guest", true, null, new JsonObject { ["chatId"] = "oc_111" }),
            thread, Array.Empty<Ticket>());
        Assert.True(guest.Admissible);
        Assert.Equal(Strength.Inferred, guest.Strength);
        Assert.Equal("followup", guest.Basis!.Via);
        settings.Eval.Mode = "off";
        var offGuest = PolicyOf(settings, (_, _) => ScopeResult.Listen(true, "oc_111")).Gate(
            TriggerOf("feishu", "ou_guest", true, null, new JsonObject { ["chatId"] = "oc_111" }),
            thread, Array.Empty<Ticket>());
        Assert.False(offGuest.Admissible);
    }

    [Fact]
    public void AdmitsListedBotsAsInferredCandidatesAndNoOtherBot()
    {
        var settings = SettingsJson.Parse("""
        {"eval":{"mode":"auto"},"policy":{"sources":{"github":{"allowed":[{"id":"Alice"}],"bots":[{"id":"dependabot[bot]"}]}}}}
        """);
        var policy = PolicyOf(settings, (_, _) => ScopeResult.Listen(true, "comments"));
        var mention = policy.Gate(
            TriggerOf("github", "dependabot[bot]", human: false, addressed: "mention"),
            new Thread { Key = "github:1" }, Array.Empty<Ticket>());
        Assert.True(mention.Admissible);
        Assert.Equal(Strength.Inferred, mention.Strength);
        Assert.Equal("bot", mention.Basis!.Via);
        Assert.Equal("dependabot[bot]", mention.Basis.Sender);
        Assert.Equal("mention", mention.Basis.Addressed);
        Assert.Equal("comments", mention.Basis.Row);
        Assert.True(mention.Basis.HasObservation);
        var otherBot = policy.Gate(
            TriggerOf("github", "renovate[bot]", human: false, addressed: "mention"),
            new Thread { Key = "github:1" }, Array.Empty<Ticket>());
        Assert.False(otherBot.Admissible);
        Assert.Equal("not_human", otherBot.Reason);
        // A listed bot's unaddressed comment is not received where the Source only observes some messages.
        var unobserved = PolicyOf(settings, (_, _) => ScopeResult.Listen(false, "comments")).Gate(
            TriggerOf("github", "dependabot[bot]", human: false),
            new Thread { Key = "github:1" }, Array.Empty<Ticket>());
        Assert.False(unobserved.Admissible);
        Assert.Equal("not_human", unobserved.Reason);
        settings.Eval.Mode = "off";
        var off = PolicyOf(settings, (_, _) => ScopeResult.Listen(true, "comments")).Gate(
            TriggerOf("github", "dependabot[bot]", human: false, addressed: "mention"),
            new Thread { Key = "github:1" }, Array.Empty<Ticket>());
        Assert.False(off.Admissible);
        Assert.Equal("admission_ignored", off.Reason);
    }

    [Fact]
    public void AdmitsSenderlessSystemEventsThroughTheirAdmissionRowOnly()
    {
        var table = SettingsJson.Parse("""
        {"eval":{"mode":"auto"},"policy":{"sources":{"github":{"admission":{"ci":{"unlistedUnaddressed":"inferred"}}}}}}
        """);
        var ci = TriggerOf("github", "", human: false, null, new JsonObject { ["ci"] = true });
        var admitted = PolicyOf(table, (_, _) => ScopeResult.Listen(true, "ci"))
            .Gate(ci, new Thread { Key = "github:ci:main" }, Array.Empty<Ticket>());
        Assert.True(admitted.Admissible);
        Assert.Equal(Strength.Inferred, admitted.Strength);
        Assert.Equal("admission", admitted.Basis!.Via);
        Assert.Equal("unlistedUnaddressed", admitted.Basis.Cell);
        Assert.Equal("ci", admitted.Basis.Row);
        // The cell defaults to ignore, so observing CI changes nothing until the table says so.
        var noTable = PolicyOf(SettingsJson.Defaults(), (_, _) => ScopeResult.Listen(true, "ci"))
            .Gate(ci, new Thread { Key = "github:ci:main" }, Array.Empty<Ticket>());
        Assert.False(noTable.Admissible);
        Assert.Equal("admission_ignored", noTable.Reason);
    }
}

public class MandateRevalidationTests
{
    private static SettingsPolicy PolicyOf(Settings settings, Func<string, JsonObject, ScopeResult>? scope = null)
        => new(settings, new LambdaScope(scope ?? ((_, _) => ScopeResult.Listen(true))));

    private static Mandate MandateOf(Strength strength, ActorRef actor, MandateBasis basis)
        => new() { Strength = strength, PolicyVersion = "v", Basis = basis, Actor = actor, Scope = "" };

    [Fact]
    public void AdmissionMandateHoldsWhileItsCellStillGrantsAtLeastTheOriginalStrength()
    {
        Settings SettingsWithCell(string cell)
        {
            var settings = SettingsJson.Parse("""
            {"eval":{"mode":"auto"},"policy":{"sources":{"feishu":{"admission":{"oc_1":{"unlistedAddressed":"explicit"}}}}}}
            """);
            settings.Policy.Sources["feishu"].Admission["oc_1"].UnlistedAddressed = cell;
            return settings;
        }
        var sender = new ActorRef("feishu", "ou_stranger");
        var basis = new MandateBasis
        {
            Via = "admission",
            Source = "feishu",
            Scope = new JsonObject { ["chatId"] = "oc_1" },
            Row = "oc_1",
            Cell = "unlistedAddressed",
            Addressed = "mention",
        };
        var mandate = MandateOf(Strength.Explicit, sender, basis);
        var scope = (string _, JsonObject _) => ScopeResult.Listen(false, "oc_1");
        Assert.True(PolicyOf(SettingsWithCell("explicit"), scope).Revalidate(mandate));
        Assert.False(PolicyOf(SettingsWithCell("inferred"), scope).Revalidate(mandate));
        Assert.False(PolicyOf(SettingsWithCell("ignore"), scope).Revalidate(mandate));
    }

    [Fact]
    public void ExplicitMandateHoldsWhileSenderAllowedAndSourceListens()
    {
        var settings = SettingsJson.Parse("""
        {"policy":{"sources":{"feishu":{"allowed":[{"id":"ou_alice","name":"Alice"}],"admission":{"oc_team":{"unlistedAddressed":"explicit"}}}}}}
        """);
        var member = new ActorRef("feishu", "ou_alice");
        var addressed = new MandateBasis
        {
            Via = "addressed",
            Source = "feishu",
            Scope = new JsonObject { ["chatId"] = "oc_team", ["direct"] = false },
            Sender = "Alice",
            Addressed = "mention",
        };
        var mandate = MandateOf(Strength.Explicit, member, addressed);
        var scope = (string _, JsonObject _) => ScopeResult.Listen(false, "oc_team");
        Assert.True(PolicyOf(settings, scope).Revalidate(mandate));
        // Sender removed from the list.
        var nobody = SettingsJson.Parse("""
        {"policy":{"sources":{}}}
        """);
        Assert.False(PolicyOf(nobody, scope).Revalidate(mandate));
        // Source stops listening.
        var silent = (string _, JsonObject _) => ScopeResult.Filter("chat_not_allowed");
        Assert.False(PolicyOf(settings, silent).Revalidate(mandate));
        // A listed Mandate holds only with explicit strength or auto mode and enabled rules.
        var listed = new MandateBasis
        {
            Via = "listed",
            Source = "feishu",
            Scope = new JsonObject { ["chatId"] = "oc_team", ["direct"] = false },
            Sender = "Alice",
        };
        var listedMandate = new Mandate
        {
            Strength = mandate.Strength,
            PolicyVersion = mandate.PolicyVersion,
            Basis = listed,
            Actor = mandate.Actor,
            Scope = mandate.Scope,
        };
        Assert.True(PolicyOf(settings, scope).Revalidate(listedMandate));
    }

    [Fact]
    public void InferedMandateHoldsOnlyWhileAutoModeAndMatchedRulesHold()
    {
        Settings AutoWithRule(bool enabled, string mode = "auto")
        {
            var settings = SettingsJson.Parse("""
            {"eval":{"mode":"auto"},"policy":{"rules":[{"id":"copy","name":"Copy","enabled":true,"instruction":"x"}],"sources":{"feishu":{"allowed":[{"id":"ou_alice"}],"bots":[{"id":"cli_bot"}]}}}}
            """);
            settings.Eval.Mode = mode;
            settings.Policy.Rules[0].Enabled = enabled;
            return settings;
        }
        var scope = (string _, JsonObject _) => ScopeResult.Listen(true, "oc_1");
        var alice = new ActorRef("feishu", "ou_alice");
        var inferred = MandateOf(Strength.Inferred, alice, new MandateBasis
        {
            Via = "listed",
            Source = "feishu",
            HasObservation = true,
            Rules = new List<string> { "copy" },
        });
        Assert.True(PolicyOf(AutoWithRule(true), scope).Revalidate(inferred));
        Assert.False(PolicyOf(AutoWithRule(true, "observe"), scope).Revalidate(inferred));
        Assert.False(PolicyOf(AutoWithRule(false), scope).Revalidate(inferred));
        // Explicit follow-ups hold whatever the mode.
        var explicitFollowup = MandateOf(Strength.Explicit, new ActorRef("feishu", "ou_alice"), new MandateBasis { Via = "followup" });
        Assert.True(PolicyOf(AutoWithRule(true, "off"), scope).Revalidate(explicitFollowup));
        var inferredFollowup = MandateOf(Strength.Inferred, alice, new MandateBasis
        {
            Via = "followup",
            Source = "feishu",
            Scope = new JsonObject { ["chatId"] = "oc_team" },
            Rules = new List<string> { "copy" },
        });
        Assert.True(PolicyOf(AutoWithRule(true), scope).Revalidate(inferredFollowup));
        Assert.False(PolicyOf(AutoWithRule(true, "observe"), scope).Revalidate(inferredFollowup));
        Assert.False(PolicyOf(AutoWithRule(false), scope).Revalidate(inferredFollowup));
        // A listed bot candidate holds only while the bot stays listed and candidates may become work.
        var bot = MandateOf(Strength.Inferred, new ActorRef("feishu", "cli_bot"), new MandateBasis
        {
            Via = "bot",
            Source = "feishu",
            Scope = new JsonObject { ["chatId"] = "oc_1" },
            Row = "oc_1",
            Sender = "cli_bot",
            HasObservation = true,
            ObservationMode = "auto",
        });
        Assert.True(PolicyOf(AutoWithRule(true), scope).Revalidate(bot));
        var noBot = SettingsJson.Parse("""
        {"eval":{"mode":"auto"},"policy":{"sources":{"feishu":{"allowed":[{"id":"ou_alice"}],"bots":[]}}}}
        """);
        Assert.False(PolicyOf(noBot, scope).Revalidate(bot));
    }

    [Fact]
    public void AdmissionMandateMovesToTheListedCellWhenTheSenderBecomesAllowed()
    {
        var settings = SettingsJson.Parse("""
        {"eval":{"mode":"auto"},"policy":{"sources":{"feishu":{"allowed":[{"id":"ou_sender"}],"admission":{"oc_1":{"listedUnaddressed":"ignore"}}}}}}
        """);
        var basis = new MandateBasis
        {
            Via = "admission",
            Source = "feishu",
            Scope = new JsonObject { ["chatId"] = "oc_1" },
            Row = "oc_1",
            Cell = "unlistedUnaddressed",
        };
        var mandate = MandateOf(Strength.Inferred, new ActorRef("feishu", "ou_sender"), basis);
        // Unaddressed listed cell says ignore, so the Mandate no longer holds.
        Assert.False(PolicyOf(settings, (_, _) => ScopeResult.Listen(true, "oc_1")).Revalidate(mandate));
        var ignored = SettingsJson.Parse("""
        {"eval":{"mode":"auto"},"policy":{"sources":{"feishu":{"allowed":[{"id":"ou_sender"}],"admission":{"oc_1":{"listedUnaddressed":"inferred"}}}}}}
        """);
        Assert.True(PolicyOf(ignored, (_, _) => ScopeResult.Listen(true, "oc_1")).Revalidate(mandate));
    }
}

public class PolicyVersionAndEffectsTests
{
    private static LambdaScope Listening() => new((_, _) => ScopeResult.Listen(true));

    private static Settings BaseSettings() => SettingsJson.Parse("""
    {"eval":{"mode":"observe"},"policy":{"rules":[{"id":"copy","name":"Copy","enabled":true,"instruction":"Fix typos."},{"id":"visual","name":"Visual","enabled":true,"instruction":"Fix colors."}],"sources":{"feishu":{"allowed":[{"id":"ou_alice"}]}}}}
    """);

    private static Ticket TicketOf(string id, Strength strength, ActorRef actor, MandateBasis basis)
        => new() { Id = id, Mandate = new Mandate { Strength = strength, PolicyVersion = "v", Actor = actor, Basis = basis, Scope = "" } };

    [Fact]
    public void PolicyVersionMatchesTheTypeScriptVector()
    {
        var settings = SettingsJson.Parse("""
        {"eval":{"mode":"auto"},"policy":{"rules":[{"id":"copy","name":"Copy fixes","enabled":true,"instruction":"x"}],"sources":{"feishu":{"allowed":[{"id":"ou_alice","name":"Alice"}],"admission":{"oc_team":{"unlistedAddressed":"explicit"}},"syncChat":"oc_team"},"github":{"allowed":[{"id":"Alice"}],"admission":{}}}}}
        """);
        Assert.Equal("4ecae72fca63c5c73b96fb8dc01dbc40", PolicyRules.PolicyVersion(settings));
    }

    [Fact]
    public void PolicyVersionIgnoresPauseConcurrencyTimeoutAndSourceConfiguration()
    {
        var version = PolicyRules.PolicyVersion(SettingsJson.Defaults());
        var changed = SettingsJson.Parse("""
        {"paused":true,"executor":{"maxWorkers":9},"eval":{"timeoutSeconds":300},"sources":{"github":{"enabled":true,"config":{"pollSeconds":600}}}}
        """);
        Assert.Equal(version, PolicyRules.PolicyVersion(changed));
        Assert.NotEqual(version, PolicyRules.PolicyVersion(SettingsJson.Parse("""{"eval":{"mode":"off"}}""")));
        Assert.NotEqual(version,
            PolicyRules.PolicyVersion(SettingsJson.Parse("""{"policy":{"sources":{"github":{"allowed":[],"admission":{}}}}}""")));
        // A Source-owned extra field (bots) is part of its Policy part.
        var withBots = SettingsJson.Parse("""{"policy":{"sources":{"feishu":{"bots":[{"id":"cli_alerts"}]}}}}""");
        var withoutBots = SettingsJson.Parse("""{"policy":{"sources":{"feishu":{}}}}""");
        Assert.NotEqual(PolicyRules.PolicyVersion(withBots), PolicyRules.PolicyVersion(withoutBots));
    }

    [Fact]
    public void PolicyEffectsReportsRuleChangesAndRequesterRevocation()
    {
        var baseSettings = BaseSettings();
        var inferred = TicketOf("t1", Strength.Inferred, new ActorRef("feishu", "ou_guest"),
            new MandateBasis { Via = "listed", Rules = new List<string> { "copy" } });
        var explicitTicket = TicketOf("t2", Strength.Explicit, new ActorRef("feishu", "ou_alice"),
            new MandateBasis { Via = "listed", Source = "feishu" });
        Settings Rules(object copy, object? visual = null) => SettingsJson.Parse(JsJson.Serialize(new
        {
            eval = new { mode = "observe" },
            policy = new
            {
                rules = new[]
                {
                    new { id = "copy", name = "Copy", enabled = true, instruction = "Fix typos." },
                    new { id = "visual", name = "Visual", enabled = true, instruction = "Fix colors." },
                }.Select(rule => JsonNode.Parse(JsJson.Serialize(rule))!.AsObject())
                 .Select(rule => { Merge(rule, copy); if (visual is not null && rule["id"]!.GetValue<string>() == "visual") Merge(rule, visual); return rule; })
                 .ToList(),
                sources = new { feishu = new { allowed = new[] { new { id = "ou_alice" } } } },
            },
        }));
        // A rule the ticket was not accepted under changes nothing for it.
        Assert.Empty(PolicyRules.PolicyEffects(new[] { inferred, explicitTicket }, baseSettings,
            Rules(new { }), _ => Listening()));
        var changedRule = PolicyRules.PolicyEffects(new[] { inferred }, baseSettings,
            Rules(new { instruction = "Fix typos only." }), _ => Listening());
        var change = changedRule["t1"].Rules!.Single();
        Assert.Equal(("copy", "Copy", "changed", "Fix typos only."), (change.Id, change.Name, change.Change, change.Instruction));
        var disabledRule = PolicyRules.PolicyEffects(new[] { inferred }, baseSettings,
            Rules(new { enabled = false }), _ => Listening());
        change = disabledRule["t1"].Rules!.Single();
        Assert.Equal(("copy", "Copy", "disabled"), (change.Id, change.Name, change.Change));
        Assert.Null(change.Instruction);
        // Taking the requester off the allowed list revokes the explicit ticket only.
        var revoked = SettingsJson.Parse("""
        {"eval":{"mode":"observe"},"policy":{"rules":[{"id":"copy","name":"Copy","enabled":true,"instruction":"Fix typos."},{"id":"visual","name":"Visual","enabled":true,"instruction":"Fix colors."}],"sources":{"feishu":{"allowed":[]}}}}
        """);
        var revokedEffects = PolicyRules.PolicyEffects(new[] { inferred, explicitTicket }, baseSettings, revoked, _ => Listening());
        Assert.False(revokedEffects.ContainsKey("t1"));
        Assert.False(revokedEffects["t2"].RequesterAllowed!.Value);
        Assert.Equal(new ActorRef("feishu", "ou_alice"), revokedEffects["t2"].Requester);
        // Another sender on the list bears on no ticket.
        var added = SettingsJson.Parse("""
        {"eval":{"mode":"observe"},"policy":{"rules":[{"id":"copy","name":"Copy","enabled":true,"instruction":"Fix typos."},{"id":"visual","name":"Visual","enabled":true,"instruction":"Fix colors."}],"sources":{"feishu":{"allowed":[{"id":"ou_alice"},{"id":"ou_bob"}]}}}}
        """);
        Assert.Empty(PolicyRules.PolicyEffects(new[] { inferred, explicitTicket }, baseSettings, added, _ => Listening()));
    }

    private static Settings Mode(string mode)
    {
        var settings = BaseSettings();
        settings.Eval.Mode = mode;
        return settings;
    }

    private static void Merge(JsonObject target, object change)
    {
        var source = JsonNode.Parse(JsJson.Serialize(change))!.AsObject();
        foreach (var pair in source) target[pair.Key] = pair.Value?.DeepClone();
    }

    [Fact]
    public void PolicyEffectsReportsProactiveRevocationWhenModeLeavesAuto()
    {
        var rule = TicketOf("t3", Strength.Inferred, new ActorRef("feishu", "ou_alice"), new MandateBasis
        {
            Via = "listed",
            Source = "feishu",
            Rules = new List<string> { "copy" },
            HasObservation = true,
        });
        var explicitTicket = TicketOf("t2", Strength.Explicit, new ActorRef("feishu", "ou_alice"),
            new MandateBasis { Via = "listed", Source = "feishu" });
        var effects = PolicyRules.PolicyEffects(new[] { rule, explicitTicket }, Mode("auto"), Mode("observe"), _ => Listening());
        Assert.False(effects["t3"].Proactive!.Value);
        Assert.False(effects.ContainsKey("t2"));
    }

    [Fact]
    public void PolicyEffectsReportsDeletedRuleAsDisabledAndFollowUpModeChangeAsProactive()
    {
        var baseSettings = BaseSettings();
        var deleted = SettingsJson.Parse("""
        {"eval":{"mode":"observe"},"policy":{"rules":[{"id":"copy","name":"Copy","enabled":true,"instruction":"Fix typos."}],"sources":{"feishu":{"allowed":[{"id":"ou_alice"}]}}}}
        """);
        var visual = TicketOf("t4", Strength.Explicit, new ActorRef("feishu", "ou_alice"), new MandateBasis
        {
            Via = "listed",
            Source = "feishu",
            Rules = new List<string> { "visual" },
        });
        var ruleEffect = PolicyRules.PolicyEffects(new[] { visual }, baseSettings, deleted, _ => Listening())["t4"];
        var change = ruleEffect.Rules!.Single();
        Assert.Equal(("visual", "Visual", "disabled"), (change.Id, change.Name, change.Change));

        var followup = TicketOf("t5", Strength.Inferred, new ActorRef("feishu", "ou_guest"), new MandateBasis
        {
            Via = "followup",
            Source = "feishu",
            Scope = new JsonObject { ["chatId"] = "oc_team" },
            Rules = new List<string> { "copy" },
        });
        var effect = PolicyRules.PolicyEffects(new[] { followup }, Mode("auto"), Mode("observe"), _ => Listening())["t5"];
        Assert.False(effect.Proactive!.Value);
    }

    [Fact]
    public void PolicyEffectsNamesTheRequesterWhenAnAdmissionCellWeakens()
    {
        const string chat = "oc_111";
        Settings Table(string cell)
        {
            var settings = SettingsJson.Parse("""
            {"eval":{"mode":"auto"},"policy":{"rules":[{"id":"copy","name":"Copy","enabled":true,"instruction":"Fix typos."},{"id":"visual","name":"Visual","enabled":true,"instruction":"Fix colors."}],"sources":{"feishu":{"allowed":[{"id":"ou_alice"}],"admission":{"oc_111":{"unlistedUnaddressed":"inferred"}}}}}}
            """);
            settings.Policy.Sources["feishu"].Admission["oc_111"].UnlistedUnaddressed = cell;
            return settings;
        }
        LambdaScope Scoped() => new((_, _) => ScopeResult.Listen(true, chat));
        var proactive = TicketOf("t3", Strength.Inferred, new ActorRef("feishu", "ou_guest"), new MandateBasis
        {
            Via = "admission",
            Cell = "unlistedUnaddressed",
            Source = "feishu",
            Scope = new JsonObject { ["chatId"] = chat },
            Row = chat,
            Rules = new List<string> { "copy" },
            HasObservation = true,
            ObservationMode = "auto",
        });
        Assert.Empty(PolicyRules.PolicyEffects(new[] { proactive }, Table("inferred"), Table("inferred"), _ => Scoped()));
        var weaker = PolicyRules.PolicyEffects(new[] { proactive }, Table("inferred"), Table("ignore"), _ => Scoped())["t3"];
        Assert.False(weaker.RequesterAllowed!.Value);
        Assert.Equal(new ActorRef("feishu", "ou_guest"), weaker.Requester);
        Assert.Null(weaker.Proactive);
        var observeSettings = Table("inferred");
        observeSettings.Eval.Mode = "observe";
        var proactiveOnly = PolicyRules.PolicyEffects(new[] { proactive }, Table("inferred"), observeSettings, _ => Scoped())["t3"];
        Assert.False(proactiveOnly.Proactive!.Value);
        Assert.Null(proactiveOnly.RequesterAllowed);
    }
}

public class AssessmentOutcomeTests
{
    private static Settings SettingsWithMode(string mode)
    {
        var settings = SettingsJson.Parse("""
        {"eval":{"mode":"observe"}}
        """);
        settings.Eval.Mode = mode;
        return settings;
    }

    private static AdmissionDirection Direction(string targetBasis = "specified") => new()
    {
        ImplementationRequested = true,
        TargetBasis = targetBasis,
        RequiresDesignDecision = false,
        Evidence = "asked",
    };

    private static Assessment Accept(Settings settings, bool matched = true) => new()
    {
        Decision = "accept",
        RuleAssessments = settings.Policy.Rules.Where(rule => rule.Enabled)
            .Select(rule => new RuleAssessment { RuleId = rule.Id, Matched = matched, Reason = "judged" }).ToList(),
        Direction = Direction(),
        Title = "Fix",
        Scope = "small",
        Reason = "asked",
        IntentEvidence = "quote",
        WorktreeName = "fix-copy",
    };

    [Fact]
    public void AcceptsInferredCandidateOnlyInAutoModeAndRecordsWouldAcceptOtherwise()
    {
        var auto = SettingsWithMode("auto");
        var accepted = PolicyRules.AssessmentOutcomeOf(Accept(auto), auto, Strength.Inferred);
        Assert.Equal("accept", accepted.Kind);
        Assert.Equal(new[] { "copy", "visual" }, accepted.Rules);
        Assert.Equal("fix-copy", accepted.Name);
        Assert.Equal("Fix", accepted.Title);
        Assert.Equal("small", accepted.Scope);

        var observe = SettingsWithMode("observe");
        var observed = PolicyRules.AssessmentOutcomeOf(Accept(observe), observe, Strength.Inferred);
        Assert.Equal("ignore", observed.Kind);
        var reason = observed.Reason.ToReason();
        Assert.Equal("observed", reason.Code);
        Assert.Equal("asked", reason.Values!["text"]);
        Assert.True(observed.Audit!["would_accept"]!.GetValue<bool>());
        Assert.Equal("fix-copy", observed.Audit["proposal"]!["worktree_name"]!.GetValue<string>());

        var unmatched = PolicyRules.AssessmentOutcomeOf(Accept(auto, matched: false), auto, Strength.Inferred);
        Assert.Equal("ignore", unmatched.Kind);
        Assert.Equal("noRuleMatched", unmatched.Reason.ToReason().Code);

        var duplicate = Accept(auto);
        duplicate.RuleAssessments = new List<RuleAssessment>();
        var error = Assert.Throws<InvalidOperationException>(() =>
            PolicyRules.AssessmentOutcomeOf(duplicate, auto, Strength.Inferred));
        Assert.Contains("Exactly one assessment for every enabled rule", error.Message);
        var noEvidence = Accept(auto);
        noEvidence.IntentEvidence = null;
        error = Assert.Throws<InvalidOperationException>(() =>
            PolicyRules.AssessmentOutcomeOf(noEvidence, auto, Strength.Inferred));
        Assert.Contains("Acceptance requires intent_evidence", error.Message);

        var scope = new LambdaScope((_, _) => ScopeResult.Listen(true));
        Assert.True(new SettingsPolicy(auto, scope).AdmitsInferred(new[] { "copy" }));
        Assert.False(new SettingsPolicy(auto, scope).AdmitsInferred(new[] { "unknown" }));
        Assert.False(new SettingsPolicy(auto, scope).AdmitsInferred(Array.Empty<string>()));
        Assert.False(new SettingsPolicy(observe, scope).AdmitsInferred(new[] { "copy" }));
    }

    [Fact]
    public void AcceptsAnExplicitCandidateWhateverTheAcceptMode()
    {
        foreach (var mode in new[] { "observe", "off" })
        {
            var settings = SettingsWithMode(mode);
            var accepted = PolicyRules.AssessmentOutcomeOf(Accept(settings), settings, Strength.Explicit);
            Assert.Equal("accept", accepted.Kind);
            Assert.Equal("Fix", accepted.Title);
            var inferred = PolicyRules.AssessmentOutcomeOf(Accept(settings), settings, Strength.Inferred);
            Assert.Equal("ignore", inferred.Kind);
            Assert.Equal("observed", inferred.Reason.ToReason().Code);
        }
    }

    [Fact]
    public void RefusesAnAssessmentThatJudgesTheSameRuleTwiceAndLeavesAnotherUnjudged()
    {
        var settings = SettingsJson.Parse("""
        {"eval":{"mode":"auto"},"policy":{"rules":[{"id":"copy","name":"Copy","enabled":true,"instruction":"Fix typos."},{"id":"visual","name":"Visual","enabled":true,"instruction":"Fix colors."}]}}
        """);
        var assessment = new Assessment
        {
            Decision = "accept",
            Direction = Direction(),
            Title = "Fix",
            Scope = "small",
            Reason = "asked",
            IntentEvidence = "quote",
            RuleAssessments = new List<RuleAssessment>
            {
                new() { RuleId = "copy", Matched = true, Reason = "typo" },
                new() { RuleId = "copy", Matched = false, Reason = "again" },
            },
        };
        var error = Assert.Throws<InvalidOperationException>(() =>
            PolicyRules.AssessmentOutcomeOf(assessment, settings, Strength.Inferred));
        Assert.Contains("Exactly one assessment for every enabled rule", error.Message);
        assessment.RuleAssessments = new List<RuleAssessment>
        {
            new() { RuleId = "copy", Matched = true, Reason = "typo" },
            new() { RuleId = "visual", Matched = false, Reason = "no colors" },
        };
        var accepted = PolicyRules.AssessmentOutcomeOf(assessment, settings, Strength.Inferred);
        Assert.Equal("accept", accepted.Kind);
        Assert.Equal(new[] { "copy" }, accepted.Rules);
    }

    [Fact]
    public void IgnoresAnAcceptanceWhoseDirectionIsUnsettled()
    {
        var settings = SettingsWithMode("auto");
        foreach (var targetBasis in new[] { "undetermined" })
        {
            var assessment = Accept(settings);
            assessment.Direction = Direction(targetBasis);
            var outcome = PolicyRules.AssessmentOutcomeOf(assessment, settings, Strength.Inferred);
            Assert.Equal("ignore", outcome.Kind);
            Assert.Equal("directionUnsettled", outcome.Reason.ToReason().Code);
        }
        var unanswered = Accept(settings);
        unanswered.Direction = new AdmissionDirection
        {
            ImplementationRequested = true,
            TargetBasis = "specified",
            RequiresDesignDecision = true,
            Evidence = "asked",
        };
        Assert.Equal("ignore", PolicyRules.AssessmentOutcomeOf(unanswered, settings, Strength.Inferred).Kind);
    }
}

public class SettingsJsonTests
{
    [Fact]
    public void ParsesDefaultsLikeTheTypeScriptSchema()
    {
        var settings = SettingsJson.Parse("{}");
        Assert.False(settings.Paused);
        Assert.Empty(settings.Sources);
        Assert.Equal(new[] { "copy", "visual" }, settings.Policy.Rules.Select(rule => rule.Id));
        Assert.All(settings.Policy.Rules, rule => Assert.True(rule.Enabled));
        Assert.Equal("observe", settings.Eval.Mode);
        Assert.Equal(120, settings.Eval.TimeoutSeconds);
        Assert.Null(settings.Eval.Model);
        Assert.Equal(3, settings.Executor.MaxWorkers);
        Assert.Equal("", settings.Executor.Directory);
        Assert.Equal("", settings.Executor.Prepare);
        Assert.Empty(settings.Executor.BlockedCommands);
        Assert.Empty(settings.Policy.Sources);
    }

    [Fact]
    public void TrimsValuesAndRejectsUnknownOrInvalidKeys()
    {
        var settings = SettingsJson.Parse("""
        {"policy":{"rules":[{"id":"copy","name":" Copy ","enabled":true,"instruction":" Fix "}],"sources":{"feishu":{"allowed":[{"id":" ou_alice ","name":" Alice "}]}}}}
        """);
        Assert.Equal("Copy", settings.Policy.Rules[0].Name);
        Assert.Equal("Fix", settings.Policy.Rules[0].Instruction);
        Assert.Equal("ou_alice", settings.Policy.Sources["feishu"].Allowed[0].Id);
        Assert.Equal("Alice", settings.Policy.Sources["feishu"].Allowed[0].Name);
        Assert.Throws<FormatException>(() => SettingsJson.Parse("""{"bogus":1}"""));
        Assert.Throws<FormatException>(() => SettingsJson.Parse("""
        {"policy":{"sources":{"feishu":{"admission":{"oc_1":{"listedUnaddressed":"explicit"}}}}}}
        """));
        Assert.Throws<FormatException>(() => SettingsJson.Parse("""
        {"executor":{"blockedCommands":["git"]}}
        """));
        Assert.Throws<FormatException>(() => SettingsJson.Parse("""
        {"executor":{"directory":"relative/path"}}
        """));
        Assert.Throws<FormatException>(() => SettingsJson.Parse("""
        {"policy":{"rules":[{"id":"copy","name":"A","enabled":true,"instruction":"x"},{"id":"copy","name":"B","enabled":true,"instruction":"y"}]}}
        """));
    }

    [Fact]
    public void KeepsSourceOwnedExtraFieldsForListedBots()
    {
        var settings = SettingsJson.Parse("""
        {"policy":{"sources":{"feishu":{"allowed":[{"id":"ou_alice"}],"admission":{},"bots":[{"id":"cli_alerts","name":"Alerts"}]}}}}
        """);
        Assert.True(settings.Policy.Sources["feishu"].Extra!.ContainsKey("bots"));
        var bot = PolicyRules.ListedBot(settings, new ActorRef("feishu", "CLI_ALERTS"));
        Assert.NotNull(bot);
        Assert.Equal("cli_alerts", bot!.Id);
        Assert.Equal("Alerts", bot.Name);
        var malformed = SettingsJson.Parse("""
        {"policy":{"sources":{"feishu":{"bots":[{"id":"ok"},{"id":"","name":"x"}]}}}}
        """);
        Assert.Null(PolicyRules.ListedBot(malformed, new ActorRef("feishu", "ok")));
    }
}
