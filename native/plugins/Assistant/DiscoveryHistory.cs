using System.Text.Json.Nodes;

// The index contains only summaries. Fetch one run explicitly, never ship the archive
// on every status poll. The execution lease owns progress across gateway processes.
internal sealed class DiscoveryHistory(DateTimeOffset start, bool manual, Action<DiscoveryHistory> flush)
{
    private const string Index = "discovery-history-v1", Prefix = Index + "/";
    private const int Limit = 30;
    private readonly string id = Guid.NewGuid().ToString("N");
    private readonly JsonArray steps = new(), rows = new();
    private readonly Dictionary<string, JsonObject> cards = new();
    private readonly Dictionary<string, string> matchedFrames = new();
    internal void RememberFrame(string url,string image) => matchedFrames[url]=image;
    internal JsonObject Data { get; } = new() { ["startedAt"]=start.ToUnixTimeMilliseconds(), ["manual"]=manual };
    private static long Now => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    private static string? Text(string? s, int max)
    {
        if (string.IsNullOrWhiteSpace(s) || NewsScan.IsSensitive(s)) return null;
        return s.Length<=max ? s : s[..(char.IsHighSurrogate(s[max-1]) ? max-1 : max)];
    }
    internal void Begin(JsonObject? task = null)
    {
        Data["id"]=id;
        Data["items"]=rows;
        Data["steps"]=steps;
        if (task!=null)
        {
            Data["label"]=Text((string?)task["value"],80);
            if(task["channels"] is JsonArray {Count:1} sources && (string?)sources[0]=="recommend") Data["feed"]=true;
            foreach(var k in new[]{"platform","limit","depth","taskId","visualTarget"})
                Data[k]=task[k=="taskId"?"id":k]?.DeepClone();
        }
        Stage("plan");
    }

    private void Stamp(string stage)
    {
        var now=Now;
        if (steps.LastOrDefault() is JsonObject previous) previous["until"]=now;
        steps.Add(new JsonObject{["key"]=stage,["at"]=now});
    }
    internal void Stage(string stage)
    {
        Stamp(stage);
        flush(this);
    }
    internal JsonObject Add(string url,string title,string author,string excerpt,string source,string? thumbnail=null)
    {
        if(cards.TryGetValue(url,out var existing))return existing;
        var row=new JsonObject {["title"]=Text(title,180),["author"]=Text(author,60),
            ["source"]=source,["excerpt"]=Text(excerpt,240),["at"]=Now};
        // Social cards have canonical public links. Never retain a query string from a news search.
        if (Uri.TryCreate(url,UriKind.Absolute,out var uri) && uri.Scheme=="https" && uri.UserInfo=="" && uri.Query=="")
            row["url"]=uri.GetLeftPart(UriPartial.Path);
        if(thumbnail is { Length: <=512 } && Uri.TryCreate(thumbnail,UriKind.Absolute,out var image) &&
            image.Scheme=="https" && image.IsDefaultPort && image.UserInfo=="" && image.Query=="" && image.Fragment=="" &&
            ((image.Host is "i0.hdslb.com" or "i1.hdslb.com" or "i2.hdslb.com") && image.AbsolutePath.StartsWith("/bfs/") ||
                image.Host.EndsWith(".xhscdn.com",StringComparison.Ordinal)))
            row["thumbnail"]=image.AbsoluteUri;
        cards[url]=row;
        rows.Add(row);
        return row;
    }
    internal JsonObject? Find(string url) => cards.GetValueOrDefault(url);
    internal void Update(string url,Action<JsonObject> change)
    {
        if(Find(url) is {} row)change(row);
    }
    internal void Detail(string url,string? text,string state)
    {
        Update(url,row=>{
            row["detail"]=state;
            if(Text(text,320) is {} excerpt)row["excerpt"]=excerpt;
        });
    }
    internal void Skip(string reason) => Data[reason]=((int?)Data[reason]??0)+1;
    internal void Result(JsonObject report)
    {
        if ((string?)report["status"]=="timeout" && (string?)report["stage"]=="verifyFrame")
            foreach(var row in rows.OfType<JsonObject>().Where(r=>r["judged"]!=null && r["outcome"]==null && r["matched"]==null))
                row["outcome"]="reviewTimeout";
        if(report["status"]?.GetValue<string>()=="unverified")
            foreach(var row in rows.OfType<JsonObject>().Where(r=>r["judged"]!=null && r["outcome"]==null && r["matched"]==null))
                row["outcome"]="unverified";
        foreach(var k in new[]{"status","query","modelUsed","rejection","sampledFrames","frames","covers","formatRetry","nextAt","stage","visionUnavailable","mediaError",
            "frameChecks","clear","possible","unconfirmed","extraFrames"})
            if(report[k]!=null)Data[k]=report[k]!.DeepClone();
    }

