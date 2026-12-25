using System.Text.Json.Nodes;
using RHarness.Core;
using Xunit;

namespace RHarness.Core.Tests;

internal sealed class TempDir : IDisposable
{
    public string FullName { get; } = Path.Combine(Path.GetTempPath(), "rh-core-" + Guid.NewGuid().ToString("N"));

    public TempDir() => Directory.CreateDirectory(FullName);

    public void Dispose()
    {
        try { Directory.Delete(FullName, recursive: true); } catch { /* best effort */ }
    }

    public static string WriteExecutable(string dir, string name, string body)
    {
        if (OperatingSystem.IsWindows())
        {
            var file = Path.Combine(dir, name + ".cmd");
            File.WriteAllText(file, "@echo off\r\n" + body);
            return file;
        }
        var unix = Path.Combine(dir, name);
        File.WriteAllText(unix, "#!/bin/sh\n" + body);
        File.SetUnixFileMode(unix, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        return unix;
    }

    public static string WriteEchoArgs(string dir, string name)
    {
        if (OperatingSystem.IsWindows()) return WriteExecutable(dir, name, "echo %*");
        return WriteExecutable(dir, name, "echo \"$@\"");
    }
}

public class PosixPathTests
{
    [Fact]
    public void SplitsPathEntriesKeepingDriveLetters()
    {
        Assert.Equal(new[] { "C:\\tools", "C:\\Windows\\System32", "C:\\a", "D:\\b" },
            PosixPath.SplitPathEntries("C:\\tools;C:\\Windows\\System32:C:\\a;D:\\b"));
        Assert.Equal(new[] { "/usr/bin", "/bin" }, PosixPath.SplitPathEntries("/usr/bin:/bin"));
        Assert.Empty(PosixPath.SplitPathEntries(""));
        Assert.True(PosixPath.HasPathSeparatorColon("C:\\a:/usr/bin"));
        Assert.False(PosixPath.HasPathSeparatorColon("C:\\a;D:\\b"));
    }

    [Fact]
    public void RemovesAndPrependsDirectories()
    {
        using var temp = new TempDir();
        var a = Path.Combine(temp.FullName, "a");
        var b = Path.Combine(temp.FullName, "b");
        var c = Path.Combine(temp.FullName, "c");
        Directory.CreateDirectory(a);
        Directory.CreateDirectory(b);
        Directory.CreateDirectory(c);
        var path = string.Join(":", a, b, c);
        Assert.Equal(string.Join(":", a, c), PosixPath.WithoutDirectory(path, b));
        Assert.Equal($"{b}:{path}", PosixPath.PrependToPath(path, b));
        Assert.True(PosixPath.SameDirectory(a, a + "/"));
        Assert.False(PosixPath.SameDirectory(a, b));
    }

    [Fact]
    public void QuotesValuesLikeTheTypeScriptHelpers()
    {
        Assert.Equal("'a'\\''b'", PosixPath.ShellQuote("a'b"));
        Assert.Equal("\"a\\\"b\\\\c\"", PosixPath.GitQuote("a\"b\\c"));
        Assert.Equal("!'C:/bin/gh.exe' auth git-credential", PosixPath.CredentialHelper("C:\\bin\\gh.exe"));
        Assert.True(PosixPath.IsAbsolute("C:\\x"));
        Assert.True(PosixPath.IsAbsolute("/x"));
        Assert.False(PosixPath.IsAbsolute("C:relative"));
        Assert.False(PosixPath.IsAbsolute("rel/x"));
    }

