using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Web;

internal sealed class DiscoveryDrivers(NodeStore store, string stateDir, string role = "eval",
    ModelChoice? pinned=null)
{
    private static readonly HttpClient Client = new(new HttpClientHandler { AllowAutoRedirect = false })
    {
        Timeout = Timeout.InfiniteTimeSpan,
        MaxResponseContentBufferSize = 2 * 1024 * 1024
    };
    private ModelChoice? Selected => pinned==null ? ModelSchedule.Active(store,role,DateTimeOffset.Now) :
        DiscoveryModels.Catalog(stateDir).Contains(pinned) ? pinned : null;
    internal ModelChoice? LastModel { get; private set; }
    // The adapter normally unlinks its own frames. On cancellation its process may be
    // terminated before its finally block runs, so scope the child's temp directory too.
    private sealed class FrameDirectory : IDisposable
    {
        private readonly DirectoryInfo directory = Directory.CreateTempSubdirectory("rh-scan-frames-");
        internal void Apply(ProcessStartInfo start)
        {
            foreach (var key in new[] { "TMPDIR", "TMP", "TEMP" }) start.Environment[key]=directory.FullName;
        }
        public void Dispose()
        {
            for (var i=0; i<5; ++i)
            {
                try { directory.Delete(true); return; }
                catch (DirectoryNotFoundException) { return; }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Thread.Sleep(100*(i+1)); }
            }
        }
    }
    internal bool CanEvaluate => Environment.GetEnvironmentVariable("RHARNESS_DISCOVERY_MODEL_DISABLED") != "1"
        && Selected?.provider is not (null or "codex" or "cursor" or "antigravity" or "human");

    internal async Task<JsonElement> Evaluate(string systemPrompt, object input, CancellationToken cancel, string[]? images = null)
    {
        if (Environment.GetEnvironmentVariable("RHARNESS_DISCOVERY_MODEL_DISABLED") == "1")
            throw new InvalidOperationException("Live model drivers disabled");
        var selected = Selected ?? throw new InvalidOperationException("Configure an evaluation model on this node");
        if (selected.provider is "codex" or "cursor" or "antigravity" or "human") throw new InvalidOperationException("A tool-free evaluation model is required");
        LastModel = selected;
        var prompt = JsonSerializer.Serialize(input);
        if (images != null && (images.Length > 5 || images.Any(i => i.Length is < 20 or > 160_000 || !i.StartsWith("/9j/"))))
            throw new InvalidDataException("Invalid observation frames");
        string result;
        if (selected.provider == "ollama-local")
        {
            var endpoint = (Environment.GetEnvironmentVariable("RHARNESS_OLLAMA_URL") ?? "http://127.0.0.1:11434").TrimEnd('/') + "/api/chat";
            using var reply = await Client.PostAsJsonAsync(endpoint, new
            {
                model = selected.model,
                stream = false,
                messages = new object[]{
                new {role="system",content=systemPrompt}, images == null ? (object)new {role="user",content=prompt} : new {role="user",content=prompt,images}}
            }, cancel);
            reply.EnsureSuccessStatusCode();
            var response = await reply.Content.ReadFromJsonAsync<JsonElement>(cancel);
            var message = response.Field("message");
            if (message.Field("tool_calls") is { ValueKind: JsonValueKind.Array } tools && tools.GetArrayLength() > 0)
                throw new InvalidDataException("The evaluation model requested tools");
            result = message.Text("content") ?? throw new InvalidDataException("Missing model response");
        }
        else
        {
            var script = Environment.GetEnvironmentVariable("RHARNESS_DISCOVERY_DRIVER") ?? Path.Combine(AppContext.BaseDirectory, "drivers", "evaluate.mjs");
            if (!File.Exists(script)) throw new FileNotFoundException("Missing DSH model adapter");
            var start = new ProcessStartInfo("node")
            {
                WorkingDirectory = stateDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                StandardInputEncoding = new System.Text.UTF8Encoding(false),
                StandardOutputEncoding = System.Text.Encoding.UTF8,
                RedirectStandardError = true
            };
            start.ArgumentList.Add(script);
            using var frames = images is { Length: >0 } ? new FrameDirectory() : null;
            frames?.Apply(start);
            using var child = Process.Start(start) ?? throw new IOException("Could not start the DSH driver");
            // Closing the parent's pipe also cancels a driver if this plugin process exits unexpectedly.
            using var stop = cancel.Register(() => { try { if (!child.HasExited) child.Kill(entireProcessTree: true); } catch (InvalidOperationException) { } });
            try
            {
                var drainErrors = child.StandardError.BaseStream.CopyToAsync(Stream.Null, cancel);
                await child.StandardInput.WriteLineAsync(JsonSerializer.Serialize(new { selected.provider, selected.model, selected.reasoningEffort, systemPrompt, prompt, images }));
                await child.StandardInput.FlushAsync(cancel);
                string? answer = null;
                while (await child.StandardOutput.ReadLineAsync(cancel) is { } line)
                    if (line.StartsWith("RHARNESS_RESULT ", StringComparison.Ordinal) && line.Length <= 80_000)
                        answer = JsonSerializer.Deserialize<string>(line["RHARNESS_RESULT ".Length..]);
                await Task.WhenAll(drainErrors, child.WaitForExitAsync(cancel));
                if (child.ExitCode != 0 || answer == null) throw new IOException("The configured DSH driver could not complete");
                result = answer;
            }
            finally { if (!child.HasExited) child.Kill(entireProcessTree: true); }
        }
        if (result.Length > 12_000) throw new InvalidDataException("Oversized discovery response");
        var unfenced = Regex.Replace(result.Trim(), @"^\x60{3}(?:json)?\s*|\s*\x60{3}$", "", RegexOptions.IgnoreCase);
        using var doc = JsonDocument.Parse(unfenced);
        return doc.RootElement.Clone();
    }

    internal bool PluginEnabled(string id) => !(store.Get("plugin-registry-state")?["disabledPlugins"] as JsonArray ?? [])
        .Any(v => (string?)v == id);
    internal async Task<List<SearchHit>> Search(string query, CancellationToken cancel)
    {
        if (!PluginEnabled("dsh-web-research")) throw new InvalidOperationException("Web research is disabled");
        var settings = store.Get("plugin-custom-config:dsh-web-research");
        var tavily = (string?)settings?["tavilyApiKey"] ?? Environment.GetEnvironmentVariable("TAVILY_API_KEY");
        var searx = (string?)settings?["searxngUrl"] ?? Environment.GetEnvironmentVariable("SEARXNG_URL");
        foreach (var engine in new[] { "tavily", "searxng", "duckduckgo" })
        {
            cancel.ThrowIfCancellationRequested();
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
            timeout.CancelAfter(TimeSpan.FromSeconds(12));
            try
            {
                if (engine == "duckduckgo")
                {
                    using var request = new HttpRequestMessage(HttpMethod.Get, "https://html.duckduckgo.com/html/?q=" + Uri.EscapeDataString(query));
                    request.Headers.UserAgent.ParseAdd("Mozilla/5.0");
                    using var result = await Client.SendAsync(request, timeout.Token);
                    result.EnsureSuccessStatusCode();
                    var html = await result.Content.ReadAsStringAsync(timeout.Token);
                    return DuckResults(html).Take(6).ToList();
                }
                if (engine == "tavily" && string.IsNullOrWhiteSpace(tavily) || engine == "searxng" && string.IsNullOrWhiteSpace(searx)) continue;
                using var reply = engine == "tavily" ? await Client.PostAsJsonAsync("https://api.tavily.com/search", new
                {
                    api_key = tavily,
                    query,
                    max_results = 6,
                    include_answer = false,
                    topic = "general",
                    time_range = "week",
                    include_published_date = true
                }, timeout.Token)
                    : await Client.GetAsync(searx!.TrimEnd('/') + "/search?q=" + Uri.EscapeDataString(query) + "&format=json", timeout.Token);
                reply.EnsureSuccessStatusCode();
                var rows = (await reply.Content.ReadFromJsonAsync<JsonElement>(timeout.Token)).Field("results");
                if (rows.ValueKind == JsonValueKind.Array && rows.GetArrayLength() > 0) return rows.EnumerateArray().Take(6)
                    .Select(r => new SearchHit(r.Text("title") ?? "", r.Text("url") ?? "", r.Text("content") ?? "", r.Text("published_date") ?? r.Text("publishedDate"))).ToList();
            }
            catch (Exception e) when (engine != "duckduckgo" && !cancel.IsCancellationRequested &&
                e is HttpRequestException or OperationCanceledException or JsonException or UriFormatException)
            { }
        }
        return [];
    }
    private static IEnumerable<SearchHit> DuckResults(string html)
    {
        const string pattern = """<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>(.*?)</a>""";
        var matches = Regex.Matches(html, pattern, RegexOptions.IgnoreCase | RegexOptions.Singleline, TimeSpan.FromSeconds(1));
        for (int index = 0; index < matches.Count; index++)
        {
            var m = matches[index];
            var href = WebUtility.HtmlDecode(m.Groups[1].Value);
            if (href.StartsWith("//")) href = "https:" + href;
            if (!Uri.TryCreate(href, UriKind.Absolute, out var uri)) continue;
            var target = HttpUtility.ParseQueryString(uri.Query)["uddg"] ?? href;
            var end = index + 1 < matches.Count ? matches[index + 1].Index : html.Length;
            var body = html.Substring(m.Index + m.Length, Math.Min(2500, end - m.Index - m.Length));
            var snippet = Regex.Match(body, """<(?:a|div)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>(.*?)</(?:a|div)>""",
                RegexOptions.IgnoreCase | RegexOptions.Singleline, TimeSpan.FromSeconds(1));
            static string Plain(string s) => WebUtility.HtmlDecode(Regex.Replace(s, "<[^>]+>", ""));
            yield return new(Plain(m.Groups[2].Value), target, Plain(snippet.Groups[1].Value), null);
        }
    }
}
internal record SearchHit(string title, string url, string snippet, string? publishedAt);
