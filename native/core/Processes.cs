using System.ComponentModel;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace RHarness.Core;

/// <summary>Error thrown by Commands when a CLI invocation fails, capturing diagnostics, API codes and exit status without echoing argv.</summary>
public sealed class CliError : Exception
{
    public int? Code { get; }
    public int? ExitCode { get; }

    public CliError(string message, int? code = null, int? exitCode = null) : base(message)
    {
        Code = code;
        ExitCode = exitCode;
    }
}

/// <summary>Extracts a sanitized error from a failed subprocess without echoing argv.</summary>
public static class CommandErrors
{
    public const int TimeoutMs = 90_000;
    private static readonly Regex HttpStatus = new(@"\bHTTP (\d{3})\b", RegexOptions.Compiled);

    public static CliError FromFailure(string program, string? stderr, int? exitCode, bool timedOut)
    {
        if (!timedOut && !string.IsNullOrEmpty(stderr))
        {
            var trimmed = stderr.Trim();
            var start = trimmed.IndexOf('{');
            if (start >= 0)
            {
                try
                {
                    using var document = JsonDocument.Parse(trimmed[start..]);
                    var root = document.RootElement;
                    if (root.ValueKind == JsonValueKind.Object && root.TryGetProperty("error", out var error)
                        && error.ValueKind == JsonValueKind.Object)
                    {
                        int? code = null;
                        if (error.TryGetProperty("code", out var codeElement) && codeElement.ValueKind == JsonValueKind.Number
                            && codeElement.TryGetInt32(out var parsedCode))
                            code = parsedCode;
                        if (error.TryGetProperty("message", out var messageElement) && messageElement.ValueKind == JsonValueKind.String)
                        {
                            var message = messageElement.GetString();
                            if (!string.IsNullOrEmpty(message))
                                return new CliError($"{message}{(code is not null ? $" ({code})" : "")}", code, exitCode);
                        }
                    }
                }
                catch (JsonException)
                {
                    // Non-JSON CLI diagnostics are retained below.
                }
            }
            if (trimmed.Length > 0)
            {
                var match = HttpStatus.Match(trimmed);
                int? httpCode = match.Success && int.TryParse(match.Groups[1].Value, out var status) ? status : null;
                var slice = trimmed.Length > 2000 ? trimmed[..2000] : trimmed;
                return new CliError(slice, httpCode, exitCode);
            }
        }
        string ended;
        if (timedOut) ended = $"timed out after {TimeoutMs / 1000} s";
        else if (exitCode == 137) ended = "was stopped by SIGKILL";
        else if (exitCode is not null) ended = $"exited with code {exitCode}";
        else ended = "failed";
        return new CliError($"{Path.GetFileName(program)} {ended}", null, exitCode);
    }
}

