using System.Text.Json.Nodes;
using RHarness.Core;
using Xunit;

namespace RHarness.Core.Tests;

public class SettingsServiceTests
{
    private sealed class FakeSessions : ISessionsPort
    {
        public List<Notice> Notifications { get; } = new();
        public List<string> Deliveries { get; } = new();
        public void Notify(string name, JsonObject value, string summary) => Notifications.Add(new Notice(name, value, summary));
        public Task<string> Delivery(string prefix)
        {
            Deliveries.Add(prefix);
            return Task.FromResult("delivered");
        }
    }

    private sealed class FakeSetup : ISettingsSetup
    {
        public bool ConfiguredFlag { get; set; } = true;
        public List<(string Block, Settings Settings)> AccountChecks { get; } = new();
        public List<IReadOnlyList<string>> BlockedCalls { get; } = new();
        public int Restarts { get; set; }
        public Exception? CheckAccountsError { get; set; }
        public bool Configured() => ConfiguredFlag;
        public Task CheckAccounts(string block, Settings settings)
        {
            AccountChecks.Add((block, settings));
            if (CheckAccountsError is not null) throw CheckAccountsError;
            return Task.CompletedTask;
        }
        public Task BlockCommands(IReadOnlyList<string> blocked)
        {
            BlockedCalls.Add(blocked.ToList());
            return Task.CompletedTask;
        }
        public void Restart() => Restarts++;
    }

    private sealed class FakeSourceHost : ISourceHost
    {
        public SourceRegistry Sources { get; init; } = null!;
        public ISourceContext Context(SourceKind kind) => throw new NotImplementedException();
    }

    private sealed class Fixture : IDisposable
    {
        public TempDir Temp { get; } = new();
        public Store Store { get; }
        public HealthBoard Board { get; } = new();
        public SourceRegistry Sources { get; }
        public Harness Harness { get; } = new();
        public FakeSessions Sessions { get; } = new();
        public FakeSetup Setup { get; } = new();
        public List<RoleModel> ResolvedModels { get; } = new();
        public Func<RoleModel, Task> ResolveModel { get; set; } = _ => Task.CompletedTask;
        public int RequestPasses { get; set; }
        public CancellationTokenSource Lifetime { get; } = new();
        public SettingsService Service { get; }

        public Fixture(Action<SourceRegistry>? register = null)
        {
            Store = new Store(Path.Combine(Temp.FullName, "orchestrator.sqlite"));
            Sources = new SourceRegistry(() => Store.Settings(), Board);
            register?.Invoke(Sources);
            Service = new SettingsService(new SettingsHost
            {
                Store = Store,
                Sources = Sources,
                Engine = Harness.Engine,
                Health = Board,
                Sessions = Sessions,
                SourceHost = new FakeSourceHost { Sources = Sources },
                Setup = Setup,
                ResolveRoleModel = model =>
                {
                    ResolvedModels.Add(model);
                    return ResolveModel(model);
                },
                Lifetime = Lifetime.Token,
                RequestPass = () => RequestPasses++,
            });
        }

        public void Dispose()
        {
            Lifetime.Cancel();
            Lifetime.Dispose();
            Store.Dispose();
            Temp.Dispose();
        }
    }

