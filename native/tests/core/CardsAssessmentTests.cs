using System.Text.Json.Nodes;
using RHarness.Core;
using Xunit;

namespace RHarness.Core.Tests;

public class CardsTests
{
    private static Ticket TicketOf(string id, Action<Ticket>? configure = null)
    {
        var ticket = new Ticket
        {
            Id = id,
            Title = "Fix it",
            DecisionId = "d1",
            Mandate = new Mandate
            {
                Strength = Strength.Explicit,
                PolicyVersion = "v",
                Actor = new ActorRef("chat", "alice"),
                Scope = "small",
                Basis = new MandateBasis { Via = "listed" },
            },
            Assignments = new List<Assignment>
            {
                new() { Id = "a1", State = "running", CreatedAt = "2026-01-01T00:00:00Z" },
            },
            Inputs = new List<TicketInput>(),
            Undelivered = new List<string>(),
            CreatedAt = "2026-01-01T00:00:00Z",
            UpdatedAt = "2026-01-01T00:00:00Z",
            Origin = new TicketOrigin { TriggerId = "1", TriggerIds = new List<string> { "1" } },
            Execution = new Execution { Name = "fix-it", Directory = "C:/work/fix-it" },
        };
        configure?.Invoke(ticket);
        return ticket;
    }

    [Fact]
    public void PreviewCollapsesWhitespaceAndTruncatesTo160Chars()
    {
        // Like the TypeScript regex replace, runs of whitespace collapse to one space without trimming.
        Assert.Equal(" a b c ", Cards.Preview(" a\n\t b   c "));
        var longText = new string('x', 200);
        var preview = Cards.Preview(longText);
        Assert.Equal(160, preview.Length);
        Assert.Equal(longText[..160], preview);
    }

    [Fact]
    public void TextPageSlicesByUtf16CodeUnitsAndReportsNextOffset()
    {
        var page = Cards.TextPage("thread/x", "hello world", 0, 5);
        Assert.Equal("thread/x", page["resource"]!.GetValue<string>());
        Assert.Equal(0, page["offset"]!.GetValue<int>());
        Assert.Equal(11, page["total_chars"]!.GetValue<int>());
        Assert.Equal(5, page["next_offset"]!.GetValue<int>());
        Assert.Equal("hello", page["text"]!.GetValue<string>());
        var last = Cards.TextPage("thread/x", "hello world", 5, 50);
        Assert.Null(last["next_offset"]);
        Assert.Equal(" world", last["text"]!.GetValue<string>());
        // Concatenated pages reconstruct the exact string.
        var joined = Cards.TextPage("r", "abc😀def", 0, 4)["text"]!.GetValue<string>()
            + Cards.TextPage("r", "abc😀def", 4, 100)["text"]!.GetValue<string>();
        Assert.Equal("abc😀def", joined);
    }

