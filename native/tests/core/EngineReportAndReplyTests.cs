using RHarness.Core;
using Xunit;
using static RHarness.Core.Tests.Harness;

namespace RHarness.Core.Tests;

public class ReportTests
{
    private static WorkerReport Report(string state, string summary = "x", bool hasQuestion = false, string? question = null,
        string? askedBy = null, string? answers = null) => new()
    {
        State = state,
        Summary = summary,
        HasQuestion = hasQuestion,
        Question = question,
        AskedBy = askedBy,
        Answers = answers,
    };

    [Fact]
    public void AsksKeepsReplacesAndClearsTheQuestionForAPerson()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        var asked = h.Engine.Report(ticketId, Report("progress", "need a call", hasQuestion: true, question: "Which color?", askedBy: "1"));
        Assert.NotNull(asked.Attention);
        Assert.Equal("Which color?", asked.Attention!.Question);
        Assert.Equal("1", asked.Attention.TriggerId);
        var kept = h.Engine.Report(ticketId, Report("blocked", "still waiting"));
        Assert.Equal(asked.Attention.Id, kept.Attention!.Id);
        Assert.Equal(asked.Attention.Question, kept.Attention.Question);
        Assert.Empty(h.Outbox.Withdrawn);
        var replaced = h.Engine.Report(ticketId, Report("progress", "other question", hasQuestion: true, question: "Which size?"));
        Assert.Equal("Which size?", replaced.Attention!.Question);
        Assert.Null(replaced.Attention.TriggerId);
        Assert.Equal(new[] { Ids.Key("attention-reply", asked.Attention.Id) }, h.Outbox.Withdrawn);
        var cleared = h.Engine.Report(ticketId, Report("progress", "answered", hasQuestion: true, question: null));
        Assert.Null(cleared.Attention);
        Assert.Equal(new[]
        {
            Ids.Key("attention-reply", asked.Attention.Id),
            Ids.Key("attention-reply", replaced.Attention.Id),
        }, h.Outbox.Withdrawn);
    }

    [Fact]
    public void EndsTicketOnFinalReportRows()
    {
        Ticket OutcomeRow(string state, bool follows, bool closed = false)
        {
            var h = new Harness();
            var ticketId = h.Accept().TicketId!;
            h.Engine.Report(ticketId, Report("progress", "asking", hasQuestion: true, question: "Merge it?"));
            if (follows)
            {
                h.Engine.BindThread(ticketId, new ThreadRef("gh", "pr-9"), false);
                h.Engine.BindThread(ticketId, new ThreadRef("gh", "pr-10"), true);
            }
            if (closed)
            {
                h.Engine.ThreadClosed(new ThreadRef("gh", "pr-9"), "closed", "2026-09-22T00:00:00Z");
                h.Engine.ThreadClosed(new ThreadRef("gh", "pr-10"), "merged", "2026-09-22T00:00:01Z");
            }
            h.Engine.Report(ticketId, Report(state, "done"));
            return h.Repo.Tickets.Get(ticketId)!;
        }

        var droppedFollows = OutcomeRow("dropped", true);
        Assert.NotNull(droppedFollows.Ended);
        Assert.Equal("executor", droppedFollows.Ended!.By);
        Assert.Equal("dropped", droppedFollows.Ended.Outcome);
        Assert.Null(droppedFollows.Ended.Reason);
        var readyNoFollows = OutcomeRow("ready", false);
        Assert.Equal("completed", readyNoFollows.Ended!.Outcome);
        Assert.Null(readyNoFollows.Attention);
        var readyFollows = OutcomeRow("ready", true);
        Assert.Null(readyFollows.Ended);
        Assert.Null(readyFollows.Attention);
        Assert.Equal(new[] { "gh:pr-9", "gh:pr-10" }, readyFollows.Follows!.Select(f => f.Thread));
        Assert.Equal(new[] { false, true }, readyFollows.Follows!.Select(f => f.Own));
        Assert.Equal("ready", readyFollows.Assignments[0].Report!.State);
        var readyClosed = OutcomeRow("ready", true, true);
        Assert.Equal("merged", readyClosed.Ended!.Outcome);
        var failed = OutcomeRow("failed", false);
        Assert.Null(failed.Ended);
        Assert.Equal("Merge it?", failed.Attention!.Question);
    }

    [Fact]
    public void RefusesAQuestionWithAResultOrAnswerAndNamesNoPersonMessage()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        h.Engine.Receive(MakeTrigger("2", t => t.Human = false));
        h.Engine.Receive(MakeTrigger("4", t => t.Threads = new List<ThreadRef> { new("chat", "elsewhere") }));
        Assert.Equal("questionWithResult",
            Assert.Throws<UserError>(() => h.Engine.Report(ticketId, Report("ready", hasQuestion: true, question: "Q?"))).Code);
        Assert.Equal("questionWithResult",
            Assert.Throws<UserError>(() => h.Engine.Report(ticketId, Report("progress", hasQuestion: true, question: "Q?", answers: "1"))).Code);
        Assert.Equal("askerWithoutQuestion",
            Assert.Throws<UserError>(() => h.Engine.Report(ticketId, Report("progress", askedBy: "1"))).Code);
        Assert.Equal("notAsker",
            Assert.Throws<UserError>(() => h.Engine.Report(ticketId, Report("progress", hasQuestion: true, question: "Q?", askedBy: "2"))).Code);
        Assert.Equal("notAnswerable",
            Assert.Throws<UserError>(() => h.Engine.Report(ticketId, Report("progress", answers: "4"))).Code);
        var answered = h.Engine.Report(ticketId, Report("progress", answers: "1"));
        Assert.Equal(new[] { "1" }, answered.Answers);
    }

    [Fact]
    public void RefusesReportOnEndedTicket()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        h.Engine.StopTicket(ticketId);
        Assert.Equal("ticketEnded",
            Assert.Throws<UserError>(() => h.Engine.Report(ticketId, Report("progress"))).Code);
    }

    [Fact]
    public void HoldsBackAutomaticInputUntilAPersonsMessageArrives()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        h.Engine.Receive(MakeTrigger("2", t => t.Human = false));
        h.Engine.Report(ticketId, Report("blocked", "needs a decision"));
        h.Engine.Receive(MakeTrigger("3", t => t.Human = false));
        h.Settle();
        var held = h.Repo.Tickets.Get(ticketId)!;
        Assert.Empty(held.Undelivered);
        Assert.Equal(new[] { "2", "3" }, held.Inputs.Select(input => input.TriggerId));
        Assert.Empty(h.Delivered);
        h.Tick(1);
        h.Engine.Receive(MakeTrigger("4", t => t.Actor = Guest));
        h.Engine.Receive(MakeTrigger("5", t => t.Human = false));
        h.Settle();
        Assert.Equal(new[]
        {
            Ids.Key("input", ticketId, "trigger", "4"),
            Ids.Key("input", ticketId, "trigger", "5"),
        }, h.Delivered.Select(delivery => delivery.InputId));
    }

    [Fact]
    public void NoteIsHeldLikeAutomaticInputAndRefusedForEndedTicket()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        var noteTicket = h.Engine.Note(ticketId, "The other ticket renamed the API");
        Assert.Equal("note", noteTicket.Inputs[^1].Kind);
        Assert.Equal("The other ticket renamed the API", noteTicket.Inputs[^1].Text);
        h.Settle();
        h.Engine.Report(ticketId, Report("blocked", "needs a decision"));
        var note = h.Engine.Note(ticketId, "Ticket B changed the schema").Inputs[^1];
        h.Settle();
        Assert.DoesNotContain(note.Id, h.Delivered.Select(delivery => delivery.InputId));
        Assert.Contains(note.Id, h.Repo.Tickets.Get(ticketId)!.Inputs.Select(input => input.Id));
        h.Engine.StopTicket(ticketId, "done");
        Assert.Equal("ticketEnded",
            Assert.Throws<UserError>(() => h.Engine.Note(ticketId, "Too late")).Code);
    }

    [Fact]
    public void RecordsHowATicketEnded()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        h.Engine.StopTicket(ticketId, "Human asked to stop");
        var ended = h.Repo.Tickets.Get(ticketId)!.Ended!;
        Assert.Equal("human", ended.By);
        Assert.Equal("stopped", ended.Outcome);
        Assert.Equal("Human asked to stop", ended.Reason);
        Assert.Equal("stopped", Model.TicketOutcome(h.Repo.Tickets.Get(ticketId)!));
        Assert.Null(Model.TicketOutcome(new Ticket()));
    }

    [Fact]
    public void RetriesFailedTicketWithANewAssignmentAndStopsTheOldOne()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        h.Engine.Report(ticketId, Report("failed", "boom"));
        var before = h.Repo.Tickets.Get(ticketId)!.Assignments[0].Id;
        h.Executor.Stops.Clear();
        h.Executor.StartCalls.Clear();
        var retried = h.Engine.RetryTicket(ticketId);
        Assert.Equal(2, retried.Assignments.Count);
        Assert.Equal("ended", retried.Assignments[0].State);
        Assert.Equal("retried", retried.Assignments[0].EndedReason);
        Assert.Equal("pending", retried.Assignments[1].State);
        Assert.Contains(h.Executor.Stops, stop => stop.TicketId == ticketId && stop.AssignmentId == before && stop.Reason == "retried");
        Assert.Contains(h.Executor.StartCalls, start => start.TicketId == ticketId && start.AssignmentId == retried.Assignments[1].Id);
        Assert.Null(retried.Delivery);
    }
}

