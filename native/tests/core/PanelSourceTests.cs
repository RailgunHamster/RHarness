using System.Text.Json.Nodes;
using RHarness.Core;
using Xunit;

namespace RHarness.Core.Tests;

public class PanelSourceTests
{
    private sealed class MemoryState : ISourceState
    {
        private readonly Dictionary<string, object?> _values = new();
        public T? Get<T>(string key) => _values.TryGetValue(key, out var value) && value is T typed ? typed : default;
        public void Set<T>(string key, T value) => _values[key] = value;
        public void Delete(string key) => _values.Remove(key);
        public IReadOnlyList<string> Keys(string prefix) => _values.Keys.Where(key => key.StartsWith(prefix, StringComparison.Ordinal)).ToList();
    }

    [Fact]
    public void ParseConfigFillsDefaultsAndRejectsUnknownKeys()
    {
        var defaults = PanelSource.ParseConfig(null);
        Assert.Equal("operator", defaults["operatorId"]!.GetValue<string>());
        Assert.Equal("Operator", defaults["operatorName"]!.GetValue<string>());
        Assert.True(defaults["listenAll"]!.GetValue<bool>());
        var parsed = PanelSource.ParseConfig(JsonNode.Parse("""{"operatorId":"  me ","operatorName":"  My Name  ","listenAll":false}"""));
        Assert.Equal("me", parsed["operatorId"]!.GetValue<string>());
        Assert.Equal("My Name", parsed["operatorName"]!.GetValue<string>());
        Assert.False(parsed["listenAll"]!.GetValue<bool>());
        Assert.Throws<FormatException>(() => PanelSource.ParseConfig(JsonNode.Parse("""{"operatorId":"x","extra":1}""")));
        Assert.Throws<FormatException>(() => PanelSource.ParseConfig(JsonNode.Parse("""{"operatorId":""}""")));
        Assert.Throws<FormatException>(() => PanelSource.ParseConfig(JsonNode.Parse("""{"listenAll":"yes"}""")));
        Assert.Throws<FormatException>(() => PanelSource.ParseConfig(JsonNode.Parse("[]")));
    }

    [Fact]
    public void PanelTriggerCarriesThreadActorChannelImagesAndReply()
    {
        var message = new PanelMessage
        {
            Id = "m1",
            Conversation = "conv-1",
            Sender = "alice",
            Text = "hello",
            At = "2026-01-01T00:00:00Z",
            ReplyTo = "m0",
            Addressed = "mention",
            Content = new List<PanelContentPart>
            {
                new() { Type = "text", Text = "hello" },
                new()
                {
                    Type = "image",
                    Image = new PanelImage { Id = "img1", Path = "p", MediaType = "image/png", Bytes = 10 },
                },
            },
        };
        var trigger = PanelSource.PanelTrigger(message);
        Assert.Equal(Ids.Key("panel", "m1"), trigger.Id);
        Assert.Equal("panel", trigger.Source);
        Assert.Equal("conv-1", trigger.Threads[0].Id);
        Assert.Equal("panel", trigger.Actor.Source);
        Assert.Equal("alice", trigger.Actor.Id);
        Assert.True(trigger.Human);
        Assert.Equal("mention", trigger.Addressed);
        Assert.Equal("hello", trigger.Text);
        Assert.Equal("panel:conv-1", trigger.Channel!.Thread);
        Assert.Equal("conv-1", trigger.Channel.Address["conversation"]);
        Assert.Equal("m1", trigger.Channel.Address["message"]);
        Assert.Equal("conv-1", trigger.Meta["conversation"]!.GetValue<string>());
        Assert.Equal("m1", trigger.Meta["messageId"]!.GetValue<string>());
        Assert.Equal("m0", trigger.Meta["replyTo"]!.GetValue<string>());
        Assert.Equal("img1", trigger.Meta["images"]![0]!["id"]!.GetValue<string>());
        var plain = PanelSource.PanelTrigger(new PanelMessage { Id = "m2", Conversation = "c", Sender = "s", Text = "t", At = "at" });
        Assert.Equal("direct", plain.Addressed);
        Assert.False(plain.Meta.ContainsKey("images"));
        Assert.False(plain.Meta.ContainsKey("replyTo"));
    }

    [Fact]
    public async Task SendPanelStoresRepliesOncePerMessageIdAndDropsUnknownConversation()
    {
        var state = new MemoryState();
        var message = new OutboundMessage
        {
            Id = "r1",
            Text = "reply text",
            Channel = new ChannelRef
            {
                Source = "panel",
                Thread = "panel:conv",
                Address = new Dictionary<string, string> { ["conversation"] = "conv", ["message"] = "m1" },
            },
        };
        Assert.Equal("sent", await PanelSource.SendPanel(state, message));
        Assert.Equal("sent", await PanelSource.SendPanel(state, message));
        var stored = state.Get<JsonArray>(Kv.Panel.Messages("conv"))!;
        var entry = Assert.Single(stored);
        Assert.Equal("r1", entry!["id"]!.GetValue<string>());
        Assert.Equal("dsh-superagent", entry["sender"]!.GetValue<string>());
        Assert.True(entry["bot"]!.GetValue<bool>());
        Assert.Equal("reply text", entry["text"]!.GetValue<string>());
        Assert.Equal("m1", entry["replyTo"]!.GetValue<string>());
        var gone = new OutboundMessage
        {
            Id = "r2",
            Text = "x",
            Channel = new ChannelRef { Source = "panel", Thread = "panel", Address = new Dictionary<string, string>() },
        };
        Assert.Equal("gone", await PanelSource.SendPanel(state, gone));
    }