    [Fact]
    public void TicketCardShowsStageOrEndedOutcomeWithPullNumberAndAttention()
    {
        var running = TicketOf("t1");
        var card = Cards.TicketCard(running);
        Assert.Equal("t1", card["ticket_id"]!.GetValue<string>());
        Assert.Equal("working", card["state"]!.GetValue<string>());
        Assert.Equal("explicit", card["strength"]!.GetValue<string>());
        Assert.Equal("ticket/t1", card["read"]!.GetValue<string>());
        Assert.False(card.ContainsKey("ended"));
        Assert.False(card.ContainsKey("attention"));
        Assert.False(card.ContainsKey("pr_number"));

        var pending = TicketOf("t2", ticket => ticket.Assignments = new List<Assignment>
        {
            new() { Id = "a", State = "pending", CreatedAt = "at" },
        });
        Assert.Equal("working/queued", Cards.CardState(pending));
        var idle = TicketOf("t3", ticket => ticket.Assignments[0].Report = new AssignmentReport
        {
            State = "waiting",
            Summary = "waiting on ci",
            At = "at",
        });
        Assert.Equal("idle", Cards.CardState(idle));
        Assert.Equal("waiting on ci", Cards.TicketCard(idle)["preview"]!.GetValue<string>());
        var ready = TicketOf("t4", ticket => ticket.Assignments[0].Report = new AssignmentReport
        {
            State = "ready",
            Summary = "done",
            At = "at",
        });
        Assert.Equal("person/review", Cards.CardState(ready));
        var attention = TicketOf("t5", ticket =>
        {
            ticket.Attention = new Attention { Id = "q1", Question = "Which one?", TriggerId = "tr" };
            ticket.Follows = new List<Follow>
            {
                new() { Thread = "github:12", Own = true },
                new() { Thread = "github:13", Own = true, Closed = new FollowClose { Outcome = "closed", At = "at" } },
            };
        });
        var attentionCard = Cards.TicketCard(attention);
        Assert.Equal("person/answer", attentionCard["state"]!.GetValue<string>());
        Assert.Equal(12, attentionCard["pr_number"]!.GetValue<int>());
        Assert.Equal("Which one?", attentionCard["attention"]!["question"]!.GetValue<string>());
        Assert.Equal("tr", attentionCard["attention"]!["trigger_id"]!.GetValue<string>());
        var ended = TicketOf("t6", ticket =>
        {
            ticket.Ended = new TicketEnded { At = "at", By = "executor", Outcome = "completed" };
            ticket.Follows = new List<Follow>
            {
                new() { Thread = "github:20", Own = true, Closed = new FollowClose { Outcome = "merged", At = "at" } },
                new() { Thread = "github:21", Own = true, Closed = new FollowClose { Outcome = "closed", At = "at" } },
            };
        });
        var endedCard = Cards.TicketCard(ended);
        Assert.Equal("completed", endedCard["state"]!.GetValue<string>());
        Assert.Equal("completed", endedCard["ended"]!["reason"]!.GetValue<string>());
        Assert.Equal("executor", endedCard["ended"]!["by"]!.GetValue<string>());
        Assert.Equal(21, endedCard["pr_number"]!.GetValue<int>());
    }

    [Fact]
    public void InputLineAndAssignmentLineSummarizeOrReference()
    {
        var ticket = TicketOf("t1", item => item.Undelivered = new List<string> { "i-short", "i-long" });
        var shortInput = new TicketInput { Id = "i-short", Kind = "text", Text = "hi", At = "at" };
        var shortLine = Cards.InputLine(ticket, shortInput);
        Assert.Equal("text", shortLine["kind"]!.GetValue<string>());
        Assert.Equal("hi", shortLine["text"]!.GetValue<string>());
        Assert.True(shortLine["undelivered"]!.GetValue<bool>());
        var longInput = new TicketInput { Id = "i-long", Kind = "text", Text = new string('y', 100), At = "at" };
        var longLine = Cards.InputLine(ticket, longInput);
        Assert.Equal(80, longLine["preview"]!.GetValue<string>().Length);
        Assert.Equal(100, longLine["chars"]!.GetValue<int>());
        Assert.Equal(Cards.InputResource("t1", "i-long"), longLine["read"]!.GetValue<string>());
        Assert.Contains("input/", longLine["read"]!.GetValue<string>());
        var triggerInput = new TicketInput { Id = "i-trigger", Kind = "trigger", TriggerId = "tr1", At = "at" };
        Assert.Equal("tr1", Cards.InputLine(ticket, triggerInput)["trigger_id"]!.GetValue<string>());
        var reopen = new TicketInput { Id = "i-reopen", Kind = "reopen", DecisionId = "d9", At = "at" };
        Assert.Equal("d9", Cards.InputLine(ticket, reopen)["decision_id"]!.GetValue<string>());
        var reopenWorker = Cards.InputLine(ticket, reopen, worker: true);
        Assert.False(reopenWorker.ContainsKey("decision_id"));
        Assert.Equal($"ticket/t1/input/{Ids.Key("i-reopen")}", reopenWorker["read"]!.GetValue<string>());
        var note = new TicketInput { Id = "i-note", Kind = "note", Text = "ctx", At = "at" };
        var noteLine = Cards.InputLine(ticket, note);
        Assert.Equal(Cards.InputResource("t1", "i-note"), noteLine["read"]!.GetValue<string>());
        Assert.False(noteLine.ContainsKey("text"));

        var assignment = new Assignment
        {
            Id = "a1",
            State = "ended",
            CreatedAt = "2026-01-01T00:00:00Z",
            EndedReason = "dropped",
            Report = new AssignmentReport { State = "dropped", Summary = new string('z', 120), At = "at" },
        };
        var line = Cards.AssignmentLine(ticket, assignment);
        Assert.Equal("a1", line["id"]!.GetValue<string>());
        Assert.Equal("ended", line["state"]!.GetValue<string>());
        Assert.False(string.IsNullOrEmpty(line["ended_reason"]!.GetValue<string>()));
        Assert.Equal(100, line["report"]!["preview"]!.GetValue<string>().Length);
        Assert.Equal(120, line["report"]!["chars"]!.GetValue<int>());
        Assert.Equal("ticket/t1/report/a1", line["report"]!["read"]!.GetValue<string>());
    }