public class DecisionAndAttachTests
{
    [Fact]
    public void DirectExplicitDecisionIsAcceptedOnceAndInferredAcceptNeedsRules()
    {
        var h = new Harness();
        h.Engine.Receive(MakeTrigger("1"));
        var decision = h.Engine.Decide("1", new Outcome { Kind = "accept", Title = "Fix", Scope = "small", Reason = "routed" });
        Assert.Equal("accept", decision.Kind);
        Assert.Equal(new[] { "1" }, decision.TriggerIds);
        Assert.Equal(Strength.Explicit, decision.Strength);
        var thread = h.Repo.Threads.Get("chat:t1")!;
        Assert.Empty(thread.Pending);
        Assert.Null(thread.Evaluating);
        var again = h.Engine.Decide("1", new Outcome { Kind = "accept", Title = "Again", Scope = "small", Reason = "routed" });
        Assert.Equal(decision.Id, again.Id);
        var ticketId = decision.TicketId!;
        h.Engine.Receive(MakeTrigger("2", t => t.Actor = Guest));
        h.Pump();
        var workerDecides = Assert.Throws<UserError>(() => h.Engine.Decide("2",
            new Outcome { Kind = "accept", Title = "Fix", Scope = "small", Reason = "rule", Rules = new List<string> { "r1" } }));
        Assert.Equal("workerDecides", workerDecides.Code);
        Assert.True(h.Engine.Handback(ticketId, "2", "A different fix"));
        Assert.Equal("notExplicit",
            Assert.Throws<UserError>(() => h.Engine.Decide("2",
                new Outcome { Kind = "accept", Title = "Fix", Scope = "small", Reason = "proactive" })).Code);
        var inferred = h.Engine.Decide("2", new Outcome
        {
            Kind = "accept",
            Title = "Fix",
            Scope = "small",
            Reason = "rule",
            Rules = new List<string> { "r1" },
        });
        Assert.Equal("accept", inferred.Kind);
        Assert.Equal(Strength.Inferred, inferred.Strength);
        Assert.Equal("unknownTrigger",
            Assert.Throws<UserError>(() => h.Engine.Decide("missing", new Outcome { Kind = "ignore", Reason = "x" })).Code);
    }

