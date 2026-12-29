using System.Net.WebSockets;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

internal record Caption(string text,int second);
internal record SocialCard(string url, string title, string author, string excerpt, string? cover = null, Caption[]? cues = null, string? thumbnail = null);
internal record VideoFrame(string image,int second);
internal record ReviewPosition(int second,int[] previous);
internal record AudioSample(string webm,int second);
internal record VideoSample(VideoFrame[] frames,AudioSample? speech);
internal record CoverSheet(string image,int[] indices);
internal record PageResult(string State, List<SocialCard> Cards, VideoSample? Sample = null, CoverSheet[]? Sheets = null);

// A short-lived connection to a user-selected, local Chromium debug port. Never enumerate other tabs or cookies.
internal sealed class BrowserReader : IDisposable
{
    private static readonly HttpClient Local = new(new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false })
        { MaxResponseContentBufferSize = 65536, Timeout = TimeSpan.FromSeconds(3) };
    private static readonly Lazy<string> Extract = new(() =>
    {
        using var reader = new StreamReader(typeof(BrowserReader).Assembly.GetManifestResourceStream("Social.cards.js")!);
        return reader.ReadToEnd();
    });
    private readonly ClientWebSocket socket = new();
    private static readonly Lazy<string> Covers = new(() =>
    {
        using var reader = new StreamReader(typeof(BrowserReader).Assembly.GetManifestResourceStream("Social.covers.js")!);
        return reader.ReadToEnd();
    });
    private static readonly Lazy<string> Sample = new(() =>
    {
        using var reader = new StreamReader(typeof(BrowserReader).Assembly.GetManifestResourceStream("Social.sample.js")!);
        return reader.ReadToEnd();
    });
    private int sequence;
    public void Dispose() => socket.Dispose();

    private async Task<JsonElement> Call(string method, object args, CancellationToken token, string? session = null)
    {
        int id = ++sequence;
        var message = new JsonObject { ["id"] = id, ["method"] = method, ["params"] = JsonSerializer.SerializeToNode(args) };
        if (session != null) message["sessionId"] = session;
        await socket.SendAsync(JsonSerializer.SerializeToUtf8Bytes(message).AsMemory(), WebSocketMessageType.Text, true, token);
        var bytes = new byte[16384];
        while (true)
        {
            using var frame = new MemoryStream();
            ValueWebSocketReceiveResult read;
            do
            {
                read = await socket.ReceiveAsync(bytes.AsMemory(), token);
                if (read.MessageType != WebSocketMessageType.Text || frame.Length + read.Count > 1024 * 1024) throw new IOException();
                frame.Write(bytes, 0, read.Count);
            } while (!read.EndOfMessage);
            using var doc = JsonDocument.Parse(frame.GetBuffer().AsMemory(0, (int)frame.Length));
            var reply = doc.RootElement;
            if (!reply.TryGetProperty("id", out var request) || request.GetInt32() != id) continue;
            if (!reply.TryGetProperty("result", out var result)) throw new IOException("Browser command unavailable");
            return result.Clone();
        }
    }

    internal static async Task<Uri?> DebuggerEndpoint(int port,CancellationToken token)
    {
        try
        {
            var version = await Local.GetFromJsonAsync<JsonElement>($"http://127.0.0.1:{port}/json/version", token);
            return Uri.TryCreate(version.Text("webSocketDebuggerUrl"), UriKind.Absolute, out var ws) &&
                ws.Scheme == "ws" && ws.Host == "127.0.0.1" && ws.Port == port && ws.UserInfo == "" &&
                ws.AbsolutePath.StartsWith("/devtools/browser/",StringComparison.Ordinal) ? ws : null;
        }
        catch (Exception ex) when (!token.IsCancellationRequested && ex is HttpRequestException or TaskCanceledException or JsonException or InvalidOperationException)
        { return null; }
    }

    // Called only with the exact endpoint from our own newly launched browser, never a configured port.
    internal static async Task CloseOwned(Uri socketUri)
    {
        using var browser = new BrowserReader();
        using var end = new CancellationTokenSource(TimeSpan.FromMilliseconds(1200));
        browser.socket.Options.Proxy = null;
        await browser.socket.ConnectAsync(socketUri, end.Token);
        await browser.Call("Browser.close", new { }, end.Token);
    }

    internal async Task<PageResult> Read(SocialSite site, string mode, string url, int port, bool guest, CancellationToken cancel,
        bool audio = false, Uri? ownedEndpoint = null, SocialCard[]? covers = null, int[]? seekSeconds = null, ReviewPosition? reviewAt = null)
    {
        if (guest && mode == "following") return new("login", []);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        // Allow for cold navigation before the isolated world can inspect a public search.
        bool ownedFeed=ownedEndpoint!=null && url==site.Home && mode is "observe" or "recommend";
        timeout.CancelAfter(TimeSpan.FromSeconds(mode switch {
            _ when ownedFeed => 45, "media" => 42, "observe" or "search" or "inspect" => 20, _ => 12 }));
        var token = timeout.Token;
        var endpoint = "http://127.0.0.1:" + port;
        string? target = null, context = null;
        var error = "offline";
        try
        {
            var ws = await DebuggerEndpoint(port, token);
            if (ws == null || (ownedEndpoint != null && ownedEndpoint != ws)) return new("offline", []);
            socket.Options.Proxy = null;
            await socket.ConnectAsync(ws, token);
            error = "browser";
            if (guest) context = (await Call("Target.createBrowserContext", new { disposeOnDetach = true }, token)).GetProperty("browserContextId").GetString()!;
            // Allow the feed or player to render in the dedicated headless profile.
            // Never take focus from a manually connected browser.
            var options = new JsonObject { ["url"] = "about:blank", ["background"] = !(ownedFeed || ownedEndpoint != null && mode=="media") };
            if (context != null) options["browserContextId"] = context;
            target = (await Call("Target.createTarget", options, token)).GetProperty("targetId").GetString()!;
            var session = (await Call("Target.attachToTarget", new { targetId = target, flatten = true }, token)).GetProperty("sessionId").GetString()!;
            // Compose only the already filtered candidates. The blank target has no site script,
            // no model prompt and no account data. Never navigate to a supplied image URL.
            if (covers != null)
            {
                var inputs=covers.Take(30).Select((c,index)=>new {index,c.thumbnail,c.cover});
                var expression="("+Covers.Value+")("+JsonSerializer.Serialize(inputs)+")";
                var eval=await Call("Runtime.evaluate",new {expression,awaitPromise=true,returnByValue=true},token,session);
                var sheets=eval.Field("result").Field("value").Deserialize<CoverSheet[]>();
                return new("ok", [], Sheets:sheets);
            }
            var nav = await Call("Page.navigate", new { url }, token, session);
            if (nav.Text("errorText") != null) return new("network", []);
            var frameId = nav.GetProperty("frameId").GetString();
            var cards = new Dictionary<string, SocialCard>();
            error = "unknown";
            int guestPrompts = 0;
            for (int attempt = 0; attempt < (mode=="media" ? 20 : 12); attempt++)
            {
                await Task.Delay(cards.Count > 0 ? 850 : 550, token);
                try
                {
                    var world = await Call("Page.createIsolatedWorld", new { frameId, worldName = "RHarness cards" }, token, session);
                    var expression = "(" + Extract.Value + ")\n(..."+ JsonSerializer.Serialize(new object[] {site.Id, mode, url, cards.Count == 0}) + ")";
                    var eval = await Call("Runtime.evaluate", new { expression, contextId = world.GetProperty("executionContextId").GetInt32(),
                        returnByValue = true }, token, session);
                    var page = eval.Field("result").Field("value");
                    var state = page.Text("state") ?? "unknown";
                    if (state is "verify" or "login" or "redirect" or "empty") return new(state, []);
                    if (mode=="media" && state=="waitingForPlayer")
                    {
                        // Re-read the access state while the player loads. Browser-side
                        // timers may be throttled, and sign-in prompts can arrive late.
                        error = "playerUnavailable";
                        continue;
                    }
                    // A guest banner can coexist with a loading public feed. Wait for cards before suggesting sign-in.
                    guestPrompts = state == "guest" ? guestPrompts + 1 : 0;
                    if (guestPrompts >= 5 && cards.Count == 0) return new("guest", []);
                    if (state != "ok") continue;
                    if (mode == "media")
                    {
                        var sample = await Call("Runtime.evaluate", new {
                            expression = "(" + Sample.Value + ")(..." + JsonSerializer.Serialize(new object?[]{url,audio,seekSeconds,reviewAt}) + ")",
                            contextId = world.GetProperty("executionContextId").GetInt32(), awaitPromise = true, returnByValue = true
                        }, token, session);
                        var payload = sample.Field("result").Field("value");
                        if (payload.ValueKind!=JsonValueKind.Object) return new("unknown", []);
                        var result=payload.Deserialize<VideoSample>();
                        if (result?.frames is not {Length: >0} && result?.speech==null) return new("playerUnavailable", []);
                        return new("ok", [], result);
                    }
                    bool second = cards.Count > 0;
                    foreach (var item in page.GetProperty("items").EnumerateArray().Take(30))
                    {
                        var card = item.Deserialize<SocialCard>();
                        if (card == null) continue;
                        if (mode == "inspect" || !cards.TryGetValue(card.url,out var previous)) cards[card.url] = card;
                        else if(previous.thumbnail==null && card.thumbnail!=null || previous.cover==null && card.cover!=null)
                            cards[card.url]=previous with {thumbnail=previous.thumbnail??card.thumbnail,cover=previous.cover??card.cover};
                    }
                    if (mode == "detail" || second || cards.Count >= 30) return new("ok", cards.Values.Take(30).ToList());
                }
                catch (IOException) when (socket.State == WebSocketState.Open) { /* Navigation replaced the frame. */ }
            }
            return cards.Count > 0 ? new("ok", cards.Values.ToList()) : new("unknown", []);
        }
        catch (Exception ex) when (!cancel.IsCancellationRequested && ex is not OutOfMemoryException)
        { return new(timeout.IsCancellationRequested ? "timeout" : error, []); }
        finally
        {
            if (target != null)
            {
                using var cleanup = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                try { await Call("Target.closeTarget", new { targetId = target }, cleanup.Token); }
                catch
                {
                    try { using var reply = await Local.GetAsync(endpoint + "/json/close/" + Uri.EscapeDataString(target), cleanup.Token); }
                    catch { /* Connection was closed. Guest contexts are disposed on detach. */ }
                }
            }
        }
    }
}