    [Fact]
    public void TicketDetailsAndNewestPageProjectFirstPagesNewestFirst()
    {
        var ticket = TicketOf("t1");
        ticket.Origin.TriggerId = "tr";
        for (var index = 0; index < 12; index++)
            ticket.Inputs.Add(new TicketInput { Id = $"i{index}", Kind = "text", Text = "x", At = "at" });
        ticket.Inputs.Add(new TicketInput { Id = "trigger-in", Kind = "trigger", TriggerId = "tr", At = "at" });
        var batch = new List<Trigger> { Harness.MakeTrigger("2") };
        var details = Cards.TicketDetails(ticket, new List<Cards.TicketThread>
        {
            new() { Thread = "chat:t1", Bound = true },
            new() { Thread = "chat:t2", Context = true },
        }, batch);
        Assert.Equal("t1", details["ticket_id"]!.GetValue<string>());
        Assert.False(details.ContainsKey("preview"));
        Assert.Equal("tr", details["trigger_id"]!.GetValue<string>());
        Assert.Equal("d1", details["decision_id"]!.GetValue<string>());
        Assert.Equal("C:/work/fix-it", details["directory"]!.GetValue<string>());
        Assert.Equal("small", details["scope"]!.GetValue<string>());
        Assert.Equal("alice", details["requested_by"]!.GetValue<string>());
        Assert.Equal("ticket/t1/assignment", details["assignment"]!.GetValue<string>());
        Assert.Equal("ticket/t1/result", details["result"]!.GetValue<string>());
        Assert.Equal("ticket/t1/transcript", details["transcript"]!.GetValue<string>());
        var threads = details["threads"]!.AsArray();
        Assert.True(threads[0]!["bound"]!.GetValue<bool>());
        Assert.True(threads[1]!["context"]!.GetValue<bool>());
        Assert.Single(details["batch"]!.AsArray());
        var inputs = details["inputs"]!;
        Assert.Equal(10, inputs["items"]!.AsArray().Count);
        Assert.Equal("trigger", inputs["items"]![0]!["kind"]!.GetValue<string>());
        Assert.Equal("text", inputs["items"]![9]!["kind"]!.GetValue<string>());
        Assert.Equal("ticket/t1/inputs", inputs["next_resource"]!.GetValue<string>());
        Assert.Equal(10, inputs["next_offset"]!.GetValue<int>());
        var workerDetails = Cards.TicketDetails(ticket, new List<Cards.TicketThread>(), new List<Trigger>(), worker: true);
        Assert.False(workerDetails.ContainsKey("decision_id"));
    }

    [Fact]
    public void RelatedTicketsOrdersOpenThenNewestAndLimitsToEight()
    {
        var tickets = new List<Ticket>();
        for (var index = 0; index < 10; index++)
            tickets.Add(TicketOf($"o{index}", ticket => ticket.CreatedAt = $"2026-01-{index + 10:00}T00:00:00Z"));
        tickets.Add(TicketOf("ended-new", ticket =>
        {
            ticket.CreatedAt = "2026-12-01T00:00:00Z";
            ticket.Ended = new TicketEnded { At = "at", By = "executor", Outcome = "completed" };
        }));
        tickets.Add(TicketOf("ended-old", ticket =>
        {
            ticket.CreatedAt = "2020-01-01T00:00:00Z";
            ticket.Ended = new TicketEnded { At = "at", By = "executor", Outcome = "completed" };
        }));
        var result = Cards.RelatedTickets(tickets);
        Assert.Equal(12, result["tickets_total"]!.GetValue<int>());
        var related = result["related_tickets"]!.AsArray();
        Assert.Equal(8, related.Count);
        Assert.Equal("o9", related[0]!["ticket_id"]!.GetValue<string>());
        Assert.Equal("o2", related[7]!["ticket_id"]!.GetValue<string>());
    }

