using System.Text.Json.Nodes;
using RHarness.Core;
using Xunit;

namespace RHarness.Core.Tests;

public class SetupServiceTests
{
    private sealed class Fixture
    {
        public TempDir Temp { get; } = new();
        public Machine Machine { get; }
        public List<string[]> Probed { get; } = new();
        public List<(Deployment Deployment, IReadOnlyList<string> Blocked)> Writes { get; } = new();
        public List<Deployment> Verified { get; } = new();
        public List<Dictionary<string, string?>> Applied { get; } = new();
        public List<string> Warnings { get; } = new();
        public int Restores { get; private set; }
        public int Restarts { get; private set; }
        public TaskCompletionSource RestartSignal { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public Func<string[], Task<string>>? ProbeOverride { get; set; }
        public Exception? WriteError { get; set; }
        public Exception? VerifyError { get; set; }
        public SetupHost Host { get; }
        public SetupService Service { get; }

        public Fixture(Action<Fixture>? configure = null)
        {
            Machine = new Machine { StateDir = Path.Combine(Temp.FullName, "state") };
            Directory.CreateDirectory(Machine.StateDir);
            Host = new SetupHost
            {
                Machine = Machine,
                Lifetime = CancellationToken.None,
                Restart = () =>
                {
                    Restarts++;
                    RestartSignal.TrySetResult();
                },
                Probe = argv =>
                {
                    Probed.Add(argv);
                    return ProbeOverride is not null ? ProbeOverride(argv) : DefaultProbe(argv);
                },
                Path = Temp.FullName,
                ApplyEnvironment = (variables, stateDir, path) =>
                {
                    var values = new Dictionary<string, string?>(variables) { ["PATH"] = PosixPath.PrependToPath(path, WorkerEnvironment.WorkerBin(stateDir)) };
                    Applied.Add(values);
                    return () => Restores++;
                },
                WriteEnvironment = (deployment, blocked) =>
                {
                    if (WriteError is not null) return Task.FromException(WriteError);
                    Writes.Add((deployment, blocked.ToList()));
                    return Task.CompletedTask;
                },
                VerifyEnvironment = (deployment, signal) =>
                {
                    if (VerifyError is not null) return Task.FromException(VerifyError);
                    Verified.Add(deployment);
                    return Task.CompletedTask;
                },
                Warn = message => Warnings.Add(message),
            };
            Service = new SetupService(Host);
            configure?.Invoke(this);
        }

        public static Task<string> DefaultProbe(string[] argv)
        {
            if (argv.Contains("user")) return Task.FromResult("""{"login":"alice","id":42}""");
            if (argv.Any(item => item.StartsWith("repos/", StringComparison.Ordinal)))
                return Task.FromResult("""{"name":"acme/widgets","push":true}""");
            if (argv.Contains("status"))
                return Task.FromResult("""{"appId":"cli_abc","identities":{"bot":{"status":"ready"}}}""");
            if (argv.Contains("strict-mode")) return Task.FromResult("strict-mode: bot\n");
            if (argv.Contains("/open-apis/bot/v3/info"))
                return Task.FromResult("""{"bot":{"open_id":"ou_xyz","app_name":"Bot"}}""");
            return Task.FromResult("{}");
        }
    }

    private static Settings SettingsWithGithubAndFeishu()
    {
        var settings = SettingsJson.Defaults();
        settings.Sources["github"] = new SourceInstance
        {
            Enabled = true,
            Config = JsonNode.Parse("""{"repository":"acme/widgets","cli":"gh"}""")!.AsObject(),
        };
        settings.Sources["feishu"] = new SourceInstance
        {
            Enabled = true,
            Config = JsonNode.Parse("""{"cli":"lark-cli"}""")!.AsObject(),
        };
        return settings;
    }

