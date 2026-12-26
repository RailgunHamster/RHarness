using System.Text;

namespace RHarness.Core;

/// <summary>
/// Process environment and CLI shims that bind git, gh and lark-cli to the deployment's accounts and block disallowed commands.
/// </summary>
public static class WorkerEnvironment
{
    public const string Marker = "# Written by dsh-superagent on every start; edits are lost.";

    public static readonly IReadOnlyList<string> LegacyMarkers = new[]
    {
        "# Written by dsh-tag on every start; edits are lost.",
        "# Written by dsh-go on every start; edits are lost.",
        "# Written by dsh-freelancer on every start; edits are lost.",
    };

    /// <summary>Variables that tell git which repository, work tree and index to act on (stripped from children).</summary>
    public static readonly IReadOnlyList<string> GitLocation = new[]
    {
        "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE",
    };

    public static string WorkerBin(string stateDir) => Path.Combine(stateDir, "worker-bin");
    public static string WorkerGitConfig(string stateDir) => Path.Combine(stateDir, "worker-gitconfig");

    /// <summary>True when a regular file starts with the dsh-superagent marker in its first two lines.</summary>
    private static bool Written(string file)
    {
        try
        {
            var info = new FileInfo(file);
            if (!info.Exists || (info.Attributes & FileAttributes.ReparsePoint) != 0) return false;
            var head = new List<string>();
            using var reader = new StreamReader(file);
            for (var i = 0; i < 2 && reader.ReadLine() is { } line; i++) head.Add(line);
            return head.Contains(Marker) || LegacyMarkers.Any(marker => head.Contains(marker));
        }
        catch
        {
            return false;
        }
    }

    private static async Task OwnAsync(string file, string text, UnixFileMode? mode = null)
    {
        var exists = File.Exists(file) || Directory.Exists(file);
        if (exists && !Written(file))
            throw new SetupError("foreignFile", new Dictionary<string, string> { ["file"] = file });
        var temporary = $"{file}.{Environment.ProcessId}.tmp";
        try
        {
            await File.WriteAllTextAsync(temporary, text, new UTF8Encoding(false));
            if (!OperatingSystem.IsWindows() && mode is not null) File.SetUnixFileMode(temporary, mode.Value);
            File.Move(temporary, file, overwrite: true);
        }
        finally
        {
            if (File.Exists(temporary)) File.Delete(temporary);
        }
    }

    /// <summary>
    /// Atomically writes worker CLI shims and the isolated git configuration file into the state directory, refusing to
    /// overwrite foreign files. Each shim strips the shim directory from PATH before exec so wrapper scripts reach the real binary.
    /// </summary>
    public static async Task WriteEnvironmentAsync(Deployment deployment, IReadOnlyList<string> blockedCommands)
    {
        var directory = WorkerBin(deployment.StateDir);
        Directory.CreateDirectory(directory);
        var beforeFiles = Directory.GetFileSystemEntries(directory).ToList();
        var beforeNames = beforeFiles.Select(Path.GetFileName).Where(n => n is not null).Select(n => n!).ToList();
        foreach (var file in beforeFiles)
            if (!Written(file))
                throw new SetupError("foreignFile", new Dictionary<string, string> { ["file"] = file });
        var kept = new HashSet<string>(StringComparer.Ordinal);

        async Task Shim(string name, string body)
        {
            var temporary = Path.Combine(directory, $".{name}.{Environment.ProcessId}.tmp");
            var text = $"#!/bin/sh\n{Marker}\n{body}\n";
            await File.WriteAllTextAsync(temporary, text, new UTF8Encoding(false));
            if (!OperatingSystem.IsWindows())
                File.SetUnixFileMode(temporary, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
                    | UnixFileMode.GroupRead | UnixFileMode.GroupExecute | UnixFileMode.OtherRead | UnixFileMode.OtherExecute);
            File.Move(temporary, Path.Combine(directory, name), overwrite: true);
            kept.Add(name);
        }

        var withoutShims = string.Join("\n", new[]
        {
            $"self={PosixPath.ShellQuote(directory)}",
            "rest=",
            "IFS=:",
            "set -f",
            "for entry in $PATH; do [ \"$entry\" = \"$self\" ] || rest=\"${rest:+$rest:}$entry\"; done",
            "set +f",
            "unset IFS",
            "PATH=$rest",
            "export PATH",
        });
        string Run(string program) => withoutShims + "\nexec " + PosixPath.ShellQuote(program) + " \"$@\"";
        static string Fail(string message) => "echo " + PosixPath.ShellQuote(message) + " >&2\nexit 1";

        await Shim("gh", Run(deployment.Github.Cli));
        await Shim("lark-cli", deployment.Feishu is not null
            ? Run(deployment.Feishu.Cli)
            : Fail("lark-cli is unavailable: this installation has no Feishu bot."));
        foreach (var name in blockedCommands.Where(name => !WorkerCommands.All.Contains(name)).Distinct())
            await Shim(name, Fail($"{name} is blocked in this installation; use gh, which acts as {deployment.Github.Login}."));
        foreach (var name in beforeNames)
            if (!kept.Contains(name)) File.Delete(Path.Combine(directory, name));

        var gitConfig = string.Join("\n", new[]
        {
            Marker,
            // Make git refuse to commit without an explicit identity set by the worker.
            "[user]", "\tuseConfigOnly = true",
            "[credential]", "\thelper =",
            "[credential \"https://github.com\"]", $"\thelper = {PosixPath.GitQuote(PosixPath.CredentialHelper(deployment.Github.Cli))}",
            "[url \"https://github.com/\"]", "\tinsteadOf = git@github.com:", "\tinsteadOf = ssh://git@github.com/",
            // Include Git LFS filters because the operator's global gitconfig is ignored.
            "[filter \"lfs\"]", "\tclean = git-lfs clean -- %f", "\tsmudge = git-lfs smudge -- %f",
            "\tprocess = git-lfs filter-process", "\trequired = true",
        }) + "\n";
        await OwnAsync(WorkerGitConfig(deployment.StateDir), gitConfig,
            UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.GroupRead | UnixFileMode.OtherRead);
    }