    [Fact]
    public async Task ViewBlockSaveAndNoOpFollowRevisions()
    {
        using var fx = new Fixture(sources => sources.Register(new SourceKind { Kind = "demo" }));
        var view = fx.Service.View();
        Assert.Equal(0, view.Revision);
        Assert.Equal("observe", view.Eval.Value.Mode);
        Assert.Equal(3, view.Executor.Value.MaxWorkers);
        Assert.Equal(new[] { "copy", "visual" }, view.Policy.Rules.Select(rule => rule.Id));
        Assert.Equal(0, view.Policy.Revision);
        Assert.Equal("settings/policy", view.Policy.Read);
        var sourceView = Assert.Single(view.Sources);
        Assert.Equal("demo", sourceView.Id);
        Assert.True(sourceView.Installed);
        Assert.True(sourceView.Enabled);
        Assert.Equal(0, sourceView.Revision);
        Assert.Equal("settings/source:demo", sourceView.Read);

        Assert.Equal("observe", fx.Service.Block("eval").Value!["mode"]!.GetValue<string>());
        Assert.False(fx.Service.Block("pause").Value!["paused"]!.GetValue<bool>());
        var blockView = fx.Service.Block("source:demo");
        Assert.True(blockView.Value!["enabled"]!.GetValue<bool>());
        Assert.NotNull(blockView.Value!["config"]);
        Assert.Equal("unknownBlock", Assert.Throws<UserError>(() => fx.Service.Block("nope")).Code);
        Assert.Equal("unknownBlock", Assert.Throws<UserError>(() => fx.Service.Block("source:nope")).Code);

        var result = await fx.Service.SaveAsync("eval", JsonNode.Parse("""{"mode":"auto"}""")!, 0, "panel");
        Assert.True(result.Saved);
        Assert.Equal(1, result.Revision);
        Assert.True(result.PolicyChanged);
        Assert.False(result.Restarting);
        Assert.Equal("delivered", result.ContextDelivery);
        Assert.Equal("auto", fx.Store.Settings().Eval.Mode);
        Assert.Equal(1, fx.Store.BlockRevision("eval"));
        var notice = Assert.Single(fx.Sessions.Notifications);
        Assert.Equal("settings:eval", notice.Name);
        Assert.Equal("eval", notice.Value["settings_saved"]!.GetValue<string>());
        Assert.Contains("eval.mode", notice.Value["changed"]!.AsArray().Select(node => node!.GetValue<string>()));
        Assert.Equal(1, fx.RequestPasses);
        Assert.Equal(new[] { "settings:eval" }, fx.Sessions.Deliveries);
        var history = Assert.Single(fx.Store.SettingsHistory());
        Assert.Equal("panel", history.Source);
        Assert.Equal("eval", history.Block);
        Assert.Equal(PolicyRules.PolicyVersion(fx.Store.Settings()), history.PolicyVersion);
        Assert.True(history.PolicyChanged);
        Assert.Empty(history.Notified);

        var noop = await fx.Service.SaveAsync("eval", JsonNode.Parse("""{"mode":"auto"}""")!, 1, "panel");
        Assert.Equal(1, noop.Revision);
        Assert.False(noop.PolicyChanged);
        Assert.Equal("delivered", noop.ContextDelivery);
        Assert.Single(fx.Store.SettingsHistory());
        Assert.Single(fx.Sessions.Notifications);
        Assert.Equal(new[] { "settings:eval", "settings:eval" }, fx.Sessions.Deliveries);
        var stale = await Assert.ThrowsAsync<SettingsConflict>(() =>
            fx.Service.SaveAsync("eval", JsonNode.Parse("""{"mode":"auto"}""")!, 0, "panel"));
        Assert.Equal("Settings changed. Reload before saving.", stale.Message);
        Assert.Equal("unknownBlock", (await Assert.ThrowsAsync<UserError>(() =>
            fx.Service.SaveAsync("nope", new JsonObject(), 0, "panel"))).Code);
        Assert.Equal("sourceNotInstalled", (await Assert.ThrowsAsync<UserError>(() =>
            fx.Service.SaveAsync("source:nope", JsonNode.Parse("""{"enabled":true,"config":{}}""")!, 0, "panel"))).Code);

        var sourceSave = await fx.Service.SaveAsync("source:demo", JsonNode.Parse("""{"enabled":true,"config":{"x":1}}""")!, 0, "panel");
        Assert.Equal(1, sourceSave.Revision);
        Assert.Equal(1, fx.Service.Block("source:demo").Value!["config"]!["x"]!.GetValue<int>());
        Assert.Empty(fx.Setup.AccountChecks);
        var updated = fx.Service.View();
        var demo = updated.Sources.Single(instance => instance.Id == "demo");
        Assert.Equal(1, demo.Revision);
        Assert.True(demo.Enabled);
        Assert.Empty(fx.Service.Block("policy").Value!["sources"]!.AsObject());
    }

