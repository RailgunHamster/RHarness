using System.Text.Json.Nodes;

namespace RHarness.Core;

/// <summary>Host dependencies for Setup: the machine settings, worker probe, environment hooks and restart trigger.</summary>
public sealed class SetupHost
{
    public Machine Machine { get; init; } = null!;
    public CancellationToken Lifetime { get; init; }
    /// <summary>Schedules a restart of dsh-superagent (deferred so the current caller receives its response first).</summary>
    public Action Restart { get; init; } = () => { };
    /// <summary>Probes CLIs the way worker shells run them (workerProbe).</summary>
    public Func<string[], Task<string>> Probe { get; init; } = _ => throw new InvalidOperationException("No probe configured");
    /// <summary>Host PATH used for host CLI resolution and as the base of the worker PATH.</summary>
    public string Path { get; init; } = Environment.GetEnvironmentVariable("PATH") ?? "";
    /// <summary>Applies agent environment overrides to the host process, returning a restore callback.</summary>
    public Func<IReadOnlyDictionary<string, string?>, string, string, Action>? ApplyEnvironment { get; init; }
    public Func<Deployment, IReadOnlyList<string>, Task> WriteEnvironment { get; init; } = WorkerEnvironment.WriteEnvironmentAsync;
    public Func<Deployment, CancellationToken, Task> VerifyEnvironment { get; init; } = WorkerEnvironment.VerifyEnvironmentAsync;
    /// <summary>Receives a warning when the Feishu bot could not be resolved.</summary>
    public Action<string>? Warn { get; init; }
}

/// <summary>
/// Resolves the target repository, GitHub account and optional Feishu bot by probing CLIs, then writes and applies the
/// isolated git and shim environment used by worker processes. Runtime runs it at startup to gate orchestration
/// readiness, while Settings uses it to validate account changes, update blocked command shims and schedule restarts.
/// </summary>
public sealed class SetupService
{
    private readonly SetupHost _host;
    private readonly string _path;
    private readonly Dictionary<string, string?> _variables;
    private Deployment? _resolved;
    private Action? _restoreEnvironment;

    public SetupService(SetupHost host)
    {
        _host = host;
        _path = PosixPath.WithoutDirectory(host.Path, WorkerEnvironment.WorkerBin(host.Machine.StateDir));
        _variables = WorkerEnvironment.AgentVariables(host.Machine.StateDir);
    }

    public SetupProblem? Problem { get; set; }
    public SetupProblem? FeishuProblem { get; set; }

    /// <summary>Host command environment with agent git variables applied and the worker shim directory excluded from PATH.</summary>
    public Dictionary<string, string?> CommandEnvironment
    {
        get
        {
            var values = new Dictionary<string, string?>(_variables) { ["PATH"] = _path };
            return values;
        }
    }

    public Deployment Deployment => _resolved ?? throw new InvalidOperationException(
        $"dsh-superagent is waiting for setup: {Problem?.Detail ?? "setup has not run"}");

    public bool Configured() => _resolved is not null;

    /// <summary>
    /// Resolve deployment accounts and apply the worker environment, recording SetupError failures in Problem/FeishuProblem
    /// and rethrowing unexpected errors.
    /// </summary>
    public async Task<bool> RunAsync(Settings settings)
    {
        try
        {
            _resolved = await ResolveAsync(settings).ConfigureAwait(false);
            return true;
        }
        catch (SetupError error)
        {
            Problem = error.Problem;
            return false;
        }
    }

    /// <summary>Trigger a restart to re-run setup, refusing if setup and Feishu are already healthy so running assignments are not interrupted.</summary>
    public void Check()
    {
        if (Configured() && FeishuProblem is null) throw new UserError("setupComplete");
        Restart();
    }

    /// <summary>Defer the restart to the next macrotask so the current HTTP or tool caller receives its response first.</summary>
    public void Restart()
    {
        _ = Task.Run(async () =>
        {
            await Task.Yield();
            _host.Restart();
        });
    }