    /// <summary>Environment variable overrides that strip ambient tokens, prompts, git location and operator git identity.</summary>
    public static Dictionary<string, string?> AgentVariables(string stateDir)
    {
        var variables = new Dictionary<string, string?>
        {
            ["GH_TOKEN"] = null,
            ["GITHUB_TOKEN"] = null,
        };
        foreach (var name in GitLocation) variables[name] = null;
        variables["GIT_CONFIG_GLOBAL"] = WorkerGitConfig(stateDir);
        variables["GIT_CONFIG_NOSYSTEM"] = "1";
        variables["GIT_CONFIG_COUNT"] = null;
        variables["GIT_CONFIG_PARAMETERS"] = null;
        variables["GIT_ASKPASS"] = "";
        variables["SSH_ASKPASS"] = null;
        variables["GIT_TERMINAL_PROMPT"] = "0";
        variables["GIT_AUTHOR_NAME"] = null;
        variables["GIT_COMMITTER_NAME"] = null;
        variables["GIT_AUTHOR_EMAIL"] = null;
        variables["GIT_COMMITTER_EMAIL"] = null;
        return variables;
    }

    /// <summary>Returns the env overrides with the worker shim directory prepended to PATH (a child-process overlay).</summary>
    public static Dictionary<string, string?> Overlay(IReadOnlyDictionary<string, string?> variables, string stateDir, string path)
    {
        var values = new Dictionary<string, string?>();
        foreach (var pair in variables) values[pair.Key] = pair.Value;
        values["PATH"] = PosixPath.PrependToPath(path, WorkerBin(stateDir));
        return values;
    }

    /// <summary>
    /// Applies environment overrides and prepends worker shims to the current process PATH, returning a restore callback.
    /// </summary>
    public static Action ApplyEnvironment(IReadOnlyDictionary<string, string?> variables, string stateDir, string path)
    {
        var values = Overlay(variables, stateDir, path);
        var previous = new Dictionary<string, string?>();
        foreach (var name in values.Keys) previous[name] = Environment.GetEnvironmentVariable(name);
        void Apply(IReadOnlyDictionary<string, string?> env)
        {
            foreach (var (name, value) in env) Environment.SetEnvironmentVariable(name, value);
        }
        Apply(values);
        return () => Apply(previous);
    }

    /// <summary>Verifies that worker git invocations resolve the deployment's GitHub credential helper.</summary>
    public static async Task VerifyEnvironmentAsync(Deployment deployment, CancellationToken signal)
    {
        string output;
        using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(signal))
        {
            timeout.CancelAfter(60_000);
            try
            {
                output = await ProcessRunner.RunAsync("git",
                    new[] { "config", "-z", "--show-origin", "--get-all", "credential.https://github.com.helper" },
                    deployment.StateDir, null, timeout.Token, timeoutMs: 60_000);
            }
            catch
            {
                output = "";
            }
        }
        var helpers = output.Split('\0');
        var expected = new[]
        {
            $"file:{WorkerGitConfig(deployment.StateDir)}",
            PosixPath.CredentialHelper(deployment.Github.Cli),
            "",
        };
        if (!helpers.SequenceEqual(expected, StringComparer.Ordinal)) throw new SetupError("gitTooOld");
    }

    /// <summary>
    /// Verifies that a ticket directory's local or worktree git config defines no custom credential.* or http.*extraheader keys.
    /// </summary>
    public static async Task VerifyDirectoryAsync(string directory, CancellationToken signal)
    {
        string output;
        using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(signal))
        {
            timeout.CancelAfter(60_000);
            try
            {
                output = await ProcessRunner.RunAsync("git",
                    new[] { "config", "-z", "--show-scope", "--get-regexp", "^(credential\\..*|http\\..*extraheader)$" },
                    directory, null, timeout.Token, timeoutMs: 60_000);
            }
            catch (CliError error) when (error.ExitCode == 1)
            {
                output = "";
            }
        }
        var scoped = output.Split('\0');
        var local = new List<string>();
        for (var index = 0; index < scoped.Length; index += 2)
        {
            var scope = scoped[index];
            if (scope is not ("local" or "worktree") || index + 1 >= scoped.Length) continue;
            var value = scoped[index + 1];
            var newline = value.IndexOf('\n');
            local.Add(newline >= 0 ? value[..newline] : value);
        }
        if (local.Count > 0)
            throw new InvalidOperationException(
                $"The git configuration of the repository in {directory} sets {string.Join(", ", local)}, which the agent's git would also read; remove them.");
    }
}