    [Fact]
    public void DetectsShebangScriptsAndFindsExecutablesOnPath()
    {
        using var temp = new TempDir();
        var script = Path.Combine(temp.FullName, "script");
        File.WriteAllText(script, "#!/bin/sh\necho hi\n");
        Assert.True(PosixPath.IsShebangScript(script));
        File.WriteAllText(Path.Combine(temp.FullName, "plain"), "echo hi\n");
        Assert.False(PosixPath.IsShebangScript(Path.Combine(temp.FullName, "plain")));
        var executable = TempDir.WriteExecutable(temp.FullName, "tool", "echo hi");
        Assert.Equal(Path.GetFullPath(executable), PosixPath.Executable("tool", temp.FullName));
        Assert.Throws<InvalidOperationException>(() => PosixPath.Executable("dir/tool", temp.FullName));
        Assert.Throws<InvalidOperationException>(() => PosixPath.Executable("missing-tool", temp.FullName));
    }
}

public class TextCacheAndHealthTests
{
    [Fact]
    public void TextCacheEvictsLeastRecentlyUsedAndRetainsNewestEvenOverLimit()
    {
        var cache = new TextCache(6);
        cache.Set("a", "12345");
        cache.Set("b", "67890");
        Assert.Null(cache.Get("a"));
        Assert.Equal("67890", cache.Get("b"));
        Assert.Equal(new[] { "b" }, cache.Entries().Select(pair => pair.Key));
        var oversized = new TextCache(3);
        oversized.Set("x", "123456");
        Assert.Equal("123456", oversized.Get("x"));
        oversized.Set("y", "1");
        Assert.Null(oversized.Get("x"));
        Assert.Equal("1", oversized.Get("y"));
        var order = new TextCache(10);
        order.Set("a", "1");
        order.Set("b", "2");
        order.Get("a");
        order.Set("c", "3");
        Assert.Equal(new[] { "b", "a", "c" }, order.Entries().Select(pair => pair.Key));
    }

    [Fact]
    public void HealthBoardEnforcesSingleWriterAndRelease()
    {
        var board = new HealthBoard();
        var entry = board.Claim("runtime", new Health { State = "starting", Detail = "boot" });
        Assert.Throws<InvalidOperationException>(() => board.Claim("runtime"));
        entry.Set(new Health { State = "ready", Detail = "ok" });
        Assert.Equal("ready", board.All["runtime"].State);
        Assert.Equal("ready", entry.Get()!.State);
        entry.Release();
        Assert.False(board.All.ContainsKey("runtime"));
        entry.Set(new Health { State = "error", Detail = "late" });
        Assert.False(board.All.ContainsKey("runtime"));
        var reclaimed = board.Claim("runtime");
        reclaimed.Release();
        Assert.Empty(board.All);
    }

    [Fact]
    public void VersionsKeepNumberedSnapshotsWithPointerAndHistory()
    {
        var store = new MemoryKvStore();
        var versions = new Versions<VersionRecord>(store, "pointer", "version:");
        Assert.Equal(0, versions.Revision());
        Assert.Null(versions.Current());
        var first = versions.Save(revision => new VersionRecord(revision, "first"));
        Assert.Equal(1, first.Revision);
        Assert.Equal(1, versions.Revision());
        Assert.Equal("first", versions.Current()!.Name);
        versions.Save(revision => new VersionRecord(revision, "second"));
        Assert.Equal("second", versions.Current()!.Name);
        Assert.Equal("first", versions.Get(1)!.Name);
        Assert.Equal(new[] { 2, 1 }, versions.List().Select(record => record.Revision));
        Assert.Equal(new[] { 2 }, versions.List(1).Select(record => record.Revision));
        versions.Keep(new VersionRecord(0, "built-in"));
        Assert.Equal("built-in", versions.Get(0)!.Name);
        Assert.Equal(2, versions.Revision());
    }

    public sealed record VersionRecord(int Revision, string Name) : IVersionedRecord;

    private sealed class MemoryKvStore : IKvStore
    {
        private readonly Dictionary<string, object?> _values = new();

        public bool TryGet<T>(string key, out T value)
        {
            if (_values.TryGetValue(key, out var stored) && stored is T typed)
            {
                value = typed;
                return true;
            }
            value = default!;
            return false;
        }

        public void Set<T>(string key, T value) => _values[key] = value;

        public IReadOnlyList<string> Keys(string prefix)
            => _values.Keys.Where(key => key.StartsWith(prefix, StringComparison.Ordinal)).ToList();

        public T Atomic<T>(Func<T> work) => work();
    }
}

public class WorkerEnvironmentTests
{
    private static Deployment DeploymentFor(string stateDir) => new()
    {
        StateDir = stateDir,
        Repository = "acme/widgets",
        Github = new GithubDeployment { Cli = "gh", Login = "alice", Noreply = "0+alice@users.noreply.github.com" },
    };

