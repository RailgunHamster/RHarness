using System.Text.Json.Nodes;
using RHarness.Core;
using Xunit;

namespace RHarness.Core.Tests;

public class ExecutorDshTests
{
    private sealed class StatusException : Exception
    {
        public int Status { get; }
        public StatusException(int status) : base("status") => Status = status;
    }

    private static Ticket TicketOf(string id = "t1") => new()
    {
        Id = id,
        Title = "Fix it",
        DecisionId = "d1",
        Mandate = new Mandate
        {
            Strength = Strength.Inferred,
            PolicyVersion = "v",
            Actor = new ActorRef("chat", "alice"),
            Scope = "small",
            Basis = new MandateBasis { Via = "admission", Rules = new List<string> { "copy" } },
        },
        Assignments = new List<Assignment>(),
        Inputs = new List<TicketInput>(),
        Undelivered = new List<string>(),
        CreatedAt = "2026-01-01T00:00:00Z",
        UpdatedAt = "2026-01-01T00:00:00Z",
        Origin = new TicketOrigin { TriggerId = "1", TriggerIds = new List<string> { "1" } },
    };

    [Fact]
    public void WorkerSessionIdsRoundTripAndNonWorkersReturnNull()
    {
        Assert.Equal("worker-t1", ExecutorDsh.WorkerSessionId("t1"));
        Assert.Equal("t1", ExecutorDsh.TicketOfSession("worker-t1"));
        Assert.Null(ExecutorDsh.TicketOfSession("orchestrator"));
        Assert.Null(ExecutorDsh.TicketOfSession("t1"));
    }

    [Fact]
    public void TransientRecognizesStatusCodesAndConnectionFailures()
    {
        Assert.True(ExecutorDsh.Transient(new StatusException(408)));
        Assert.True(ExecutorDsh.Transient(new StatusException(429)));
        Assert.True(ExecutorDsh.Transient(new StatusException(503)));
        Assert.False(ExecutorDsh.Transient(new StatusException(400)));
        Assert.False(ExecutorDsh.Transient(new StatusException(404)));
        Assert.True(ExecutorDsh.Transient(new Exception("fetch failed")));
        Assert.True(ExecutorDsh.Transient(new Exception("read ECONNRESET")));
        Assert.True(ExecutorDsh.Transient(new Exception("model overloaded")));
        Assert.True(ExecutorDsh.Transient(new Exception("rate limit reached")));
        Assert.True(ExecutorDsh.Transient(new Exception("HTTP 500 from provider")));
        Assert.False(ExecutorDsh.Transient(new Exception("invalid input")));
        Assert.False(ExecutorDsh.Transient(null));
    }

    [Fact]
    public void WorktreeNameValidatesAndAppendsTicketSuffix()
    {
        Assert.Equal("fix-plan-abcdef123456", ExecutorDsh.TicketWorktreeName("fix-plan", "abcdef123456789"));
        Assert.Equal("fix-abc", ExecutorDsh.TicketWorktreeName("fix", "abc"));
        Assert.Throws<InvalidOperationException>(() => ExecutorDsh.TicketWorktreeName("Fix Plan", "abc"));
        Assert.Throws<InvalidOperationException>(() => ExecutorDsh.TicketWorktreeName("", "abc"));
        Assert.Throws<InvalidOperationException>(() => ExecutorDsh.TicketWorktreeName(new string('a', 33), "abc"));
        Assert.Throws<InvalidOperationException>(() => ExecutorDsh.TicketWorktreeName("a-b-c-d-e", "abc"));
    }

    [Fact]
    public void MandateInstructionsOnlyForInferred()
    {
        Assert.Contains("limited proactive authorization", ExecutorDsh.MandateInstructions(new Mandate { Strength = Strength.Inferred }));
        Assert.Equal("", ExecutorDsh.MandateInstructions(new Mandate { Strength = Strength.Explicit }));
    }

