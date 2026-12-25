using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace RHarness.Core;

/// <summary>Plugin configuration of the dsh-superagent entry, read on each use so editable fields apply without restart.</summary>
public sealed class Machine
{
    public string StateDir { get; set; } = "";
    public int PromptMaxChars { get; set; } = 100_000;
    public int AdmissionContextMaxPages { get; set; } = 10;
    public int AdmissionContextTimeoutMs { get; set; } = 15_000;
}

/// <summary>Machine settings parsed from the deployment config, rejecting unknown keys and naming where deprecated keys moved.</summary>
public static class MachineConfig
{
    private static readonly Regex Absolute = new(@"^(?:[A-Za-z]:[\\/]|[\\/])", RegexOptions.Compiled);
    private static readonly IReadOnlyDictionary<string, string> Moved = new Dictionary<string, string>
    {
        ["repository"] = "on the GitHub Source",
        ["branchPrefix"] = "in the prepare command of the Execution settings",
        ["github"] = "on the GitHub Source",
        ["feishu"] = "on the Feishu Source",
        ["author"] = "prompt text",
        ["repositoryPath"] = "in the prepare command of the Execution settings",
        ["worktreeRoot"] = "the ticket directory of the Execution settings",
        ["blockedCommands"] = "in the Execution settings",
    };

    public static Machine Parse(JsonObject config)
    {
        var unknown = config.Select(pair => pair.Key)
            .Where(key => key is not ("stateDir" or "promptMaxChars" or "admissionContextMaxPages" or "admissionContextTimeoutMs"))
            .ToList();
        if (unknown.Count > 0)
        {
            var names = unknown.Select(key => Moved.TryGetValue(key, out var place) ? $"{key} (now {place})" : key);
            throw new FormatException($"dsh-superagent configuration has keys it does not use: {string.Join(", ", names)}; docs/006-deployment.md lists the keys");
        }
        if (!config.TryGetPropertyValue("stateDir", out var stateDirNode) || stateDirNode is null
            || stateDirNode.GetValueKind() != JsonValueKind.String)
            throw new FormatException("stateDir: required absolute path");
        var stateDir = stateDirNode.GetValue<string>();
        if (!Absolute.IsMatch(stateDir)) throw new FormatException("stateDir: absolute path required");
        var machine = new Machine { StateDir = stateDir };
        machine.PromptMaxChars = ReadInt(config, "promptMaxChars", 100_000, 1000, 1_000_000);
        machine.AdmissionContextMaxPages = ReadInt(config, "admissionContextMaxPages", 10, 1, 100);
        machine.AdmissionContextTimeoutMs = ReadInt(config, "admissionContextTimeoutMs", 15_000, 1, 90_000);
        return machine;
    }

    private static int ReadInt(JsonObject config, string name, int fallback, int min, int max)
    {
        if (!config.TryGetPropertyValue(name, out var node)) return fallback;
        if (node is JsonValue value && value.GetValueKind() == JsonValueKind.Number && value.TryGetValue<int>(out var number))
        {
            if (number < min || number > max) throw new FormatException($"{name}: out of range");
            return number;
        }
        throw new FormatException($"{name}: expected integer");
    }
}

/// <summary>GitHub account configuration stored on the GitHub Source.</summary>
public sealed class GithubAccountConfig
{
    public string Repository { get; set; } = "";
    public string Cli { get; set; } = "";
}

public static class DeploymentConfigs
{
    private static readonly Regex RepositoryName = new(@"^([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)?$", RegexOptions.Compiled);
    private static readonly Regex GithubLogin = new(@"^[A-Za-z0-9-]+$", RegexOptions.Compiled);
    private static readonly Regex GithubRepoName = new(@"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", RegexOptions.Compiled);
    private static readonly Regex FeishuAppId = new(@"^cli_[A-Za-z0-9]+$", RegexOptions.Compiled);
    private static readonly Regex FeishuOpenId = new(@"^ou_[A-Za-z0-9]+$", RegexOptions.Compiled);
    private static readonly Regex StrictMode = new(@"strict-mode:\s*(\w+)", RegexOptions.Compiled);
    private static readonly Regex EnvAssignment = new(@"^[A-Za-z_][A-Za-z0-9_]*=", RegexOptions.Compiled);

