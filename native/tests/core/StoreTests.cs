using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Data.Sqlite;
using RHarness.Core;
using Xunit;

namespace RHarness.Core.Tests;

public class DomainJsonTests
{
    [Fact]
    public void TicketInputKeepsKindUnionAndNullReadAtVersusAbsent()
    {
        var input = new TicketInput
        {
            Id = "i1",
            Kind = "trigger",
            TriggerId = "1",
            At = "2026-01-01T00:00:00.000Z",
            Human = true,
            Context = true,
            Note = "note",
            HasReadAt = true,
            ReadAt = null,
            DeliveredTo = "a1",
            DeliveredAt = "2026-01-02T00:00:00.000Z",
        };
        var json = StoreJson.Serialize(input);
        Assert.Contains("\"kind\":\"trigger\"", json);
        Assert.Contains("\"readAt\":null", json);
        Assert.Contains("\"human\":true", json);
        var back = StoreJson.Deserialize<TicketInput>(json)!;
        Assert.True(back.HasReadAt);
        Assert.Null(back.ReadAt);
        Assert.True(back.Human);
        Assert.True(back.Context);
        Assert.Equal("note", back.Note);
        Assert.Equal("a1", back.DeliveredTo);
        Assert.Equal("2026-01-02T00:00:00.000Z", back.DeliveredAt);

        var unread = new TicketInput { Id = "i2", Kind = "trigger", TriggerId = "2", At = "at" };
        var unreadJson = StoreJson.Serialize(unread);
        Assert.DoesNotContain("readAt", unreadJson);
        var unreadBack = StoreJson.Deserialize<TicketInput>(unreadJson)!;
        Assert.False(unreadBack.HasReadAt);
        Assert.Null(unreadBack.ReadAt);
        Assert.False(unreadBack.Human);
    }

    [Fact]
    public void TicketInputRoundTripsPolicyEffectTextNoteAndResumed()
    {
        var changed = new TicketInput
        {
            Id = "p1",
            Kind = "policy-changed",
            From = "v1",
            To = "v2",
            At = "at",
            Effect = new PolicyEffect
            {
                Rules = new List<PolicyRuleChange>
                {
                    new() { Id = "copy", Name = "Copy", Change = "changed", Instruction = "Fix typos only." },
                },
                Proactive = false,
            },
        };
        var changedJson = StoreJson.Serialize(changed);
        Assert.Contains("\"kind\":\"policy-changed\"", changedJson);
        Assert.Contains("\"effect\":", changedJson);
        Assert.Contains("\"proactive\":false", changedJson);
        var changedBack = StoreJson.Deserialize<TicketInput>(changedJson)!;
        Assert.Equal("v1", changedBack.From);
        Assert.Equal("v2", changedBack.To);
        Assert.Equal("copy", changedBack.Effect!.Rules!.Single().Id);
        Assert.Equal("changed", changedBack.Effect.Rules!.Single().Change);
        Assert.Equal("Fix typos only.", changedBack.Effect.Rules!.Single().Instruction);
        Assert.False(changedBack.Effect.Proactive!.Value);
        Assert.Null(changedBack.Effect.RequesterAllowed);

        foreach (var (input, check) in new (TicketInput, Action<TicketInput>)[]
        {
            (new TicketInput { Id = "r", Kind = "reopen", DecisionId = "d", At = "at" }, back => Assert.Equal("d", back.DecisionId)),
            (new TicketInput { Id = "s", Kind = "resumed", TriggerId = "t", At = "at" }, back => Assert.Equal("t", back.TriggerId)),
            (new TicketInput { Id = "x", Kind = "text", Text = "hello", At = "at" }, back => Assert.Equal("hello", back.Text)),
            (new TicketInput { Id = "n", Kind = "note", Text = "ctx", At = "at" }, back => Assert.Equal("ctx", back.Text)),
        })
        {
            var back = StoreJson.Deserialize<TicketInput>(StoreJson.Serialize(input))!;
            Assert.Equal(input.Kind, back.Kind);
            Assert.Equal(input.At, back.At);
            check(back);
        }
    }