    [Fact]
    public void TicketExecutionBuildsNameDirectoryAndAssignment()
    {
        var settings = SettingsJson.Defaults();
        var stateDir = Path.Combine("C:", "state");
        var ticket = TicketOf("t123456789012345");
        var outcome = new AssessmentOutcome
        {
            Kind = "accept",
            Name = "fix-plan",
            Scope = "small",
            Note = "extra context",
            Title = "Fix plan",
        };
        var execution = ExecutorDsh.TicketExecution(ticket, outcome, settings, stateDir);
        Assert.Equal("fix-plan-t12345678901", execution.Name);
        Assert.Equal(Path.Combine(ExecutionEnvironment.ExecutionRoot(settings, stateDir), execution.Name), execution.Directory);
        Assert.StartsWith("Proactively accepted under copy. Scope: small.", execution.Assignment);
        var copy = settings.Policy.Rules.First(rule => rule.Id == "copy");
        Assert.Contains($"- {copy.Name} (copy): {copy.Instruction}", execution.Assignment);
        Assert.Contains("Matched rules", execution.Assignment);
        Assert.Contains("Routing note (not the source request): extra context", execution.Assignment);
        // Explicit tickets without a note have an empty assignment.
        var explicitTicket = TicketOf("t2");
        explicitTicket.Mandate.Strength = Strength.Explicit;
        explicitTicket.Mandate.Basis.Rules = null;
        var explicitExecution = ExecutorDsh.TicketExecution(explicitTicket, new AssessmentOutcome { Kind = "accept", Name = "fix", Scope = "small" }, settings, stateDir);
        Assert.Equal("fix-t2", explicitExecution.Name);
        Assert.Equal("", explicitExecution.Assignment);
    }

    [Fact]
    public void TriggerMessageCapsTextAndAddsLinkNoteAndReplyPreview()
    {
        var trigger = Harness.MakeTrigger("1", item => item.Text = new string('x', 700));
        var link = new JsonObject { ["source_url"] = "https://example/1", ["source_url_read"] = "trigger/1/url" };
        var reply = Harness.MakeTrigger("0", item => item.Text = "  hello\n\tworld  ");
        var message = ExecutorDsh.TriggerMessage(trigger, link, "note text", reply);
        Assert.Equal("1", message["trigger_id"]!.GetValue<string>());
        Assert.Equal("alice", message["from"]!.GetValue<string>());
        Assert.Equal("chat:t1", message["thread"]!.GetValue<string>());
        Assert.Equal(601, message["text"]!.GetValue<string>().Length);
        Assert.EndsWith("…", message["text"]!.GetValue<string>());
        Assert.Equal(700, message["chars"]!.GetValue<int>());
        Assert.Equal("trigger/1", message["read"]!.GetValue<string>());
        Assert.Equal("https://example/1", message["source_url"]!.GetValue<string>());
        Assert.Equal("note text", message["routing_note"]!.GetValue<string>());
        Assert.Equal("0", message["replies_to"]!["trigger_id"]!.GetValue<string>());
        Assert.Equal(" hello world ", message["replies_to"]!["preview"]!.GetValue<string>());
        var shortMessage = ExecutorDsh.TriggerMessage(Harness.MakeTrigger("2", item => item.Text = "short"));
        Assert.Equal("short", shortMessage["text"]!.GetValue<string>());
        Assert.False(shortMessage.ContainsKey("chars"));
        Assert.False(shortMessage.ContainsKey("routing_note"));
        Assert.False(shortMessage.ContainsKey("replies_to"));
    }

    [Fact]
    public void BatchOfExcludesPrimaryAndPreservesOrder()
    {
        var triggers = new Dictionary<string, Trigger>
        {
            ["1"] = Harness.MakeTrigger("1"),
            ["2"] = Harness.MakeTrigger("2"),
            ["3"] = Harness.MakeTrigger("3"),
        };
        var ticket = TicketOf();
        ticket.Origin.TriggerId = "2";
        ticket.Origin.TriggerIds = new List<string> { "1", "2", "3", "missing" };
        var batch = ExecutorDsh.BatchOf(id => triggers.GetValueOrDefault(id), ticket);
        Assert.Equal(new[] { "1", "3" }, batch.Select(item => item.Id));
    }