    [Fact]
    public async Task WritesShimsGitConfigAndBlockedCommands()
    {
        using var temp = new TempDir();
        var stateDir = Path.Combine(temp.FullName, "state");
        Directory.CreateDirectory(stateDir);
        await WorkerEnvironment.WriteEnvironmentAsync(DeploymentFor(stateDir), new[] { "rm", "git" });
        var bin = WorkerEnvironment.WorkerBin(stateDir);
        var gh = await File.ReadAllTextAsync(Path.Combine(bin, "gh"));
        Assert.StartsWith("#!/bin/sh\n# Written by dsh-superagent", gh);
        Assert.Contains($"self={PosixPath.ShellQuote(bin)}", gh);
        Assert.Contains("exec 'gh' \"$@\"", gh);
        var lark = await File.ReadAllTextAsync(Path.Combine(bin, "lark-cli"));
        Assert.Contains("lark-cli is unavailable: this installation has no Feishu bot.", lark);
        var blocked = await File.ReadAllTextAsync(Path.Combine(bin, "rm"));
        Assert.Contains("rm is blocked in this installation; use gh, which acts as alice.", blocked);
        Assert.False(File.Exists(Path.Combine(bin, "git")));
        var gitConfig = await File.ReadAllTextAsync(WorkerEnvironment.WorkerGitConfig(stateDir));
        Assert.Contains("[credential \"https://github.com\"]", gitConfig);
        Assert.Contains("\thelper = \"!'gh' auth git-credential\"", gitConfig);
        Assert.Contains("useConfigOnly = true", gitConfig);
        Assert.Contains("[filter \"lfs\"]", gitConfig);
        // Rewriting is allowed when every existing file carries the ownership marker.
        await WorkerEnvironment.WriteEnvironmentAsync(DeploymentFor(stateDir), new[] { "curl" });
        Assert.True(File.Exists(Path.Combine(bin, "curl")));
        Assert.False(File.Exists(Path.Combine(bin, "rm")));
    }

    [Fact]
    public async Task ReplacesLegacyMarkedFilesAndRefusesForeignFiles()
    {
        using var temp = new TempDir();
        var stateDir = Path.Combine(temp.FullName, "state");
        Directory.CreateDirectory(stateDir);
        var bin = WorkerEnvironment.WorkerBin(stateDir);
        Directory.CreateDirectory(bin);
        var legacy = Path.Combine(bin, "legacy");
        await File.WriteAllTextAsync(legacy, "# Written by dsh-tag on every start; edits are lost.\nbody\n");
        await WorkerEnvironment.WriteEnvironmentAsync(DeploymentFor(stateDir), Array.Empty<string>());
        Assert.False(File.Exists(legacy));
        var foreign = Path.Combine(bin, "foreign.txt");
        await File.WriteAllTextAsync(foreign, "not ours");
        var error = await Assert.ThrowsAsync<SetupError>(() =>
            WorkerEnvironment.WriteEnvironmentAsync(DeploymentFor(stateDir), Array.Empty<string>()));
        Assert.Equal("foreignFile", error.Code);
        Assert.Equal(foreign, error.Values["file"]);
    }

