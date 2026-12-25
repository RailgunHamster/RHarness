using RHarness.Core;
using Xunit;

namespace RHarness.Core.Tests;

public class KeyTests
{
    [Fact]
    public void KeyMatchesTypeScriptVectors()
    {
        Assert.Equal("1f1f01e7f471f92fa330569214f03cea", Ids.Key("input", "t1", "trigger", "1"));
        Assert.Equal("942ca1798f6999d04a1822c11368fc24", Ids.Key("ticket", "eval-1"));
        Assert.Equal("608129b9a2b252a406af7414dee09c80",
            Ids.Key("eval", "chat:t1", "ignored", "v1", "2026-09-23T00:00:00.000Z", "1"));
        Assert.Equal("a1a4e6cd754b03046be08e198613dee1", Ids.Key("reply", "tr", "hello"));
    }

    [Fact]
    public void IsoTimeNormalizesValidTimestampsAndKeepsOthers()
    {
        Assert.Equal("2026-09-23T00:00:01.000Z", JsDate.IsoTime("2026-09-23T00:00:01Z"));
        Assert.Equal("2026-09-23T00:00:01.000Z", JsDate.IsoTime("2026-09-23T00:00:01.000Z"));
        Assert.Equal("2026-09-23T00:00:01.000Z", JsDate.IsoTime("2026-09-23T08:00:01+08:00"));
        Assert.Equal("not a time", JsDate.IsoTime("not a time"));
    }
}

public class StageTests
{
    private static Assignment Assignment(string state = "running", AssignmentReport? report = null)
        => new() { Id = "a", State = state, CreatedAt = "", Report = report };

    private static AssignmentReport Report(string state, string at = "") => new() { State = state, Summary = "", At = at };

    private static Ticket TicketWith(Action<Ticket>? configure = null)
    {
        var ticket = new Ticket
        {
            Id = "t",
            Title = "x",
            DecisionId = "d",
            Mandate = new Mandate
            {
                Strength = Strength.Explicit,
                PolicyVersion = "v",
                Basis = new MandateBasis { Via = "listed" },
                Actor = new ActorRef("feishu", "ou"),
                Scope = "",
            },
            Assignments = new List<Assignment> { Assignment() },
            Origin = new TicketOrigin { TriggerId = "x", TriggerIds = new List<string> { "x" } },
        };
        configure?.Invoke(ticket);
        return ticket;
    }

    private static TicketInput HumanInput() => new() { Id = "i", Kind = "trigger", TriggerId = "e", At = "later", Human = true };

    [Fact]
    public void TicketStageRows()
    {
        var rows = new (Ticket Value, TicketStage Expected)[]
        {
            (TicketWith(t => t.Delivery = new DeliveryFailure { Error = "offline", At = "" }),
                new TicketStage { Stage = "person", Action = "delivery" }),
            (TicketWith(t =>
            {
                t.Delivery = new DeliveryFailure { Error = "offline", At = "" };
                t.Attention = new Attention { Id = "q", Question = "?" };
                t.Assignments = new List<Assignment> { Assignment("running", Report("ready")) };
            }), new TicketStage { Stage = "person", Action = "delivery" }),
            (TicketWith(t => t.Attention = new Attention { Id = "q", Question = "?" }),
                new TicketStage { Stage = "person", Action = "answer" }),
            (TicketWith(t =>
            {
                t.Attention = new Attention { Id = "q", Question = "?" };
                t.Assignments = new List<Assignment> { Assignment("running", Report("ready")) };
            }), new TicketStage { Stage = "person", Action = "answer" }),
            (TicketWith(t =>
            {
                t.Attention = new Attention { Id = "q", Question = "?" };
                t.Assignments = new List<Assignment> { Assignment("running", Report("failed")) };
            }), new TicketStage { Stage = "person", Action = "answer" }),
            (TicketWith(t => t.Assignments = new List<Assignment> { Assignment("running", Report("ready")) }),
                new TicketStage { Stage = "person", Action = "review" }),
            (TicketWith(t => t.Assignments = new List<Assignment> { Assignment("ended", Report("ready")) }),
                new TicketStage { Stage = "person", Action = "review" }),
            (TicketWith(t => t.Assignments = new List<Assignment> { Assignment("running", Report("blocked")) }),
                new TicketStage { Stage = "person", Action = "blocked" }),
            (TicketWith(t => t.Assignments = new List<Assignment> { Assignment("running", Report("failed")) }),
                new TicketStage { Stage = "person", Action = "failed" }),
            (TicketWith(t =>
            {
                t.Inputs = new List<TicketInput> { HumanInput() };
                t.Assignments = new List<Assignment> { Assignment("running", Report("blocked", "earlier")) };
            }), new TicketStage { Stage = "working" }),
            (TicketWith(t => t.Assignments = new List<Assignment>()),
                new TicketStage { Stage = "working", Action = "queued" }),
            (TicketWith(t => t.Assignments = new List<Assignment>
            {
                Assignment("ended", Report("failed")),
                Assignment("pending"),
            }), new TicketStage { Stage = "working", Action = "queued" }),
            (TicketWith(t => t.Assignments = new List<Assignment> { Assignment("running", Report("waiting")) }),
                new TicketStage { Stage = "idle" }),
            (TicketWith(t => t.Assignments = new List<Assignment> { Assignment("ended") }),
                new TicketStage { Stage = "idle" }),
            (TicketWith(), new TicketStage { Stage = "working" }),
            (TicketWith(t => t.Assignments = new List<Assignment> { Assignment("running", Report("progress")) }),
                new TicketStage { Stage = "working" }),
            (TicketWith(t =>
            {
                t.Ended = new TicketEnded { At = "", By = "executor", Outcome = "closed", Reason = "closed" };
                t.Attention = new Attention { Id = "q", Question = "?" };
                t.Assignments = new List<Assignment> { Assignment("running", Report("failed")) };
            }), new TicketStage { Stage = "ended" }),
        };
        foreach (var (value, expected) in rows)
        {
            var actual = Stage.TicketStageOf(value);
            Assert.Equal((expected.Stage, expected.Action), (actual.Stage, actual.Action));
        }
    }

