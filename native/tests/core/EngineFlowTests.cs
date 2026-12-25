using System.Text.Json.Nodes;
using RHarness.Core;
using Xunit;
using static RHarness.Core.Tests.Harness;

namespace RHarness.Core.Tests;

public class IntakeAndEvalTests
{
    [Fact]
    public void StoresTriggerOnceAndRecordsSourceFiltering()
    {
        var h = new Harness();
        Assert.Equal("stored", h.Engine.Receive(MakeTrigger("1")));
        Assert.Equal("duplicate", h.Engine.Receive(MakeTrigger("1")));
        Assert.Equal("filtered", h.Engine.Receive(MakeTrigger("2", t => t.Meta = new JsonObject { ["blocked"] = true })));
        Assert.Equal("chat not allowed", h.Repo.Triggers.Disposition("2")!.Filtered!.Code);
        Assert.Equal(new[] { "1" }, h.Repo.Threads.Get("chat:t1")!.Pending);
    }

    [Fact]
    public void RecordsCorrelationForTriggerOnSeveralThreads()
    {
        var h = new Harness();
        h.Engine.Receive(MakeTrigger("1", t => t.Threads = new List<ThreadRef>
        {
            new("gh", "pr-7"),
            new("gh", "run-9"),
        }));
        var primary = h.Repo.Threads.Get("gh:pr-7")!;
        var secondary = h.Repo.Threads.Get("gh:run-9")!;
        Assert.Equal(new[] { "1" }, primary.Pending);
        Assert.Equal(new[] { "gh:run-9" }, primary.Correlated);
        Assert.Empty(secondary.Pending);
        Assert.Equal(new[] { "gh:pr-7" }, secondary.Correlated);
    }

    [Fact]
    public void IgnoresAtGateWithoutAssessor()
    {
        var h = new Harness();
        h.Engine.Receive(MakeTrigger("1", t => t.Human = false));
        h.Pump();
        Assert.Empty(h.Assessor.Requests);
        var decisions = h.Repo.Decisions.ByThread("chat:t1");
        var decision = Assert.Single(decisions);
        Assert.Equal("ignore", decision.Kind);
        Assert.Equal(new[] { "1" }, decision.TriggerIds);
        Assert.Equal("1", decision.Reason[0].TriggerId);
        Assert.NotNull(h.Repo.Triggers.Disposition("1")!.DecisionId);
    }

    [Fact]
    public void ReleasesAssessorStateForEveryEvalThatEnds()
    {
        var h = new Harness();
        h.Engine.Receive(MakeTrigger("1"));
        h.Pump();
        var evalId = h.Assessor.Requests[0].EvalId;
        h.Decide(h.Assessor.Requests[0], new Outcome { Kind = "ignore", Reason = "chatter" });
        Assert.Equal(new[] { evalId }, h.Assessor.Released);
    }

    [Fact]
    public void SerializesEvalsPerThreadAndDebouncesTriggers()
    {
        var h = new Harness();
        h.Engine.Receive(MakeTrigger("1"));
        h.Pump();
        h.Engine.Receive(MakeTrigger("2"));
        h.Engine.Receive(MakeTrigger("3"));
        h.Pump();
        Assert.Single(h.Assessor.Requests);
        Assert.Equal(new[] { "2", "3" }, h.Repo.Threads.Get("chat:t1")!.Pending);
        h.Decide(h.Assessor.Requests[0], new Outcome { Kind = "ignore", Reason = "chatter" });
        h.Pump();
        Assert.Equal(new[] { "2", "3" }, h.Assessor.Requests[1].Triggers.Select(trigger => trigger.Id));
        Assert.Equal(Strength.Explicit, h.Assessor.Requests[1].Strength);
    }