    [Fact]
    public void AgentVariablesStripAmbientGitAndCredentialState()
    {
        using var temp = new TempDir();
        var stateDir = temp.FullName;
        var variables = WorkerEnvironment.AgentVariables(stateDir);
        Assert.Null(variables["GH_TOKEN"]);
        Assert.Null(variables["GITHUB_TOKEN"]);
        Assert.Null(variables["GIT_DIR"]);
        Assert.Equal(WorkerEnvironment.WorkerGitConfig(stateDir), variables["GIT_CONFIG_GLOBAL"]);
        Assert.Equal("1", variables["GIT_CONFIG_NOSYSTEM"]);
        Assert.Equal("", variables["GIT_ASKPASS"]);
        Assert.Equal("0", variables["GIT_TERMINAL_PROMPT"]);
        Assert.Null(variables["GIT_AUTHOR_NAME"]);
        var overlay = WorkerEnvironment.Overlay(variables, stateDir, "/usr/bin");
        Assert.Equal($"{WorkerEnvironment.WorkerBin(stateDir)}:/usr/bin", overlay["PATH"]);
    }
}

public class ProcessTests
{
    [Fact]
    public async Task InterpretsFailAndRunnerShimsOnWindows()
    {
        if (!OperatingSystem.IsWindows()) return;
        using var temp = new TempDir();
        var blocked = Path.Combine(temp.FullName, "blocked");
        await File.WriteAllTextAsync(blocked,
            "#!/bin/sh\n# Written by dsh-superagent on every start; edits are lost.\necho 'rm is blocked' >&2\nexit 1\n");
        var error = await Assert.ThrowsAsync<CliError>(() =>
            ProcessRunner.RunAsync(blocked, new[] { "x" }, null, null, CancellationToken.None));
        Assert.Equal("rm is blocked", error.Message);
        Assert.Equal(1, error.ExitCode);

        var echoer = TempDir.WriteExecutable(temp.FullName, "echoer", "echo %1");
        var shim = Path.Combine(temp.FullName, "wrap");
        await File.WriteAllTextAsync(shim,
            $"#!/bin/sh\n# Written by dsh-superagent on every start; edits are lost.\nself='{temp.FullName}'\nexec '{echoer}' \"$@\"\n");
        var environment = new Dictionary<string, string?> { ["PATH"] = temp.FullName };
        var output = await ProcessRunner.RunAsync(shim, new[] { "hello" }, null, environment, CancellationToken.None);
        Assert.Equal("hello", output.Trim());
    }

    [Fact]
    public async Task CommandsRestrictGitHubPathsAndSendFlags()
    {
        using var temp = new TempDir();
        var gh = TempDir.WriteEchoArgs(temp.FullName, "gh");
        var deployment = new Deployment
        {
            StateDir = temp.FullName,
            Repository = "acme/widgets",
            Github = new GithubDeployment { Cli = gh, Login = "alice" },
        };
        var commands = new Commands(() => deployment, new Dictionary<string, string?>(), CancellationToken.None);
        var output = await commands.ApiAsync("issues/1", "--jq", ".title");
        Assert.Contains("api repos/acme/widgets/issues/1 --jq .title", output);
        Assert.Throws<InvalidOperationException>(() => { _ = commands.ApiAsync("../escape"); });
        Assert.Throws<InvalidOperationException>(() => { _ = commands.ApiAsync("/absolute"); });
        Assert.Throws<InvalidOperationException>(() => { _ = commands.ApiAsync("https://example.com"); });
    }

    [Fact]
    public async Task LarkReturnsDataAndRewritesMembershipErrors()
    {
        using var temp = new TempDir();
        var gh = TempDir.WriteEchoArgs(temp.FullName, "gh");
        var ok = TempDir.WriteExecutable(temp.FullName, "lark-ok",
            "echo {\"ok\":true,\"data\":{\"x\":1}}");
        var fail = TempDir.WriteExecutable(temp.FullName, "lark-fail",
            "echo {\"ok\":false,\"error\":{\"code\":232011,\"message\":\"bot not in chat\"}}");
        var deployment = new Deployment
        {
            StateDir = temp.FullName,
            Repository = "acme/widgets",
            Github = new GithubDeployment { Cli = gh, Login = "alice" },
            Feishu = new FeishuBot { Cli = ok, AppId = "cli_ok", BotId = "ou_ok", Brand = "feishu", Name = "bot" },
        };
        var commands = new Commands(() => deployment, new Dictionary<string, string?>(), CancellationToken.None);
        var data = await commands.LarkAsync(new[] { "x" });
        Assert.Equal(1, data.GetProperty("x").GetInt32());
        deployment.Feishu = new FeishuBot { Cli = fail, AppId = "cli_ok", BotId = "ou_ok", Brand = "feishu", Name = "bot" };
        var error = await Assert.ThrowsAsync<CliError>(() => commands.LarkAsync(new[] { "x" }));
        Assert.Equal(232011, error.Code);
        Assert.Contains("not a member of the chat", error.Message);
        deployment.Feishu = null;
        await Assert.ThrowsAsync<InvalidOperationException>(() => commands.LarkAsync(new[] { "x" }));
    }
}

public class DeploymentTests
{
    [Fact]
    public void ParsesMachineConfigDefaultsAndRejectsUnknownKeys()
    {
        var machine = MachineConfig.Parse(JsonNode.Parse("""{"stateDir":"C:/state"}""")!.AsObject());
        Assert.Equal("C:/state", machine.StateDir);
        Assert.Equal(100_000, machine.PromptMaxChars);
        Assert.Equal(10, machine.AdmissionContextMaxPages);
        Assert.Equal(15_000, machine.AdmissionContextTimeoutMs);
        var error = Assert.Throws<FormatException>(() =>
            MachineConfig.Parse(JsonNode.Parse("""{"stateDir":"C:/s","repository":"x"}""")!.AsObject()));
        Assert.Contains("repository (now on the GitHub Source)", error.Message);
        Assert.Throws<FormatException>(() =>
            MachineConfig.Parse(JsonNode.Parse("""{"stateDir":"relative"}""")!.AsObject()));
    }