    [Fact]
    public void TriggerThreadAndDecisionCardsProjectTheirFields()
    {
        var triggerText = "hello   world";
        var trigger = Harness.MakeTrigger("1", item =>
        {
            item.Url = "https://example/1";
            item.Text = triggerText;
        });
        var disposition = new TriggerDisposition
        {
            At = "at",
            Filtered = new Reason("chat not allowed"),
            DecisionId = "d1",
            Fanout = new List<string> { "t1" },
        };
        var card = Cards.TriggerCard(trigger, disposition);
        Assert.Equal("1", card["trigger_id"]!.GetValue<string>());
        Assert.Equal("https://example/1", card["source_url"]!.GetValue<string>());
        Assert.Equal("alice", card["actor"]!.GetValue<string>());
        Assert.Equal("chat:t1", card["thread"]!.GetValue<string>());
        Assert.Equal("hello world", card["preview"]!.GetValue<string>());
        Assert.Equal(triggerText.Length, card["chars"]!.GetValue<int>());
        Assert.Equal("d1", card["disposition"]!["decision_id"]!.GetValue<string>());
        Assert.Equal("t1", card["disposition"]!["delivered_to"]![0]!.GetValue<string>());
        Assert.False(string.IsNullOrEmpty(card["disposition"]!["filtered"]!.GetValue<string>()));

        var thread = new Thread
        {
            Key = "chat:t1",
            Ref = new ThreadRef("chat", "t1"),
            CreatedAt = "at",
            Pending = new List<string> { "1" },
            Subscriptions = new List<string> { "t1" },
            Correlated = new List<string>(),
            Meta = new JsonObject { ["url"] = "https://example/thread", ["pollError"] = "offline" },
            Evaluating = new Evaluation { Id = "e1", ThreadKey = "chat:t1", TriggerIds = new List<string> { "1" }, StartedAt = "s", Deadline = "d" },
        };
        var threadCard = Cards.ThreadCard(thread, "Chat");
        Assert.Equal("Chat", threadCard["label"]!.GetValue<string>());
        Assert.Equal(1, threadCard["pending"]!.GetValue<int>());
        Assert.Equal("s", threadCard["evaluating"]!["since"]!.GetValue<string>());
        Assert.Equal("offline", threadCard["error"]!.GetValue<string>());
        Assert.Equal("https://example/thread", threadCard["url"]!.GetValue<string>());

        var decision = new Decision
        {
            Id = "d1",
            EvalId = "e1",
            ThreadKey = "chat:t1",
            TriggerIds = new List<string> { "1" },
            PolicyVersion = "v",
            At = "at",
            Kind = "accept",
            Reason = new List<Reason> { Reasons.Said("ok") },
            Strength = Strength.Explicit,
            TicketId = "t1",
            Mandate = new Mandate
            {
                Strength = Strength.Explicit,
                PolicyVersion = "v",
                Basis = new MandateBasis { Via = "listed" },
            },
            Audit = new JsonObject { ["matches"] = new JsonArray() },
        };
        var decisionCard = Cards.DecisionCard(decision);
        Assert.Equal("d1", decisionCard["decision_id"]!.GetValue<string>());
        Assert.Equal("t1", decisionCard["ticket_id"]!.GetValue<string>());
        Assert.Contains("ok", decisionCard["reason"]!.GetValue<string>());
        var details = Cards.DecisionDetails(decision);
        Assert.NotNull(details["mandate"]);
        Assert.False(details["mandate"]!.AsObject().ContainsKey("policyVersion"));
        Assert.NotNull(details["audit"]);
    }
}

public class MasterAssessorTests
{
    private sealed class DelegatingAssessor : IAssessor
    {
        public IAssessor? Inner { get; set; }
        public List<Candidate> Requests { get; } = new();
        public List<string> Released { get; } = new();
        public void Request(Candidate candidate)
        {
            Requests.Add(candidate);
            Inner?.Request(candidate);
        }
        public void Release(string evalId)
        {
            Released.Add(evalId);
            Inner?.Release(evalId);
        }
    }