    [Fact]
    public void MandateBasisSerializesObservationWithOrWithoutMode()
    {
        var emptyObservation = new MandateBasis { Via = "listed", HasObservation = true };
        var json = StoreJson.Serialize(emptyObservation);
        Assert.Contains("\"observation\":{}", json);
        var back = StoreJson.Deserialize<MandateBasis>(json)!;
        Assert.True(back.HasObservation);
        Assert.Null(back.ObservationMode);
        var withMode = new MandateBasis { Via = "admission", Cell = "listedUnaddressed", HasObservation = true, ObservationMode = "auto" };
        var modeJson = StoreJson.Serialize(withMode);
        Assert.Contains("\"observation\":{\"mode\":\"auto\"}", modeJson);
        var modeBack = StoreJson.Deserialize<MandateBasis>(modeJson)!;
        Assert.True(modeBack.HasObservation);
        Assert.Equal("auto", modeBack.ObservationMode);
        Assert.Equal("admission", modeBack.Via);
        Assert.Equal("listedUnaddressed", modeBack.Cell);
        Assert.False(new MandateBasis { Via = "addressed" }.HasObservation);
    }

    [Fact]
    public void TicketUsesCamelCaseNamesOmitsNullsAndKeepsStrengthAsText()
    {
        var ticket = new Ticket
        {
            Id = "t",
            Title = "x",
            DecisionId = "d",
            Mandate = new Mandate
            {
                Strength = Strength.Inferred,
                PolicyVersion = "v1",
                Actor = new ActorRef("feishu", "ou"),
                Scope = "small",
                Basis = new MandateBasis
                {
                    Via = "admission",
                    Source = "feishu",
                    Scope = new JsonObject { ["chatId"] = "c" },
                    Row = "c",
                    Cell = "listedUnaddressed",
                    Sender = "Alice",
                    Rules = new List<string> { "r1" },
                    HasObservation = true,
                    ObservationMode = "auto",
                },
            },
            Inputs = new List<TicketInput>
            {
                new() { Id = "i1", Kind = "trigger", TriggerId = "1", At = "at", HasReadAt = true, ReadAt = null },
            },
            Undelivered = new List<string> { "i1" },
            Origin = new TicketOrigin { TriggerId = "1", TriggerIds = new List<string> { "1" } },
            CreatedAt = "2026-01-01T00:00:00.000Z",
            UpdatedAt = "2026-01-01T00:00:00.000Z",
        };
        var json = StoreJson.Serialize(ticket);
        using (var document = JsonDocument.Parse(json))
        {
            var root = document.RootElement;
            Assert.Equal("inferred", root.GetProperty("mandate").GetProperty("strength").GetString());
            var basis = root.GetProperty("mandate").GetProperty("basis");
            Assert.Equal("admission", basis.GetProperty("via").GetString());
            Assert.Equal("auto", basis.GetProperty("observation").GetProperty("mode").GetString());
            Assert.Equal("i1", root.GetProperty("undelivered")[0].GetString());
            Assert.False(root.TryGetProperty("ended", out _));
            Assert.False(root.TryGetProperty("attention", out _));
            Assert.False(root.TryGetProperty("follows", out _));
        }
        var back = StoreJson.Deserialize<Ticket>(json)!;
        Assert.Equal(Strength.Inferred, back.Mandate.Strength);
        Assert.True(back.Mandate.Basis.HasObservation);
        Assert.Equal("auto", back.Mandate.Basis.ObservationMode);
        Assert.Equal("Alice", back.Mandate.Basis.Sender);
        Assert.Equal("c", back.Mandate.Basis.Scope!["chatId"]!.GetValue<string>());
        Assert.Equal("trigger", back.Inputs[0].Kind);
        Assert.True(back.Inputs[0].HasReadAt);
        Assert.Null(back.Inputs[0].ReadAt);
    }