    [Fact]
    public void AcceptCreatesTicketWithMandateSubscriptionAcknowledgementAndAssignment()
    {
        var h = new Harness();
        var decision = h.Accept();
        var ticket = h.Repo.Tickets.Get(decision.TicketId!)!;
        Assert.Equal("Fix", ticket.Title);
        Assert.Equal(Strength.Explicit, ticket.Mandate.Strength);
        Assert.Equal("v1", ticket.Mandate.PolicyVersion);
        Assert.Equal("listed", ticket.Mandate.Basis.Via);
        Assert.Equal(Member, ticket.Mandate.Actor);
        Assert.Equal("small", ticket.Mandate.Scope);
        var expectedChannel = MakeTrigger("1").Channel!;
        var channel = Assert.Single(ticket.Channels);
        Assert.Equal(expectedChannel.Source, channel.Source);
        Assert.Equal(expectedChannel.Thread, channel.Thread);
        Assert.Equal(expectedChannel.Address["message"], channel.Address["message"]);
        Assert.Null(ticket.Ended);
        Assert.Equal("1", ticket.Origin.TriggerId);
        Assert.Equal(new[] { "1" }, ticket.Origin.TriggerIds);
        var assignment = Assert.Single(ticket.Assignments);
        Assert.Equal("running", assignment.State);
        Assert.NotNull(assignment.StartedAt);
        Assert.Equal(new[] { ticket.Id }, h.Repo.Threads.Get("chat:t1")!.Subscriptions);
        var ack = Assert.Single(h.Outbox.Sent);
        Assert.Equal(Ids.Key("ack", "1"), ack.Id);
        Assert.Equal("ok", ack.Text);
        Assert.Equal("acknowledgement", ack.Kind);
        Assert.Equal(ticket.Id, ack.TicketId);
        Assert.Single(h.Executor.StartCalls);
    }

    [Fact]
    public void RefusesToDecideAnEvalThatALaterEvalReplaced()
    {
        var h = new Harness();
        h.Engine.Receive(MakeTrigger("1"));
        h.Pump();
        var first = h.Assessor.Requests[0];
        h.Policy.Version = "v2";
        h.Engine.PolicyChanged("v1", "v2");
        h.Pump();
        var second = h.Assessor.Requests[1];
        var error = Assert.Throws<UserError>(() => h.Decide(first, new Outcome { Kind = "ignore", Reason = "chatter" }));
        Assert.Contains("has finished or a later eval replaced it", error.Message);
        var decision = h.Decide(second, new Outcome { Kind = "ignore", Reason = "chatter" });
        Assert.Equal("ignore", decision.Kind);
        Assert.Equal(second.EvalId, decision.EvalId);
    }

    [Fact]
    public void AcceptRollsBackTicketDecisionAndOutboxTogether()
    {
        var h = new Harness((_, _) => throw new InvalidOperationException("No directory for the ticket"));
        h.Engine.Receive(MakeTrigger("1"));
        h.Pump();
        var evalId = h.Assessor.Requests[0].EvalId;
        var error = Assert.Throws<InvalidOperationException>(() => h.Decide(h.Assessor.Requests[0], new Outcome
        {
            Kind = "accept",
            Title = "Fix",
            Scope = "small",
            Reason = "requested",
            Acknowledgement = "ok",
        }));
        Assert.Contains("No directory", error.Message);
        Assert.Empty(h.Repo.Decisions.ByThread("chat:t1"));
        Assert.Empty(h.Repo.Tickets.List());
        var thread = h.Repo.Threads.Get("chat:t1")!;
        Assert.Equal(evalId, thread.Evaluating!.Id);
        Assert.Empty(thread.Subscriptions);
        Assert.Empty(h.Outbox.Sent);
    }

    [Fact]
    public void RecordsUnavailableWhenPolicyVersionChangedDuringAssessment()
    {
        var h = new Harness();
        h.Engine.Receive(MakeTrigger("1"));
        h.Pump();
        h.Policy.Version = "v2";
        var decision = h.Decide(h.Assessor.Requests[0], new Outcome { Kind = "accept", Title = "x", Scope = "x", Reason = "x" });
        Assert.Equal("unavailable", decision.Kind);
        Assert.Equal("policyChanged", decision.Reason[0].Code);
        Assert.Empty(h.Repo.Tickets.List());
    }

