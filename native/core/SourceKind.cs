using System.Text.Json.Nodes;

namespace RHarness.Core;

public sealed class FieldOption
{
    public string Value { get; set; } = "";
    public LocalizedText Label { get; set; } = new();
}

public sealed class FieldColumn
{
    public string Key { get; set; } = "";
    public LocalizedText Label { get; set; } = new();
    /// <summary>text | select</summary>
    public string Type { get; set; } = "text";
    public string? Pattern { get; set; }
    public bool Optional { get; set; }
    public LocalizedText? Choose { get; set; }
    public LocalizedText? Refresh { get; set; }
    public List<FieldOption>? Options { get; set; }
}

/// <summary>Configuration field specification for a Source's settings card.</summary>
public sealed class FieldSpec
{
    public string Key { get; set; } = "";
    /// <summary>switch | select | number | text | fact | rows</summary>
    public string Type { get; set; } = "text";
    public LocalizedText Label { get; set; } = new();
    public LocalizedText? Hint { get; set; }
    public bool Advanced { get; set; }
    public List<FieldOption>? Options { get; set; }
    public double? Min { get; set; }
    public double? Max { get; set; }
    public string? Pattern { get; set; }
    public bool Readonly { get; set; }
    public LocalizedText? Choose { get; set; }
    /// <summary>deployment | null — a read-only value from deployment facts.</summary>
    public string? Settings { get; set; }
    public List<FieldColumn>? Columns { get; set; }
}

public sealed class AdmissionRowView
{
    public string Id { get; set; } = "";
    /// <summary>Localized or plain string label.</summary>
    public JsonNode? Label { get; set; }
    public LocalizedText Note { get; set; } = new();
    public AdmissionCells Cells { get; set; } = new();
}

public sealed class AdmissionCells
{
    public bool ListedUnaddressed { get; set; }
    public bool UnlistedAddressed { get; set; }
    public bool UnlistedUnaddressed { get; set; }
}

/// <summary>UI link for a channel address; TriggerId names the Trigger whose own deep link is preferred when available.</summary>
public sealed class ChannelLink
{
    public string Url { get; set; } = "";
    public LocalizedText Label { get; set; } = new();
    public string? TriggerId { get; set; }
}

public sealed class ChannelLinks
{
    public string? Repository { get; set; }
    public FeishuBot? Feishu { get; set; }
}

public sealed class SourceSendHost
{
    public Commands Commands { get; set; } = null!;
    public object? State { get; set; }
}

/// <summary>Normalized message returned by thread context readers; bot marks a non-human sender.</summary>
public sealed class ContextMessage
{
    public string Id { get; set; } = "";
    public string From { get; set; } = "";
    public string At { get; set; } = "";
    public string Text { get; set; } = "";
    public bool Bot { get; set; }
    public bool Deleted { get; set; }
    public string? ReplyTo { get; set; }
    public string? Url { get; set; }
    public string? Path { get; set; }
    public int? Line { get; set; }
}

public sealed class ContextPart
{
    public List<ContextMessage> Messages { get; set; } = new();
    public string? Next { get; set; }
    public JsonObject Body { get; set; } = new();
    public string? Status { get; set; }
}

public sealed class ContextMessageRef
{
    public string Id { get; set; } = "";
    public string Text { get; set; } = "";
}

public sealed class FindResult
{
    public List<string> Threads { get; set; } = new();
    public List<string> Terms { get; set; } = new();
}

public sealed class SourcePolicyUnnamed
{
    public LocalizedText Person { get; set; } = new();
    public LocalizedText Bot { get; set; } = new();
}

public sealed class SourcePolicySync
{
    public LocalizedText Label { get; set; } = new();
    public Func<JsonObject, bool> Ready { get; set; } = _ => false;
    public Func<ISourceHost, JsonObject, CancellationToken, Task<JsonObject>> Run { get; set; }
        = (_, _, _) => Task.FromResult(new JsonObject());
}

public sealed class SourcePolicyPart
{
    /// <summary>Validates the Source's part of the Policy (without admission) and fills defaults.</summary>
    public Func<JsonNode?, JsonObject> Parse { get; set; }
        = node => node is JsonObject obj ? (JsonObject)obj.DeepClone() : new JsonObject();
    public List<FieldSpec> Fields { get; set; } = new();
    /// <summary>Describes what the Source marks as addressed to the agent.</summary>
    public LocalizedText Explicit { get; set; } = new();
    public SourcePolicyUnnamed? Unnamed { get; set; }
    public Func<JsonObject, List<AdmissionRowView>>? Rows { get; set; }
    public SourcePolicySync? Sync { get; set; }
}

