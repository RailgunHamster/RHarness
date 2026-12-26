using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace RHarness.Core;

/// <summary>Panel Source configuration: operator identity and whether all panel messages are observed.</summary>
public sealed class PanelConfig
{
    public string OperatorId { get; set; } = "operator";
    public string OperatorName { get; set; } = "Operator";
    public bool ListenAll { get; set; } = true;
}

/// <summary>A message posted in the local Web Panel, stored under the panel-messages KV key.</summary>
public sealed class PanelMessage
{
    public string Id { get; set; } = "";
    public string Conversation { get; set; } = "";
    public string Sender { get; set; } = "";
    public bool Bot { get; set; }
    public string Text { get; set; } = "";
    public List<PanelContentPart>? Content { get; set; }
    public string At { get; set; } = "";
    public string? ReplyTo { get; set; }
    /// <summary>mention | direct</summary>
    public string? Addressed { get; set; }
}

/// <summary>
/// Local Panel Source kind: allows people in the Web Panel to start threads, reply to tickets, and receive agent replies
/// directly in the panel without requiring an external GitHub or Feishu integration.
/// </summary>
public static class PanelSource
{
    public const string KindName = "panel";
    public const string EnvironmentVariable = "DSH_SUPERAGENT_PANEL_THREAD";

    private static readonly string[] ConfigKeys = { "operatorId", "operatorName", "listenAll" };

    /// <summary>Validates panel configuration strictly and fills defaults.</summary>
    public static JsonObject ParseConfig(JsonNode? node)
    {
        var config = node switch
        {
            null => new JsonObject(),
            JsonObject obj => obj,
            _ => throw new FormatException("panel configuration must be an object"),
        };
        foreach (var pair in config)
            if (!ConfigKeys.Contains(pair.Key)) throw new FormatException($"unknown panel config key: {pair.Key}");
        var operatorId = config["operatorId"] is null ? "operator" : ReadString(config["operatorId"], "operatorId").Trim();
        if (operatorId.Length < 1 || operatorId.Length > 100) throw new FormatException("operatorId must be 1–100 characters");
        var operatorName = config["operatorName"] is null ? "Operator" : ReadString(config["operatorName"], "operatorName").Trim();
        if (operatorName.Length > 100) throw new FormatException("operatorName must be at most 100 characters");
        var listenAll = config["listenAll"] is null ? true : ReadBool(config["listenAll"], "listenAll");
        return new JsonObject
        {
            ["operatorId"] = operatorId,
            ["operatorName"] = operatorName,
            ["listenAll"] = listenAll,
        };
    }

    private static string ReadString(JsonNode? value, string name)
        => value is JsonValue json && json.GetValueKind() == JsonValueKind.String ? json.GetValue<string>()
            : throw new FormatException($"{name} must be a string");

    private static bool ReadBool(JsonNode? value, string name)
        => value is JsonValue json && json.GetValueKind() is JsonValueKind.True or JsonValueKind.False ? json.GetValue<bool>()
            : throw new FormatException($"{name} must be a boolean");

    public static PanelConfig ConfigOf(JsonObject config) => new()
    {
        OperatorId = config["operatorId"]?.GetValue<string>() ?? "operator",
        OperatorName = config["operatorName"]?.GetValue<string>() ?? "Operator",
        ListenAll = config["listenAll"]?.GetValue<bool>() ?? true,
    };