    [Fact]
    public void AcceptsInferredCandidateOnlyOnRulesThePolicyAdmits()
    {
        var h = new Harness();
        h.Policy.AdmitsOverride = rules => rules.Contains("enabled");
        h.Accept();
        h.Engine.Receive(MakeTrigger("2", t => t.Actor = Guest));
        h.Engine.Reevaluate("2");
        h.Pump();
        var candidate = h.Assessor.Requests[^1];
        Assert.Equal("notExplicit", Assert.Throws<UserError>(() => h.Decide(candidate, new Outcome
        {
            Kind = "accept",
            Title = "Fix",
            Scope = "small",
            Reason = "rule",
            Rules = new List<string> { "disabled" },
        })).Code);
        var accepted = h.Decide(candidate, new Outcome
        {
            Kind = "accept",
            Title = "Fix",
            Scope = "small",
            Reason = "rule",
            Rules = new List<string> { "enabled" },
        });
        Assert.Equal("accept", accepted.Kind);
    }

    [Fact]
    public void ReplayedTriggerThatStartedATicketEndsTheNewEvalAndReturnsTheOriginalDecision()
    {
        var h = new Harness();
        var decision = h.Accept();
        h.Tick(1);
        Assert.True(h.Engine.Reevaluate("1"));
        h.Pump();
        Assert.Null(h.Engine.Candidate("1"));
        var last = h.Repo.Decisions.ByThread("chat:t1")[^1];
        Assert.Equal("ignore", last.Kind);
        Assert.Equal(new[] { "1" }, last.TriggerIds);
        var reason = Assert.Single(last.Reason);
        Assert.Equal("startedTicket", reason.Code);
        Assert.Equal("1", reason.TriggerId);
        Assert.Equal(decision.TicketId, reason.Values!["ticket"]);
        var again = h.Engine.Decide("1", new Outcome { Kind = "accept", Title = "Fix", Scope = "small", Reason = "again" });
        Assert.Equal(decision.Id, again.Id);
        Assert.Single(h.Repo.Tickets.List());
        Assert.Equal("unknownTrigger", Assert.Throws<UserError>(() => h.Engine.Reevaluate("missing")).Code);
    }

