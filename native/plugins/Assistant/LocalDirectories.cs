using System.Web;
using RHarness.PluginSdk;

internal static class LocalDirectories
{
    internal static object Browse(string query)
    {
        var args = HttpUtility.ParseQueryString(query);
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (args["locations"] == "1")
        {
            var roots = DriveInfo.GetDrives().Where(d => d.DriveType is DriveType.Fixed or DriveType.Removable && d.IsReady)
                .Select(d => d.RootDirectory.FullName).Prepend(home).Distinct().Where(Directory.Exists);
            return new { path = (string?)null, parent = (string?)null, folders = roots.Select(path => new { name = path, path }).ToArray() };
        }
        var requested = args["path"] ?? home;
        if (!Path.IsPathFullyQualified(requested) || requested.StartsWith(@"\\") || requested.StartsWith("//") ||
            (OperatingSystem.IsWindows() && requested.Skip(2).Contains(':')))
            throw new InputError("Choose an absolute local directory");
        try
        {
            var directory = new DirectoryInfo(Path.GetFullPath(requested));
            if (!directory.Exists) throw new InputError("Directory does not exist", 404);
            for (var part = directory; part != null; part = part.Parent)
                if ((part.Attributes & FileAttributes.ReparsePoint) != 0) throw new InputError("Choose the target directory directly");
            var folders = directory.EnumerateDirectories().Where(d => d.Name != ".git" && !d.Attributes.HasFlag(FileAttributes.ReparsePoint))
                .OrderBy(d => d.Name, StringComparer.CurrentCultureIgnoreCase).Select(d => new { name = d.Name, path = d.FullName }).ToArray();
            return new { path = directory.FullName, parent = directory.Parent?.FullName, folders };
        }
        catch (UnauthorizedAccessException) { throw new InputError("Cannot read this directory", 403); }
        catch (IOException) { throw new InputError("Directory is unavailable", 404); }
    }
}
