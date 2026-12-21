using System.Text.Json;
using System.Text.Json.Nodes;
using RHarness.PluginSdk;

internal sealed class Discovery(string dir)
{
    private const string StateKey = "proactive-discovery-state-v2", LeaseKey = "proactive-discovery-run-v1";
    private readonly NodeStore store = new(dir);
    private readonly DiscoveryConfiguration settings = new(dir);
    private int activeJobs;
    private bool retiring;
    private DateTimeOffset nextTick;
    private static long Now => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    internal Dictionary<string, Func<JsonElement, object>> Methods() => new()
    {
        ["discovery.status"] = _ => { RequireOwner(); return Status(); },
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
        var (state, running) = store.Read(records => (
            records?.Get(StateKey) as JsonObject ?? new JsonObject(),
            LeaseActive(records?.Get(LeaseKey))));
        state.Remove("seen");
        state.Remove("completed");
        state.Remove("inferred");
        state.Remove("cursor");
        state.Remove("feedback");
        DiscoveryFeedback.Decorate(store, state);
        state["candidates"] ??= new JsonArray();
        // The same SQLite lease gates starts and visibility, even across gateway processes.
        state["running"] = running;
        state["enabled"] = DiscoveryConfiguration.Enabled(config);
        state["notify"] = DiscoveryConfiguration.Notify(config);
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
            using var reader = new BrowserReader();
            using var timeout = new CancellationTokenSource(TimeSpan.FromMilliseconds(7500));
            var page = reader.Read(site, "track", site.Search + Uri.EscapeDataString(query),
                (int)options["port"]!, (bool)options["guest"]!, timeout.Token).GetAwaiter().GetResult();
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

    private bool Start(bool force)
    {
        if (retiring) { if (force) throw new InputError("Plugin is reloading", 409); return false; }
        var config = settings.Load();
        if (!DiscoveryConfiguration.Enabled(config)) { if (force) throw new InputError("Discovery is disabled", 409); return false; }
        if (!force && (long?)store.Get(StateKey)?["nextAt"] > Now) return false;
        var id = Guid.NewGuid().ToString("N");
        var revision = DiscoveryConfiguration.Revision(config);
        var current = store.Atomic(records =>
        {
            var saved = records.Get(StateKey) as JsonObject ?? new();
            if (!Owns(records) || LeaseActive(records.Get(LeaseKey)) || !force && (long?)saved["nextAt"] > Now ||
                DiscoveryConfiguration.Revision(settings.Load()) != revision) return null;
            records.Set(LeaseKey, new JsonObject { ["id"] = id, ["until"] = Now + 150_000 });
            return saved;
        });
        if (current == null) return LeaseActive(store.Get(LeaseKey));
        Interlocked.Increment(ref activeJobs);
        _ = Task.Run(async () =>
        {
            using var run = new CancellationTokenSource(TimeSpan.FromMinutes(2));
            try { await Execute(id, revision, config, current, run); }
            finally { Interlocked.Decrement(ref activeJobs); }
        });
        return true;
    }

    private async Task Execute(string id, string revision, JsonObject config, JsonObject current, CancellationTokenSource run)
    {
        var now = DateTimeOffset.UtcNow;
        var inputs = new DiscoveryInputs(dir, store);
        var drivers = new DiscoveryDrivers(store, dir, (string)config["evaluator"]!);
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
        try
        {
            JsonObject next;
            try
            {
                if (SocialScan.NeedsTopics(config) && drivers.CanEvaluate) inputs.Collect(config, run.Token);
                Consent();
                next = await new SocialScan(drivers, store).Run(config, current, inputs, now, Consent, run.Token);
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
                if (DiscoveryConfiguration.Notify(config) && !Disabled(records, "dsh-clawfeed"))
                    Publish(records, current, next, (bool)config["sharePicks"]!);
                records.Set(StateKey, next);
                records.Delete(LeaseKey);
                return true;
            });
        }
        finally
        {
            monitor.Cancel(); await watch;
            store.Atomic(records => { if ((string?)records.Get(LeaseKey)?["id"] == id) records.Delete(LeaseKey); return true; });
        }
    }
    private static bool Disabled(NodeStore.Records records, string id) =>
        (records.Get("plugin-registry-state")?["disabledPlugins"] as JsonArray ?? []).Any(v => (string?)v == id);
    private static void Publish(NodeStore.Records records, JsonObject current, JsonObject next, bool sharePicks)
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
        if (inserted.Count == 0) return;
        var configured = records.Get("plugin-custom-config:dsh-clawfeed")?["maxRetained"]?.ToString();
        var keep = int.TryParse(configured, out var max) ? Math.Clamp(max, 20, 1000) : 200;
        records.Set(key, new JsonArray(inserted.Concat(feed).Take(keep).Select(v => v?.DeepClone()).ToArray()));
    }
}