    [Fact]
    public void AttachSendsRoutingNoteEndsHeldEvalAndRefusesStoppedOrRevokedTicket()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        h.Engine.Receive(MakeTrigger("2", t => t.Actor = Guest));
        h.Pump();
        Assert.Equal(new[] { Ids.Key("input", ticketId, "trigger", "2") }, h.Delivered.Select(delivery => delivery.InputId));
        Assert.Null(h.Engine.Candidate("2"));
        Assert.Equal("workerDecides", Assert.Throws<UserError>(() => h.Engine.Attach(ticketId, "2")).Code);
        Assert.True(h.Engine.Reevaluate("2"));
        h.Pump();
        Assert.NotNull(h.Engine.Candidate("2"));
        var attached = h.Engine.Attach(ticketId, "2", "The guest asks for the same fix");
        h.Settle();
        Assert.Equal(2, attached.Inputs.Count);
        Assert.Equal("2", attached.Inputs[0].TriggerId);
        Assert.Null(attached.Inputs[0].Note);
        Assert.Equal("2", attached.Inputs[1].TriggerId);
        Assert.Equal("The guest asks for the same fix", attached.Inputs[1].Note);
        Assert.Equal(attached.Inputs.Select(input => input.Id), h.Delivered.Select(delivery => delivery.InputId));
        Assert.Null(h.Engine.Candidate("2"));
        var last = h.Repo.Decisions.ByThread("chat:t1")[^1];
        Assert.Equal("ignore", last.Kind);
        var reason = Assert.Single(last.Reason);
        Assert.Equal("routed", reason.Code);
        Assert.Equal(ticketId, reason.Values!["ticket"]);
        h.Engine.Report(ticketId, new WorkerReport { State = "ready", Summary = "done" });
        h.Policy.Version = "revoked";
        Assert.Equal("mandateRevoked", Assert.Throws<UserError>(() => h.Engine.Attach(ticketId, "2")).Code);
        h.Policy.Version = "v1";
        var stopped = h.Accept("3", "t3").TicketId!;
        h.Engine.StopTicket(stopped);
        Assert.Equal("ticketStopped", Assert.Throws<UserError>(() => h.Engine.Attach(stopped, "2")).Code);
        Assert.Equal("unknownTicket", Assert.Throws<UserError>(() => h.Engine.Attach("missing", "2")).Code);
    }

    [Fact]
    public void AttachResumesAnEndedTicketAtOnce()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        h.Engine.Report(ticketId, new WorkerReport { State = "ready", Summary = "done" });
        Assert.Equal("completed", h.Repo.Tickets.Get(ticketId)!.Ended!.Outcome);
        h.Engine.Receive(MakeTrigger("2", t =>
        {
            t.Actor = Guest;
            t.Threads = new List<ThreadRef> { new("chat", "elsewhere") };
        }));
        h.Pump();
        var subject = h.Engine.Attach(ticketId, "2");
        Assert.Null(subject.Ended);
        Assert.Equal(2, subject.Assignments.Count);
        Assert.Equal("pending", subject.Assignments[1].State);
        Assert.Contains(subject.Inputs, input => input.Kind == "trigger" && input.TriggerId == "2");
    }

    [Fact]
    public void DismissesOnlyUnavailableDecisions()
    {
        var h = new Harness();
        h.Engine.Receive(MakeTrigger("1"));
        h.Pump();
        var decision = h.Decide(h.Assessor.Requests[0], new Outcome { Kind = "unavailable", Reason = "model down" });
        Assert.Equal("unavailable", decision.Kind);
        var dismissed = h.Engine.Dismiss(decision.Id);
        Assert.True(dismissed.Dismissed);
        h.Engine.Receive(MakeTrigger("2"));
        h.Pump();
        var ignored = h.Decide(h.Assessor.Requests[^1], new Outcome { Kind = "ignore", Reason = "chatter" });
        Assert.Equal("unknownProblem", Assert.Throws<UserError>(() => h.Engine.Dismiss(ignored.Id)).Code);
        Assert.Equal("unknownProblem", Assert.Throws<UserError>(() => h.Engine.Dismiss("missing")).Code);
    }
}