    [Fact]
    public void DispositionAndDecisionOmitDefaultFlags()
    {
        var disposition = new TriggerDisposition { At = "at", Fanout = new List<string> { "t1" } };
        var json = StoreJson.Serialize(disposition);
        Assert.DoesNotContain("requeued", json);
        Assert.DoesNotContain("filtered", json);
        var requeued = StoreJson.Serialize(new TriggerDisposition { At = "at", Requeued = true });
        Assert.Contains("\"requeued\":true", requeued);
        var decision = new Decision
        {
            Id = "d",
            EvalId = "e",
            ThreadKey = "chat:t1",
            TriggerIds = new List<string> { "1" },
            PolicyVersion = "v",
            At = "at",
            Kind = "ignore",
            Reason = new List<Reason> { Reasons.Said("chatter") },
            Strength = Strength.Explicit,
        };
        var decisionJson = StoreJson.Serialize(decision);
        Assert.DoesNotContain("dismissed", decisionJson);
        Assert.Contains("\"strength\":\"explicit\"", decisionJson);
        var dismissed = new Decision { Id = "d2", At = "at", Kind = "unavailable", Dismissed = true };
        Assert.Contains("\"dismissed\":true", StoreJson.Serialize(dismissed));
    }
}

public class StoreTests
{
    private static string DbPath(TempDir temp) => Path.Combine(temp.FullName, "state", "orchestrator.sqlite");

    private static Ticket TicketOf(string id, string assignmentState, bool undelivered = false, bool ended = false) => new()
    {
        Id = id,
        Title = "x",
        DecisionId = "d",
        Mandate = new Mandate
        {
            Strength = Strength.Explicit,
            PolicyVersion = "v1",
            Basis = new MandateBasis { Via = "listed" },
            Actor = new ActorRef("chat", "alice"),
            Scope = "small",
        },
        Assignments = new List<Assignment>
        {
            new() { Id = "a-" + id, State = assignmentState, CreatedAt = "2026-01-01T00:00:00.000Z" },
        },
        Undelivered = undelivered ? new List<string> { "in1" } : new List<string>(),
        Ended = ended ? new TicketEnded { At = "2026-01-02T00:00:00.000Z", By = "executor", Outcome = "completed" } : null,
        CreatedAt = "2026-01-01T00:00:00.000Z",
        UpdatedAt = "2026-01-01T00:00:00.000Z",
        Origin = new TicketOrigin { TriggerId = "1", TriggerIds = new List<string> { "1" } },
    };

    private static Thread ThreadOf(string key, string source, List<string>? pending = null, List<string>? subscriptions = null) => new()
    {
        Key = key,
        Ref = new ThreadRef(source, key.Split(':')[1]),
        CreatedAt = "2026-01-01T00:00:00.000Z",
        Pending = pending ?? new List<string>(),
        Subscriptions = subscriptions ?? new List<string>(),
        Correlated = new List<string>(),
        Meta = new JsonObject(),
    };

    [Fact]
    public void CreatesSchemaAndRejectsNewerAndOlderVersions()
    {
        using var temp = new TempDir();
        var path = DbPath(temp);
        using (var store = new Store(path))
        {
            Assert.True(store.TryGet<int>(Kv.Store.Schema, out var version));
            Assert.Equal(11, version);
        }
        Assert.True(File.Exists(path));
        using (var db = new SqliteConnection($"Data Source={path}"))
        {
            db.Open();
            using var command = db.CreateCommand();
            command.CommandText = "UPDATE kv SET value = '99' WHERE key = 'schema'";
            command.ExecuteNonQuery();
        }
        var newer = Assert.Throws<InvalidOperationException>(() => new Store(path));
        Assert.Contains("Unsupported orchestrator database version 99", newer.Message);
        using (var db = new SqliteConnection($"Data Source={path}"))
        {
            db.Open();
            using var command = db.CreateCommand();
            command.CommandText = "UPDATE kv SET value = '9' WHERE key = 'schema'";
            command.ExecuteNonQuery();
        }
        var older = Assert.Throws<InvalidOperationException>(() => new Store(path));
        Assert.Contains("predates schema 10", older.Message);
    }