public sealed class SourceEnvironmentInput
{
    public Deployment Deployment { get; set; } = null!;
    public JsonObject Config { get; set; } = new();
    public Trigger? Trigger { get; set; }
}

public sealed class SourceEnvironment
{
    public IReadOnlyList<VariableSpec> Variables { get; set; } = Array.Empty<VariableSpec>();
    public Func<SourceEnvironmentInput, Dictionary<string, string>> Values { get; set; } = _ => new Dictionary<string, string>();
}

public delegate Task<object?> SourceImageReader(object? agent, Commands commands, Trigger trigger, ContextMessageRef message,
    string key, string stateDir, CancellationToken signal);

/// <summary>Bounded thread context reader used by assessments to inspect messages and images around a trigger.</summary>
public sealed class SourceThreadContext
{
    public Func<Trigger, string> MessageId { get; set; } = _ => "";
    public Func<Commands, Trigger, string, string?, JsonObject, CancellationToken, Task<ContextPart>> Read { get; set; }
        = (_, _, _, _, _, _) => Task.FromResult(new ContextPart());
    /// <summary>Extracts image keys from message text; null for kinds without image support.</summary>
    public Func<string, List<string>>? Images { get; set; }
    public SourceImageReader? Image { get; set; }
}

/// <summary>Resolved thread context for one Trigger, bound to the instance config.</summary>
public sealed class TriggerContext
{
    public string MessageId { get; set; } = "";
    public Func<Commands, string, string?, Task<ContextPart>> Read { get; set; }
        = (_, _, _) => Task.FromResult(new ContextPart());
    public Func<string, List<string>> Images { get; set; } = _ => new List<string>();
    public Func<object?, Commands, ContextMessageRef, string, string, CancellationToken, Task<object?>> Image { get; set; }
        = (_, _, _, _, _, _) => throw new InvalidOperationException("This Source has no images");
}

/// <summary>Outbound messaging adapter for a source kind's threads.</summary>
public sealed class SourceChannel
{
    /// <summary>Whether a reply may still go to the address; without it every address may receive replies.</summary>
    public Func<JsonObject, JsonObject, bool>? Allowed { get; set; }
    public Func<SourceSendHost, OutboundMessage, Task<string>> Send { get; set; }
        = (_, _) => Task.FromResult("gone");
    public Func<JsonObject, ChannelLinks, ChannelLink> Link { get; set; }
        = (_, _) => new ChannelLink();
}

/// <summary>
/// Pluggable source kind descriptor registered with SourceRegistry: configuration parser, UI fields, policy
/// integration, channel adapter, thread context reader and execution environment variables.
/// </summary>
public sealed class SourceKind
{
    public string Kind { get; set; } = "";
    public LocalizedText Title { get; set; } = new();
    public LocalizedText Description { get; set; } = new();
    /// <summary>Read-only status facts derived from deployment, keyed by field key (Localized or string).</summary>
    public Func<Deployment?, Dictionary<string, JsonNode>>? Facts { get; set; }
    /// <summary>Validates stored and submitted configuration and fills defaults.</summary>
    public Func<JsonNode?, JsonObject> ParseConfig { get; set; }
        = node => node is JsonObject obj ? (JsonObject)obj.DeepClone() : new JsonObject();
    public List<FieldSpec> Fields { get; set; } = new();
    /// <summary>Health entry names owned by this kind.</summary>
    public List<string> Health { get; set; } = new();
    /// <summary>Listening rule for a trigger of this kind; kinds without scope listen to everything and observe none.</summary>
    public Func<JsonObject, JsonObject, ScopeResult>? Scope { get; set; }
    public SourceChannel? Channel { get; set; }
    public SourceThreadContext? ThreadContext { get; set; }
    /// <summary>Maps a search query to candidate Thread keys and Trigger search terms.</summary>
    public Func<string, FindResult>? Find { get; set; }
    public Func<Trigger, string?>? RepliesTo { get; set; }
    public SourcePolicyPart? Policy { get; set; }
    public Func<ISourceHost, CancellationToken, Task<Dictionary<string, string>>>? RefreshLabels { get; set; }
    public SourceEnvironment? Environment { get; set; }
}

/// <summary>Resolved Source instance with its id, kind and validated config.</summary>
public class SourceInstanceInfo
{
    public string Id { get; set; } = "";
    public string Kind { get; set; } = "";
    public bool Enabled { get; set; } = true;
    public JsonObject Config { get; set; } = new();
}

public sealed class SourceInstanceView : SourceInstanceInfo
{
    public bool Installed { get; set; }
}