    [Fact]
    public void CanRetryRows()
    {
        var rows = new (bool Expected, Ticket Value)[]
        {
            (true, TicketWith(t => t.Assignments = new List<Assignment> { Assignment("running", Report("failed")) })),
            (true, TicketWith(t => t.Assignments = new List<Assignment> { Assignment("running", Report("blocked")) })),
            (true, TicketWith(t =>
            {
                t.Attention = new Attention { Id = "q", Question = "?" };
                t.Assignments = new List<Assignment> { Assignment("running", Report("failed")) };
            })),
            (true, TicketWith(t =>
            {
                t.Delivery = new DeliveryFailure { Error = "offline", At = "" };
                t.Assignments = new List<Assignment> { Assignment("running", Report("blocked")) };
            })),
            (false, TicketWith(t =>
            {
                t.Ended = new TicketEnded { At = "", By = "executor", Outcome = "closed", Reason = "closed" };
                t.Assignments = new List<Assignment> { Assignment("running", Report("failed")) };
            })),
            (false, TicketWith(t => t.Assignments = new List<Assignment>
            {
                Assignment("ended", Report("failed")),
                Assignment("pending"),
            })),
            (false, TicketWith(t => t.Assignments = new List<Assignment> { Assignment("running", Report("ready")) })),
            (false, TicketWith()),
            (false, TicketWith(t => t.Assignments = new List<Assignment>())),
            (false, TicketWith(t =>
            {
                t.Inputs = new List<TicketInput> { HumanInput() };
                t.Assignments = new List<Assignment> { Assignment("running", Report("failed", "earlier")) };
            })),
            (true, TicketWith(t =>
            {
                t.Inputs = new List<TicketInput> { HumanInput() };
                t.Delivery = new DeliveryFailure { Error = "offline", At = "" };
                t.Assignments = new List<Assignment> { Assignment("running", Report("failed", "earlier")) };
            })),
            (true, TicketWith(t => t.Delivery = new DeliveryFailure { Error = "offline", At = "" })),
            (false, TicketWith(t =>
            {
                t.Ended = new TicketEnded { At = "", By = "executor", Outcome = "closed", Reason = "closed" };
                t.Delivery = new DeliveryFailure { Error = "offline", At = "" };
            })),
        };
        foreach (var (expected, value) in rows)
            Assert.Equal(expected, Stage.CanRetry(value));
    }

    [Fact]
    public void RetryableDeliveryStageIsReported()
    {
        var delivery = TicketWith(t =>
        {
            t.Inputs = new List<TicketInput> { HumanInput() };
            t.Delivery = new DeliveryFailure { Error = "offline", At = "" };
            t.Assignments = new List<Assignment> { Assignment("running", Report("failed", "earlier")) };
        });
        var stage = Stage.TicketStageOf(delivery);
        Assert.Equal(("person", "delivery"), (stage.Stage, stage.Action));
        Assert.True(Stage.CanRetry(delivery));
    }
}

public class ErrorTests
{
    [Fact]
    public void MissingIsDistinctFromRefusedAndValuesFillTheMessage()
    {
        Assert.True(new UserError("unknownTicket").Missing);
        Assert.False(new UserError("ticketEnded").Missing);
        var error = new UserError("notAdmissible", new Dictionary<string, string> { ["reason"] = "not_a_member" });
        Assert.Equal("notAdmissible", error.Code);
        Assert.Equal("not_a_member", error.Values["reason"]);
        Assert.Equal("Trigger is not admissible: not_a_member", error.Message);
    }

    [Fact]
    public void ReasonTextFormatsValuesAndTrigger()
    {
        Assert.Equal("Assessment timed out", Reasons.Text(new Reason("timeout")));
        Assert.Equal("Already started ticket t1",
            Reasons.Text(new Reason("startedTicket", new Dictionary<string, string> { ["ticket"] = "t1" })));
        Assert.Equal("2: Already started ticket t1",
            Reasons.Text(new Reason("startedTicket", new Dictionary<string, string> { ["ticket"] = "t1" }, "2")));
        Assert.Equal("hello", Reasons.Text(Reasons.Said("hello")));
    }
}
