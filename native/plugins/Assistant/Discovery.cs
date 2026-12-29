using System.Text.Json;
using System.Text.Json.Nodes;
using RHarness.PluginSdk;

internal sealed partial class Discovery(string dir)
{
    private const string StateKey = "proactive-discovery-state-v2", LeaseKey = "proactive-discovery-run-v1";
    // Each phase has one deadline. Allow extra time for cancellation and the final
    // state transaction before another gateway can acquire the same lease.
    private static readonly TimeSpan PhaseLimit = TimeSpan.FromMinutes(4);
    private static long LeaseUntil => Now + (long)PhaseLimit.TotalMilliseconds + 30_000;
    private static long TrialUntil => LeaseUntil + 30_000;
    private readonly NodeStore store = new(dir);
    private readonly DiscoveryConfiguration settings = new(dir);
    private int activeJobs;
    private sealed record TrialResult(string Ticket,long Until,object Value);
    private volatile TrialResult? trial;
    private bool retiring;
    private DateTimeOffset nextTick;
    private static long Now => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    internal Dictionary<string, Func<JsonElement, object>> Methods() => new()
    {
        ["discovery.status"] = _ => { RequireOwner(); return Status(); },
        ["discovery.frame"] = request => store.Read(records => {
            if (!Owns(records)) throw new InputError("请在执行节点查看截图",409);
            return DiscoveryFrames.Read(records,request.Field("body").Text("id"));
        }),
        ["discovery.recapture"] = request => Recapture(request.Field("body")),
        ["discovery.recheck"] = request => Recapture(request.Field("body"),review:true),
        ["discovery.history"] = request =>
        {
            var selected=request.Field("body").Text("id");
            return store.Read(records=>{
                if (!Owns(records)) throw new InputError("请在执行节点查看发现过程",409);
                return DiscoveryHistory.Read(records,selected,records?.Get(LeaseKey),StateKey);
            });
        },
        ["discovery.settings"] = _ => { RequireOwner(); return settings.Snapshot(settings.Load(), store); },
        ["discovery.feedback"] = request => { RequireOwner(); return DiscoveryFeedback.Update(store, request.GetProperty("body")); },
        ["discovery.configure"] = request =>
        {
            RequireOwner();
            if (retiring) throw new InputError("Plugin is reloading", 409);
            var config = settings.Save(request.GetProperty("body"), store);
            nextTick = default;
            return settings.Snapshot(config, store);
        },
        ["discovery.inspect"] = request =>
        {
            RequireOwner();
            using var timeout = new CancellationTokenSource(TimeSpan.FromMilliseconds(5500));
            return TranscriptSources.Scan(request.GetProperty("body"), timeout.Token).Counts;
        },
        ["discovery.run"] = _ => { RequireOwner(); return new { running = Start(true) }; },
        ["discovery.preview"] = request => { RequireOwner(); return Preview(request.GetProperty("body")); },
        ["discovery.trial"] = request => { RequireOwner(); return Trial(request.GetProperty("body")); },
        ["directories.browse"] = request => LocalDirectories.Browse(request.GetProperty("query").GetString() ?? ""),
        ["lifecycle.tick"] = _ =>
        {
            if (!retiring && DateTimeOffset.UtcNow >= nextTick)
            {
                nextTick = DateTimeOffset.UtcNow.AddSeconds(15);
                Start(false);
            }
            return new { ok = true };
        },
        ["lifecycle.drain"] = _ => { retiring = true; return new { idle = Volatile.Read(ref activeJobs) == 0 }; }
    };