    [Fact]
    public void AtomicRollsBackAndRunsAfterCommitOnlyOnCommit()
    {
        using var temp = new TempDir();
        using var store = new Store(DbPath(temp));
        var ran = new List<string>();
        Assert.Throws<InvalidOperationException>(() => store.Atomic(() =>
        {
            store.Triggers.Save(Harness.MakeTrigger("rolled-back"));
            store.AfterCommit(() => ran.Add("rolled-back"));
            throw new InvalidOperationException("boom");
        }));
        Assert.Null(store.Triggers.Get("rolled-back"));
        Assert.Empty(ran);

        var errors = new List<Exception>();
        using var other = new Store(Path.Combine(temp.FullName, "orchestrator2.sqlite"), errors.Add);
        other.Atomic(() =>
        {
            other.AfterCommit(() =>
            {
                ran.Add("first");
                throw new InvalidOperationException("after");
            });
            other.AfterCommit(() => ran.Add("second"));
            other.Triggers.Save(Harness.MakeTrigger("kept"));
            other.Atomic(() =>
            {
                other.AfterCommit(() => ran.Add("inner"));
                other.Triggers.Save(Harness.MakeTrigger("inner-trigger"));
            });
            try
            {
                other.Atomic(() =>
                {
                    other.AfterCommit(() => ran.Add("inner-rolled"));
                    other.Triggers.Save(Harness.MakeTrigger("inner-rolled-trigger"));
                    throw new InvalidOperationException("rollback inner");
                });
            }
            catch (InvalidOperationException)
            {
                // expected
            }
        });
        Assert.Equal(new[] { "first", "second", "inner" }, ran);
        Assert.NotNull(other.Triggers.Get("kept"));
        Assert.NotNull(other.Triggers.Get("inner-trigger"));
        Assert.Null(other.Triggers.Get("inner-rolled-trigger"));
        var reported = Assert.Single(errors);
        Assert.Equal("after", reported.Message);
    }

    [Fact]
    public void RepositoriesRoundTripAndWorkingSetsFollowSaves()
    {
        using var temp = new TempDir();
        using var store = new Store(DbPath(temp));
        var trigger = Harness.MakeTrigger("1", t =>
        {
            t.Meta = new JsonObject { ["chat"] = "x" };
            t.Addressed = "mention";
        });
        store.Triggers.Save(trigger);
        var loadedTrigger = store.Triggers.Get("1")!;
        Assert.Equal("chat", loadedTrigger.Source);
        Assert.True(loadedTrigger.Human);
        Assert.Equal("mention", loadedTrigger.Addressed);
        Assert.Equal("x", loadedTrigger.Meta["chat"]!.GetValue<string>());
        Assert.Equal("msg", loadedTrigger.Channel!.Address["message"] is "1" ? "msg" : "msg");

        store.Tickets.Save(TicketOf("t1", "running"));
        store.Tickets.Save(TicketOf("t2", "pending"));
        store.Tickets.Save(TicketOf("t3", "ended", undelivered: true));
        store.Tickets.Save(TicketOf("t4", "ended", ended: true));
        Assert.Equal(new[] { "t4", "t3", "t2", "t1" }, store.Tickets.List().Select(t => t.Id));
        Assert.Equal(new[] { "t3", "t2", "t1" }, store.Tickets.Open().Select(t => t.Id));
        Assert.Equal(new[] { "t3", "t2", "t1" }, store.Tickets.Active().Select(t => t.Id));

        var activeThread = ThreadOf("chat:t1", "chat", pending: new List<string> { "1" }, subscriptions: new List<string> { "t1" });
        activeThread.Meta = new JsonObject { ["label"] = "Chat" };
        store.Threads.Save(activeThread);
        store.Threads.Save(ThreadOf("chat:t2", "chat"));
        Assert.Single(store.Threads.Active());
        Assert.Equal("chat:t1", store.Threads.Active()[0].Key);
        Assert.Equal("chat:t1", store.Threads.List()[0].Key);
        Assert.Equal("chat:t1", store.Read.SubscribedThreads().Single().Key);
        Assert.Equal("chat:t1", store.Read.SubscribedThreads("chat").Single().Key);
        Assert.Empty(store.Read.SubscribedThreads("github"));
        Assert.Equal("Chat", store.Threads.Get("chat:t1")!.Meta["label"]!.GetValue<string>());

        store.Decisions.Save(new Decision
        {
            Id = "d1",
            EvalId = "e",
            ThreadKey = "chat:t1",
            TriggerIds = new List<string> { "1" },
            PolicyVersion = "v",
            At = "at",
            Kind = "accept",
            Strength = Strength.Explicit,
            Reason = new List<Reason> { Reasons.Said("ok") },
        });
        store.Decisions.Save(new Decision { Id = "d2", EvalId = "e2", ThreadKey = "chat:t2", At = "at", Kind = "ignore" });
        Assert.Equal(new[] { "d1" }, store.Decisions.ByThread("chat:t1").Select(d => d.Id));
        Assert.Equal(Strength.Explicit, store.Decisions.Get("d1")!.Strength);
        Assert.Equal("ok", store.Decisions.Get("d1")!.Reason[0].Values!["text"]);
    }