    /// <summary>Verify account CLIs for a modified source block before saving, ignoring setup errors belonging to other blocks.</summary>
    public async Task CheckAccountsAsync(string block, Settings settings)
    {
        var machine = _host.Machine;
        var githubEnabled = settings.Sources.TryGetValue("github", out var github) ? github.Enabled : true;
        Task check = block == "source:feishu"
            ? DeploymentConfigs.ResolveFeishuBot(machine, FeishuConfig(settings), _host.Probe, _host.Path)
            : DeploymentConfigs.ResolveDeployment(machine, GithubConfig(settings), _host.Probe, _host.Path, githubEnabled);
        try
        {
            await check.ConfigureAwait(false);
        }
        catch (Exception error)
        {
            if (error is not SetupError setup || setup.Place == block["source:".Length..]) throw;
        }
    }

    public async Task BlockCommandsAsync(IReadOnlyList<string> blocked)
    {
        if (_resolved is not null) await _host.WriteEnvironment(_resolved, blocked).ConfigureAwait(false);
    }

    public void Restore()
    {
        _restoreEnvironment?.Invoke();
        _restoreEnvironment = null;
    }

    private static JsonNode? GithubConfig(Settings settings)
        => settings.Sources.TryGetValue("github", out var instance) ? instance.Config : null;

    private static JsonNode? FeishuConfig(Settings settings)
        => settings.Sources.TryGetValue("feishu", out var instance) ? instance.Config : null;

    private static bool HasGithubCli(Settings settings)
    {
        if (!settings.Sources.TryGetValue("github", out var instance)) return false;
        if (!instance.Config.TryGetPropertyValue("cli", out var cli) || cli is null) return false;
        return cli.GetValueKind() == System.Text.Json.JsonValueKind.String && cli.GetValue<string>().Trim().Length > 0;
    }

    private async Task<Deployment> ResolveAsync(Settings settings)
    {
        var machine = _host.Machine;
        var probe = _host.Probe;
        var githubEnabled = settings.Sources.TryGetValue("github", out var github) ? github.Enabled : true;
        var deployment = await DeploymentConfigs.ResolveDeployment(machine, GithubConfig(settings), probe, _host.Path, githubEnabled)
            .ConfigureAwait(false);
        FeishuBot? feishu = null;
        try
        {
            feishu = await DeploymentConfigs.ResolveFeishuBot(machine, FeishuConfig(settings), probe, _host.Path).ConfigureAwait(false);
        }
        catch (SetupError error)
        {
            FeishuProblem = error.Problem;
            _host.Warn?.Invoke($"dsh-superagent leaves Feishu out: {error.Message}");
            feishu = null;
        }
        var resolved = new Deployment
        {
            StateDir = deployment.StateDir,
            PromptMaxChars = deployment.PromptMaxChars,
            AdmissionContextMaxPages = deployment.AdmissionContextMaxPages,
            AdmissionContextTimeoutMs = deployment.AdmissionContextTimeoutMs,
            Repository = deployment.Repository,
            Github = deployment.Github,
            Feishu = feishu,
        };
        try
        {
            await _host.WriteEnvironment(resolved, settings.Executor.BlockedCommands).ConfigureAwait(false);
        }
        catch (Exception error) when (error is not SetupError)
        {
            throw new SetupError("environmentFailed", new Dictionary<string, string> { ["output"] = error.Message });
        }
        if (githubEnabled || HasGithubCli(settings))
        {
            var apply = _host.ApplyEnvironment ?? WorkerEnvironment.ApplyEnvironment;
            _restoreEnvironment = apply(_variables, machine.StateDir, _path);
            try
            {
                await _host.VerifyEnvironment(resolved, _host.Lifetime).ConfigureAwait(false);
            }
            catch (Exception error)
            {
                Restore();
                if (error is SetupError) throw;
                throw new SetupError("environmentFailed", new Dictionary<string, string> { ["output"] = error.Message });
            }
        }
        return resolved;
    }
}