    /// <summary>Source configuration keys that affect deployment setup and trigger a restart when changed.</summary>
    public static readonly IReadOnlyDictionary<string, IReadOnlyList<string>> SetupFields =
        new Dictionary<string, IReadOnlyList<string>>
        {
            ["github"] = new[] { "repository", "cli" },
            ["feishu"] = new[] { "cli" },
        };

    public static GithubAccountConfig ParseGithubAccounts(JsonNode? node)
    {
        var config = new GithubAccountConfig();
        if (node is null) return config;
        var obj = node as JsonObject ?? throw new FormatException("github: expected object");
        if (obj.TryGetPropertyValue("repository", out var repository))
        {
            if (repository is null || repository.GetValueKind() != JsonValueKind.String) throw new FormatException("repository: expected string");
            var text = repository.GetValue<string>().Trim();
            if (!RepositoryName.IsMatch(text)) throw new FormatException("owner/name");
            config.Repository = text;
        }
        if (obj.TryGetPropertyValue("cli", out var cli))
        {
            if (cli is null || cli.GetValueKind() != JsonValueKind.String) throw new FormatException("cli: expected string");
            config.Cli = cli.GetValue<string>().Trim();
        }
        return config;
    }

    public static string ParseFeishuCli(JsonNode? node)
    {
        if (node is null) return "";
        var obj = node as JsonObject ?? throw new FormatException("feishu: expected object");
        if (!obj.TryGetPropertyValue("cli", out var cli)) return "";
        if (cli is null || cli.GetValueKind() != JsonValueKind.String) throw new FormatException("cli: expected string");
        return cli.GetValue<string>().Trim();
    }

    public static async Task<Deployment> ResolveDeployment(Machine machine, JsonNode? github,
        Func<string[], Task<string>> probe, string? path = null, bool requireGithub = true)
    {
        path ??= Environment.GetEnvironmentVariable("PATH") ?? "";
        var accounts = ParseGithubAccounts(github);
        var remote = accounts.Repository;
        if (remote.Length == 0 && accounts.Cli.Length == 0 && !requireGithub)
        {
            return FromMachine(machine, "local/workspace", new GithubDeployment
            {
                Cli = "gh",
                Login = "local-agent",
                Noreply = "0+local-agent@users.noreply.github.com",
            });
        }
        if (remote.Length == 0) throw new SetupError("repositoryUnset");
        if (accounts.Cli.Length == 0) throw new SetupError("agentCliUnset");
        string cli;
        try
        {
            cli = PosixPath.Executable(accounts.Cli, path, WorkerEnvironment.WorkerBin(machine.StateDir));
        }
        catch (Exception error)
        {
            throw new SetupError("agentCliMissing", new Dictionary<string, string> { ["output"] = error.Message });
        }
        string userText;
        try { userText = await probe(new[] { cli, "api", "user" }); }
        catch (Exception error) { throw new SetupError("agentCliSignedOut", new Dictionary<string, string> { ["output"] = error.Message }); }
        var agent = ParseGithubUser(userText);
        if (agent is null) throw new SetupError("agentCliNoAccount");
        string accessText;
        try
        {
            accessText = await probe(new[]
            {
                cli, "api", $"repos/{remote}", "--jq", "{name: .full_name, push: .permissions.push}",
            });
        }
        catch (Exception error)
        {
            throw new SetupError("repositoryUnreadable", new Dictionary<string, string>
            {
                ["account"] = agent.Value.Login,
                ["repository"] = remote,
                ["output"] = error.Message,
            });
        }
        var access = ParseRepositoryAccess(accessText);
        if (access is null) throw new SetupError("repositoryUnreported", new Dictionary<string, string> { ["repository"] = remote });
        if (access.Value.Push != true)
            throw new SetupError("repositoryReadOnly", new Dictionary<string, string>
            {
                ["account"] = agent.Value.Login,
                ["repository"] = access.Value.Name,
            });
        return FromMachine(machine, access.Value.Name, new GithubDeployment
        {
            Cli = cli,
            Login = agent.Value.Login,
            Noreply = $"{agent.Value.Id}+{agent.Value.Login}@users.noreply.github.com",
        });
    }

