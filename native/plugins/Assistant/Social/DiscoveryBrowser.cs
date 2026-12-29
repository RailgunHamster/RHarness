using System.Diagnostics;
using System.Text.Json.Nodes;

// The user's manually connected browser, the temporary guest and the Bilibili
// account are independent. Never substitute a different profile on startup failure.
internal sealed class DiscoveryBrowser : IDisposable
{
    private readonly Session guest = new(false);
    private readonly Session account = new(true);
    private Session? Managed(JsonNode settings) => (bool?)settings["accountBrowser"] == true ? account :
        (bool?)settings["autoGuest"] == true ? guest : null;
    internal string Unavailable(JsonNode settings) => Managed(settings)?.Failure ?? "offline";

    private static string? AccountDirectory()
    {
        var root = OperatingSystem.IsWindows() ? Environment.GetEnvironmentVariable("LOCALAPPDATA") :
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (string.IsNullOrEmpty(root) || !Path.IsPathFullyQualified(root)) return null;
        var path = Path.Combine(root, "RHarness", "Discovery", "bilibili");
        return File.Exists(Path.Combine(path,"Local State")) && Directory.Exists(Path.Combine(path,"Default")) ? path : null;
    }

    private static string? Chromium(bool signedIn)
    {
        if (OperatingSystem.IsWindows())
            return new[] { Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86,
                Environment.SpecialFolder.LocalApplicationData }.Select(Environment.GetFolderPath)
                .Where(Path.IsPathFullyQualified)
                .SelectMany(root => new[] { Path.Combine(root, @"Google\Chrome\Application\chrome.exe"),
                    Path.Combine(root, @"Microsoft\Edge\Application\msedge.exe") }).FirstOrDefault(path => (!signedIn || path.EndsWith("chrome.exe",StringComparison.OrdinalIgnoreCase)) && File.Exists(path));
        return new[] { "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "/usr/bin/google-chrome",
            "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge" }.FirstOrDefault(path => (!signedIn || path.Contains("chrome",StringComparison.OrdinalIgnoreCase)) && File.Exists(path));
    }

    private sealed class Session(bool signedIn) : IDisposable
    {
        private string? temporary;
        private Process? process;
        internal Uri? Endpoint { get; private set; }
        internal string Failure { get; private set; } = signedIn ? "accountUnavailable" : "guestUnavailable";

        internal async Task<int> Open(CancellationToken ct)
        {
            if (process != null) return !process.HasExited ? Endpoint?.Port ?? 0 : 0;
            if (Chromium(signedIn) is not {} executable) return 0;
            ct.ThrowIfCancellationRequested();
            try
            {
                var profile = signedIn ? AccountDirectory() : temporary = Directory.CreateTempSubdirectory("rh-discovery-").FullName;
                if (profile == null) { Failure = "accountSetup"; return 0; }
                var file = Path.Combine(profile, "DevToolsActivePort");
                // A stale file (or an active, interactive Chrome) is never ours to attach to or close.
                var previous = File.Exists(file) ? await File.ReadAllLinesAsync(file,ct) : [];
                var info = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden, RedirectStandardOutput = true, RedirectStandardError = true };
                foreach (var arg in new[] { "--headless=new", "--no-first-run", "--no-default-browser-check",
                    "--disable-background-networking", "--disable-sync", "--disable-background-mode", "--remote-debugging-address=127.0.0.1",
                    "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank" }) info.ArgumentList.Add(arg);
                process = Process.Start(info);
                process?.BeginOutputReadLine();
                process?.BeginErrorReadLine();
                for (var i = 0; i < 50 && process is { HasExited:false }; ++i)
                {
                    await Task.Delay(100,ct);
                    if (!File.Exists(file)) continue;
                    string[] lines;
                    try { lines = await File.ReadAllLinesAsync(file,ct); } catch (IOException) { continue; }
                    if (lines.Length < 2 || previous.SequenceEqual(lines) || !int.TryParse(lines[0], out int port) || port is < 1024 or > 65535) continue;
                    var socket = await BrowserReader.DebuggerEndpoint(port,ct);
                    if (!process.HasExited && socket != null && socket.AbsolutePath == lines[1])
                    {
                        Endpoint = socket;
                        return port;
                    }
                }
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception) { }
            return 0;
        }

        public void Dispose()
        {
            if (process != null)
            {
                try
                {
                    if (!process.HasExited && Endpoint != null)
                    {
                        // Give the network service a chance to flush and release its cache handles.
                        try { BrowserReader.CloseOwned(Endpoint).GetAwaiter().GetResult(); }
                        catch (Exception e) when (e is not OutOfMemoryException) { }
                        process.WaitForExit(1500);
                    }
                    if (!process.HasExited) process.Kill(entireProcessTree:true);
                    process.WaitForExit(2000);
                }
                catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception) { }
                finally { process.Dispose(); }
            }
            if (temporary == null) return;
            for (int i=0; i<8; ++i)
            {
                try { Directory.Delete(temporary,true); break; }
                catch (DirectoryNotFoundException) { break; }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Thread.Sleep(80*(i+1)); }
            }
        }
    }

    internal Task<int> Port(JsonNode settings,CancellationToken ct) =>
        Managed(settings)?.Open(ct) ?? Task.FromResult((int)settings["port"]!);

    internal async Task<PageResult> Read(SocialSite site,string mode,string url,JsonNode settings,
        CancellationToken ct,bool audio=false,SocialCard[]? covers=null,int[]? seekSeconds=null,ReviewPosition? reviewAt=null)
    {
        var session=Managed(settings);
        if (session == account && site.Id != "bilibili") return new("accountUnavailable", []);
        if (mode == "following" && (bool)settings["guest"]!) return new("login", []);
        var port = await Port(settings,ct);
        if (port == 0) return new(Unavailable(settings), []);
        using var reader = new BrowserReader();
        var page = await reader.Read(site, mode, url, port, session == null && (bool)settings["guest"]!, ct, audio,
            ownedEndpoint: session?.Endpoint,covers:covers,seekSeconds:seekSeconds,reviewAt:reviewAt);
        return page.State == "offline" ? new(Unavailable(settings), []) : page;
    }

    public void Dispose()
    {
        account.Dispose();
        guest.Dispose();
    }
}