    private static string EncodeUriComponent(string value)
    {
        var builder = new StringBuilder();
        foreach (var b in Encoding.UTF8.GetBytes(value))
        {
            var c = (char)b;
            if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c is '-' or '_' or '.' or '!' or '~' or '*' or '\'' or '(' or ')')
                builder.Append(c);
            else
                builder.Append('%').Append(b.ToString("X2", System.Globalization.CultureInfo.InvariantCulture));
        }
        return builder.ToString();
    }

    /// <summary>Builds a human Trigger for a panel message, with its channel address and image/reply metadata.</summary>
    public static Trigger PanelTrigger(PanelMessage message)
    {
        var thread = message.Conversation;
        var meta = new JsonObject
        {
            ["conversation"] = thread,
            ["messageId"] = message.Id,
        };
        var images = message.Content?.Where(part => part.Type == "image" && part.Image is not null)
            .Select(part => (JsonNode?)JsonSerializer.SerializeToNode(part.Image, StoreJson.Options)).ToList();
        if (images is { Count: > 0 })
            meta["images"] = new JsonArray(images.ToArray());
        if (!string.IsNullOrEmpty(message.ReplyTo)) meta["replyTo"] = message.ReplyTo;
        return new Trigger
        {
            Id = Ids.Key(KindName, message.Id),
            Source = KindName,
            Threads = new List<ThreadRef> { new(KindName, thread) },
            Actor = new ActorRef(KindName, message.Sender),
            Human = true,
            Addressed = string.IsNullOrEmpty(message.Addressed) ? "direct" : message.Addressed,
            At = message.At,
            Text = message.Text,
            Channel = new ChannelRef
            {
                Source = KindName,
                Thread = $"{KindName}:{thread}",
                Address = new Dictionary<string, string> { ["conversation"] = thread, ["message"] = message.Id },
            },
            Meta = meta,
        };
    }

    /// <summary>
    /// Outbound channel writer for Panel conversations: stores agent replies in <c>KV.panel.messages</c> so the UI and
    /// threadContext can read them.
    /// </summary>
    public static Task<string> SendPanel(ISourceState state, OutboundMessage message)
    {
        message.Channel.Address.TryGetValue("conversation", out var conversation);
        if (string.IsNullOrEmpty(conversation)) return Task.FromResult("gone");
        var key = Kv.Panel.Messages(conversation!);
        var existing = state.Get<JsonArray>(key) ?? new JsonArray();
        if (!existing.Any(item => item?["id"]?.GetValue<string>() == message.Id))
        {
            var entry = new JsonObject
            {
                ["id"] = message.Id,
                ["conversation"] = conversation,
                ["sender"] = "dsh-superagent",
                ["bot"] = true,
                ["text"] = message.Text,
                ["at"] = JsDate.ToIso(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()),
            };
            if (message.Channel.Address.TryGetValue("message", out var replyTo) && !string.IsNullOrEmpty(replyTo))
                entry["replyTo"] = replyTo;
            existing.Add(entry);
            state.Set(key, existing);
        }
        return Task.FromResult("sent");
    }

    /// <summary>Builds the panel source kind descriptor: config, fields, scope, channel, thread context and policy rows.</summary>
    public static SourceKind Kind()
    {
        return new SourceKind
        {
            Kind = KindName,
            Title = new LocalizedText { Zh = "本地面板", En = "Local panel" },
            Description = new LocalizedText
            {
                Zh = "直接在管理面板发起对话与工单，并在同一线程查看智能体回复。",
                En = "Start threads and Tickets directly from the management panel and read agent replies in the same Thread.",
            },
            ParseConfig = ParseConfig,
            Fields = new List<FieldSpec>
            {
                new()
                {
                    Key = "operatorId",
                    Type = "text",
                    Label = new LocalizedText { Zh = "默认操作员 ID", En = "Default operator ID" },
                    Hint = new LocalizedText
                    {
                        Zh = "从面板直接发送消息时使用的发送者 ID；将该 ID 加入准入名单即可直接发起明确请求。",
                        En = "Sender ID used when posting from the panel; add it to the allowed list to originate explicit requests.",
                    },
                },
                new()
                {
                    Key = "operatorName",
                    Type = "text",
                    Label = new LocalizedText { Zh = "显示名称", En = "Display name" },
                },
                new()
                {
                    Key = "listenAll",
                    Type = "switch",
                    Label = new LocalizedText { Zh = "接收全部面板消息", En = "Receive all panel messages" },
                },
            },
            Health = new List<string> { "panel" },
            Scope = (meta, config) => ScopeResult.Listen(ConfigOf(config).ListenAll, "panel"),
            Channel = new SourceChannel
            {
                Allowed = null,
                Send = async (host, message) =>
                {
                    if (host.State is ISourceState state) return await SendPanel(state, message).ConfigureAwait(false);
                    return "sent";
                },
                Link = (address, links) =>
                {
                    var conversation = address["conversation"]?.ToString();
                    var name = string.IsNullOrEmpty(conversation) ? "main" : conversation!;
                    return new ChannelLink
                    {
                        Url = $"#trigger/{EncodeUriComponent($"{KindName}:{name}")}",
                        Label = new LocalizedText { Zh = $"面板对话 {name}", En = $"Panel thread {name}" },
                    };
                },
            },
            ThreadContext = new SourceThreadContext
            {
                MessageId = trigger => trigger.Meta["messageId"] is { } id ? id.ToString() : trigger.Id,
                Read = (commands, trigger, part, cursor, extra, signal) =>
                {
                    var id = trigger.Meta["messageId"] is { } metaId ? metaId.ToString() : trigger.Id;
                    var messages = new List<ContextMessage>
                    {
                        new()
                        {
                            Id = id,
                            From = trigger.Actor.Id,
                            At = trigger.At,
                            Text = trigger.Text,
                        },
                    };
                    var body = new JsonObject
                    {
                        ["messages"] = new JsonArray(messages.Select(message => (JsonNode?)new JsonObject
                        {
                            ["id"] = message.Id,
                            ["from"] = message.From,
                            ["at"] = message.At,
                            ["text"] = message.Text,
                        }).ToArray()),
                    };
                    return Task.FromResult(new ContextPart { Messages = messages, Body = body });
                },
            },
            RepliesTo = trigger => trigger.Meta["replyTo"] is JsonValue value && value.GetValueKind() == JsonValueKind.String
                ? Ids.Key(KindName, value.GetValue<string>())
                : null,
            Policy = new SourcePolicyPart
            {
                Unnamed = new SourcePolicyUnnamed
                {
                    Person = new LocalizedText { Zh = "面板用户", En = "Panel user" },
                    Bot = new LocalizedText { Zh = "面板机器人", En = "Panel bot" },
                },
                Parse = ParsePolicy,
                Fields = new List<FieldSpec>
                {
                    new()
                    {
                        Key = "allowed",
                        Type = "rows",
                        Label = new LocalizedText { Zh = "能发起工作的面板发送者", En = "Panel senders who may originate work" },
                        Columns = new List<FieldColumn>
                        {
                            new() { Key = "id", Type = "text", Label = new LocalizedText { Zh = "发送者 ID", En = "Sender ID" } },
                            new() { Key = "name", Type = "text", Label = new LocalizedText { Zh = "名字", En = "Name" }, Optional = true },
                        },
                    },
                },
                Explicit = new LocalizedText
                {
                    Zh = "名单内的人在本地面板发送消息即视为明确的请求。",
                    En = "Messages sent from the local panel by someone on the list are explicit requests.",
                },
                Rows = stored =>
                {
                    var config = ConfigOf(ParseConfig(stored));
                    return new List<AdmissionRowView>
                    {
                        new()
                        {
                            Id = "panel",
                            Label = new JsonObject { ["zh"] = "面板消息", ["en"] = "Panel messages" },
                            Note = config.ListenAll
                                ? new LocalizedText { Zh = "全部消息", En = "All" }
                                : new LocalizedText { Zh = "仅直接请求", En = "Direct only" },
                            Cells = new AdmissionCells
                            {
                                ListedUnaddressed = config.ListenAll,
                                UnlistedAddressed = true,
                                UnlistedUnaddressed = config.ListenAll,
                            },
                        },
                    };
                },
            },
            Environment = new SourceEnvironment
            {
                Variables = new List<VariableSpec>
                {
                    new()
                    {
                        Key = EnvironmentVariable,
                        Description = new LocalizedText
                        {
                            Zh = "发起工单的本地面板线程 ID；工单不是从面板发起时为空",
                            En = "Local panel thread ID that started the ticket; empty when the ticket did not start on the panel Source",
                        },
                    },
                },
                Values = input => new Dictionary<string, string>
                {
                    [EnvironmentVariable] = input.Trigger?.Source == KindName
                        ? input.Trigger.Meta["conversation"]?.ToString() ?? ""
                        : "",
                },
            },
        };
    }

    /// <summary>Validates the panel part of the Policy: a list of allowed panel senders, defaulting to the operator.</summary>
    public static JsonObject ParsePolicy(JsonNode? node)
    {
        var stored = node switch
        {
            null => new JsonObject(),
            JsonObject obj => obj,
            _ => throw new FormatException("panel policy must be an object"),
        };
        foreach (var pair in stored)
            if (pair.Key != "allowed") throw new FormatException($"unknown panel policy key: {pair.Key}");
        var allowed = stored["allowed"];
        if (allowed is null)
        {
            return new JsonObject
            {
                ["allowed"] = new JsonArray(new JsonObject { ["id"] = "operator", ["name"] = "Operator" }),
            };
        }
        if (allowed is not JsonArray array) throw new FormatException("allowed must be an array");
        var result = new JsonArray();
        foreach (var item in array)
        {
            if (item is not JsonObject entry) throw new FormatException("allowed entries must be objects");
            foreach (var pair in entry)
                if (pair.Key is not ("id" or "name")) throw new FormatException($"unknown allowed entry key: {pair.Key}");
            var id = entry["id"] is JsonValue idValue && idValue.GetValueKind() == JsonValueKind.String ? idValue.GetValue<string>() : null;
            if (string.IsNullOrEmpty(id)) throw new FormatException("allowed id must be a non-empty string");
            var output = new JsonObject { ["id"] = id };
            if (entry["name"] is { } nameNode)
            {
                var name = ReadString(nameNode, "name").Trim();
                if (name.Length > 100) throw new FormatException("name must be at most 100 characters");
                output["name"] = name;
            }
            result.Add(output);
        }
        return new JsonObject { ["allowed"] = result };
    }
}