    [Fact]
    public async Task GuardsPanelOnlyFieldsAndUpdatesShimsAndSetupChecks()
    {
        using var fx = new Fixture(sources => sources.Register(new SourceKind { Kind = "github" }));
        var panelSource = await fx.Service.SaveAsync("source:github",
            JsonNode.Parse("""{"enabled":true,"config":{"repository":"acme/widgets","cli":"gh"}}""")!, 0, "panel");
        Assert.Equal(1, panelSource.Revision);
        var check = Assert.Single(fx.Setup.AccountChecks);
        Assert.Equal("source:github", check.Block);
        Assert.Equal("gh", check.Settings.Sources["github"].Config["cli"]!.GetValue<string>());
        var forbidden = await Assert.ThrowsAsync<UserError>(() => fx.Service.SaveAsync("source:github",
            JsonNode.Parse("""{"enabled":true,"config":{"repository":"acme/widgets","cli":"other-gh"}}""")!, 1, "tool"));
        Assert.Equal("panelOnlyAccounts", forbidden.Code);
        var allowed = await fx.Service.SaveAsync("source:github",
            JsonNode.Parse("""{"enabled":true,"config":{"repository":"acme/widgets","cli":"gh","extra":true}}""")!, 1, "tool");
        Assert.Equal(2, allowed.Revision);
        Assert.Single(fx.Setup.AccountChecks);
        Assert.Equal("tool", fx.Store.SettingsHistory()[0].Source);

        var executorForbidden = await Assert.ThrowsAsync<UserError>(() => fx.Service.SaveAsync("executor",
            JsonNode.Parse("""{"directory":"C:/work"}""")!, 0, "tool"));
        Assert.Equal("panelOnlyEnvironment", executorForbidden.Code);
        var executorPanel = await fx.Service.SaveAsync("executor",
            JsonNode.Parse("""{"directory":"C:/work","blockedCommands":["rm"]}""")!, 0, "panel");
        Assert.Equal(1, executorPanel.Revision);
        Assert.False(executorPanel.PolicyChanged);
        var blocked = Assert.Single(fx.Setup.BlockedCalls);
        Assert.Equal(new[] { "rm" }, blocked);
        var workers = await fx.Service.SaveAsync("executor",
            JsonNode.Parse("""{"directory":"C:/work","blockedCommands":["rm"],"maxWorkers":2}""")!, 1, "tool");
        Assert.Equal(2, workers.Revision);
        Assert.Single(fx.Setup.BlockedCalls);
        Assert.Equal(2, fx.Store.Settings().Executor.MaxWorkers);

        fx.Setup.CheckAccountsError = new SetupError("agentCliMissing");
        var failed = await Assert.ThrowsAsync<SetupError>(() => fx.Service.SaveAsync("source:github",
            JsonNode.Parse("""{"enabled":true,"config":{"repository":"acme/widgets","cli":"another-gh"}}""")!, 2, "panel"));
        Assert.Equal("agentCliMissing", failed.Code);
        Assert.Equal(2, fx.Store.BlockRevision("source:github"));
        Assert.Equal(2, fx.Setup.AccountChecks.Count);

        fx.Setup.ConfiguredFlag = false;
        var passesBefore = fx.RequestPasses;
        var restarting = await fx.Service.SaveAsync("eval", JsonNode.Parse("""{"mode":"auto"}""")!, 0, "panel");
        Assert.True(restarting.Restarting);
        Assert.Equal("pending", restarting.ContextDelivery);
        // First for the github CLI change, then for the pending-setup save.
        Assert.Equal(2, fx.Setup.Restarts);
        Assert.Equal(passesBefore, fx.RequestPasses);
    }