    [Fact]
    public void StartsEveryPendingEvalInOneStep()
    {
        var h = new Harness();
        h.Engine.Receive(MakeTrigger("1", t => t.Threads = new List<ThreadRef> { new("chat", "A") }));
        h.Engine.Receive(MakeTrigger("2", t => t.Threads = new List<ThreadRef> { new("chat", "B") }));
        h.Engine.EvaluateDue();
        h.Engine.EvaluateDue();
        Assert.Equal(new[] { "chat:A", "chat:B" }, h.Assessor.Requests.Select(request => request.Thread.Key));
    }

    [Fact]
    public void CountsDeadlineFromDeliveryAndRequeuesTwiceBeforeUnavailable()
    {
        var h = new Harness();
        h.Engine.Receive(MakeTrigger("1"));
        h.Pump();
        // A candidate the assessor's Session has not taken does not expire.
        h.Tick(600);
        h.Pump();
        Assert.Equal(h.Assessor.Requests[0].EvalId, h.Engine.Candidate("1")!.EvalId);
        void Deliver() => h.Engine.CandidateDelivered(h.Assessor.Requests[^1].EvalId);
        Deliver();
        h.Tick(59);
        h.Pump();
        Assert.Single(h.Assessor.Requests);
        // Expired, it records nothing and queues the Trigger for a fresh Eval, twice.
        h.Tick(2);
        h.Pump();
        Assert.Empty(h.Repo.Decisions.ByThread("chat:t1"));
        Assert.Contains(h.Assessor.Requests[0].EvalId, h.Assessor.Released);
        Assert.Equal(2, h.Assessor.Requests.Count);
        Assert.All(h.Assessor.Requests, request => Assert.Equal(new[] { "1" }, request.Triggers.Select(t => t.Id)));
        Deliver();
        h.Tick(61);
        h.Pump();
        Assert.Equal(3, h.Assessor.Requests.Count);
        // The third expiry is recorded unavailable.
        Deliver();
        h.Tick(61);
        h.Pump();
        var decision = Assert.Single(h.Repo.Decisions.ByThread("chat:t1"));
        Assert.Equal("unavailable", decision.Kind);
        Assert.Equal("timeout", Assert.Single(decision.Reason).Code);
        var thread = h.Repo.Threads.Get("chat:t1")!;
        Assert.Empty(thread.Pending);
        Assert.Null(thread.Evaluating);
        Assert.Null(thread.Expired);
    }

    [Fact]
    public void LetsNoEvalExpireWhilePausedAndMovesDeadlineByPauseLength()
    {
        var h = new Harness();
        h.Engine.Receive(MakeTrigger("1"));
        h.Pump();
        h.Engine.CandidateDelivered(h.Assessor.Requests[0].EvalId);
        var deadline = JsDate.Parse(h.Repo.Threads.Get("chat:t1")!.Evaluating!.Deadline)!.Value;
        h.Tick(30);
        h.Policy.Paused = true;
        h.Pump();
        // Paused past the deadline, the Eval waits.
        h.Tick(300);
        h.Pump();
        Assert.NotNull(h.Engine.Candidate("1"));
        h.Policy.Paused = false;
        h.Pump();
        var moved = JsDate.Parse(h.Repo.Threads.Get("chat:t1")!.Evaluating!.Deadline)!.Value;
        Assert.Equal(deadline + 300_000, moved);
        h.Tick(29);
        h.Pump();
        Assert.NotNull(h.Engine.Candidate("1"));
        // Expired, it queues the Trigger again for a fresh Eval.
        h.Tick(1);
        h.Pump();
        Assert.NotEqual(h.Assessor.Requests[0].EvalId, h.Engine.Candidate("1")?.EvalId);
        Assert.Empty(h.Repo.Decisions.ByThread("chat:t1"));
    }