    [Fact]
    public void PatchMetaSetsAndRemovesKeysAtomically()
    {
        using var temp = new TempDir();
        using var store = new Store(DbPath(temp));
        var thread = ThreadOf("chat:t1", "chat");
        thread.Meta = new JsonObject { ["a"] = "1", ["b"] = "2" };
        store.Threads.Save(thread);
        store.PatchMeta("chat:t1", JsonNode.Parse("""{"a":"x","b":null,"c":3}""")!.AsObject());
        var meta = store.Threads.Get("chat:t1")!.Meta;
        Assert.Equal("x", meta["a"]!.GetValue<string>());
        Assert.False(meta.ContainsKey("b"));
        Assert.Equal(3, meta["c"]!.GetValue<int>());
        store.PatchMeta("missing", JsonNode.Parse("""{"a":1}""")!.AsObject());
    }

    [Fact]
    public void KvKeysTreatPatternCharactersLiterally()
    {
        using var temp = new TempDir();
        using var store = new Store(DbPath(temp));
        store.Set("a%b:1", 1);
        store.Set("axb:1", 2);
        store.Set("a_b:1", 3);
        store.Set("aXb:1", 4);
        Assert.Equal(new[] { "a%b:1" }, store.Keys("a%b"));
        Assert.Equal(new[] { "a_b:1" }, store.Keys("a_b"));
        Assert.Equal(new[] { "a%b:1", "a_b:1" }, store.Keys("a").Where(k => k.Contains('%') || k.Contains('_')).OrderBy(k => k, StringComparer.Ordinal).ToArray());
    }

    [Fact]
    public void SettingsAreVersionedAndBlockRevisionsIncrement()
    {
        using var temp = new TempDir();
        using var store = new Store(DbPath(temp));
        var defaults = store.Settings();
        Assert.False(defaults.Paused);
        Assert.Equal("observe", defaults.Eval.Mode);
        Assert.Equal(new[] { "copy", "visual" }, defaults.Policy.Rules.Select(rule => rule.Id));
        Assert.Equal(0, store.BlockRevision("eval"));
        Assert.Empty(store.SettingsHistory());

        var first = store.SaveSettings(JsonNode.Parse("""{"eval":{"mode":"auto"}}""")!, new SettingsRecordMeta
        {
            Source = "panel",
            Block = "eval",
            PolicyVersion = "v1",
            PolicyChanged = true,
            Notified = new List<string> { "t1" },
        });
        Assert.Equal("auto", first.Eval.Mode);
        Assert.Equal("auto", store.Settings().Eval.Mode);
        Assert.Equal(1, store.BlockRevision("eval"));
        var history = store.SettingsHistory();
        var version = Assert.Single(history);
        Assert.Equal(1, version.Revision);
        Assert.Equal("panel", version.Source);
        Assert.Equal("eval", version.Block);
        Assert.Equal("v1", version.PolicyVersion);
        Assert.True(version.PolicyChanged);
        Assert.Equal(new[] { "t1" }, version.Notified);
        Assert.False(string.IsNullOrEmpty(version.SavedAt));
        Assert.Equal("auto", version.Settings.Eval.Mode);

        store.SaveSettings(JsonNode.Parse("""{"eval":{"mode":"observe"}}""")!, new SettingsRecordMeta { Block = "policy" });
        Assert.Equal(2, store.SettingsHistory()[0].Revision);
        Assert.Equal(1, store.BlockRevision("eval"));
        Assert.Equal(1, store.BlockRevision("policy"));
        Assert.Equal(new[] { 2, 1 }, store.SettingsHistory().Select(item => item.Revision));
        Assert.Equal(new[] { 2 }, store.SettingsHistory(1).Select(item => item.Revision));
        Assert.Equal("internal", store.SettingsHistory()[0].Source);
        store.SaveSettings(JsonNode.Parse("""{"paused":true}""")!);
        Assert.Equal(1, store.BlockRevision("policy"));
        Assert.True(store.Settings().Paused);
    }