    [Fact]
    public async Task ValidatesRoleModelsAndPausesProcessing()
    {
        using var fx = new Fixture();
        fx.ResolveModel = _ => throw new InvalidOperationException("no route");
        var unavailable = await Assert.ThrowsAsync<UserError>(() => fx.Service.SaveAsync("eval",
            JsonNode.Parse("""{"model":{"provider":"missing","model":"m"}}""")!, 0, "panel"));
        Assert.Equal("modelUnavailable", unavailable.Code);
        Assert.Equal("eval", unavailable.Values["block"]);
        Assert.Contains("no route", unavailable.Values["error"]);
        Assert.Null(fx.Store.Settings().Eval.Model);
        Assert.Single(fx.ResolvedModels);
        fx.ResolveModel = _ => Task.CompletedTask;
        var saved = await fx.Service.SaveAsync("eval", JsonNode.Parse("""{"model":{"provider":"ok","model":"m"}}""")!, 0, "panel");
        Assert.Equal(1, saved.Revision);
        Assert.Equal("ok", fx.Store.Settings().Eval.Model!.Provider);
        Assert.Equal(2, fx.ResolvedModels.Count);
        var savedAgain = await fx.Service.SaveAsync("eval", JsonNode.Parse("""{"model":{"provider":"ok","model":"m"}}""")!, 1, "panel");
        Assert.Equal(1, savedAgain.Revision);
        Assert.Equal(2, fx.ResolvedModels.Count);

        var paused = await fx.Service.PauseAsync(true, "panel");
        Assert.True(paused.Paused);
        Assert.True(fx.Store.Settings().Paused);
        var notice = fx.Sessions.Notifications.Last();
        Assert.Equal("settings:pause", notice.Name);
        Assert.Equal("paused", notice.Value["changed"]![0]!.GetValue<string>());
        var history = fx.Store.SettingsHistory();
        Assert.Equal("pause", history[0].Block);
        Assert.False(history[0].PolicyChanged);
        var passCalls = fx.RequestPasses;
        Assert.True(passCalls >= 1);
        var notificationsBefore = fx.Sessions.Notifications.Count;
        var historyBefore = fx.Store.SettingsHistory().Count;
        var deliveriesBefore = fx.Sessions.Deliveries.Count;
        var same = await fx.Service.PauseAsync(true, "tool");
        Assert.True(same.Paused);
        Assert.Equal(notificationsBefore, fx.Sessions.Notifications.Count);
        Assert.Equal(historyBefore, fx.Store.SettingsHistory().Count);
        Assert.Equal(deliveriesBefore, fx.Sessions.Deliveries.Count);
        var resumed = await fx.Service.PauseAsync(false, "tool");
        Assert.False(resumed.Paused);
        Assert.Equal(notificationsBefore, fx.Sessions.Notifications.Count);
        Assert.Equal(deliveriesBefore + 1, fx.Sessions.Deliveries.Count);
        Assert.False(fx.Store.Settings().Paused);
    }

    [Fact]
    public async Task PolicyChangesReportChangedPathsAndPolicyVersion()
    {
        using var fx = new Fixture();
        var policyJson = JsonNode.Parse(StoreJson.Serialize(fx.Store.Settings().Policy))!.AsObject();
        Assert.True(policyJson["rules"]![0]!["enabled"]!.GetValue<bool>());
        policyJson["rules"]![0]!["enabled"] = false;
        var result = await fx.Service.SaveAsync("policy", policyJson, 0, "panel");
        Assert.True(result.PolicyChanged);
        Assert.Equal(1, result.Revision);
        var history = fx.Store.SettingsHistory()[0];
        Assert.True(history.PolicyChanged);
        Assert.Equal(PolicyRules.PolicyVersion(fx.Store.Settings()), history.PolicyVersion);
        Assert.Equal(new[] { "policy.rules.0.enabled" },
            fx.Sessions.Notifications.Last().Value["changed"]!.AsArray().Select(node => node!.GetValue<string>()));
        var toolResult = await fx.Service.SaveAsync("policy", policyJson, 1, "tool");
        Assert.Equal(1, toolResult.Revision);
        Assert.Equal(1, fx.Sessions.Notifications.Count);
    }