    private sealed class Fixture : IDisposable
    {
        public TempDir Temp { get; } = new();
        public Store Store { get; }
        public HealthBoard Board { get; } = new();
        public Effects Effects { get; }
        public MemoryRepositories Repo { get; } = new();
        public PolicyStub Policy { get; } = new();
        public ScopeStub Scope { get; } = new();
        public OutboxStub Outbox { get; } = new();
        public ExecutorStub Executor { get; } = new();
        public DelegatingAssessor Delegating { get; } = new();
        public Settings Settings { get; set; } = SettingsJson.Defaults();
        public Engine Engine { get; }
        public AssessorHost Host { get; }
        public MasterAssessor Assessor { get; }
        public List<(string RequestId, string Text, IReadOnlyList<PanelImage>? Images)> Delivered { get; } = new();
        public Func<Trigger, TriggerContext?> ThreadContext { get; set; } = _ => null;
        public Commands Commands { get; set; }

        public Fixture(Action<Fixture>? configure = null)
        {
            Store = new Store(Path.Combine(Temp.FullName, "orchestrator.sqlite"));
            Effects = new Effects(Store, Board);
            Settings.Eval.Mode = "auto";
            Commands = new Commands(() => throw new InvalidOperationException("no deployment"),
                new Dictionary<string, string?>(), CancellationToken.None);
            Engine = new Engine(new EngineOptions
            {
                Repo = Repo,
                Policy = () => Policy,
                Scope = Scope,
                Assessor = Delegating,
                Executor = Executor,
                Outbox = Outbox,
                Now = () => "2026-09-23T00:00:00.000Z",
                Emit = _ => { },
            });
            Host = new AssessorHost
            {
                Engine = Engine,
                Commands = Commands,
                Machine = new Machine { StateDir = Temp.FullName, AdmissionContextMaxPages = 5, AdmissionContextTimeoutMs = 5000 },
                Effects = Effects,
                Settings = () => Settings,
                ThreadContext = trigger => ThreadContext(trigger),
                Deliver = (requestId, text, images) =>
                {
                    Delivered.Add((requestId, text, images));
                    return Task.CompletedTask;
                },
                CandidateCard = _ => Task.FromResult(new JsonObject { ["candidate_id"] = "c1" }),
            };
            Assessor = new MasterAssessor(Host);
            Delegating.Inner = Assessor;
            configure?.Invoke(this);
        }

        public void Dispose()
        {
            Assessor.Stop();
            Store.Dispose();
            Temp.Dispose();
        }

        public Candidate StartInferredCandidate(string id = "1")
        {
            Policy.GateOverride = (trigger, thread, tickets) =>
                GateResult.Admit(Strength.Inferred, new MandateBasis { Via = "admission" });
            Engine.Receive(Harness.MakeTrigger(id));
            Engine.EvaluateDue();
            return Delegating.Requests[^1];
        }
    }

    private static Assessment AcceptAssessment(string worktree = "fix-plan") => new()
    {
        Decision = "accept",
        RuleAssessments = new List<RuleAssessment>
        {
            new() { RuleId = "copy", Matched = true, Reason = "matches" },
            new() { RuleId = "visual", Matched = false, Reason = "no" },
        },
        Direction = new AdmissionDirection
        {
            ImplementationRequested = true,
            TargetBasis = "specified",
            RequiresDesignDecision = false,
            Evidence = "evidence",
        },
        Title = "Fix plan",
        Scope = "small",
        Reason = "requested",
        IntentEvidence = "quote",
        Acknowledgement = "ok",
        WorktreeName = worktree,
    };

    [Fact]
    public async Task DeliversCandidateCardThroughTheAssessmentEffect()
    {
        using var fx = new Fixture();
        var candidate = fx.StartInferredCandidate();
        Assert.Single(fx.Delegating.Requests);
        fx.Effects.Start();
        await fx.Effects.IdleAsync("assessment");
        var delivery = Assert.Single(fx.Delivered);
        Assert.Equal($"candidate:{candidate.EvalId}", delivery.RequestId);
        var message = JsonNode.Parse(delivery.Text)!;
        Assert.Equal("candidate", message["kind"]!.GetValue<string>());
        Assert.Equal("c1", message["candidate_id"]!.GetValue<string>());
        Assert.False(string.IsNullOrEmpty(fx.Repo.Threads.Get("chat:t1")!.Evaluating!.Delivered));
    }

