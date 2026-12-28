using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using RHarness.PluginSdk;

// Only the downscaled JPEG cited by a stored visual match can enter this cache.
// Status, history, feedback and notifications never carry the JPEG itself.
internal static class DiscoveryFrames
{
    private const string Index = "discovery-frames-v1", Prefix = Index + "/";
    private const int Limit = 200;
    private static string? Key(JsonObject card, long? run = null)
    {
        if ((string?)card["proof"] != "frame" || (int?)card["second"] is not int second || second < 0) return null;
        if (run == null && DateTimeOffset.TryParse((string?)card["firstSeenAt"],out var time)) run = time.ToUnixTimeMilliseconds();
        var url = (string?)card["url"] ?? (string?)card["sources"]?[0];
        if (url == null || run == null) return null;
        return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(FormattableString.Invariant($"{run}:{second}:{url}"))));
    }

    internal static bool Save(NodeStore.Records records, JsonObject card, string image, bool recovered)
    {
        if (Key(card) is not {} key || image.Length is < 20 or > 160000 || !image.StartsWith("/9j/")) return false;
        byte[] bytes;
        try { bytes = Convert.FromBase64String(image); } catch (FormatException) { return false; }
        if (bytes.Length < 10 || bytes[^2] != 0xff || bytes[^1] != 0xd9) return false;
        var index = records.Get(Index) as JsonObject ?? new();
        if (index.ContainsKey(key)) return true;
        index[key] = recovered ? "recovered" : "matched";
        records.Set(Prefix + key, JsonValue.Create(image)!);
        while (index.Count > Limit)
        {
            var oldest = index.First().Key;
            records.Delete(Prefix + oldest);
            index.Remove(oldest);
        }
        records.Set(Index,index);
        return true;
    }

    internal static object Read(NodeStore.Records? records, string? key)
    {
        if (key?.Length != 64 || records?.Get(Index)?[key] == null || records.Get(Prefix + key) is not JsonValue image)
            throw new InputError("截图不存在或已过期",404);
        return new { id=key, image };
    }

    internal static void Decorate(NodeStore.Records? records, JsonArray? cards, long? run = null)
    {
        if (cards == null) return;
        var index = records?.Get(Index);
        foreach (var card in cards.OfType<JsonObject>())
        {
            if (run != null && (bool?)card["stored"] != true || Key(card,run) is not {} key) continue;
            if (index?[key] is {} kind)
            {
                card["frameId"] = key;
                card["frameKind"] = kind.DeepClone();
            }
            else if (run == null && Recoverable(card)) card["captureId"] = key;
        }
    }

    private static bool Recoverable(JsonObject card) =>
        (string?)card["platform"] == "bilibili" && (string?)card["depth"] == "av" &&
        Regex.IsMatch((string?)card["sources"]?[0] ?? "", @"\Ahttps://www\.bilibili\.com/video/BV[A-Za-z0-9]{10}/?\z");

    internal static JsonObject? Missing(NodeStore.Records records, string key, string stateKey)
    {
        if (key.Length!=64 || records.Get(Index)?[key]!=null) return null;
        var current = records.Get(stateKey)?["candidates"] as JsonArray ?? [];
        var saved = (records.Get(DiscoveryFeedback.Key) as JsonObject ?? new())
            .Where(p=>(string?)p.Value?["action"]=="save").Select(p=>p.Value?["card"]);
        return current.Concat(saved).OfType<JsonObject>().FirstOrDefault(c=>Key(c)==key && Recoverable(c));
    }
}

internal sealed partial class Discovery
{
    private sealed record Capture(string ticket,bool running,string? status=null);
    private volatile Capture? capture;

    // Explicit recovery of a previously saved pick. Never accept a URL, seek position
    // or browser options from the caller, or silently reopen videos when reading picks.
    private object Recapture(JsonElement body)
    {
        RequireOwner();
        if (body.Text("ticket") is {} ticket)
            return capture is {} last && last.ticket == ticket ? last : throw new InputError("截图任务已过期",404);
        if (retiring) throw new InputError("Plugin is reloading",409);
        var key = body.Text("id") ?? "";
        var cfg = settings.Load();
        var revision = DiscoveryConfiguration.Revision(cfg);
        var options = cfg["social"]!["bilibili"]!;
        if ((bool?)options["details"] != true) throw new InputError("请先允许打开 B 站详情",403);
        var lease = Guid.NewGuid().ToString("N");
        bool Allowed(NodeStore.Records r) => Owns(r) && !Disabled(r,"dsh-browser-bridge") &&
            (bool?)r.Get("browser-input-paused") != true && DiscoveryConfiguration.Revision(settings.Load()) == revision;
        var card = store.Atomic(r=>{
            if (!Allowed(r) || LeaseActive(r.Get(LeaseKey))) throw new InputError("浏览器已暂停、执行节点忙或配置已变更",409);
            var pick = DiscoveryFrames.Missing(r,key,StateKey) ?? throw new InputError("请选择缺少截图的已存入视频",404);
            r.Set(LeaseKey,new JsonObject { ["id"]=lease, ["until"]=Now+50_000 });
            return pick;
        });
        var job = new Capture(Guid.NewGuid().ToString("N"),true);
        capture = job;
        Interlocked.Increment(ref activeJobs);
        _ = Task.Run(async () => {
            var status = "browser";
            try
            {
                using var browser = new DiscoveryBrowser();
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(36));
                int second = (int)card["second"]!;
                var page = await browser.Read(SocialSite.All.Single(s=>s.Id=="bilibili"),"media",
                    (string)card["sources"]![0]!,options,timeout.Token,seekSecond:second);
                status = page.State;
                if (status=="ok")
                {
                    var frame = page.Sample?.frames.FirstOrDefault(f=>f.second==second);
                    status = frame == null ? "playerUnavailable" : store.Atomic(r=>
                        (string?)r.Get(LeaseKey)?["id"]==lease && Allowed(r) &&
                        DiscoveryFrames.Save(r,card,frame.image,true)) ? "ok" : "paused";
                }
            }
            catch (OperationCanceledException) { status="timeout"; }
            catch (Exception e) when (e is not OutOfMemoryException) { status="browser"; }
            finally
            {
                try { store.Atomic(r=>{if((string?)r.Get(LeaseKey)?["id"]==lease)r.Delete(LeaseKey);return true;}); }
                finally
                {
                    if (capture?.ticket == job.ticket) capture = job with {running=false,status=status};
                    Interlocked.Decrement(ref activeJobs);
                }
            }
        });
        return job;
    }
}