    [Fact]
    public void DoesNotStartEvalsWhilePaused()
    {
        var h = new Harness();
        h.Policy.Paused = true;
        h.Engine.Receive(MakeTrigger("1"));
        h.Pump();
        Assert.Empty(h.Assessor.Requests);
    }
}

public class TicketFlowTests
{
    [Fact]
    public void DeliversPersonsLaterMessageOnSubscribedThreadToLiveTicketAsContextNotEval()
    {
        var h = new Harness();
        var decision = h.Accept();
        var ticketId = decision.TicketId!;
        var requests = h.Assessor.Requests.Count;
        var decisions = h.Repo.Decisions.ByThread("chat:t1").Count;
        h.Engine.Receive(MakeTrigger("2", t => t.Actor = Guest));
        h.Pump();
        var ticket = h.Repo.Tickets.Get(ticketId)!;
        var input = Assert.Single(ticket.Inputs);
        Assert.Equal("trigger", input.Kind);
        Assert.Equal("2", input.TriggerId);
        Assert.Empty(ticket.Undelivered);
        Assert.Contains((ticketId, input.Id), h.Delivered);
        var disposition = h.Repo.Triggers.Disposition("2")!;
        Assert.Equal(new[] { ticketId }, disposition.Fanout);
        Assert.Null(disposition.Context);
        Assert.Equal(requests, h.Assessor.Requests.Count);
        Assert.Empty(h.Repo.Threads.Get("chat:t1")!.Pending);
        Assert.Equal(decisions, h.Repo.Decisions.ByThread("chat:t1").Count);
        h.Tick(600);
        h.Engine.EvaluateDue();
        Assert.Equal(decisions, h.Repo.Decisions.ByThread("chat:t1").Count);
        // A bot's message there still goes to Eval, which the gate does not admit.
        h.Engine.Receive(MakeTrigger("3", t => t.Human = false));
        h.Pump();
        var last = h.Repo.Decisions.ByThread("chat:t1")[^1];
        Assert.Equal("ignore", last.Kind);
        Assert.Equal(new[] { "3" }, last.TriggerIds);
    }

    [Fact]
    public void KeepsInputsUndeliveredUntilAssignmentRunsAndRelaunchesFailedLaunch()
    {
        var h = new Harness();
        h.Engine.Receive(MakeTrigger("1"));
        h.Pump();
        var decision = h.Decide(h.Assessor.Requests[0], new Outcome { Kind = "accept", Title = "Fix", Scope = "small", Reason = "requested" });
        h.Settle(launch: false);
        h.Engine.Receive(MakeTrigger("2"));
        h.Engine.EvaluateDue();
        h.Settle(launch: false);
        var ticket = h.Repo.Tickets.Get(decision.TicketId!)!;
        Assert.Single(ticket.Undelivered);
        Assert.Empty(h.Executor.DeliverCalls);
        Assert.Equal(2, h.Executor.StartCalls.Count);
        h.Engine.AssignmentStarted(ticket.Id, ticket.Assignments[0].Id);
        h.Settle();
        Assert.Equal(new[] { (ticket.Id, ticket.Undelivered[0]) }, h.Delivered);
    }