    [Fact]
    public async Task ContextReportsTriggerSourceBatchAndMissingThreadContext()
    {
        using var fx = new Fixture();
        var candidate = fx.StartInferredCandidate();
        fx.Effects.Start();
        await fx.Effects.IdleAsync("assessment");
        var payload = await fx.Assessor.ContextAsync("1");
        Assert.Equal("1", payload["trigger_id"]!.GetValue<string>());
        Assert.Equal("inferred", payload["strength"]!.GetValue<string>());
        Assert.Equal("auto", payload["mode"]!.GetValue<string>());
        Assert.Equal("chat", payload["source"]!["kind"]!.GetValue<string>());
        Assert.Equal("alice", payload["source"]!["actor"]!.GetValue<string>());
        Assert.Equal("chat:t1", payload["source"]!["thread"]!.GetValue<string>());
        Assert.Equal("message 1", payload["text"]!.GetValue<string>());
        Assert.Equal(candidate.PolicyVersion, payload["policy_version"]!.GetValue<string>());
        Assert.Equal(MasterAssessor.NoContext, payload["thread"]!["error"]!.GetValue<string>());
        Assert.False(payload["thread"]!["complete"]!.GetValue<bool>());
        Assert.Empty(payload["related_tickets"]!.AsArray());
        Assert.Equal(0, payload["tickets_total"]!.GetValue<int>());
        Assert.False(payload.ContainsKey("batch"));
    }

    [Fact]
    public async Task ContextBuildsThreadWindowWithTriggerAndNeighbourText()
    {
        using var fx = new Fixture();
        var messages = new List<ContextMessage>
        {
            new() { Id = "m0", From = "bob", At = "t0", Text = "earlier" },
            new() { Id = "msg-1", From = "alice", At = "t1", Text = "trigger text" },
            new() { Id = "m2", From = "bob", At = "t2", Text = "later", Bot = true },
            new() { Id = "m3", From = "bob", At = "t3", Text = "deleted one", Deleted = true },
        };
        fx.ThreadContext = trigger => new TriggerContext
        {
            MessageId = "msg-1",
            Read = (commands, part, cursor) => Task.FromResult(new ContextPart
            {
                Messages = messages,
                Next = null,
            }),
            Images = text => new List<string>(),
        };
        fx.StartInferredCandidate();
        fx.Effects.Start();
        await fx.Effects.IdleAsync("assessment");
        var payload = await fx.Assessor.ContextAsync("1");
        var thread = payload["thread"]!;
        Assert.True(thread["complete"]!.GetValue<bool>());
        Assert.Equal(4, thread["loaded_messages"]!.GetValue<int>());
        Assert.True(thread["source_found"]!.GetValue<bool>());
        Assert.False(thread.AsObject().ContainsKey("next_cursor"));
        var items = thread["messages"]!.AsArray();
        Assert.Equal("m0", items[0]!["id"]!.GetValue<string>());
        Assert.Equal("earlier", items[0]!["text"]!.GetValue<string>());
        Assert.Equal("t0", items[0]!["at"]!.GetValue<string>());
        Assert.Equal("msg-1", items[1]!["id"]!.GetValue<string>());
        Assert.True(items[1]!["trigger"]!.GetValue<bool>());
        Assert.False(items[1]!.AsObject().ContainsKey("text"));
        Assert.True(items[2]!["bot"]!.GetValue<bool>());
        Assert.Equal("later", items[2]!["text"]!.GetValue<string>());
        Assert.True(items[3]!["deleted"]!.GetValue<bool>());
        Assert.False(items[3]!.AsObject().ContainsKey("text"));
    }