    // The Rust console and the web gateway can each start a scheduler. Gate both at the storage boundary.
    private static bool Owns(NodeStore.Records? records)
    {
        try
        {
            var members = GroupMembers.Verify(records?.Get("device-group-packet"), out var selection);
            if (selection == null) return members.Count < 2;
            var self = (string?)records?.Get("device-group-identity")?["deviceId"];
            return self != null && (string?)selection["tag"] == "主动发现" &&
                self == (string?)selection["deviceId"] && members.Any(m => (string?)m["deviceId"] == self);
        }
        catch (Exception e) when (e is not OutOfMemoryException) { return false; }
    }
    private void RequireOwner()
    {
        if (!store.Read(Owns)) throw new InputError("主动发现由其他节点管理，请使用 4318 网页面板。", 409);
    }
    private JsonObject Status()
    {
        var config = settings.Load();
        var (state, running, noticesAvailable) = store.Read(records => (
            records?.Get(StateKey) as JsonObject ?? new JsonObject(),
            LeaseActive(records?.Get(LeaseKey)), records == null || !Disabled(records, "dsh-clawfeed")));
        state.Remove("seen");
        state.Remove("completed");
        state.Remove("observations");
        state.Remove("inferred");
        state.Remove("cursor");
        state.Remove("feedback");
        DiscoveryFeedback.Decorate(store, state);
        store.Read(records => {
            DiscoveryFrames.Decorate(records,state["candidates"] as JsonArray);
            DiscoveryFrames.Decorate(records,state["saved"] as JsonArray);
            return true;
        });
        state["candidates"] ??= new JsonArray();
        var picks=state["candidates"]!.AsArray();
        var pending=new JsonArray();
        foreach(var card in picks.OfType<JsonObject>().Where(c=>(string?)c["strength"] is "possible" or "unconfirmed").ToArray())
        {
            picks.Remove(card);
            pending.Add(card);
        }
        state["pendingReview"]=pending;
        state["videoReviewAvailable"]=true;
        // The same SQLite lease gates starts and visibility, even across gateway processes.
        state["running"] = running;
        state["enabled"] = DiscoveryConfiguration.Enabled(config);
        state["notify"] = DiscoveryConfiguration.Notify(config);
        state["noticesAvailable"] = noticesAvailable;
        state["sharePicks"] = (bool)config["sharePicks"]!;
        state["processorAvailable"] = true;
        return state;
    }
    private static bool LeaseActive(JsonNode? lease) => (long?)lease?["until"] > Now;

    // A single public search. Never start the scheduler, load personal material, rank or publish.
    private object Preview(JsonElement body)
    {
        if (retiring) throw new InputError("Plugin is reloading", 409);
        var site = SocialSite.All.FirstOrDefault(s => s.Id == body.Text("platform")) ?? throw new InputError("请选择平台");
        var query = DiscoveryPreferences.Keyword(body.Field("keyword"));
        var options = settings.Load()["social"]![site.Id]!;
        bool Paused() => (bool?)store.Get("browser-input-paused") == true ||
            store.Read(r => r != null && Disabled(r, "dsh-browser-bridge"));
        if (Paused()) return new { status = "paused" };
        var id = Guid.NewGuid().ToString("N");
        store.Atomic(records =>
        {
            if (!Owns(records) || LeaseActive(records.Get(LeaseKey))) throw new InputError("执行节点忙或已切换，请刷新后重试", 409);
            records.Set(LeaseKey, new JsonObject { ["id"] = id, ["until"] = Now + 20_000 });
            return true;
        });
        try
        {
            using var reader = new DiscoveryBrowser();
            using var timeout = new CancellationTokenSource(TimeSpan.FromMilliseconds(7500));
            var page = reader.Read(site, "track", site.Search + Uri.EscapeDataString(query),
                options, timeout.Token).GetAwaiter().GetResult();
            RequireOwner();
            if (Paused()) return new { status = "paused" };
            var cards = page.Cards.Where(c => !NewsScan.IsSensitive(c.title + " " + c.author))
                .Take(5).Select(c => new { c.url, c.title, c.author }).ToArray();
            return new { status = page.State, cards };
        }
        catch (OperationCanceledException) { return new { status = "timeout" }; }
        finally
        {
            store.Atomic(records => { if ((string?)records.Get(LeaseKey)?["id"] == id) records.Delete(LeaseKey); return true; });
        }
    }