    [Fact]
    public void ParsesGithubAccountsAndFeishuCli()
    {
        var accounts = DeploymentConfigs.ParseGithubAccounts(
            JsonNode.Parse("""{"repository":" acme/widgets ","cli":" gh "}"""));
        Assert.Equal("acme/widgets", accounts.Repository);
        Assert.Equal("gh", accounts.Cli);
        Assert.Throws<FormatException>(() => DeploymentConfigs.ParseGithubAccounts(JsonNode.Parse("""{"repository":"acme"}""")));
        var none = DeploymentConfigs.ParseGithubAccounts(null);
        Assert.Equal("", none.Repository);
        Assert.Equal("lark", DeploymentConfigs.ParseFeishuCli(JsonNode.Parse("""{"cli":" lark "}""")));
    }

    [Fact]
    public async Task ResolvesLocalModeAndReportsMissingConfiguration()
    {
        using var temp = new TempDir();
        var machine = new Machine { StateDir = temp.FullName };
        var local = await DeploymentConfigs.ResolveDeployment(machine, null, _ => Task.FromResult(""),
            path: temp.FullName, requireGithub: false);
        Assert.Equal("local/workspace", local.Repository);
        Assert.Equal("gh", local.Github.Cli);
        Assert.Equal("local-agent", local.Github.Login);
        Assert.Equal("0+local-agent@users.noreply.github.com", local.Github.Noreply);
        var unset = await Assert.ThrowsAsync<SetupError>(() =>
            DeploymentConfigs.ResolveDeployment(machine, null, _ => Task.FromResult(""), path: temp.FullName));
        Assert.Equal("repositoryUnset", unset.Code);
        var noCli = await Assert.ThrowsAsync<SetupError>(() =>
            DeploymentConfigs.ResolveDeployment(machine, JsonNode.Parse("""{"repository":"acme/widgets"}"""),
                _ => Task.FromResult(""), path: temp.FullName));
        Assert.Equal("agentCliUnset", noCli.Code);
    }

