using System.Diagnostics;
using System.Text.Json.Nodes;

// A scan may use an explicitly configured browser, or launch a temporary guest profile.
// Never fall back from a guest session to an existing port, even on startup failure.
internal sealed class DiscoveryBrowser : IDisposable
{
    private string? profile;
    private Process? process;
    private int guestPort;
    private Uri? guestEndpoint;

    private static string? Chromium()
    {
        if (OperatingSystem.IsWindows())
            return new[] { Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86,
                Environment.SpecialFolder.LocalApplicationData }.Select(Environment.GetFolderPath)
                .Where(Path.IsPathFullyQualified)
                .SelectMany(root => new[] { Path.Combine(root, @"Google\Chrome\Application\chrome.exe"),
                    Path.Combine(root, @"Microsoft\Edge\Application\msedge.exe") }).FirstOrDefault(File.Exists);
        return new[] { "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "/usr/bin/google-chrome",
            "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge" }.FirstOrDefault(File.Exists);
    }

    internal async Task<int> Port(JsonNode settings, CancellationToken ct)
    {
        if ((bool?)settings["autoGuest"] != true) return (int)settings["port"]!;
        if (profile != null) return process is { HasExited:false } ? guestPort : 0;
        if (Chromium() is not {} executable) return 0;
        ct.ThrowIfCancellationRequested();
        try
        {
            profile = Directory.CreateTempSubdirectory("rh-discovery-").FullName;
            var info = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden, RedirectStandardOutput = true, RedirectStandardError = true };
            foreach (var arg in new[] { "--headless=new", "--no-first-run", "--no-default-browser-check",
                "--disable-background-networking", "--disable-sync", "--remote-debugging-address=127.0.0.1",
                "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank" }) info.ArgumentList.Add(arg);
            process = Process.Start(info);
            process?.BeginOutputReadLine();
            process?.BeginErrorReadLine();
            var file = Path.Combine(profile, "DevToolsActivePort");
            for (var i = 0; i < 50 && process is { HasExited:false }; ++i)
            {
                await Task.Delay(100,ct);
                if (!File.Exists(file)) continue;
                string[] lines;
                try { lines = await File.ReadAllLinesAsync(file,ct); } catch (IOException) { continue; }
                if (lines.Length < 2 || !int.TryParse(lines[0], out int port) || port is < 1024 or > 65535) continue;
                var socket = await BrowserReader.DebuggerEndpoint(port,ct);
                if (socket != null && socket.AbsolutePath == lines[1])
                {
                    guestEndpoint = socket;
                    return guestPort = port;
                }
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception) { }
        return 0;
    }

    internal async Task<PageResult> Read(SocialSite site, string mode, string url, JsonNode settings,
        CancellationToken ct, bool audio = false)
    {
        bool automatic = (bool?)settings["autoGuest"] == true;
        if (mode == "following" && (bool)settings["guest"]!) return new("login", []);
        var port = await Port(settings,ct);
        if (port == 0) return new("guestUnavailable", []);
        using var reader = new BrowserReader();
        var page = await reader.Read(site, mode, url, port, !automatic && (bool)settings["guest"]!, ct, audio,
            ownedHeadless: automatic);
        return automatic && page.State == "offline" ? new("guestUnavailable", []) : page;
    }

    public void Dispose()
    {
        if (process != null)
        {
            try
            {
                if (!process.HasExited && guestEndpoint != null)
                {
                    // Give the network service a chance to flush and release its cache handles.
                    try { BrowserReader.CloseGuest(guestEndpoint).GetAwaiter().GetResult(); }
                    catch (Exception e) when (e is not OutOfMemoryException) { }
                    process.WaitForExit(1500);
                }
                if (!process.HasExited) process.Kill(entireProcessTree:true);
                process.WaitForExit(2000);
            }
            catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception) { }
            finally { process.Dispose(); }
        }
        if (profile == null) return;
        for (int i=0; i<8; ++i)
        {
            try { Directory.Delete(profile,true); break; }
            catch (DirectoryNotFoundException) { break; }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Thread.Sleep(80*(i+1)); }
        }
    }
}