    private object Trial(JsonElement body)
    {
        if (body.Text("ticket") is { } ticket)
        {
            var last=trial;
            if(last==null || last.Ticket!=ticket || last.Until<Now)throw new InputError("试判结果已过期，请重新试判",404);
            return last.Value;
        }
        var task=body.Field("task");
        if(task.Text("kind")!="observe")throw new InputError("仅支持观察任务");
        var normalized=DiscoveryConfiguration.Normalize(JsonSerializer.SerializeToElement(new {tasks=new[]{task}}));
        var sample=normalized["tasks"]![0]!.AsObject();
        if((string?)sample["depth"]!="quick" && body.Field("openDetails").ValueKind!=JsonValueKind.True)
            throw new InputError("请先允许试判打开候选详情");
        Start(true,sample);
        return trial!.Value;
    }

    private bool Start(bool force,JsonObject? sample=null)
    {
        if (retiring) { if (force) throw new InputError("Plugin is reloading", 409); return false; }
        var config = settings.Load();
        if (sample==null && !DiscoveryConfiguration.Enabled(config)) { if (force) throw new InputError("Discovery is disabled", 409); return false; }
        if (!force && (long?)store.Get(StateKey)?["nextAt"] > Now) return false;
        var id = Guid.NewGuid().ToString("N");
        var revision = DiscoveryConfiguration.Revision(config);
        var current = store.Atomic(records =>
        {
            var saved = records.Get(StateKey) as JsonObject ?? new();
            if (!Owns(records) || LeaseActive(records.Get(LeaseKey)) || !force && (long?)saved["nextAt"] > Now ||
                DiscoveryConfiguration.Revision(settings.Load()) != revision) return null;
            records.Set(LeaseKey, new JsonObject { ["id"] = id, ["until"] = LeaseUntil });
            return saved;
        });
        if (current == null) {
            if(sample!=null)throw new InputError("执行节点正在查找或配置已变更，请稍后重试",409);
            return LeaseActive(store.Get(LeaseKey));
        }
        if (sample!=null)
        {
            trial=new(id,TrialUntil,new {ticket=id,running=true});
            config["social"]![(string)sample["platform"]!]!["details"]=(string?)sample["depth"]!="quick";
            current=new JsonObject();
        }
        Interlocked.Increment(ref activeJobs);
        _ = Task.Run(async () =>
        {
            using var run = new CancellationTokenSource(PhaseLimit);
            try { await Execute(id, revision, config, current, run,sample,force); }
            catch(Exception e) when(sample!=null && e is not OutOfMemoryException) { }
            finally {
                if (sample!=null && trial?.Ticket==id && trial.Value is not TrialDone)
                    trial=new(id,Now+300_000,new {ticket=id,running=false,error="试判中断，请检查节点与配置"});
                Interlocked.Decrement(ref activeJobs);
            }
        });
        return true;
    }