public class ReplyTests
{
    [Fact]
    public void AcknowledgesPersonsMessageOnceAndRefusesOthers()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        var ack = h.Engine.Reply(new ReplyRequest { Purpose = "acknowledgement", TicketId = ticketId, TriggerId = "1", Text = "On it" });
        Assert.True(ack.Reused);
        Assert.Equal(Ids.Key("ack", "1"), ack.Id);
        Assert.Equal(ReplyStatus.Pending, ack.Status);
        Assert.Equal("ok", h.Outbox.Sent.First(message => message.Id == ack.Id).Text);
        h.Engine.Receive(MakeTrigger("2", t => t.Human = false));
        var bot = Assert.Throws<UserError>(() => h.Engine.Reply(new ReplyRequest
        {
            Purpose = "acknowledgement",
            TicketId = ticketId,
            TriggerId = "2",
            Text = "On it",
        }));
        Assert.Equal("ackNotPerson", bot.Code);
    }

    [Fact]
    public void SendsResultOnlyWhenReadyAndOnce()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        Assert.Equal("notReady", Assert.Throws<UserError>(() => h.Engine.Reply(new ReplyRequest
        {
            Purpose = "result",
            TicketId = ticketId,
            Text = "Done",
        })).Code);
        h.Engine.Report(ticketId, new WorkerReport { State = "ready", Summary = "done" });
        var result = h.Engine.Reply(new ReplyRequest { Purpose = "result", TicketId = ticketId, Text = "Done" });
        var message = h.Outbox.Sent.First(item => item.Id == result.Id);
        Assert.Equal("reply", message.Kind);
        Assert.Equal(ticketId, message.TicketId);
        var again = h.Engine.Reply(new ReplyRequest { Purpose = "result", TicketId = ticketId, Text = "Done" });
        Assert.True(again.Reused);
        Assert.Equal(result.Id, again.Id);
    }

    [Fact]
    public void AttentionReplyRequiresTheCurrentQuestion()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        Assert.Equal("notAttention", Assert.Throws<UserError>(() => h.Engine.Reply(new ReplyRequest
        {
            Purpose = "attention",
            TicketId = ticketId,
            Question = "Q?",
            Text = "A",
        })).Code);
        var asked = h.Engine.Report(ticketId, new WorkerReport
        {
            State = "progress",
            Summary = "ask",
            HasQuestion = true,
            Question = "Q?",
            AskedBy = "1",
        });
        var reply = h.Engine.Reply(new ReplyRequest { Purpose = "attention", TicketId = ticketId, Question = "Q?", Text = "A" });
        Assert.Equal(Ids.Key("attention-reply", asked.Attention!.Id), reply.Id);
        var message = h.Outbox.Sent.First(item => item.Id == reply.Id);
        Assert.Equal("reply", message.Kind);
        Assert.Equal(ticketId, message.TicketId);
        Assert.NotNull(message.Channel);
    }

    [Fact]
    public void AnswerRequiresTheWorkerToHaveReportedItForThatHumanTrigger()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        Assert.Equal("noAnswer", Assert.Throws<UserError>(() => h.Engine.Reply(new ReplyRequest
        {
            Purpose = "answer",
            TicketId = ticketId,
            TriggerId = "1",
            Text = "Answer",
        })).Code);
        // A worker report citing the human trigger as answered allows the answer reply.
        h.Engine.Report(ticketId, new WorkerReport { State = "ready", Summary = "answered", Answers = "1" });
        var answer = h.Engine.Reply(new ReplyRequest { Purpose = "answer", TicketId = ticketId, TriggerId = "1", Text = "Answer" });
        var message = h.Outbox.Sent.First(item => item.Id == answer.Id);
        Assert.Equal("reply", message.Kind);
    }
}