    public static async Task<FeishuBot?> ResolveFeishuBot(Machine machine, JsonNode? feishu,
        Func<string[], Task<string>> probe, string? path = null)
    {
        path ??= Environment.GetEnvironmentVariable("PATH") ?? "";
        var name = ParseFeishuCli(feishu);
        if (name.Length == 0) return null;
        Exception Fail(Exception error) => error is SetupError
            ? error
            : new SetupError("feishuCliFailed", new Dictionary<string, string> { ["output"] = error.Message });
        string cli;
        try
        {
            cli = PosixPath.Executable(name, path, WorkerEnvironment.WorkerBin(machine.StateDir));
        }
        catch (Exception error)
        {
            throw Fail(error);
        }
        async Task<string> Run(params string[] args)
        {
            var argv = new List<string>
            {
                "env", "LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1", "LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1", cli,
            };
            argv.AddRange(args);
            var text = await probe(argv.ToArray());
            return text;
        }
        string statusText;
        try { statusText = await Run("auth", "status"); }
        catch (Exception error) { throw Fail(error); }
        var brace = statusText.IndexOf('{');
        var status = ParseAuthStatus(brace >= 0 ? statusText[brace..] : statusText);
        if (status is null) throw Fail(new SetupError("feishuNoApp"));
        if (status.Value.Status != "ready")
            throw new SetupError("feishuBotNotReady", new Dictionary<string, string>
            {
                ["app"] = status.Value.AppId,
                ["status"] = status.Value.Status,
            });
        string modeText;
        try { modeText = await Run("config", "strict-mode"); }
        catch (Exception error) { throw Fail(error); }
        var modeMatch = StrictMode.Match(modeText);
        var mode = modeMatch.Success ? modeMatch.Groups[1].Value : null;
        if (mode != "bot")
            throw new SetupError("feishuUserIdentity", new Dictionary<string, string> { ["mode"] = mode ?? "unknown" });
        string infoText;
        try
        {
            infoText = await Run("api", "GET", "/open-apis/bot/v3/info", "--as", "bot", "--format", "ndjson");
        }
        catch (Exception error)
        {
            throw Fail(error);
        }
        var firstLine = infoText.Split('\n')[0];
        var info = ParseBotInfo(firstLine);
        if (info is null) throw Fail(new SetupError("feishuNoBot"));
        return new FeishuBot
        {
            Cli = cli,
            AppId = status.Value.AppId,
            Brand = status.Value.Brand,
            BotId = info.Value.OpenId,
            Name = info.Value.AppName,
        };
    }

    /// <summary>Probe used by deployment checks: runs a command with the worker shim directory removed from PATH.</summary>
    public static Func<string[], Task<string>> WorkerProbe(string stateDir, string? cwd, CancellationToken signal)
    {
        return async argv =>
        {
            var path = PosixPath.WithoutDirectory(Environment.GetEnvironmentVariable("PATH") ?? "", WorkerEnvironment.WorkerBin(stateDir));
            var environment = new Dictionary<string, string?> { ["PATH"] = path };
            var args = new List<string>(argv);
            if (args.Count > 0 && args[0] == "env")
            {
                args.RemoveAt(0);
                while (args.Count > 0 && EnvAssignment.IsMatch(args[0]))
                {
                    var split = args[0].IndexOf('=');
                    environment[args[0][..split]] = args[0][(split + 1)..];
                    args.RemoveAt(0);
                }
            }
            if (args.Count == 0) throw new InvalidOperationException("A probe needs a program");
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(signal);
            timeout.CancelAfter(60_000);
            return await ProcessRunner.RunAsync(args[0], args.Skip(1).ToList(), cwd, environment, timeout.Token, timeoutMs: 60_000);
        };
    }

    private static Deployment FromMachine(Machine machine, string repository, GithubDeployment github) => new()
    {
        StateDir = machine.StateDir,
        PromptMaxChars = machine.PromptMaxChars,
        AdmissionContextMaxPages = machine.AdmissionContextMaxPages,
        AdmissionContextTimeoutMs = machine.AdmissionContextTimeoutMs,
        Repository = repository,
        Github = github,
    };