    [Fact]
    public void PolicyMessageDescribesRuleAndAdmissionChanges()
    {
        Assert.Contains("Policy change: the access or admission rules changed", ExecutorDsh.PolicyMessage());
        var effect = new PolicyEffect
        {
            Rules = new List<PolicyRuleChange>
            {
                new() { Id = "copy", Name = "Copy rule", Change = "disabled" },
                new() { Id = "visual", Name = "Visual rule", Change = "changed", Instruction = "new instruction" },
            },
            Proactive = false,
            RequesterAllowed = false,
            Requester = new ActorRef("chat", "alice"),
        };
        var message = ExecutorDsh.PolicyMessage(effect);
        Assert.StartsWith("Policy change:", message);
        Assert.Contains("Rule Copy rule (copy), which this ticket was accepted under, no longer applies", message);
        Assert.Contains("Rule Visual rule (visual), which this ticket was accepted under, changed. Keep the remaining work within it as it reads now: new instruction", message);
        Assert.Contains("Work inferred from a rule is no longer accepted", message);
        Assert.Contains("alice on chat, may no longer start work here", message);
        var withoutRequester = ExecutorDsh.PolicyMessage(new PolicyEffect { RequesterAllowed = false });
        Assert.Contains("who asked for it", withoutRequester);
        Assert.DoesNotContain("no longer accepted", withoutRequester);
    }

    [Fact]
    public void InputMessageFormatsEveryInputKind()
    {
        var triggerJson = new JsonObject { ["trigger_id"] = "tr1", ["text"] = "hello" };
        var triggerInput = new TicketInput { Id = "i1", Kind = "trigger", TriggerId = "tr1", At = "at" };
        Assert.Equal("""{"trigger_id":"tr1","text":"hello"}""", ExecutorDsh.InputMessage(triggerInput, triggerJson));
        var contextInput = new TicketInput { Id = "i2", Kind = "trigger", TriggerId = "tr1", Context = true, At = "at" };
        var contextMessage = JsonNode.Parse(ExecutorDsh.InputMessage(contextInput)!)!;
        Assert.Equal("tr1", contextMessage["trigger_id"]!.GetValue<string>());
        Assert.Equal("trigger/tr1", contextMessage["read"]!.GetValue<string>());
        Assert.True(contextMessage["context"]!.GetValue<bool>());
        Assert.Contains("Policy change:", ExecutorDsh.InputMessage(new TicketInput { Id = "i3", Kind = "policy-changed", At = "at" }));
        Assert.Equal(ExecutorDsh.Resumed, ExecutorDsh.InputMessage(new TicketInput { Id = "i4", Kind = "resumed", At = "at" }));
        Assert.Equal("Note from the orchestrator, for context only: look here", ExecutorDsh.InputMessage(new TicketInput { Id = "i5", Kind = "note", Text = "look here", At = "at" }));
        Assert.Equal("please check", ExecutorDsh.InputMessage(new TicketInput { Id = "i6", Kind = "text", Text = "please check", At = "at" }));
        Assert.Null(ExecutorDsh.InputMessage(new TicketInput { Id = "i7", Kind = "reopen", At = "at" }));
        Assert.Equal($"ticket/t1/input/{Ids.Key("i1")}", ExecutorDsh.InputResource("t1", "i1"));
    }

    [Fact]
    public void WorkerSlotsAccountRunningReservationsAndPersonExtraSlot()
    {
        var running = new List<string> { "r1" };
        var max = 2;
        var slots = new WorkerSlots(() => running, () => max);
        Assert.Equal(1, slots.Used());
        Assert.Equal(1, slots.Launches());
        slots.Reserve("l1", "launch");
        Assert.Equal(2, slots.Used());
        // Launch reservations count as used slots but not against the launch budget itself.
        Assert.Equal(1, slots.Launches());
        // Idempotent reservation.
        slots.Reserve("l1", "launch");
        Assert.Equal(2, slots.Used());
        // A wake reservation counts against launches too.
        slots.Free("l1");
        slots.Reserve("w1", "wake");
        Assert.Equal(0, slots.Launches());
        Assert.Throws<Later>(() => slots.Reserve("l2", "launch"));
        // A person's wake may use one extra slot beyond the maximum.
        slots.Reserve("p1", "person");
        Assert.Equal(3, slots.Used());
        Assert.Throws<Later>(() => slots.Reserve("p2", "person"));
        slots.Free("w1");
        slots.Free("p1");
        Assert.Equal(1, slots.Used());
        Assert.Equal(1, slots.Launches());
    }
}