    [Fact]
    public async Task KindProvidesScopeChannelLinkThreadContextAndEnvironment()
    {
        var kind = PanelSource.Kind();
        Assert.Equal("panel", kind.Kind);
        Assert.Equal(new[] { "panel" }, kind.Health);
        Assert.Equal(3, kind.Fields.Count);
        var scope = kind.Scope!(new JsonObject(), PanelSource.ParseConfig(JsonNode.Parse("""{"listenAll":false}""")));
        Assert.True(scope.Listened);
        Assert.False(scope.Observed);
        Assert.Equal("panel", scope.Row);
        var link = kind.Channel!.Link(new JsonObject { ["conversation"] = "conv" }, new ChannelLinks());
        Assert.Equal("#trigger/panel%3Aconv", link.Url);
        Assert.Equal("面板对话 conv", link.Label.Zh);
        var mainLink = kind.Channel.Link(new JsonObject(), new ChannelLinks());
        Assert.Equal("#trigger/panel%3Amain", mainLink.Url);
        var trigger = PanelSource.PanelTrigger(new PanelMessage
        {
            Id = "m1",
            Conversation = "conv",
            Sender = "alice",
            Text = "hello",
            At = "at",
            ReplyTo = "m0",
        });
        Assert.Equal("m1", kind.ThreadContext!.MessageId(trigger));
        var part = await kind.ThreadContext.Read(null!, trigger, "thread", null, new JsonObject(), CancellationToken.None);
        var message = Assert.Single(part.Messages);
        Assert.Equal("m1", message.Id);
        Assert.Equal("alice", message.From);
        Assert.Equal("hello", message.Text);
        Assert.Equal("m1", part.Body["messages"]![0]!["id"]!.GetValue<string>());
        Assert.Equal(Ids.Key("panel", "m0"), kind.RepliesTo!(trigger));
        Assert.Null(kind.RepliesTo!(PanelSource.PanelTrigger(new PanelMessage { Id = "m2", Conversation = "c", Sender = "s", Text = "t", At = "at" })));
        var values = kind.Environment!.Values(new SourceEnvironmentInput { Deployment = new Deployment(), Config = new JsonObject(), Trigger = trigger });
        Assert.Equal("conv", values[PanelSource.EnvironmentVariable]);
        var empty = kind.Environment.Values(new SourceEnvironmentInput { Deployment = new Deployment(), Config = new JsonObject() });
        Assert.Equal("", empty[PanelSource.EnvironmentVariable]);
        var allowed = await kind.Channel.Send!(new SourceSendHost { Commands = null!, State = new MemoryState() }, new OutboundMessage
        {
            Id = "r",
            Text = "t",
            Channel = new ChannelRef { Source = "panel", Address = new Dictionary<string, string> { ["conversation"] = "c" } },
        });
        Assert.Equal("sent", allowed);
    }

    [Fact]
    public void PolicyRowsAndAllowedListFollowListenAllAndValidation()
    {
        var kind = PanelSource.Kind();
        var policy = kind.Policy!;
        var defaultPolicy = policy.Parse(null);
        Assert.Equal("operator", defaultPolicy["allowed"]![0]!["id"]!.GetValue<string>());
        var rows = policy.Rows!(PanelSource.ParseConfig(JsonNode.Parse("""{"listenAll":false}""")));
        var row = Assert.Single(rows);
        Assert.Equal("panel", row.Id);
        Assert.False(row.Cells.ListedUnaddressed);
        Assert.True(row.Cells.UnlistedAddressed);
        Assert.False(row.Cells.UnlistedUnaddressed);
        Assert.Equal("仅直接请求", row.Note.Zh);
        var allRows = policy.Rows!(PanelSource.ParseConfig(null));
        Assert.True(allRows[0].Cells.ListedUnaddressed);
        Assert.True(allRows[0].Cells.UnlistedUnaddressed);
        Assert.Throws<FormatException>(() => policy.Parse(JsonNode.Parse("""{"allowed":[{"id":""}]}""")));
        Assert.Throws<FormatException>(() => policy.Parse(JsonNode.Parse("""{"allowed":[{"id":"a","extra":1}]}""")));
        Assert.Throws<FormatException>(() => policy.Parse(JsonNode.Parse("""{"allowed":[],"extra":1}""")));
        var parsed = policy.Parse(JsonNode.Parse("""{"allowed":[{"id":"alice","name":" Alice "}]}"""));
        Assert.Equal("Alice", parsed["allowed"]![0]!["name"]!.GetValue<string>());
    }
}
