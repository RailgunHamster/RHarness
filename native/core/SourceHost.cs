using System.Text.Json.Nodes;

namespace RHarness.Core;

/// <summary>Fixed English health templates ({name} placeholders); the panel localizes each code.</summary>
public static class HealthText
{
    public static readonly IReadOnlyDictionary<string, string> Templates = new Dictionary<string, string>
    {
        ["setupPending"] = "Waiting for the deployment check",
        ["sourceOff"] = "Off",
        ["feishuCliUnset"] = "The Source is on, and its bot lark-cli is not set",
        ["feishuBotMissing"] = "Waiting for the Feishu bot",
        ["pollFailures"] = "{count} consecutive failed polls; last: {error}",
        ["panelReady"] = "Ready for local panel messages",
    };
}

public static class SourceHealth
{
    /// <summary>Builds a Health with the fixed English template filled from values and the code kept for localization.</summary>
    public static Health Make(string state, string code, IReadOnlyDictionary<string, string>? values = null)
    {
        if (!HealthText.Templates.TryGetValue(code, out var template))
            throw new InvalidOperationException($"Unknown health code: {code}");
        values ??= new Dictionary<string, string>();
        return new Health
        {
            State = state,
            Detail = TextUtil.Fill(template, values),
            Code = code,
            Values = values.Count > 0 ? new Dictionary<string, string>(values) : null,
        };
    }
}

/// <summary>Display label, URL and facts (null removes a fact) that a Source publishes on a Thread.</summary>
public sealed class ThreadDescription
{
    public string? Label { get; set; }
    public string? Url { get; set; }
    public Dictionary<string, JsonNode?>? Facts { get; set; }
}

/// <summary>Source-scoped key-value records (such as read cursors); Delete removes an entry.</summary>
public interface ISourceState
{
    T? Get<T>(string key);
    void Set<T>(string key, T value);
    void Delete(string key);
    IReadOnlyList<string> Keys(string prefix);
}

public interface ISourceThreads
{
    Thread? Get(string key);
    List<Thread> Subscribed(string source);
    void Describe(string key, ThreadDescription description);
    /// <summary>Sets or removes (null) keys in a Thread's meta after rereading it; a missing Thread is left alone.</summary>
    void Patch(string key, IReadOnlyDictionary<string, JsonNode?> meta);
}

public interface ISourceTickets
{
    Ticket? Get(string id);
    List<Ticket> Open();
    void BindThread(string id, ThreadRef thread, bool own);
    void ThreadClosed(ThreadRef thread, string outcome, string at);
}

public interface ISourceTriggers
{
    Trigger? Get(string id);
    /// <summary>The newest Trigger on a Thread.</summary>
    Trigger? Latest(string thread);
}

/// <summary>
/// Application capabilities exposed to a Source kind for reading state, ingesting triggers, managing threads/tickets
/// and reporting health.
/// </summary>
public interface ISourceContext
{
    Deployment Deployment { get; }
    Commands Commands { get; }
    Task Ready { get; }
    /// <summary>True once setup resolved the repository and accounts; Sources poll only then.</summary>
    bool Configured();
    /// <summary>Setup problem keeping this Source's account from running, when its place matches this kind.</summary>
    SetupProblem? Problem { get; }
    /// <summary>Returns a Source's configuration while enabled, or null while disabled or uninstalled.</summary>
    JsonObject? Config(string kind);
    Task<string> Receive(Trigger trigger);
    T Atomic<T>(Func<T> work);
    ISourceState State { get; }
    ISourceThreads Threads { get; }
    ISourceTickets Tickets { get; }
    ISourceTriggers Triggers { get; }
    void Notify(OutboundMessage message);
    /// <summary>Reports one of this kind's declared health entries; throws for undeclared entry names.</summary>
    void Report(string entry, Health health);
}

public interface ISourceHost
{
    SourceRegistry Sources { get; }
    ISourceContext Context(SourceKind kind);
}

public static class SourceHosts
{
    public static ISourceContext Context(ISourceHost host, SourceKind kind) => host.Context(kind);
}