    [Fact]
    public async Task ResolvesDeploymentThroughTheProbe()
    {
        using var temp = new TempDir();
        TempDir.WriteExecutable(temp.FullName, "gh", "echo unused");
        var machine = new Machine { StateDir = Path.Combine(temp.FullName, "state") };
        var github = JsonNode.Parse("""{"repository":"acme/widgets","cli":"gh"}""");
        var calls = new List<string[]>();
        Task<string> Probe(string[] argv)
        {
            calls.Add(argv);
            return Task.FromResult(calls.Count == 1
                ? """{"login":"alice","id":42}"""
                : """{"name":"acme/widgets","push":true}""");
        }
        var deployment = await DeploymentConfigs.ResolveDeployment(machine, github, Probe, path: temp.FullName);
        Assert.Equal("acme/widgets", deployment.Repository);
        Assert.True(File.Exists(deployment.Github.Cli));
        Assert.Equal("alice", deployment.Github.Login);
        Assert.Equal("42+alice@users.noreply.github.com", deployment.Github.Noreply);
        Assert.Equal(new[] { "api", "user" }, calls[0].Skip(1));
        Assert.Equal("repos/acme/widgets", calls[1][2]);
        Assert.Equal("--jq", calls[1][3]);

        var signedOut = await Assert.ThrowsAsync<SetupError>(() =>
            DeploymentConfigs.ResolveDeployment(machine, github, _ => throw new CliError("boom"), path: temp.FullName));
        Assert.Equal("agentCliSignedOut", signedOut.Code);
        Assert.Equal("boom", signedOut.Values["output"]);

        Task<string> ReadOnly(string[] argv) => Task.FromResult(argv.Contains("user")
            ? """{"login":"alice","id":42}"""
            : """{"name":"acme/widgets","push":false}""");
        var readOnly = await Assert.ThrowsAsync<SetupError>(() =>
            DeploymentConfigs.ResolveDeployment(machine, github, ReadOnly, path: temp.FullName));
        Assert.Equal("repositoryReadOnly", readOnly.Code);
        Assert.Equal("acme/widgets", readOnly.Values["repository"]);
        Assert.Equal("alice", readOnly.Values["account"]);
    }

    [Fact]
    public async Task ResolvesFeishuBotThroughProbeAndReportsProblems()
    {
        using var temp = new TempDir();
        TempDir.WriteExecutable(temp.FullName, "lark-cli", "echo unused");
        var machine = new Machine { StateDir = Path.Combine(temp.FullName, "state") };
        Assert.Null(await DeploymentConfigs.ResolveFeishuBot(machine, null, _ => Task.FromResult(""), temp.FullName));
        var feishu = JsonNode.Parse("""{"cli":"lark-cli"}""");
        var calls = new List<string[]>();
        Task<string> Probe(string[] argv)
        {
            calls.Add(argv);
            if (argv.Contains("auth") && argv.Contains("status"))
                return Task.FromResult("noise {\"appId\":\"cli_abc\",\"brand\":\"lark\",\"identities\":{\"bot\":{\"status\":\"ready\"}}}");
            if (argv.Contains("strict-mode"))
                return Task.FromResult("strict-mode: bot\n");
            return Task.FromResult("{\"bot\":{\"open_id\":\"ou_xyz\",\"app_name\":\"Bot\"}}\n{\"ignored\":true}\n");
        }
        var bot = await DeploymentConfigs.ResolveFeishuBot(machine, feishu, Probe, temp.FullName);
        Assert.NotNull(bot);
        Assert.Equal("cli_abc", bot!.AppId);
        Assert.Equal("lark", bot.Brand);
        Assert.Equal("ou_xyz", bot.BotId);
        Assert.Equal("Bot", bot.Name);
        Assert.True(File.Exists(bot.Cli));
        Assert.Equal("env", calls[0][0]);
        Assert.Contains("LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1", calls[0]);
        var notReady = await Assert.ThrowsAsync<SetupError>(() =>
            DeploymentConfigs.ResolveFeishuBot(machine, feishu,
                _ => Task.FromResult("""{"appId":"cli_abc","identities":{"bot":{"status":"needs_login"}}}"""), temp.FullName));
        Assert.Equal("feishuBotNotReady", notReady.Code);
        Assert.Equal("cli_abc", notReady.Values["app"]);
        Assert.Equal("needs_login", notReady.Values["status"]);
        var noApp = await Assert.ThrowsAsync<SetupError>(() =>
            DeploymentConfigs.ResolveFeishuBot(machine, feishu, _ => Task.FromResult("not json"), temp.FullName));
        Assert.Equal("feishuNoApp", noApp.Code);
        var identity = await Assert.ThrowsAsync<SetupError>(() =>
            DeploymentConfigs.ResolveFeishuBot(machine, feishu, argv => Task.FromResult(
                argv.Contains("strict-mode") ? "strict-mode: user" :
                """{"appId":"cli_abc","identities":{"bot":{"status":"ready"}}}"""), temp.FullName));
        Assert.Equal("feishuUserIdentity", identity.Code);
        Assert.Equal("user", identity.Values["mode"]);
    }
}