    [Fact]
    public async Task ResolvesDeploymentWritesAndAppliesEnvironmentAndVerifies()
    {
        var fx = new Fixture();
        // The host CLI must exist on PATH for resolution.
        TempDir.WriteExecutable(fx.Temp.FullName, "gh", "echo unused");
        TempDir.WriteExecutable(fx.Temp.FullName, "lark-cli", "echo unused");
        var settings = SettingsWithGithubAndFeishu();
        settings.Executor.BlockedCommands = new List<string> { "rm" };
        Assert.False(fx.Service.Configured());
        Assert.True(await fx.Service.RunAsync(settings));
        Assert.True(fx.Service.Configured());
        var deployment = fx.Service.Deployment;
        Assert.Equal("acme/widgets", deployment.Repository);
        Assert.Equal("alice", deployment.Github.Login);
        Assert.NotNull(deployment.Feishu);
        Assert.Equal("cli_abc", deployment.Feishu!.AppId);
        Assert.Null(fx.Service.Problem);
        Assert.Null(fx.Service.FeishuProblem);
        var write = Assert.Single(fx.Writes);
        Assert.Equal("acme/widgets", write.Deployment.Repository);
        Assert.Equal(new[] { "rm" }, write.Blocked);
        var applied = Assert.Single(fx.Applied);
        Assert.Equal(WorkerEnvironment.WorkerGitConfig(fx.Machine.StateDir), applied["GIT_CONFIG_GLOBAL"]);
        Assert.StartsWith(WorkerEnvironment.WorkerBin(fx.Machine.StateDir), applied["PATH"]);
        Assert.EndsWith(fx.Temp.FullName, applied["PATH"]);
        Assert.Single(fx.Verified);
        Assert.Empty(fx.Warnings);
        Assert.False(string.IsNullOrEmpty(fx.Service.CommandEnvironment["GIT_CONFIG_GLOBAL"]));
        Assert.Equal(fx.Temp.FullName, fx.Service.CommandEnvironment["PATH"]);
        fx.Service.Restore();
        Assert.Equal(1, fx.Restores);
        fx.Service.Restore();
        Assert.Equal(1, fx.Restores);
    }

    [Fact]
    public async Task FeishuProblemLeavesSetupConfiguredAndRecordsWarning()
    {
        var fx = new Fixture();
        TempDir.WriteExecutable(fx.Temp.FullName, "gh", "echo unused");
        TempDir.WriteExecutable(fx.Temp.FullName, "lark-cli", "echo unused");
        fx.ProbeOverride = argv =>
        {
            if (argv.Contains("status")) return Task.FromResult("not json");
            return Fixture.DefaultProbe(argv);
        };
        Assert.True(await fx.Service.RunAsync(SettingsWithGithubAndFeishu()));
        Assert.True(fx.Service.Configured());
        Assert.NotNull(fx.Service.FeishuProblem);
        Assert.Equal("feishuNoApp", fx.Service.FeishuProblem!.Code);
        Assert.Equal("feishu", fx.Service.FeishuProblem.Place);
        Assert.Null(fx.Service.Deployment.Feishu);
        var warning = Assert.Single(fx.Warnings);
        Assert.Contains("leaves Feishu out", warning);
        Assert.Single(fx.Verified);
    }

    [Fact]
    public async Task SetupErrorsAreRecordedAndUnexpectedErrorsRethrown()
    {
        var fx = new Fixture();
        TempDir.WriteExecutable(fx.Temp.FullName, "gh", "echo unused");
        var settings = SettingsJson.Defaults();
        Assert.False(await fx.Service.RunAsync(settings));
        Assert.False(fx.Service.Configured());
        Assert.Equal("repositoryUnset", fx.Service.Problem!.Code);
        Assert.Equal("github", fx.Service.Problem.Place);
        Assert.Throws<InvalidOperationException>(() => fx.Service.Deployment);

        fx.WriteError = new SetupError("foreignFile", new Dictionary<string, string> { ["file"] = "x" });
        settings = SettingsWithGithubAndFeishu();
        Assert.False(await fx.Service.RunAsync(settings));
        Assert.Equal("foreignFile", fx.Service.Problem!.Code);

        fx.WriteError = new InvalidOperationException("disk full");
        Assert.False(await fx.Service.RunAsync(settings));
        Assert.Equal("environmentFailed", fx.Service.Problem!.Code);
        Assert.Equal("disk full", fx.Service.Problem.Values["output"]);
    }

    [Fact]
    public async Task VerifyFailureRestoresEnvironmentAndWrapsUnexpectedErrors()
    {
        var fx = new Fixture();
        TempDir.WriteExecutable(fx.Temp.FullName, "gh", "echo unused");
        var settings = SettingsJson.Defaults();
        settings.Sources["github"] = new SourceInstance
        {
            Enabled = true,
            Config = JsonNode.Parse("""{"repository":"acme/widgets","cli":"gh"}""")!.AsObject(),
        };
        fx.VerifyError = new InvalidOperationException("git old");
        Assert.False(await fx.Service.RunAsync(settings));
        Assert.Equal("environmentFailed", fx.Service.Problem!.Code);
        Assert.Equal(1, fx.Restores);

        fx.VerifyError = new SetupError("gitTooOld");
        Assert.False(await fx.Service.RunAsync(settings));
        Assert.Equal("gitTooOld", fx.Service.Problem!.Code);
        Assert.Equal(2, fx.Restores);
    }