    [Fact]
    public async Task ReadServesMessagesThreadPagesAndImages()
    {
        var pageCalls = new List<(string Part, string? Cursor)>();
        var imageRead = new List<(string Id, string Key)>();
        using var fx = new Fixture();
        fx.ThreadContext = trigger => new TriggerContext
        {
            MessageId = "msg-1",
            Read = (commands, part, cursor) =>
            {
                pageCalls.Add((part, cursor));
                if (part == "thread" && cursor is null)
                {
                    return Task.FromResult(new ContextPart
                    {
                        Messages = new List<ContextMessage>
                        {
                            new() { Id = "msg-1", From = "alice", At = "t1", Text = "first" },
                            new() { Id = "m2", From = "bob", At = "t2", Text = "second" },
                        },
                        Next = null,
                        Body = new JsonObject { ["status"] = "review_thread" },
                    });
                }
                return Task.FromResult(new ContextPart
                {
                    Messages = new List<ContextMessage> { new() { Id = "m3", From = "bob", At = "t3", Text = "third" } },
                    Next = "c3",
                });
            },
            Images = text => text == "first" ? new List<string> { "img1" } : new List<string>(),
            Image = (agent, commands, message, key, stateDir, signal) =>
            {
                imageRead.Add((message.Id, key));
                return Task.FromResult<object?>("image-bytes");
            },
        };
        fx.StartInferredCandidate();
        fx.Effects.Start();
        await fx.Effects.IdleAsync("assessment");

        var messagePage = (JsonObject)(await fx.Assessor.ReadAsync(null, new EvalRead { TriggerId = "1", Resource = "message" }))!;
        Assert.Equal("first", messagePage["text"]!.GetValue<string>());
        Assert.Equal("message", messagePage["resource"]!.GetValue<string>());

        var threadPage = (JsonObject)(await fx.Assessor.ReadAsync(null, new EvalRead { TriggerId = "1", Resource = "thread" }))!;
        Assert.Equal("thread", threadPage["resource"]!.GetValue<string>());
        var threadBody = JsonNode.Parse(threadPage["text"]!.GetValue<string>())!;
        Assert.Equal("review_thread", threadBody["status"]!.GetValue<string>());
        Assert.Null(threadBody["next_read"]);
        Assert.Equal("msg-1/img1", threadBody["images"]![0]!["read"]!["image_id"]!.GetValue<string>());

        var image = await fx.Assessor.ReadAsync(null, new EvalRead
        {
            TriggerId = "1",
            Resource = "image",
            ImageId = "msg-1/img1",
        });
        Assert.Equal("image-bytes", image);
        var (imageId, imageKey) = Assert.Single(imageRead);
        Assert.Equal("msg-1", imageId);
        Assert.Equal("img1", imageKey);

        // Reading a message that is not cached is an error; the second page is served from the cache by offset.
        await Assert.ThrowsAsync<InvalidOperationException>(() => fx.Assessor.ReadAsync(null, new EvalRead
        {
            TriggerId = "1",
            Resource = "message",
            MessageId = "missing",
        }));
        await Assert.ThrowsAsync<InvalidOperationException>(() => fx.Assessor.ReadAsync(null, new EvalRead
        {
            TriggerId = "1",
            Resource = "root",
            Offset = 4,
        }));
        await Assert.ThrowsAsync<InvalidOperationException>(() => fx.Assessor.ReadAsync(null, new EvalRead
        {
            TriggerId = "1",
            Resource = "thread",
            Cursor = "unknown",
        }));
        Assert.Equal(new[] { ("thread", (string?)null) }, pageCalls.Take(1));
    }

    [Fact]
    public async Task ReadFetchesRepositoryFilesThroughGithubCommands()
    {
        using var fx = new Fixture();
        var gh = TempDir.WriteEchoArgs(fx.Temp.FullName, "gh");
        var deployment = new Deployment
        {
            StateDir = fx.Temp.FullName,
            Repository = "acme/widgets",
            Github = new GithubDeployment { Cli = gh, Login = "alice" },
        };
        fx.Commands = new Commands(() => deployment, new Dictionary<string, string?>(), CancellationToken.None);
        fx.Host.Commands = fx.Commands;
        var assessor = fx.Assessor;
        fx.StartInferredCandidate();
        fx.Effects.Start();
        await fx.Effects.IdleAsync("assessment");
        var page = (JsonObject)(await assessor.ReadAsync(null, new EvalRead
        {
            TriggerId = "1",
            Resource = "file",
            Path = "src/app/cards.ts",
        }))!;
        var text = page["text"]!.GetValue<string>();
        Assert.Contains("api repos/acme/widgets/contents/src/app/cards.ts", text);
        Assert.Contains("Accept: application/vnd.github.raw", text);
        var escaped = (JsonObject)(await assessor.ReadAsync(null, new EvalRead
        {
            TriggerId = "1",
            Resource = "file",
            Path = "src/my file.ts",
        }))!;
        Assert.Contains("contents/src/my%20file.ts", escaped["text"]!.GetValue<string>());
        await Assert.ThrowsAsync<InvalidOperationException>(() => assessor.ReadAsync(null, new EvalRead
        {
            TriggerId = "1",
            Resource = "file",
            Path = ".github/workflows/ci.yml",
        }));
        await Assert.ThrowsAsync<InvalidOperationException>(() => assessor.ReadAsync(null, new EvalRead
        {
            TriggerId = "1",
            Resource = "file",
            Path = "../secret",
        }));
    }