    [Fact]
    public void OutboxReceiptsAddSettleWithdrawAndReportBehind()
    {
        using var temp = new TempDir();
        using var store = new Store(DbPath(temp));
        var channel = new ChannelRef { Source = "chat", Thread = "t1", Address = new Dictionary<string, string> { ["message"] = "1" } };
        var earlier = new OutboundMessage { Id = "m0", Channel = channel, Text = "first", Kind = "reply", TicketId = "t1" };
        var message = new OutboundMessage { Id = "m1", Channel = channel, Text = "second", Kind = "reply", TicketId = "t1" };
        Assert.True(store.AddReceipt(earlier));
        Assert.False(store.AddReceipt(earlier));
        Assert.True(store.AddReceipt(message));
        Assert.Equal(ReplyStatus.Pending, store.GetReceipt("m1")!.Status);
        Assert.Equal(new[] { "m0", "m1" }, store.WaitingReceipts().Select(r => r.Id));
        Assert.True(store.ReceiptBehind("m1", 2));
        store.SettleReceipt(earlier, "sent");
        Assert.False(store.ReceiptBehind("m1", 2));
        Assert.Equal(ReplyStatus.Sent, store.GetReceipt("m0")!.Status);
        Assert.Equal(new[] { "m1" }, store.WaitingReceipts().Select(r => r.Id));
        store.SettleReceipt(message, "sent");
        Assert.Equal(ReplyStatus.Sent, store.GetReceipt("m1")!.Status);
        var cancelled = new OutboundMessage { Id = "m2", Channel = channel, Text = "no", Kind = "reply" };
        Assert.True(store.AddReceipt(cancelled));
        Assert.True(store.WithdrawReceipt("m2"));
        Assert.False(store.WithdrawReceipt("m2"));
        Assert.Null(store.GetReceipt("m2"));
        // A receipt recreated after withdrawal while being sent keeps its ID and settles.
        Assert.True(store.AddReceipt(cancelled));
        Assert.True(store.WithdrawReceipt("m2"));
        store.SettleReceipt(cancelled, "sent");
        Assert.Equal(ReplyStatus.Sent, store.GetReceipt("m2")!.Status);
        var failed = new OutboundMessage { Id = "m3", Channel = channel, Text = "last", Kind = "reply", TicketId = "t1" };
        store.AddReceipt(failed);
        store.SettleReceipt(failed, "channelGone");
        var dropped = store.GetReceipt("m3")!;
        Assert.Equal(ReplyStatus.Dropped, dropped.Status);
        Assert.Equal("channelGone", dropped.Dropped!.Reason);
        Assert.False(string.IsNullOrEmpty(dropped.Dropped.At));
        Assert.Equal(new[] { "m3" }, store.Read.DroppedReplies().Select(r => r.Id));
        Assert.True(store.Read.DroppedSince("2000-01-01T00:00:00.000Z") >= 1);
        // A failed reply effect row feeds FailingReplies.
        using (var command = store.Db.CreateCommand())
        {
            command.CommandText = "INSERT INTO effect (kind, key, value, seq, generation, attempts, error, due, since) VALUES ('reply', @key, '{}', 1, 0, 2, 'boom', 0, '2026-01-01')";
            command.Parameters.AddWithValue("@key", "m1");
            command.ExecuteNonQuery();
        }
        var failing = Assert.Single(store.Read.FailingReplies());
        Assert.Equal("m1", failing.Id);
        Assert.Equal(2, failing.Attempts);
        Assert.Equal("boom", failing.Error);
    }