public class PolicyAndFollowTests
{
    [Fact]
    public void PolicyChangeTellsOnlyTicketsItBearsOnAndRestartsInFlightEvals()
    {
        var h = new Harness();
        var decision = h.Accept();
        var other = h.Accept("3", "t3").TicketId!;
        h.Engine.Receive(MakeTrigger("2", t => t.Threads = new List<ThreadRef> { new("chat", "t2") }));
        h.Pump();
        var effect = new PolicyEffect
        {
            Rules = new List<PolicyRuleChange>
            {
                new() { Id = "copy", Name = "Copy", Change = "changed", Instruction = "Fix typos only." },
            },
        };
        h.Policy.Version = "v2";
        h.Engine.PolicyChanged("v1", "v2", new Dictionary<string, PolicyEffect> { [decision.TicketId!] = effect });
        var toldInput = h.Repo.Tickets.Get(decision.TicketId!)!.Inputs.Single(input => input.Kind == "policy-changed");
        Assert.Equal("v1", toldInput.From);
        Assert.Equal("v2", toldInput.To);
        Assert.Equal("copy", toldInput.Effect!.Rules!.Single().Id);
        Assert.DoesNotContain(h.Repo.Tickets.Get(other)!.Inputs, input => input.Kind == "policy-changed");
        var decisionOnT2 = Assert.Single(h.Repo.Decisions.ByThread("chat:t2"));
        Assert.Equal("unavailable", decisionOnT2.Kind);
        Assert.Equal("policyChanged", Assert.Single(decisionOnT2.Reason).Code);
        Assert.Equal(new[] { "2" }, h.Repo.Threads.Get("chat:t2")!.Pending);
        h.Pump();
        var candidate = h.Assessor.Requests[^1];
        Assert.Equal("v2", candidate.PolicyVersion);
        Assert.Equal("2", Assert.Single(candidate.Triggers).Id);
        Assert.Equal(new[] { (decision.TicketId!, toldInput.Id) }, h.Delivered);
    }

    [Fact]
    public void FollowsThreadsAndEndsOnceNoOwnThreadIsOpen()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        h.Engine.BindThread(ticketId, new ThreadRef("gh", "pr-9"), true);
        var ready = h.Engine.Report(ticketId, new WorkerReport { State = "ready", Summary = "PR ready" });
        Assert.Null(ready.Ended);
        h.Engine.ThreadClosed(new ThreadRef("gh", "pr-9"), "merged", "2026-09-23T00:00:05Z");
        var ended = h.Repo.Tickets.Get(ticketId)!.Ended;
        Assert.NotNull(ended);
        Assert.Equal("merged", ended!.Outcome);
        Assert.Equal("2026-09-23T00:00:05.000Z", ended.At);
    }

    [Fact]
    public void StopsFollowingAThreadWhoseSubscriptionAPersonRemoves()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        h.Engine.BindThread(ticketId, new ThreadRef("gh", "pr-9"), true);
        h.Engine.Unsubscribe("gh:pr-9");
        var ticket = h.Repo.Tickets.Get(ticketId)!;
        Assert.Null(ticket.Follows);
        Assert.DoesNotContain(ticketId, h.Repo.Threads.Get("gh:pr-9")!.Subscriptions);
    }
}
