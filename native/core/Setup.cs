namespace RHarness.Core;

public sealed class SetupProblem
{
    public string Place { get; set; } = "";
    public string Code { get; set; } = "";
    public Dictionary<string, string> Values { get; set; } = new();
    public string Detail { get; set; } = "";
}

/// <summary>Structured startup and configuration errors with the settings location where the operator can fix them.</summary>
public static class SetupProblems
{
    public static readonly IReadOnlyDictionary<string, (string Place, string Template)> Table =
        new Dictionary<string, (string, string)>
        {
            ["foreignFile"] = ("deployment", "{file} was not written by dsh-superagent; move it, or choose another state directory."),
            ["gitTooOld"] = ("deployment", "git does not read the github.com credential configuration dsh-superagent writes; dsh-superagent needs git 2.32 or later."),
            ["environmentFailed"] = ("deployment", "Preparing the agent environment failed."),
            ["repositoryUnset"] = ("github", "The GitHub Source names no repository."),
            ["agentCliUnset"] = ("github", "The agent GitHub CLI is not set."),
            ["agentCliMissing"] = ("github", "The agent GitHub CLI was not found."),
            ["agentCliSignedOut"] = ("github", "The agent GitHub CLI cannot read its account."),
            ["agentCliNoAccount"] = ("github", "The agent GitHub CLI did not report a GitHub account."),
            ["repositoryUnreadable"] = ("github", "@{account} cannot read {repository}."),
            ["repositoryUnreported"] = ("github", "The agent GitHub CLI did not return {repository}."),
            ["repositoryReadOnly"] = ("github", "@{account} cannot push to {repository}."),
            ["feishuCliFailed"] = ("feishu", "The bot lark-cli does not work."),
            ["feishuNoApp"] = ("feishu", "auth status of the bot lark-cli did not report the app."),
            ["feishuBotNotReady"] = ("feishu", "The bot identity of app {app} is {status}; configure the app secret with lark-cli."),
            ["feishuUserIdentity"] = ("feishu", "The bot lark-cli allows user identities (strict mode {mode}); give the bot its own lark-cli configuration in strict mode bot, as docs/006-deployment.md describes."),
            ["feishuNoBot"] = ("feishu", "The Feishu bot API did not return the bot's open_id."),
        };
}

/// <summary>Thrown by deployment and account verification checks when a required CLI, account, or repository check fails.</summary>
public sealed class SetupError : Exception
{
    public string Code { get; }
    public IReadOnlyDictionary<string, string> Values { get; }
    public string Place { get; }

    public SetupError(string code, IDictionary<string, string>? values = null) : base(MessageOf(code, values))
    {
        Code = code;
        Values = values is null ? new Dictionary<string, string>() : new Dictionary<string, string>(values);
        Place = SetupProblems.Table.TryGetValue(code, out var entry) ? entry.Place : "";
    }

    private static string MessageOf(string code, IDictionary<string, string>? values)
    {
        var template = SetupProblems.Table.TryGetValue(code, out var entry) ? entry.Template : code;
        var dictionary = values is null
            ? new Dictionary<string, string>()
            : new Dictionary<string, string>(values);
        var sentence = TextUtil.Fill(template, dictionary);
        return dictionary.TryGetValue("output", out var output) && !string.IsNullOrEmpty(output)
            ? sentence + "\n" + output
            : sentence;
    }

    public SetupProblem Problem => new()
    {
        Place = Place,
        Code = Code,
        Values = new Dictionary<string, string>(Values),
        Detail = Message,
    };
}