    private static (string Login, long Id)? ParseGithubUser(string text)
    {
        try
        {
            using var document = JsonDocument.Parse(text);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return null;
            if (!root.TryGetProperty("login", out var loginElement) || loginElement.ValueKind != JsonValueKind.String) return null;
            var login = loginElement.GetString()!;
            if (!GithubLogin.IsMatch(login)) return null;
            if (!root.TryGetProperty("id", out var idElement) || idElement.ValueKind != JsonValueKind.Number
                || !idElement.TryGetInt64(out var id) || id <= 0) return null;
            return (login, id);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static (string Name, bool? Push)? ParseRepositoryAccess(string text)
    {
        try
        {
            using var document = JsonDocument.Parse(text);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return null;
            if (!root.TryGetProperty("name", out var nameElement) || nameElement.ValueKind != JsonValueKind.String) return null;
            var name = nameElement.GetString()!;
            if (!GithubRepoName.IsMatch(name)) return null;
            if (!root.TryGetProperty("push", out var pushElement)) return null;
            bool? push = pushElement.ValueKind switch
            {
                JsonValueKind.True => true,
                JsonValueKind.False => false,
                JsonValueKind.Null => null,
                _ => throw new FormatException(),
            };
            return (name, push);
        }
        catch (Exception error) when (error is JsonException or FormatException)
        {
            return null;
        }
    }

    private static (string AppId, string Brand, string Status)? ParseAuthStatus(string text)
    {
        try
        {
            using var document = JsonDocument.Parse(text);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return null;
            if (!root.TryGetProperty("appId", out var appIdElement) || appIdElement.ValueKind != JsonValueKind.String) return null;
            var appId = appIdElement.GetString()!;
            if (!FeishuAppId.IsMatch(appId)) return null;
            var brand = "feishu";
            if (root.TryGetProperty("brand", out var brandElement))
            {
                if (brandElement.ValueKind != JsonValueKind.String) return null;
                brand = brandElement.GetString()!;
                if (brand is not ("feishu" or "lark")) return null;
            }
            if (!root.TryGetProperty("identities", out var identities) || identities.ValueKind != JsonValueKind.Object
                || !identities.TryGetProperty("bot", out var bot) || bot.ValueKind != JsonValueKind.Object
                || !bot.TryGetProperty("status", out var statusElement) || statusElement.ValueKind != JsonValueKind.String)
                return null;
            return (appId, brand, statusElement.GetString()!);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static (string OpenId, string AppName)? ParseBotInfo(string text)
    {
        try
        {
            using var document = JsonDocument.Parse(text);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("bot", out var bot) || bot.ValueKind != JsonValueKind.Object)
                return null;
            if (!bot.TryGetProperty("open_id", out var openIdElement) || openIdElement.ValueKind != JsonValueKind.String) return null;
            var openId = openIdElement.GetString()!;
            if (!FeishuOpenId.IsMatch(openId)) return null;
            var appName = "";
            if (bot.TryGetProperty("app_name", out var nameElement))
            {
                if (nameElement.ValueKind != JsonValueKind.String) return null;
                appName = nameElement.GetString()!;
            }
            return (openId, appName);
        }
        catch (JsonException)
        {
            return null;
        }
    }
}

public sealed class GithubDeployment
{
    public string Cli { get; set; } = "";
    public string Login { get; set; } = "";
    public string Noreply { get; set; } = "";
}

public sealed class FeishuBot
{
    public string Cli { get; set; } = "";
    public string AppId { get; set; } = "";
    /// <summary>feishu | lark</summary>
    public string Brand { get; set; } = "feishu";
    public string BotId { get; set; } = "";
    public string Name { get; set; } = "";
}

/// <summary>Resolved deployment: machine settings, verified repository and accounts.</summary>
public sealed class Deployment
{
    public string StateDir { get; set; } = "";
    public int PromptMaxChars { get; set; } = 100_000;
    public int AdmissionContextMaxPages { get; set; } = 10;
    public int AdmissionContextTimeoutMs { get; set; } = 15_000;
    public string Repository { get; set; } = "";
    public GithubDeployment Github { get; set; } = new();
    public FeishuBot? Feishu { get; set; }
}