/// <summary>
/// Runs a child process with deployment environment overrides, timeouts, cancellation and output limits.
/// On Windows, the shell shims written into the worker-bin directory (#!/bin/sh wrappers and failing stubs) are interpreted
/// directly instead of requiring a POSIX shell.
/// </summary>
public static class ProcessRunner
{
    private static readonly Regex RunnerShim = new(
        @"self='([^']*)'[\s\S]*?\bexec '([^']*)' ""\$@""\s*$",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private static readonly Regex FailShim = new(
        @"echo '((?:[^']|'\\'')*)' >&2\nexit (\d+)\s*$",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    public static async Task<string> RunAsync(string program, IReadOnlyList<string> args, string? cwd,
        IReadOnlyDictionary<string, string?>? environment, CancellationToken cancellationToken,
        int timeoutMs = CommandErrors.TimeoutMs, int maxOutputChars = 16 * 1024 * 1024)
    {
        var (fileName, argumentList) = PrepareInvocation(program, args, cwd, environment, 0);
        var startInfo = new ProcessStartInfo
        {
            FileName = fileName,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
            WorkingDirectory = cwd ?? Directory.GetCurrentDirectory(),
        };
        var isCmd = OperatingSystem.IsWindows() && fileName.EndsWith("cmd.exe", StringComparison.OrdinalIgnoreCase)
            && argumentList.Count >= 3 && argumentList[0] == "/d" && argumentList[1] == "/c";
        if (isCmd)
        {
            // cmd parses its command line itself: quote arguments so `&`, `|`, `<`, `>`, `^`, `(` and `)` in them
            // stay data (for example a GitHub API query with `&page=1`), not command separators.
            startInfo.Arguments = "/d /s /c \"" + string.Join(" ", argumentList.Skip(2).Select(QuoteCmdArg)) + "\"";
        }
        else
        {
            foreach (var argument in argumentList) startInfo.ArgumentList.Add(argument);
        }
        if (environment is not null)
        {
            foreach (var pair in environment)
            {
                if (pair.Value is null) startInfo.Environment.Remove(pair.Key);
                else startInfo.Environment[pair.Key] = pair.Value;
            }
        }
        using var process = new Process { StartInfo = startInfo };
        try
        {
            if (!process.Start())
                throw new CliError($"{Path.GetFileName(program)} could not run", null, null);
        }
        catch (CliError)
        {
            throw;
        }
        catch (Exception error) when (error is Win32Exception or InvalidOperationException)
        {
            throw new CliError($"{Path.GetFileName(program)} could not run: {error.Message}", null, null);
        }
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        if (timeoutMs > 0) timeout.CancelAfter(timeoutMs);
        var outputTask = ReadBoundedAsync(process.StandardOutput, maxOutputChars, program, timeout.Token);
        var errorTask = ReadBoundedAsync(process.StandardError, maxOutputChars, program, timeout.Token);
        try
        {
            await process.WaitForExitAsync(timeout.Token);
            var stdout = await outputTask;
            var stderr = await errorTask;
            if (process.ExitCode == 0) return stdout;
            throw CommandErrors.FromFailure(program, stderr, process.ExitCode, timedOut: false);
        }
        catch (OperationCanceledException)
        {
            try { process.Kill(entireProcessTree: true); } catch { /* already exited */ }
            try { await process.WaitForExitAsync(CancellationToken.None); } catch { /* ignore */ }
            if (cancellationToken.IsCancellationRequested) throw;
            throw CommandErrors.FromFailure(program, null, null, timedOut: true);
        }
        catch (CliError)
        {
            try { if (!process.HasExited) process.Kill(entireProcessTree: true); } catch { /* ignore */ }
            throw;
        }
    }

    private static async Task<string> ReadBoundedAsync(StreamReader reader, int maxChars, string program, CancellationToken token)
    {
        var builder = new StringBuilder();
        var buffer = new char[8192];
        while (true)
        {
            var read = await reader.ReadAsync(buffer.AsMemory(0, buffer.Length), token);
            if (read == 0) break;
            if (builder.Length + read > maxChars)
                throw new CliError($"{Path.GetFileName(program)} printed more output than it may", null, null);
            builder.Append(buffer, 0, read);
        }
        return builder.ToString();
    }

    private static string QuoteCmdArg(string argument)
    {
        if (argument.Length > 0 && !argument.Any(c => c is ' ' or '\t' or '"' or '&' or '|' or '<' or '>' or '^' or '(' or ')'))
            return argument;
        return "\"" + argument.Replace("\"", "\\\"") + "\"";
    }

    private static (string FileName, List<string> Args) PrepareInvocation(string program, IReadOnlyList<string> args,
        string? cwd, IReadOnlyDictionary<string, string?>? environment, int depth)
    {
        if (depth > 4) throw new CliError("Command resolution loop", null, null);
        var pathValue = EnvironmentValue(environment, "PATH") ?? Environment.GetEnvironmentVariable("PATH") ?? "";
        var resolved = ResolveProgram(program, pathValue, cwd);
        if (OperatingSystem.IsWindows() && resolved is not null && PosixPath.IsShebangScript(resolved))
        {
            var text = File.ReadAllText(resolved);
            var run = RunnerShim.Match(text);
            if (run.Success)
            {
                var self = run.Groups[1].Value;
                var target = run.Groups[2].Value;
                var strippedPath = PosixPath.WithoutDirectory(pathValue, self);
                var childEnvironment = new Dictionary<string, string?>();
                if (environment is not null)
                    foreach (var pair in environment) childEnvironment[pair.Key] = pair.Value;
                childEnvironment["PATH"] = strippedPath;
                return PrepareInvocation(target, args, cwd, childEnvironment, depth + 1);
            }
            var fail = FailShim.Match(text);
            if (fail.Success)
            {
                var message = fail.Groups[1].Value.Replace("'\\''", "'");
                var exitCode = int.Parse(fail.Groups[2].Value);
                throw new CliError(message, null, exitCode);
            }
            throw new CliError($"Unsupported shell script: {resolved}", null, null);
        }
        var fileName = resolved ?? program;
        if (OperatingSystem.IsWindows()
            && (fileName.EndsWith(".cmd", StringComparison.OrdinalIgnoreCase) || fileName.EndsWith(".bat", StringComparison.OrdinalIgnoreCase)))
        {
            var comspec = EnvironmentValue(environment, "ComSpec") ?? Environment.GetEnvironmentVariable("ComSpec") ?? @"C:\Windows\System32\cmd.exe";
            return (comspec, new List<string> { "/d", "/c", fileName }.Concat(args).ToList());
        }
        return (fileName, args.ToList());
    }

    private static string? EnvironmentValue(IReadOnlyDictionary<string, string?>? environment, string name)
    {
        if (environment is null) return null;
        bool ignoreCase = OperatingSystem.IsWindows();
        foreach (var pair in environment)
            if (string.Equals(pair.Key, name, ignoreCase ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal))
                return pair.Value;
        return null;
    }

    private static string? ResolveProgram(string program, string pathValue, string? cwd)
    {
        if (PosixPath.IsAbsolute(program)) return File.Exists(program) ? program : null;
        if (program.Contains('/') || program.Contains('\\'))
        {
            var basePath = cwd ?? Directory.GetCurrentDirectory();
            var candidate = Path.GetFullPath(Path.Combine(basePath, program));
            return File.Exists(candidate) ? candidate : null;
        }
        var extensions = OperatingSystem.IsWindows() ? new[] { "", ".exe", ".cmd", ".bat" } : new[] { "" };
        foreach (var directory in PosixPath.SplitPathEntries(pathValue))
        {
            if (directory.Length == 0) continue;
            foreach (var extension in extensions)
            {
                try
                {
                    var candidate = Path.Combine(directory, program + extension);
                    if (File.Exists(candidate)) return candidate;
                }
                catch
                {
                    // Invalid PATH entry; skip.
                }
            }
        }
        return null;
    }
}

/// <summary>Runs gh, lark-cli and git commands with deployment account credentials, timeouts and abort signals.</summary>
public sealed class Commands
{
    private readonly Func<Deployment> _resolved;
    private readonly IReadOnlyDictionary<string, string?> _environment;
    private readonly CancellationToken _signal;

    public Commands(Func<Deployment> resolved, IReadOnlyDictionary<string, string?> environment, CancellationToken signal)
    {
        _resolved = resolved;
        _environment = environment;
        _signal = signal;
    }

    public Deployment Deployment => _resolved();
    public string Repository => Deployment.Repository;

    public Commands WithSignal(CancellationToken signal)
    {
        if (!signal.CanBeCanceled) return this;
        if (!_signal.CanBeCanceled) return new Commands(_resolved, _environment, signal);
        var linked = CancellationTokenSource.CreateLinkedTokenSource(_signal, signal);
        return new Commands(_resolved, _environment, linked.Token);
    }

    public async Task<string> RunAsync(string program, IReadOnlyList<string> args, string? cwd = null,
        CancellationToken cancellationToken = default)
    {
        var environment = new Dictionary<string, string?>();
        foreach (var pair in _environment) environment[pair.Key] = pair.Value;
        environment["GH_PROMPT_DISABLED"] = "1";
        environment["LARKSUITE_CLI_NO_UPDATE_NOTIFIER"] = "1";
        environment["LARKSUITE_CLI_NO_SKILLS_NOTIFIER"] = "1";
        if (!cancellationToken.CanBeCanceled) return await ProcessRunner.RunAsync(program, args, cwd, environment, _signal);
        if (!_signal.CanBeCanceled) return await ProcessRunner.RunAsync(program, args, cwd, environment, cancellationToken);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(_signal, cancellationToken);
        return await ProcessRunner.RunAsync(program, args, cwd, environment, linked.Token);
    }

    public Task<string> GhAsync(IReadOnlyList<string> args, CancellationToken cancellationToken = default)
        => RunAsync(Deployment.Github.Cli, args, null, cancellationToken);

    /// <summary>Calls the GitHub API on a path within the configured repository.</summary>
    public Task<string> ApiAsync(string path, params string[] flags)
    {
        var args = new List<string> { "api", ApiPath(path) };
        args.AddRange(flags);
        return RunAsync(Deployment.Github.Cli, args);
    }

    /// <summary>Fetches all pages of a GitHub API list within the configured repository.</summary>
    public Task<string> PagesRawAsync(string path)
        => RunAsync(Deployment.Github.Cli, new[] { "api", ApiPath(path), "--paginate", "--slurp" });

    private string ApiPath(string path)
    {
        if (Regex.IsMatch(path, @"^\/|^[a-z]+:|(^|\/)\.\.?(\/|\?|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
            throw new InvalidOperationException("GitHub calls are restricted to the configured repository");
        return path.Length > 0 ? $"repos/{Repository}/{path}" : $"repos/{Repository}";
    }

    /// <summary>Runs the Feishu bot's lark-cli and returns the JSON data payload.</summary>
    public async Task<JsonElement> LarkAsync(IReadOnlyList<string> args, string? cwd = null,
        CancellationToken cancellationToken = default)
    {
        var bot = Deployment.Feishu ?? throw new InvalidOperationException("The Feishu Source has no working bot CLI");
        var fullArgs = new List<string>(args) { "--as", "bot", "--format", "json" };
        string output;
        try
        {
            output = await RunAsync(bot.Cli, fullArgs, cwd, cancellationToken);
        }
        catch (CliError error)
        {
            throw Membership(error);
        }
        JsonDocument document;
        try { document = JsonDocument.Parse(output); }
        catch (JsonException) { throw new InvalidOperationException("Invalid lark-cli output"); }
        using (document)
        {
            var root = document.RootElement;
            var ok = root.ValueKind == JsonValueKind.Object && root.TryGetProperty("ok", out var okElement)
                && okElement.ValueKind == JsonValueKind.True;
            int? code = null;
            string? message = null;
            if (root.ValueKind == JsonValueKind.Object && root.TryGetProperty("error", out var errorElement)
                && errorElement.ValueKind == JsonValueKind.Object)
            {
                if (errorElement.TryGetProperty("code", out var codeElement) && codeElement.ValueKind == JsonValueKind.Number
                    && codeElement.TryGetInt32(out var parsedCode))
                    code = parsedCode;
                if (errorElement.TryGetProperty("message", out var messageElement) && messageElement.ValueKind == JsonValueKind.String)
                    message = messageElement.GetString();
            }
            if (!ok)
                throw Membership(new CliError($"{message ?? "Feishu command failed"}{(code is not null ? $" ({code})" : "")}", code));
            return root.ValueKind == JsonValueKind.Object && root.TryGetProperty("data", out var data)
                ? data.Clone()
                : default;
        }
    }

    /// <summary>Runs git on PATH using the agent's isolated git environment and credential helper.</summary>
    public Task<string> GitAsync(IReadOnlyList<string> args, string cwd, CancellationToken cancellationToken = default)
        => RunAsync("git", args, cwd, cancellationToken);

    /// <summary>Rewrites Feishu error 232011 (bot not in chat) with remediation instructions.</summary>
    private static Exception Membership(Exception error)
    {
        if (error is not CliError cli || cli.Code != 232011) return error;
        return new CliError("The Feishu bot is not a member of the chat. Add the bot in the chat settings, then retry.", cli.Code, cli.ExitCode);
    }
}
