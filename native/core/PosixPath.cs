using System.Text;

namespace RHarness.Core;

/// <summary>Cross-platform PATH, quoting and directory helpers ported from src/infra/environment.ts and posix-win32.ts.</summary>
public static class PosixPath
{
    private static bool IsAsciiLetter(char c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');

    /// <summary>Splits a PATH-like string on colons/semicolons, keeping a Windows drive-letter colon intact.</summary>
    public static List<string> SplitPathEntries(string path)
    {
        var entries = new List<string>();
        if (string.IsNullOrEmpty(path)) return entries;
        var current = new StringBuilder();
        foreach (var c in path)
        {
            if (c == ';' || c == ':')
            {
                if (c == ':' && current.Length == 1 && IsAsciiLetter(current[0]))
                {
                    current.Append(c);
                    continue;
                }
                if (current.Length > 0) entries.Add(current.ToString());
                current.Clear();
                continue;
            }
            current.Append(c);
        }
        if (current.Length > 0) entries.Add(current.ToString());
        return entries;
    }

    /// <summary>Whether any colon in the string is a PATH separator rather than a Windows drive colon.</summary>
    public static bool HasPathSeparatorColon(string path)
    {
        for (var i = 0; i < path.Length; i++)
        {
            if (path[i] != ':') continue;
            var drive = (i == 1 && IsAsciiLetter(path[0]))
                || (i >= 2 && (path[i - 2] == ':' || path[i - 2] == ';') && IsAsciiLetter(path[i - 1]));
            if (!drive) return true;
        }
        return false;
    }

    public static string PathListSeparator(string path)
        => path.Contains(';') && !HasPathSeparatorColon(path) ? ";" : ":";

    public static bool IsAbsolute(string path)
        => path.Length >= 2 && IsAsciiLetter(path[0]) && (path[1] == ':' || path[1] == '/' || path[1] == '\\')
            ? path.Length > 2 && (path[1] == ':' ? path[2] is '/' or '\\' : true)
            : path.StartsWith('/') || path.StartsWith('\\');

    public static string RealPath(string path)
    {
        var trimmed = path.TrimEnd('/', '\\');
        if (trimmed.Length == 0) trimmed = path;
        try
        {
            var full = Path.GetFullPath(trimmed);
            if (File.Exists(full) || Directory.Exists(full))
            {
                FileSystemInfo info = Directory.Exists(full) ? new DirectoryInfo(full) : new FileInfo(full);
                var target = info.ResolveLinkTarget(returnFinalTarget: true);
                if (target is not null) return target.FullName;
            }
            return full;
        }
        catch
        {
            return trimmed;
        }
    }

    public static bool SameDirectory(string a, string b)
    {
        var left = RealPath(a);
        var right = RealPath(b);
        return OperatingSystem.IsWindows()
            ? string.Equals(left, right, StringComparison.OrdinalIgnoreCase)
            : left == right;
    }

    public static string WithoutDirectory(string path, string directory)
    {
        var separator = PathListSeparator(path);
        return string.Join(separator, SplitPathEntries(path).Where(entry => !SameDirectory(entry, directory)));
    }

    public static string PrependToPath(string path, string directory)
        => PathListSeparator(path) == ";" ? $"{directory};{path}" : $"{directory}:{path}";

    public static string ShellQuote(string value) => "'" + value.Replace("'", "'\\''") + "'";

    public static string GitQuote(string value) => "\"" + value.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";

    public static string CredentialHelper(string cli) => $"!{ShellQuote(cli.Replace('\\', '/'))} auth git-credential";

    /// <summary>True when a regular file starts with "#!" in its first two bytes (symlinks and directories never count).</summary>
    public static bool IsShebangScript(string filePath)
    {
        try
        {
            var info = new FileInfo(filePath);
            if (!info.Exists || (info.Attributes & FileAttributes.ReparsePoint) != 0) return false;
            using var stream = File.OpenRead(filePath);
            var buffer = new byte[2];
            return stream.Read(buffer, 0, 2) == 2 && buffer[0] == 0x23 && buffer[1] == 0x21;
        }
        catch
        {
            return false;
        }
    }

    /// <summary>Resolve a command name or absolute path to an executable file, ignoring the worker shim directory.</summary>
    public static string Executable(string name, string path, string? exclude = null)
    {
        if ((name.Contains('/') || name.Contains('\\')) && !IsAbsolute(name))
            throw new InvalidOperationException($"{name} must be a command name or an absolute path");
        var entries = SplitPathEntries(path);
        var candidates = IsAbsolute(name)
            ? new List<string> { name }
            : entries.Where(dir => IsAbsolute(dir) && !(exclude is not null && SameDirectory(dir, exclude)))
                .Select(dir => Path.Combine(dir, name)).ToList();
        var extensions = OperatingSystem.IsWindows() ? new[] { "", ".exe", ".cmd", ".bat" } : new[] { "" };
        foreach (var candidate in candidates)
        {
            foreach (var extension in extensions)
            {
                var target = extension.Length > 0 && candidate.EndsWith(extension, StringComparison.OrdinalIgnoreCase)
                    ? candidate
                    : candidate + extension;
                try
                {
                    if (!File.Exists(target)) continue;
                    if (!OperatingSystem.IsWindows())
                    {
                        var mode = File.GetUnixFileMode(target);
                        if ((mode & (UnixFileMode.UserExecute | UnixFileMode.GroupExecute | UnixFileMode.OtherExecute)) == 0)
                            continue;
                    }
                    return target;
                }
                catch
                {
                    // Not an executable file here; try the next extension or PATH directory.
                }
            }
        }
        throw new InvalidOperationException($"{name} is not an executable file{(IsAbsolute(name) ? "" : " on PATH")}");
    }
}

/// <summary>Resolves packaged asset paths from either the source tree or the compiled output.</summary>
public static class PackagePaths
{
    private static string? _cached;

    public static string PackageRoot()
    {
        if (_cached is not null) return _cached;
        var directory = AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        for (var depth = 0; depth < 12; depth++)
        {
            var manifest = Path.Combine(directory, "package.json");
            if (File.Exists(manifest))
            {
                try
                {
                    using var document = System.Text.Json.JsonDocument.Parse(File.ReadAllText(manifest));
                    if (document.RootElement.ValueKind == System.Text.Json.JsonValueKind.Object
                        && document.RootElement.TryGetProperty("name", out var name)
                        && name.GetString() == "dsh-superagent")
                    {
                        return _cached = directory;
                    }
                }
                catch (System.Text.Json.JsonException)
                {
                    // A foreign package.json on the way up is not this package.
                }
            }
            var parent = Path.GetDirectoryName(directory);
            if (string.IsNullOrEmpty(parent) || parent == directory) break;
            directory = parent;
        }
        throw new InvalidOperationException("dsh-superagent package root not found");
    }

    public static string PackagePath(params string[] parts)
        => Path.GetFullPath(Path.Combine(new[] { PackageRoot() }.Concat(parts).ToArray()));
}