    [Fact]
    public async Task DecideAcceptsInferredCandidateAndCreatesTicket()
    {
        using var fx = new Fixture();
        var candidate = fx.StartInferredCandidate();
        fx.Effects.Start();
        await fx.Effects.IdleAsync("assessment");
        var response = fx.Assessor.Decide("1", AcceptAssessment());
        Assert.Equal("accept", response["state"]!.GetValue<string>());
        Assert.False(string.IsNullOrEmpty(response["ticket_id"]!.GetValue<string>()));
        Assert.False(string.IsNullOrEmpty(response["reason"]!.GetValue<string>()));
        var ticket = fx.Repo.Tickets.Get(response["ticket_id"]!.GetValue<string>())!;
        Assert.Equal("Fix plan", ticket.Title);
        // The worktree name and execution directory come from the Runtime's prepareTicket hook, not the core.
        Assert.Null(ticket.Execution);
        Assert.Equal(new[] { "copy" }, ticket.Mandate.Basis.Rules);
        Assert.Equal(Strength.Inferred, ticket.Mandate.Strength);
        Assert.Equal("small", ticket.Mandate.Scope);
        // The eval is finished; further reads and decisions report that it ended.
        await Assert.ThrowsAsync<InvalidOperationException>(() => fx.Assessor.ContextAsync("1"));
        var finished = Assert.Throws<InvalidOperationException>(() => fx.Assessor.Decide("1", AcceptAssessment()));
        Assert.Contains("No assessment is in progress", finished.Message);
        // The Engine releases the assessor's per-eval state when the eval finishes.
        Assert.Contains(candidate.EvalId, fx.Delegating.Released);
    }

    [Fact]
    public async Task DecideRejectsExplicitCandidatesAndLongAcknowledgements()
    {
        using var fx = new Fixture();
        var explicitCandidate = fx.StartInferredCandidate();
        fx.Effects.Start();
        await fx.Effects.IdleAsync("assessment");
        var longAck = AcceptAssessment();
        longAck.Acknowledgement = string.Join(" ", Enumerable.Repeat("word", 101));
        var tooLong = Assert.Throws<InvalidOperationException>(() => fx.Assessor.Decide("1", longAck));
        Assert.Contains("maximum is 100", tooLong.Message);
        // The Eval is still active after the rejected acknowledgement.
        var accepted = fx.Assessor.Decide("1", AcceptAssessment());
        Assert.Equal("accept", accepted["state"]!.GetValue<string>());

        // An explicit request is routed, not assessed: its Eval still runs but context and decide refuse it.
        fx.Policy.GateOverride = (trigger, thread, tickets) =>
            GateResult.Admit(Strength.Explicit, new MandateBasis { Via = "listed" });
        fx.Engine.Receive(Harness.MakeTrigger("3", trigger => trigger.Threads = new List<ThreadRef> { new("chat", "t9") }));
        fx.Engine.EvaluateDue();
        var routedCandidate = fx.Delegating.Requests[^1];
        Assert.Equal(Strength.Explicit, routedCandidate.Strength);
        var explicitError = Assert.Throws<InvalidOperationException>(() => fx.Assessor.Decide("3", AcceptAssessment()));
        Assert.Equal(MasterAssessor.ExplicitMessage, explicitError.Message);
        var contextError = await Assert.ThrowsAsync<InvalidOperationException>(() => fx.Assessor.ContextAsync("3"));
        Assert.Equal(MasterAssessor.ExplicitMessage, contextError.Message);
    }
}
