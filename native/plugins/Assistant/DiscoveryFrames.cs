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
    internal static string? Key(JsonObject card, long? run = null)
    {
        if ((string?)card["proof"] != "frame" || (int?)card["second"] is not int second || second < 0) return null;
        // Repeated visits to the same second must not alias a cached historical shot.
        run ??= (long?)card["frameRevision"];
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

    internal static string Image(NodeStore.Records? records, string? key)
    {
        if (key?.Length != 64 || records?.Get(Index)?[key] == null || records.Get(Prefix + key) is not JsonValue image)
            throw new InputError("截图不存在或已过期",404);
        return (string)image!;
    }

    internal static object Read(NodeStore.Records? records, string? key) => new { id=key, image=Image(records,key) };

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

    internal static bool Recoverable(JsonObject card) =>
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
    private object Recapture(JsonElement body, bool review=false)
    {
        RequireOwner();
        if (body.Text("ticket") is {} ticket)
            return capture is {} last && last.ticket == ticket ? last : throw new InputError("截图任务已过期",404);
        if (retiring) throw new InputError("Plugin is reloading",409);
        var key = body.Text("id") ?? "";
        var cfg = settings.Load();
        var revision = DiscoveryConfiguration.Revision(cfg);
        var options = cfg["social"]!["bilibili"]!;
        var video=review && body.Text("scope")=="video";
        if ((!review || video) && (bool?)options["details"] != true) throw new InputError("请先允许打开 B 站详情",403);
        JsonObject? Candidate(JsonNode? state) => (state?["candidates"] as JsonArray)?.OfType<JsonObject>()
            .FirstOrDefault(c=>DiscoveryFrames.Key(c)==key);
        VideoFrame? cached=null;
        JsonObject? task=null;
        var lease = Guid.NewGuid().ToString("N");
        bool Allowed(NodeStore.Records r) => Owns(r) && !Disabled(r,"dsh-browser-bridge") &&
            (bool?)r.Get("browser-input-paused") != true && DiscoveryConfiguration.Revision(settings.Load()) == revision;
        var card = store.Atomic(r=>{
            if (!Allowed(r) || LeaseActive(r.Get(LeaseKey))) throw new InputError("浏览器已暂停、执行节点忙或配置已变更",409);
            var pick = (review ? Candidate(r.Get(StateKey)) : DiscoveryFrames.Missing(r,key,StateKey))
                ?? throw new InputError("请从当前列表选择相应的截图任务",404);
            if (review)
            {
                if (video && !DiscoveryFrames.Recoverable(pick)) throw new InputError("请选择可补帧的已存入视频",400);
                cached=new VideoFrame(DiscoveryFrames.Image(r,key),(int)pick["second"]!);
                task=cfg["tasks"]!.AsArray().OfType<JsonObject>().FirstOrDefault(t=>
                    (string?)t["id"]==(string?)pick["taskId"] && (string?)t["depth"]=="av" &&
                    (string?)t["platform"]==(string?)pick["platform"])
                    ?? throw new InputError("原视听任务已删除或变更",409);
            }
            r.Set(LeaseKey,new JsonObject { ["id"]=lease, ["until"]=Now+(video?230_000:review?110_000:50_000) });
            return pick;
        });
        // Only an explicit video review can open the page. Preserve the original
        // run, subscription schedule, feedback and notification identifiers.
        async Task<string> Recheck(JsonObject goal,VideoFrame frame)
        {
            using var timer=new CancellationTokenSource(TimeSpan.FromSeconds(video?210:90));
            bool Valid()=>store.Read(r=>r!=null && Allowed(r) && (string?)r.Get(LeaseKey)?["id"]==lease);
            var retried=false;
            var drivers=new DiscoveryDrivers(store,dir,(string)cfg["evaluator"]!,DiscoveryModels.Fixed(cfg));
            var excluded=cfg["exclude"]!.AsArray().Select(x=>(string)x!).ToArray();
            async Task<JsonElement> Ask(string prompt,object input,string[] images)
            {
                if(!Valid())throw new InputError("任务或执行节点已更改",409);
                try { return await drivers.Evaluate(prompt,input,timer.Token,images); }
                catch (JsonException) when (!retried && !timer.IsCancellationRequested && Valid())
                {
                    retried=true;
                    return await drivers.Evaluate(prompt+"\nReturn valid JSON only. Start with { and end with }.",input,timer.Token,images);
                }
            }
            bool Blocked(string text)=>NewsScan.IsSensitive(text)||excluded.Any(t=>text.Contains(t,StringComparison.OrdinalIgnoreCase));
            var frames=new[]{frame};
            if(video)
            {
                using var browser=new DiscoveryBrowser();
                var previous=(card["videoReview"]?["seconds"] as JsonArray ?? []).Select(s=>(int)s!).Take(5).ToList();
                if ((int?)card["videoReview"]?["from"] is int original) previous.Add(original);
                var page=await browser.Read(SocialSite.All.Single(s=>s.Id=="bilibili"),"media",
                    (string)card["sources"]![0]!,options,timer.Token,reviewAt:new(frame.second,previous.ToArray()));
                if(page.State!="ok")return page.State;
                frames=(page.Sample?.frames??[]).Where(f=>f.second>=0 && f.second!=frame.second &&
                    f.image.Length is >=20 and <=160000 && f.image.StartsWith("/9j/") && f.image!=frame.image)
                    .DistinctBy(f=>f.second).DistinctBy(f=>f.image).Take(5).ToArray();
                if(frames.Length==0)return "playerUnavailable";
            }
            var checks=new List<VisualReview.Verdict>();
            VideoFrame? confirmed=null;
            foreach(var candidate in await VisualReview.Nominate(goal,frames,Ask))
            {
                var verdict=await VisualReview.Check(goal,candidate,Ask,Blocked);
                checks.Add(verdict);
                if(verdict.strength!="clear")continue;
                confirmed=candidate;
                break;
            }
            var check=checks.Last();
            var outcome=confirmed!=null?"clear":checks.Any(x=>x.strength=="possible")?"possible":"unconfirmed";
            var stamp=Now;
            void Apply(JsonObject current)
            {
                if(video)
                {
                    current["videoReview"]=JsonSerializer.SerializeToNode(new {
                        at=stamp,from=frame.second,seconds=frames.Select(f=>f.second),checks,outcome });
                    // A sparse rescan cannot disprove an earlier positive. Never
                    // pair an inconclusive description with a different image.
                    if(confirmed==null)return;
                    current["second"]=confirmed.second;
                    current["frameRevision"]=stamp;
                }
                current["strength"]=check.strength;
                current["reason"]=check.reason;
                current["excerpt"]=check.observation;
                current["nextStep"]=TimeSpan.FromSeconds(check.second).ToString(@"hh\:mm\:ss")+" · "+check.observation;
            }
            return store.Atomic(r=>{
                var state=r.Get(StateKey);
                if ((string?)r.Get(LeaseKey)?["id"]!=lease || !Allowed(r) || Candidate(state) is not {} current)
                    return "paused";
                Apply(current);
                if (video && confirmed!=null && !DiscoveryFrames.Save(r,current,confirmed.image,false))
                    throw new InvalidDataException("Could not save the reviewed screenshot");
                r.Set(StateKey,state!);
                var feedback=r.Get(DiscoveryFeedback.Key);
                if (feedback?[(string)current["id"]!]?["card"] is JsonObject saved && DiscoveryFrames.Key(saved)==key)
                {
                    Apply(saved);
                    r.Set(DiscoveryFeedback.Key,feedback);
                }
                return "ok";
            });
        }
        var job = new Capture(Guid.NewGuid().ToString("N"),true);
        capture = job;
        Interlocked.Increment(ref activeJobs);
        _ = Task.Run(async () => {
            var status = review?"modelFailed":"browser";
            try
            {
                if (review)
                {
                    status=await Recheck(task!,cached!);
                    return;
                }
                using var browser = new DiscoveryBrowser();
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(36));
                int second = (int)card["second"]!;
                var page = await browser.Read(SocialSite.All.Single(s=>s.Id=="bilibili"),"media",
                    (string)card["sources"]![0]!,options,timeout.Token,seekSeconds:[second]);
                status = page.State;
                if (status=="ok")
                {
                    var frame = page.Sample?.frames.FirstOrDefault(f=>f.second==second);
                    status = frame == null ? "playerUnavailable" : store.Atomic(r=>
                        (string?)r.Get(LeaseKey)?["id"]==lease && Allowed(r) &&
                        DiscoveryFrames.Save(r,card,frame.image,true)) ? "ok" : "paused";
                }
            }
            catch (InputError) { status="paused"; }
            catch (OperationCanceledException) { status="timeout"; }
            catch (Exception e) when (e is not OutOfMemoryException) { status=review?"modelFailed":"browser"; }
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