    [Fact]
    public async Task CheckRefusesWhenHealthyAndOtherwiseRestartsDeferred()
    {
        var fx = new Fixture();
        TempDir.WriteExecutable(fx.Temp.FullName, "gh", "echo unused");
        var settings = SettingsJson.Defaults();
        settings.Sources["github"] = new SourceInstance
        {
            Enabled = true,
            Config = JsonNode.Parse("""{"repository":"acme/widgets","cli":"gh"}""")!.AsObject(),
        };
        Assert.True(await fx.Service.RunAsync(settings));
        // Feishu is not configured here, so the setup is complete and healthy.
        var error = Assert.Throws<UserError>(() => fx.Service.Check());
        Assert.Equal("setupComplete", error.Code);
        Assert.Equal(0, fx.Restarts);

        var other = new Fixture();
        TempDir.WriteExecutable(other.Temp.FullName, "gh", "echo unused");
        Assert.False(await other.Service.RunAsync(SettingsJson.Defaults()));
        other.Service.Check();
        await other.RestartSignal.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(1, other.Restarts);
    }

    [Fact]
    public async Task CheckAccountsSwallowsErrorsOfOtherSourcesAndRethrowsMatchingOnes()
    {
        var fx = new Fixture();
        TempDir.WriteExecutable(fx.Temp.FullName, "gh", "echo unused");
        TempDir.WriteExecutable(fx.Temp.FullName, "lark-cli", "echo unused");
        var settings = SettingsWithGithubAndFeishu();
        // A missing CLI fails the github block check; asking about the feishu block swallows it.
        settings.Sources["github"] = new SourceInstance
        {
            Enabled = true,
            Config = JsonNode.Parse("""{"repository":"acme/widgets","cli":"missing-gh"}""")!.AsObject(),
        };
        await fx.Service.CheckAccountsAsync("source:feishu", settings);
        var githubError = await Assert.ThrowsAsync<SetupError>(() => fx.Service.CheckAccountsAsync("source:github", settings));
        Assert.Equal("agentCliMissing", githubError.Code);
        Assert.Equal("github", githubError.Place);
        // Probe failures for the modified block are wrapped as SetupError and rethrown.
        fx.ProbeOverride = _ => throw new InvalidOperationException("probe exploded");
        var unexpected = await Assert.ThrowsAsync<SetupError>(() => fx.Service.CheckAccountsAsync("source:feishu", settings));
        Assert.Equal("feishuCliFailed", unexpected.Code);
        Assert.Contains("probe exploded", unexpected.Values["output"]);
    }

    [Fact]
    public async Task BlockCommandsWritesOnlyOnceSetupResolved()
    {
        var fx = new Fixture();
        await fx.Service.BlockCommandsAsync(new[] { "rm" });
        Assert.Empty(fx.Writes);
        TempDir.WriteExecutable(fx.Temp.FullName, "gh", "echo unused");
        var settings = SettingsJson.Defaults();
        settings.Sources["github"] = new SourceInstance
        {
            Enabled = true,
            Config = JsonNode.Parse("""{"repository":"acme/widgets","cli":"gh"}""")!.AsObject(),
        };
        Assert.True(await fx.Service.RunAsync(settings));
        fx.Writes.Clear();
        await fx.Service.BlockCommandsAsync(new[] { "curl", "rm" });
        var write = Assert.Single(fx.Writes);
        Assert.Equal(new[] { "curl", "rm" }, write.Blocked);
    }

    [Fact]
    public void SetupChangedComparesTheSetupReadSourceFields()
    {
        var before = SettingsJson.Defaults();
        var after = SettingsJson.Defaults();
        Assert.False(SettingsService.SetupChanged(before, after));
        after.Sources["github"] = new SourceInstance
        {
            Enabled = true,
            Config = JsonNode.Parse("""{"repository":"acme/widgets","cli":"gh"}""")!.AsObject(),
        };
        Assert.True(SettingsService.SetupChanged(before, after));
        var withCli = SettingsJson.Defaults();
        withCli.Sources["github"] = new SourceInstance
        {
            Enabled = true,
            Config = JsonNode.Parse("""{"cli":"gh"}""")!.AsObject(),
        };
        var otherCli = SettingsJson.Defaults();
        otherCli.Sources["github"] = new SourceInstance
        {
            Enabled = true,
            Config = JsonNode.Parse("""{"cli":"other"}""")!.AsObject(),
        };
        Assert.True(SettingsService.SetupChanged(withCli, otherCli));
        var unrelated = SettingsJson.Defaults();
        unrelated.Sources["github"] = new SourceInstance
        {
            Enabled = true,
            Config = JsonNode.Parse("""{"cli":"gh","extra":"changed"}""")!.AsObject(),
        };
        Assert.False(SettingsService.SetupChanged(withCli, unrelated));
        var feishu = SettingsJson.Defaults();
        feishu.Sources["feishu"] = new SourceInstance
        {
            Enabled = true,
            Config = JsonNode.Parse("""{"cli":"lark"}""")!.AsObject(),
        };
        Assert.True(SettingsService.SetupChanged(SettingsJson.Defaults(), feishu));
    }
}