    private sealed record TrialDone(string ticket,bool running,JsonObject report,JsonNode? cards);
    private async Task Execute(string id, string revision, JsonObject config, JsonObject current, CancellationTokenSource run,JsonObject? sample,bool force)
    {
        var now = DateTimeOffset.UtcNow;
        var inputs = new DiscoveryInputs(dir, store);
        var drivers = new DiscoveryDrivers(store, dir, (string)config["evaluator"]!,
            DiscoveryModels.Fixed(config));
        bool Valid() => store.Read(records => (string?)records?.Get(LeaseKey)?["id"] == id && Owns(records))
            && DiscoveryConfiguration.Revision(settings.Load()) == revision;
        void Consent()
        {
            run.Token.ThrowIfCancellationRequested();
            if (!Valid()) { run.Cancel(); run.Token.ThrowIfCancellationRequested(); }
        }
        using var monitor = new CancellationTokenSource();
        async Task Watch()
        {
            try
            {
                using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
                while (await timer.WaitForNextTickAsync(monitor.Token)) if (!Valid()) { run.Cancel(); return; }
            }
            catch (OperationCanceledException) when (monitor.IsCancellationRequested) { }
            catch { run.Cancel(); }
        }
        var watch = Watch();
        TrialDone? outcome=null;
        try
        {
            // Trials use a fresh, in-memory result only. Never put the lease ID in the history API.
            var history=sample==null ? new DiscoveryHistory(now,force,progress=>{
                store.Atomic(records=>{
                    var lease=records.Get(LeaseKey);
                    if ((string?)lease?["id"]!=id || !Owns(records)) return false;
                    lease!["history"]=progress.Data["id"]!.DeepClone();
                    records.Set(LeaseKey,lease);
                    progress.Save(records,current);
                    return true;
                });
            }) : null;
            void BeginFrameReview()
            {
                Consent();
                var renewed=store.Atomic(records=>{
                    var lease=records.Get(LeaseKey);
                    if (!LeaseActive(lease) || (string?)lease?["id"]!=id || !Owns(records) ||
                        DiscoveryConfiguration.Revision(settings.Load())!=revision) return false;
                    lease!["until"]=LeaseUntil;
                    records.Set(LeaseKey,lease);
                    return true;
                });
                if (!renewed) run.Cancel();
                run.Token.ThrowIfCancellationRequested();
                run.CancelAfter(PhaseLimit);
                if (sample!=null && trial is {} pending && pending.Ticket==id)
                    trial=pending with { Until=TrialUntil };
            }
            var observations=new ObservationScan(drivers,store,Consent,history,BeginFrameReview);
            if(sample!=null)
            {
                var preview=NewsScan.Baseline(current,now);
                var topics=(bool)sample["context"]! ? ReadTopics(store.Get(StateKey)?["inferred"]) : [];
                var report=await observations.Review(sample,config,preview,topics,5,now,run.Token);
                Consent();
                outcome=new TrialDone(id,false,report,preview["candidates"]);
                return;
            }
            JsonObject next;
            try
            {
                next=await Scheduled(config,current,now,inputs,drivers,observations,Consent,run.Token,force,history!);
            }
            catch (Exception e) when (e is not OutOfMemoryException)
            {
                if (!Valid()) return;
                next = NewsScan.Baseline(current, now);
                next["error"] = run.IsCancellationRequested ? "Discovery timed out." : "Discovery could not complete; check the configured model and search provider.";
                next["nextAt"] = Now + NewsScan.Retry;
            }
            next["coverage"] = JsonSerializer.SerializeToNode(inputs.Coverage);
            next["unavailableSources"] = inputs.Unavailable;
            next["sourceCoverageLimited"] = inputs.Limited;
            if (inputs.Unavailable > 0) next["nextAt"] = Math.Min((long)next["nextAt"]!, Now + NewsScan.Retry);
            store.Atomic(records =>
            {
                if (!Owns(records) || (string?)records.Get(LeaseKey)?["id"] != id || DiscoveryConfiguration.Revision(settings.Load()) != revision) return false;
                bool notify=DiscoveryConfiguration.Notify(config) && !Disabled(records, "dsh-clawfeed");
                var emitted=notify ? Publish(records, current, next, (bool)config["sharePicks"]!) : new HashSet<string>();
                if(history!.Data["id"]!=null)
                {
                    if(drivers.LastModel is {} model)history.Data["modelUsed"]=model.provider+" / "+model.model;
                    history.Finish(records,next,emitted,notify);
                    history.Save(records);
                }
                records.Set(StateKey, next);
                records.Delete(LeaseKey);
                return true;
            });
        }
        finally
        {
            monitor.Cancel(); await watch;
            store.Atomic(records => { if ((string?)records.Get(LeaseKey)?["id"] == id) records.Delete(LeaseKey); return true; });
            if(outcome!=null && trial?.Ticket==id)trial=new(id,Now+300_000,outcome);
        }
    }
    private static string[] ReadTopics(JsonNode? list) => (list as JsonArray ?? []).Select(v=>v?.ToString()??"")
        .Where(v=>v.Length is >0 and <=100 && !NewsScan.IsSensitive(v)).Take(8).ToArray();