    [Fact]
    public void DoesNotHandBotsMessageToAnEndedTicketAndStillAssessesIt()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        h.Engine.Report(ticketId, new WorkerReport { State = "ready", Summary = "done" });
        h.Engine.Receive(MakeTrigger("2", t => t.Human = false));
        h.Pump();
        var ticket = h.Repo.Tickets.Get(ticketId)!;
        Assert.NotNull(ticket.Ended);
        Assert.Empty(ticket.Undelivered);
        Assert.Single(h.Executor.StartCalls);
        var last = h.Repo.Decisions.ByThread("chat:t1")[^1];
        Assert.Equal("ignore", last.Kind);
        Assert.Equal(new[] { "2" }, last.TriggerIds);
    }

    [Fact]
    public void ResumesEndedTicketOnHumanMessageUnderSameMandateWithoutDecision()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        h.Engine.Report(ticketId, new WorkerReport { State = "ready", Summary = "done" });
        var decisions = h.Repo.Decisions.ByThread("chat:t1").Count(item => item.Kind != "ignore");
        // It resumes as the message arrives, before any Eval of it.
        h.Engine.Receive(MakeTrigger("2", t => t.Actor = Guest));
        Assert.Null(h.Repo.Tickets.Get(ticketId)!.Ended);
        h.Pump();
        var ticket = h.Repo.Tickets.Get(ticketId)!;
        Assert.Equal(2, ticket.Assignments.Count);
        Assert.Equal("v1", ticket.Mandate.PolicyVersion);
        Assert.Equal(new[] { "trigger", "resumed" }, ticket.Inputs.Select(input => input.Kind));
        Assert.Equal(2, h.Executor.StartCalls.Count);
        Assert.Equal(decisions, h.Repo.Decisions.ByThread("chat:t1").Count(item => item.Kind != "ignore"));
    }

    [Fact]
    public void KeepsTicketAPersonStoppedEnded()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        h.Engine.StopTicket(ticketId);
        Assert.Single(h.Executor.Stops);
        var startCalls = h.Executor.StartCalls.Count;
        h.Engine.Receive(MakeTrigger("2"));
        h.Pump();
        var ticket = h.Repo.Tickets.Get(ticketId)!;
        Assert.Equal("human", ticket.Ended!.By);
        Assert.Equal(startCalls, h.Executor.StartCalls.Count);
    }

    [Fact]
    public void KeepsTicketEndedWhenMandateNoLongerPassesPolicy()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        h.Engine.Report(ticketId, new WorkerReport { State = "ready", Summary = "done" });
        h.Policy.Version = "revoked";
        h.Engine.Receive(MakeTrigger("2"));
        h.Pump();
        Assert.NotNull(h.Repo.Tickets.Get(ticketId)!.Ended);
    }

    [Fact]
    public void StopsLiveTicketOnlyOnAnExplicitInstruction()
    {
        var h = new Harness();
        var decision = h.Accept();
        var ticketId = decision.TicketId!;
        h.Engine.Receive(MakeTrigger("2", t => t.Actor = Guest));
        h.Pump();
        var ignored = h.Engine.Decide("2", new Outcome { Kind = "stop", TicketId = ticketId, Reason = "x" });
        Assert.Equal("ignore", ignored.Kind);
        Assert.Equal(Strength.Inferred, ignored.Strength);
        Assert.Equal("stopNotExplicit", ignored.Reason[0].Code);
        h.Engine.Receive(MakeTrigger("3"));
        h.Pump();
        var stopped = h.Engine.Decide("3", new Outcome { Kind = "stop", TicketId = ticketId, Reason = "human said stop" });
        Assert.Equal("stop", stopped.Kind);
        Assert.Equal("human", h.Repo.Tickets.Get(ticketId)!.Ended!.By);
        Assert.Single(h.Executor.Stops);
    }

    [Fact]
    public void TakesDeliveryReportsOnlyFromTheAssignmentThatStillRunsTheOpenTicket()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        var assignment = h.Repo.Tickets.Get(ticketId)!.Assignments[0].Id;
        h.Engine.Receive(MakeTrigger("2"));
        var input = Ids.Key("input", ticketId, "trigger", "2");
        h.Engine.DeliveryFailed(ticketId, assignment, "Session busy");
        Assert.Equal("Session busy", h.Repo.Tickets.Get(ticketId)!.Delivery!.Error);
        h.Engine.DeliveryFailed(ticketId, "another", "other");
        h.Engine.InputsDelivered(ticketId, "another", new[] { input });
        var unchanged = h.Repo.Tickets.Get(ticketId)!;
        Assert.Equal(new[] { input }, unchanged.Undelivered);
        Assert.Equal("Session busy", unchanged.Delivery!.Error);
        h.Engine.InputsDelivered(ticketId, assignment, new[] { input });
        var cleared = h.Repo.Tickets.Get(ticketId)!;
        Assert.Empty(cleared.Undelivered);
        Assert.Null(cleared.Delivery);
        h.Engine.Receive(MakeTrigger("3"));
        h.Engine.StopTicket(ticketId);
        h.Engine.DeliveryFailed(ticketId, assignment, "late");
        var ended = h.Repo.Tickets.Get(ticketId)!;
        Assert.NotNull(ended.Ended);
        Assert.Empty(ended.Undelivered);
        Assert.Null(ended.Delivery);
    }

    [Fact]
    public void UnsubscribeStopsFanOutUntilANewDecisionSubscribes()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        Assert.True(h.Engine.Unsubscribe("chat:t1"));
        h.Engine.Receive(MakeTrigger("2"));
        h.Pump();
        Assert.Empty(h.Repo.Tickets.Get(ticketId)!.Inputs);
    }

    [Fact]
    public void LetsExecutorDropAnAttachedThreadKeepingOtherTicketsButNotItsOwn()
    {
        var h = new Harness();
        var first = h.Accept().TicketId!;
        var second = h.Accept("2", "t2").TicketId!;
        h.Engine.Receive(MakeTrigger("3", t => t.Threads = new List<ThreadRef> { new("chat", "t2") }));
        h.Engine.Handback(second, "3", "It is about the first fix");
        h.Engine.Attach(first, "3");
        Assert.Equal(new[] { second, first }, h.Repo.Threads.Get("chat:t2")!.Subscriptions);
        h.Engine.MarkUnrelated(first, "chat:t2", "about another fix");
        Assert.Equal(new[] { second }, h.Repo.Threads.Get("chat:t2")!.Subscriptions);
        var unsubscribed = h.Events.OfType<ThreadUnsubscribedEvent>().Last();
        Assert.Equal("chat:t2", unsubscribed.ThreadKey);
        Assert.Equal(first, unsubscribed.TicketId);
        Assert.Equal("executor", unsubscribed.By);
        Assert.Equal("about another fix", unsubscribed.Reason);
        Assert.Equal("notFollowing", Assert.Throws<UserError>(() => h.Engine.MarkUnrelated(first, "chat:t2", "again")).Code);
        Assert.Equal("sourceThread", Assert.Throws<UserError>(() => h.Engine.MarkUnrelated(first, "chat:t1", "its own")).Code);
        h.Engine.BindThread(first, new ThreadRef("gh", "pr-9"), true);
        Assert.Equal("followedThread", Assert.Throws<UserError>(() => h.Engine.MarkUnrelated(first, "gh:pr-9", "its PR")).Code);
    }

    [Fact]
    public void HandbackQueuesMessageForFreshEvalOnceAndKeepsSubscription()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        h.Engine.Receive(MakeTrigger("2"));
        h.Engine.Receive(MakeTrigger("3", t => t.Actor = Guest));
        h.Pump();
        Assert.True(h.Engine.Handback(ticketId, "2", "A new request"));
        h.Pump();
        var candidate = h.Assessor.Requests[^1];
        Assert.Equal(Strength.Explicit, candidate.Strength);
        Assert.Equal("2", Assert.Single(candidate.Triggers).Id);
        var handback = Assert.Single(h.Repo.Triggers.Disposition("2")!.Handbacks!);
        Assert.Equal(ticketId, handback.TicketId);
        Assert.Equal("A new request", handback.Reason);
        Assert.False(string.IsNullOrEmpty(handback.At));
        h.Decide(candidate, new Outcome { Kind = "ignore", Reason = "chat" });
        Assert.Equal("handedBack", Assert.Throws<UserError>(() => h.Engine.Handback(ticketId, "2", "Again")).Code);
        Assert.True(h.Engine.Handback(ticketId, "3", "A guest asks for more"));
        h.Pump();
        Assert.Equal(Strength.Inferred, h.Assessor.Requests[^1].Strength);
        Assert.Equal("3", Assert.Single(h.Assessor.Requests[^1].Triggers).Id);
        Assert.Contains(ticketId, h.Repo.Threads.Get("chat:t1")!.Subscriptions);
        h.Engine.Receive(MakeTrigger("4", t => t.Threads = new List<ThreadRef> { new("chat", "elsewhere") }));
        Assert.Equal("notReached", Assert.Throws<UserError>(() => h.Engine.Handback(ticketId, "4", "Not mine")).Code);
    }

    [Fact]
    public void InterruptedAssignmentRestartsMidWorkAndHandsWaitingOnesTheirInputs()
    {
        var h = new Harness();
        var interrupted = h.Accept().TicketId!;
        var first = h.Repo.Tickets.Get(interrupted)!.Assignments[0];
        var waiting = h.Accept("2", "t2").TicketId!;
        h.Engine.Report(waiting, new WorkerReport { State = "waiting", Summary = "done for now" });
        h.Engine.Receive(MakeTrigger("3", t => t.Threads = new List<ThreadRef> { new("chat", "t2") }));
        h.Executor.StartCalls.Clear();
        h.Executor.Launches.Clear();
        h.Executor.DeliverCalls.Clear();
        foreach (var id in new[] { interrupted, waiting })
            h.Engine.AssignmentInterrupted(id, Model.RunningAssignment(h.Repo.Tickets.Get(id)!)!.Id);
        h.Engine.AssignmentInterrupted(interrupted, first.Id);
        var ticket = h.Repo.Tickets.Get(interrupted)!;
        Assert.Equal(2, ticket.Assignments.Count);
        Assert.Equal("ended", ticket.Assignments[0].State);
        Assert.Equal("hostRestarted", ticket.Assignments[0].EndedReason);
        Assert.Equal("pending", ticket.Assignments[1].State);
        var textInput = Assert.Single(ticket.Inputs);
        Assert.Equal("text", textInput.Kind);
        Assert.Contains("The host restarted", textInput.Text);
        Assert.Equal(new[] { textInput.Id }, ticket.Undelivered);
        var start = Assert.Single(h.Executor.StartCalls);
        Assert.Equal(interrupted, start.TicketId);
        Assert.Equal(ticket.Assignments[1].Id, start.AssignmentId);
        var waited = h.Repo.Tickets.Get(waiting)!;
        Assert.Single(waited.Assignments);
        var deliver = Assert.Single(h.Executor.DeliverCalls);
        Assert.Equal(waiting, deliver.TicketId);
    }

    [Fact]
    public void RestartsWorkerThatReportedThenGotAPersonsMessageItWasWorkingOn()
    {
        var h = new Harness();
        var other = h.Accept("2", "t2").TicketId!;
        h.Engine.Report(other, new WorkerReport { State = "waiting", Summary = "done for now" });
        h.Tick(1);
        h.Engine.Receive(MakeTrigger("3", t =>
        {
            t.Actor = Guest;
            t.Threads = new List<ThreadRef> { new("chat", "t2") };
        }));
        h.Settle();
        var running = Model.RunningAssignment(h.Repo.Tickets.Get(other)!)!;
        Assert.True(string.CompareOrdinal(running.DeliveredAt, running.Report!.At) > 0);
        h.Engine.AssignmentInterrupted(other, running.Id);
        Assert.Equal(new[] { "ended", "pending" }, h.Repo.Tickets.Get(other)!.Assignments.Select(item => item.State));
    }

    [Fact]
    public void ForgetsFailedDeliveryOnceNewAssignmentTakesOverOrTicketEnds()
    {
        var h = new Harness();
        var ticketId = h.Accept().TicketId!;
        var assignment = h.Repo.Tickets.Get(ticketId)!.Assignments[0].Id;
        h.Engine.DeliveryFailed(ticketId, assignment, "offline");
        Assert.NotNull(h.Repo.Tickets.Get(ticketId)!.Delivery);
        h.Engine.Report(ticketId, new WorkerReport { State = "failed", Summary = "needs retry" });
        var retried = h.Engine.RetryTicket(ticketId);
        Assert.Null(retried.Delivery);
    }
}