    [Fact]
    public async Task SyncsPolicyFromSourceRetriesFailureAndRefreshesLabels()
    {
        var ready = true;
        var runFails = false;
        var runs = 0;
        using var fx = new Fixture(sources => sources.Register(new SourceKind
        {
            Kind = "alpha",
            Policy = new SourcePolicyPart
            {
                Parse = node =>
                {
                    var obj = node as JsonObject ?? new JsonObject();
                    var clone = (JsonObject)obj.DeepClone();
                    if (!clone.ContainsKey("allowed")) clone["allowed"] = new JsonArray();
                    return clone;
                },
                Explicit = new LocalizedText { En = "addressed" },
                Sync = new SourcePolicySync
                {
                    Label = new LocalizedText { En = "members" },
                    Ready = _ => ready,
                    Run = async (host, part, signal) =>
                    {
                        runs++;
                        await Task.Yield();
                        if (runFails) throw new InvalidOperationException("roster down");
                        return new JsonObject
                        {
                            ["allowed"] = new JsonArray(new JsonObject { ["id"] = "alice" }),
                            ["admission"] = new JsonObject
                            {
                                ["row"] = new JsonObject { ["listedUnaddressed"] = "ignore" },
                            },
                        };
                    },
                },
            },
            RefreshLabels = (host, signal) => Task.FromResult(new Dictionary<string, string>
            {
                ["c1"] = "Beta",
                ["c2"] = "Alpha",
            }),
        }));
        fx.Setup.ConfiguredFlag = false;
        Assert.Empty(fx.Service.Syncable());
        fx.Setup.ConfiguredFlag = true;
        var saved = await fx.Service.SaveAsync("source:alpha", JsonNode.Parse("""{"enabled":true,"config":{}}""")!, 0, "panel");
        Assert.Equal(1, saved.Revision);
        Assert.Equal(new[] { "alpha" }, fx.Service.Syncable());
        var synced = await fx.Service.SyncAsync("alpha");
        Assert.Equal("alice", synced["allowed"]![0]!["id"]!.GetValue<string>());
        Assert.Equal("ready", fx.Board.All["sync:alpha"].State);
        Assert.Equal("1 allowed", fx.Board.All["sync:alpha"].Detail);
        Assert.Equal(1, runs);
        var historyAfterFirst = fx.Store.SettingsHistory().Count;
        await fx.Service.SyncAsync("alpha");
        Assert.Equal(historyAfterFirst, fx.Store.SettingsHistory().Count);
        Assert.Equal(2, runs);
        runFails = true;
        var failure = await Assert.ThrowsAsync<InvalidOperationException>(() => fx.Service.SyncAsync("alpha"));
        Assert.Equal("roster down", failure.Message);
        Assert.Equal("error", fx.Board.All["sync:alpha"].State);
        Assert.Contains("roster down", fx.Board.All["sync:alpha"].Detail);
        ready = false;
        Assert.Empty(fx.Service.Syncable());
        Assert.Equal("nothingToSync",
            (await Assert.ThrowsAsync<UserError>(() => fx.Service.SyncAsync("alpha"))).Code);

        fx.Store.Set(Kv.Sources.Labels("alpha"), new Dictionary<string, string> { ["c1"] = "Old" });
        var labels = await fx.Service.RefreshLabelsAsync("alpha");
        Assert.Equal(new[] { "Alpha" }, labels.Added);
        Assert.Equal("noLabels", (await Assert.ThrowsAsync<UserError>(() => fx.Service.RefreshLabelsAsync("missing"))).Code);
    }
}