    // Keep the general feeds on their own clock. Run one due observation per lease so a slow
    // platform cannot consume the next task's time budget.
    private async Task<JsonObject> Scheduled(JsonObject cfg,JsonObject current,DateTimeOffset at,DiscoveryInputs inputs,
        DiscoveryDrivers drivers,ObservationScan observations,Action consent,CancellationToken ct,bool force,DiscoveryHistory history)
    {
        var ms=at.ToUnixTimeMilliseconds();
        var all=cfg["tasks"]!.AsArray().OfType<JsonObject>().ToArray();
        bool Active(JsonObject task) => (bool)task["enabled"]! && (bool)cfg["social"]![(string)task["platform"]!]!["track"]!;
        var active=all.Where(t=>(string?)t["kind"]=="observe" && Active(t)).ToArray();
        var regular=SocialScan.NeedsTopics(cfg) || all.Any(t=>(string?)t["kind"]!="observe" && Active(t)) ||
            SocialSite.All.Any(site=>(bool)cfg["social"]![site.Id]!["recommend"]! || (bool)cfg["social"]![site.Id]!["following"]!);
        var pending=active.Where(t=>!(bool)t["once"]! || !(current["completed"] as JsonArray ?? [])
            .Any(v=>(string?)v==SocialScan.Signature(t))).ToArray();
        var clocks=current["observations"] as JsonObject ?? new();
        var generalAt=(long?)current["generalAt"]??0;
        // A manual request may advance one pending observation. Preserve one-off completion,
        // daily budget and the independent schedule of any due general feeds.
        var due=pending.OrderBy(t=>(long?)clocks[SocialScan.Signature(t)]?["nextAt"]??0)
            .FirstOrDefault(t=>((long?)clocks[SocialScan.Signature(t)]?["nextAt"]??0)<=ms ||
                force && (!regular || generalAt>ms));
        var day=at.ToLocalTime().ToString("yyyy-MM-dd");
        int used=(string?)current["day"]==day ? (int?)current["delivered"]??0 : 0;
        int budget=(int)cfg["dailyLimit"]!-used;
        JsonObject next;
        if (due!=null && budget>0)
        {
            next=NewsScan.Baseline(current,at);
            history.Begin(due);
            var key=SocialScan.Signature(due);
            string[] context=[];
            if ((bool)due["context"]! && drivers.CanEvaluate)
            {
                inputs.Collect(cfg,ct);
                using var deadline=CancellationTokenSource.CreateLinkedTokenSource(ct);
                deadline.CancelAfter(TimeSpan.FromSeconds(12));
                try {
                    var topics=await new NewsScan(drivers,store).Infer(inputs,at,consent,deadline.Token);
                    next["inferred"]=JsonSerializer.SerializeToNode(topics.Select(t=>t.query));
                }
                catch(Exception e) when(!ct.IsCancellationRequested && e is not OutOfMemoryException) { next["inferred"]=null; }
                context=ReadTopics(next["inferred"]);
            }
            var report=await observations.Review(due,cfg,next,context,budget,at,ct);
            var success=(string?)report["status"] is "ok" or "empty" or "noMatch";
            if(success && (bool)due["once"]!) {
                next["completed"]!.AsArray().Add(key);
                report["completed"]=true;
            }
            long interval=(int)due["intervalHours"]!*3600000L;
            // A readable post without usable evidence isn't a transport failure. Don't poll
            // every 30 minutes for missing captions or turn an inconclusive one-off into a match.
            bool insufficient=(string?)report["status"]=="noEvidence" && report["detail"]==null &&
                (string?)report["mediaError"] is null or "playerUnavailable";
            bool needsUser=(string?)report["status"] is "login" or "guest" or "verify" or "needsDetails" or "paused" or "accountSetup" or "accountUnavailable";
            var nextCheck=ms+(success || insufficient || needsUser ? interval : Math.Min(interval,NewsScan.Retry));
            report["checkedAt"]=ms;
            if (report["completed"] == null) report["nextAt"]=nextCheck;
            history.Result(report);
            var clock=new JsonObject { ["round"]=((int?)clocks[key]?["round"]??0)+1,
                ["nextAt"]=nextCheck,
                ["queries"]=report["queries"]?.DeepClone(),["accepted"]=report["accepted"]?.DeepClone(),["report"]=report.DeepClone() };
            if((bool?)report["feed"]==true)
            {
                // Only a bounded list of IDs of opened recommendations is needed across rounds.
                var recent=(clocks[key]?["recent"] as JsonArray ?? []).Select(x=>(string)x!).ToList();
                if(success || insufficient)
                    foreach(var item in history.Data["items"]!.AsArray().OfType<JsonObject>())
                        if((bool?)item["read"]==true && (string?)item["url"] is {} url)recent.Add(SocialScan.CardId(url));
                clock["recent"]=JsonSerializer.SerializeToNode(recent.Distinct().TakeLast(40));
            }
            next["observations"]![key]=clock;
            next["checkedAt"]=at.UtcDateTime.ToString("O");
            next["day"]=day;
            next["delivered"]=used+(int)report["accepted"]!;
            next["reports"]=new JsonArray();
        }
        else if (regular || active.Length==0 || budget<=0)
        {
            history.Begin();
            if (SocialScan.NeedsTopics(cfg) && drivers.CanEvaluate) inputs.Collect(cfg,ct);
            consent();
            next=await new SocialScan(drivers, store, history).Run(cfg,current,inputs,at,consent,ct);
            generalAt=(long)next["nextAt"]!;
        }
        else next=NewsScan.Baseline(current,at);
        var keep=all.Select(SocialScan.Signature).ToHashSet();
        var schedule=next["observations"]!.AsObject();
        foreach(var k in schedule.Select(p=>p.Key).Where(k=>!keep.Contains(k)).ToArray())schedule.Remove(k);
        next["completed"]=JsonSerializer.SerializeToNode(next["completed"]!.AsArray().Select(v=>(string)v!).Where(keep.Contains).Distinct().ToArray());
        if (active.Length==0)return next;
        next["generalAt"]=generalAt;
        next["reports"]??=new JsonArray();
        long upcoming=regular?generalAt:long.MaxValue;
        foreach(var task in active)
        {
            var signature=SocialScan.Signature(task);
            var slot=schedule[signature];
            if(slot?["report"] is JsonObject previous)next["reports"]!.AsArray().Add(previous.DeepClone());
            if((bool)task["once"]! && next["completed"]!.AsArray().Any(v=>(string?)v==signature))continue;
            upcoming=Math.Min(upcoming,(long?)slot?["nextAt"]??0);
        }
        if (budget>0)next["nextAt"]=upcoming==long.MaxValue ? ms+(int)cfg["intervalHours"]!*3600000L : Math.Max(upcoming,ms+30_000);
        return next;
    }
    private static bool Disabled(NodeStore.Records records, string id) =>
        (records.Get("plugin-registry-state")?["disabledPlugins"] as JsonArray ?? []).Any(v => (string?)v == id);
    private static HashSet<string> Publish(NodeStore.Records records, JsonObject current, JsonObject next, bool sharePicks)
    {
        const string key = "clawfeed-plugin-notifications";
        var feed = records.Get(key) as JsonArray ?? [];
        var seen = (current["candidates"] as JsonArray ?? []).Concat(feed).Select(v => (string?)v?["id"]).ToHashSet();
        var inserted = new List<JsonNode>();
        foreach (var item in next["candidates"]!.AsArray().OfType<JsonObject>())
        {
            var id = (string?)item["id"];
            if (!seen.Add(id)) continue;
            if (sharePicks) item["share"] = true;
            var lines = new[] { (string?)item["title"], (string?)item["reason"], (string?)item["nextStep"] }
                .Concat(item["sources"]!.AsArray().Select(s => (string?)s));
            inserted.Add(JsonSerializer.SerializeToNode(new
            {
                id,
                user = "RHarness",
                tag = "Proactive discovery",
                at = (string?)item["firstSeenAt"],
                message = string.Join('\n', lines)
            })!);
        }
        if (inserted.Count == 0) return [];
        var configured = records.Get("plugin-custom-config:dsh-clawfeed")?["maxRetained"]?.ToString();
        var keep = int.TryParse(configured, out var max) ? Math.Clamp(max, 20, 1000) : 200;
        records.Set(key, new JsonArray(inserted.Concat(feed).Take(keep).Select(v => v?.DeepClone()).ToArray()));
        return inserted.Take(keep).Select(v=>(string)v["id"]!).ToHashSet();
    }
}