    internal void Finish(NodeStore.Records records,JsonObject next,HashSet<string> emitted, bool notify)
    {
        Stamp("store");
        int stored=0, notices=0;
        foreach(var item in next["candidates"]!.AsArray().OfType<JsonObject>())
        {
            if(!DateTimeOffset.TryParse((string?)item["firstSeenAt"],out var time) ||
                time.ToUnixTimeMilliseconds()!=start.ToUnixTimeMilliseconds() ||
                (string?)item["sources"]?[0] is not {} url || Find(url) is not {} row) continue;
            row["matched"]=true;
            row["stored"]=true;
            if (matchedFrames.TryGetValue(url,out var image)) DiscoveryFrames.Save(records,item,image,false);
            stored++;
            if (emitted.Contains((string)item["id"]!)) {row["notice"]=true;notices++;}
            foreach (var k in new[]{"reason","proof","second","excerpt"})
                if(item[k]!=null)row[k]=item[k]!.DeepClone();
        }
        Stamp("notify");
        Data["notify"]=notify;
        Data["stored"]=stored;
        Data["notices"]=notices;
        if(Data["status"]==null)
        {
            var sources=new JsonArray();
            foreach(var report in (next["reports"] as JsonArray ?? []).OfType<JsonObject>())
                if ((string?)report["mode"]!="observe")sources.Add(report.DeepClone());
            Data["sources"]=sources;
            var failed=sources.Any(s=>(string?)s?["status"] is not ("ok" or "empty" or "noTasks" or "noTopics"));
            Data["status"]=next["limited"]?.GetValue<bool>()==true?"limited":next["error"]!=null || failed?"partial":stored>0?"ok":"noMatch";
        }
        Data["nextAt"]??=next["nextAt"]?.DeepClone();
        Data["endedAt"]=Now;
        steps.Last()!["until"]=Now;
    }

    // Retain the last pre-upgrade summary without reconstructing rejected items or stage times.
    internal static JsonObject? Previous(JsonObject? state)
    {
        var report=(state?["reports"] as JsonArray)?.OfType<JsonObject>().Where(r=>(string?)r["mode"]=="observe")
            .OrderByDescending(r=>(long?)r["checkedAt"]).FirstOrDefault();
        if (report?["checkedAt"]==null)return null;
        var at=(long)report["checkedAt"]!;
        var items=new JsonArray();
        foreach(var item in (state!["candidates"] as JsonArray ?? []).OfType<JsonObject>())
        {
            if((string?)item["taskId"]!=(string?)report["taskId"] ||
                !DateTimeOffset.TryParse((string?)item["firstSeenAt"],out var time) || time.ToUnixTimeMilliseconds()!=at)continue;
            var row=new JsonObject{["stored"]=true,["matched"]=true,["url"]=item["sources"]?[0]?.DeepClone()};
            foreach(var k in new[]{"title","author","excerpt","reason","proof","second"})row[k]=item[k]?.DeepClone();
            items.Add(row);
        }
        return new JsonObject{["id"]="previous",["startedAt"]=at,["legacy"]=report.DeepClone(),
            ["platform"]=report["platform"]?.DeepClone(),["status"]=report["status"]?.DeepClone(),["items"]=items};
    }
    private static JsonObject Summary(JsonObject run)
    {
        var summary=new JsonObject();
        foreach(var k in new[]{"id","label","startedAt","endedAt","status","stage","platform","stored"})
            if(run[k]!=null)summary[k]=run[k]!.DeepClone();
        return summary;
    }
    internal void Save(NodeStore.Records records,JsonObject? previous=null)
    {
        var index=records.Get(Index) as JsonArray ?? new();
        if(index.Count==0 && Previous(previous) is {} old)
        {
            index.Add(Summary(old));
            records.Set(Prefix+"previous",old);
        }
        if((string?)index.FirstOrDefault()?["id"]==id)index.RemoveAt(0);
        index.Insert(0,Summary(Data));
        while(index.Count>Limit)
        {
            records.Delete(Prefix+(string)index.Last()!["id"]!);
            index.RemoveAt(index.Count-1);
        }
        records.Set(Index,index);
        records.Set(Prefix+id,Data);
    }

    internal static object Read(NodeStore.Records? records,string? requested,JsonNode? lease,string stateKey)
    {
        var index=records?.Get(Index) as JsonArray ?? new();
        if(index.Count==0 && Previous(records?.Get(stateKey) as JsonObject) is {} old)
        {
            DiscoveryFrames.Decorate(records,old["items"] as JsonArray,(long?)old["startedAt"]);
            return new {runs=new[]{Summary(old)},run=old};
        }
        var latest=(string?)index.FirstOrDefault()?["id"];
        var selected=requested??latest;
        if(selected!=null && !index.Any(x=>(string?)x?["id"]==selected))
            throw new RHarness.PluginSdk.InputError("该轮记录已过期",404);
        var run=selected==null ? null : records?.Get(Prefix+selected);
        foreach (var row in index.OfType<JsonObject>())
        {
            if(row["endedAt"]!=null || (string?)row["id"]=="previous")continue;
            var state=(long?)lease?["until"]>Now && (string?)lease?["history"]==(string?)row["id"] ? "running" : "interrupted";
            row["status"]=state;
            if((string?)row["id"]==selected && run!=null)run["status"]=state;
        }
        DiscoveryFrames.Decorate(records,run?["items"] as JsonArray,(long?)run?["startedAt"]);
        return new {runs=index,run};
    }
}