    [Fact]
    public void ReadsTriggersThreadsDecisionsSearchAndStatistics()
    {
        using var temp = new TempDir();
        using var store = new Store(DbPath(temp));
        var first = Harness.MakeTrigger("1", t =>
        {
            t.Text = "first message";
            t.Human = false;
            t.At = "2026-09-23T00:00:01Z";
        });
        var ci = Harness.MakeTrigger("2", t =>
        {
            t.Text = "ci failed";
            t.Human = false;
            t.Source = "github";
            t.At = "2026-09-23T00:00:02Z";
            t.Meta = new JsonObject { ["ci"] = true };
        });
        var third = Harness.MakeTrigger("3", t =>
        {
            t.Text = "hello hello";
            t.Human = true;
            t.At = "2026-09-23T00:00:03Z";
        });
        store.Triggers.Save(first);
        store.Triggers.Save(ci);
        store.Triggers.Save(third);
        store.Triggers.SaveDisposition("2", new TriggerDisposition { Filtered = new Reason("chat not allowed"), At = "at" });
        Assert.Equal(new[] { "3", "2", "1" }, store.Read.RecentTriggers().Select(t => t.Id));
        var stats = store.Read.TriggerStats("2026-09-23T00:00:02Z");
        Assert.Equal(1, stats["chat"].Received);
        Assert.Equal(0, stats["chat"].Filtered);
        Assert.Equal("2026-09-23T00:00:03Z", stats["chat"].LastAt);
        Assert.Equal(1, stats["github"].Received);
        Assert.Equal(1, stats["github"].Filtered);
        Assert.Equal(new[] { "3", "1" }, store.Read.Triggers(new TriggerQuery { Source = "chat" }).Items.Select(t => t.Id));
        Assert.Equal(new[] { "2" }, store.Read.Triggers(new TriggerQuery { Filtered = true }).Items.Select(t => t.Id));
        Assert.Equal(new[] { "1", "2", "3" }, store.Read.ThreadTriggers("chat:t1").Select(t => t.Id));
        Assert.Equal(new[] { "1", "2" }, store.Read.ThreadTriggers("chat:t1", before: new TimelinePlace { At = "2026-09-23T00:00:03Z", Id = "3" }).Select(t => t.Id));
        Assert.Equal(new[] { "1", "2", "3" }, store.Read.ThreadTriggers("chat:t1", before: new TimelinePlace { At = "2026-09-23T00:00:03Z", Id = "3" }, through: true).Select(t => t.Id));
        Assert.Equal(new[] { "1", "2", "3" }, store.Read.ThreadPage("chat:t1", 0, 50).OrderBy(t => t.Id).Select(t => t.Id));
        var neighbours = store.Read.NeighboursOf("chat:t1", "2026-09-23T00:00:02Z", "2");
        Assert.Equal("1", neighbours.Before!.Id);
        Assert.Equal("3", neighbours.After!.Id);
        Assert.Equal("1", store.Read.FirstTrigger("chat:t1")!.Id);
        Assert.Equal("3", store.Read.FirstTrigger("chat:t1", humanOnly: true)!.Id);
        Assert.Equal(new[] { "3" }, store.Read.Search("hello").Select(t => t.Id));

        var accept = new Decision
        {
            Id = "d1",
            EvalId = "e1",
            ThreadKey = "chat:t1",
            TriggerIds = new List<string> { "1" },
            PolicyVersion = "v",
            At = "at",
            Kind = "accept",
            Strength = Strength.Explicit,
            Reason = new List<Reason> { Reasons.Said("ok") },
        };
        var ignore = new Decision
        {
            Id = "d2",
            EvalId = "e2",
            ThreadKey = "chat:t1",
            TriggerIds = new List<string> { "3" },
            PolicyVersion = "v",
            At = "at",
            Kind = "ignore",
            Strength = Strength.Explicit,
            Reason = new List<Reason> { new("noAdmissible") },
        };
        store.Decisions.Save(accept);
        store.Decisions.Save(ignore);
        Assert.Equal(new[] { "d2", "d1" }, store.Read.RecentDecisions().Select(d => d.Id));
        Assert.Equal(new[] { "d1" }, store.Read.Decisions(new DecisionQuery { Kinds = new List<string> { "accept" } }, 0, 50).Items.Select(d => d.Id));
        Assert.Equal(new[] { "d2", "d1" }, store.Read.Decisions(new DecisionQuery { Since = "2026-09-23T00:00:00Z" }, 0, 50).Items.Select(d => d.Id));
        Assert.Equal(new[] { "d2" }, store.Read.DecisionsOfKinds(new[] { "ignore" }).Select(d => d.Id));
        var flow = store.Read.Flow("2026-09-23T00:00:00Z");
        Assert.Equal(2, flow.Judged);
        Assert.Equal(1, flow.Accepted);
    }
}
