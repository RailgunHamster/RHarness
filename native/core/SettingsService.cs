using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace RHarness.Core;

/// <summary>Sessions port shared by settings saves and prompt saves: notify the main Session and report delivery state.</summary>
public interface ISessionsPort
{
    void Notify(string name, JsonObject value, string summary);
    Task<string> Delivery(string prefix);
}

/// <summary>Setup capabilities used by the settings service.</summary>
public interface ISettingsSetup
{
    bool Configured();
    Task CheckAccounts(string block, Settings settings);
    Task BlockCommands(IReadOnlyList<string> blocked);
    void Restart();
}

/// <summary>Host dependencies used by SettingsService.</summary>
public sealed class SettingsHost
{
    public Store Store { get; init; } = null!;
    public SourceRegistry Sources { get; init; } = null!;
    public Engine Engine { get; init; } = null!;
    public HealthBoard Health { get; init; } = null!;
    public ISessionsPort Sessions { get; init; } = null!;
    public ISourceHost SourceHost { get; init; } = null!;
    public ISettingsSetup Setup { get; init; } = null!;
    /// <summary>Resolves a configured route through the live provider; throws when the model is unavailable.</summary>
    public Func<RoleModel, Task> ResolveRoleModel { get; init; } = _ => Task.CompletedTask;
    public CancellationToken Lifetime { get; init; }
    /// <summary>Triggers an immediate pass so work newly allowed by a settings save runs right away.</summary>
    public Action RequestPass { get; init; } = () => { };
}

/// <summary>Indicates an optimistic concurrency conflict when saving or syncing a settings block against a stale revision.</summary>
public sealed class SettingsConflict : Exception
{
    public SettingsConflict(string message) : base(message) { }
}

public sealed class PauseValue
{
    public bool Paused { get; set; }
}

public sealed class PauseBlockView
{
    public int Revision { get; set; }
    public PauseValue Value { get; set; } = new();
}

public sealed class EvalBlockView
{
    public int Revision { get; set; }
    public EvalConfig Value { get; set; } = new();
}

public sealed class ExecutorBlockView
{
    public int Revision { get; set; }
    public ExecutorConfig Value { get; set; } = new();
}

public sealed class PolicyRuleSummary
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public bool Enabled { get; set; }
}

public sealed class PolicyBlockView
{
    public int Revision { get; set; }
    public List<PolicyRuleSummary> Rules { get; set; } = new();
    public Dictionary<string, int> Allowed { get; set; } = new();
    public string Read { get; set; } = "settings/policy";
}

public sealed class SourceBlockView
{
    public string Id { get; set; } = "";
    public string Kind { get; set; } = "";
    public bool Enabled { get; set; }
    public bool Installed { get; set; }
    public int Revision { get; set; }
    public string Read { get; set; } = "";
}

public sealed class SettingsView
{
    public int Revision { get; set; }
    public PauseBlockView Pause { get; set; } = new();
    public EvalBlockView Eval { get; set; } = new();
    public ExecutorBlockView Executor { get; set; } = new();
    public PolicyBlockView Policy { get; set; } = new();
    public List<SourceBlockView> Sources { get; set; } = new();
}

public sealed class SettingsBlockResult
{
    public string Block { get; set; } = "";
    public int Revision { get; set; }
    public JsonNode? Value { get; set; }
}

public sealed class SettingsSaveResult
{
    public bool Saved { get; set; }
    public int Revision { get; set; }
    [JsonPropertyName("policy_changed")]
    public bool PolicyChanged { get; set; }
    public bool Restarting { get; set; }
    [JsonPropertyName("context_delivery")]
    public string ContextDelivery { get; set; } = "";
}

public sealed class PauseResult
{
    public bool Paused { get; set; }
}

public sealed class RefreshLabelsResult
{
    public List<string> Added { get; set; } = new();
}

/// <summary>
/// Validates and persists block-scoped settings in Store, enforces origin guards, and manages source policy
/// synchronization and label refreshes. Runtime, management HTTP routes and main-Session tools read and save settings
/// through it. Notifies Engine when the policy version changes, notifies the main Session via Sessions, and triggers
/// Setup restarts or Passes runs when saved settings take effect. Tracks per-source synchronization status in
/// HealthBoard and retries failed syncs with exponential backoff (1 minute up to 1 hour).
/// </summary>
public sealed class SettingsService
{
    private sealed record RetryState(CancellationTokenSource Timer, long Wait);

    private readonly SettingsHost _host;
    private readonly Dictionary<string, IHealthEntry> _syncs = new();
    private readonly Dictionary<string, RetryState> _retries = new();
    private readonly object _gate = new();

    public SettingsService(SettingsHost host)
    {
        _host = host;
        host.Lifetime.Register(() =>
        {
            lock (_gate)
            {
                foreach (var state in _retries.Values) state.Timer.Cancel();
            }
        });
    }

    private sealed class VersionedScope(SourceRegistry registry, Settings settings) : ISourceScope
    {
        public ScopeResult Scope(string source, JsonObject meta) => registry.Scope(source, meta, settings);
    }

    private void RetrySync(string id, bool failed)
    {
        RetryState? previous;
        lock (_gate)
        {
            _retries.TryGetValue(id, out previous);
            if (previous is not null) previous.Timer.Cancel();
            _retries.Remove(id);
        }
        if (!failed || _host.Lifetime.IsCancellationRequested) return;
        var wait = previous is not null ? Math.Min(previous.Wait * 2, 3_600_000) : 60_000;
        var timer = new CancellationTokenSource();
        lock (_gate) _retries[id] = new RetryState(timer, wait);
        _ = Task.Run(async () =>
        {
            try
            {
                await Task.Delay(TimeSpan.FromMilliseconds(wait), timer.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                return;
            }
            try
            {
                await SyncAsync(id).ConfigureAwait(false);
            }
            catch
            {
                // sync() records its failure in health.
            }
        });
    }

    private IHealthEntry SyncHealth(string id)
    {
        lock (_gate)
        {
            if (!_syncs.TryGetValue(id, out var entry)) _syncs[id] = entry = _host.Health.Claim($"sync:{id}");
            return entry;
        }
    }

    /// <summary>Returns the current validated settings from Store.</summary>
    public Settings Current() => _host.Store.Settings();

    public SettingsView View()
    {
        var store = _host.Store;
        var settings = store.Settings();
        int Revision(string block) => store.BlockRevision(block);
        return new SettingsView
        {
            Revision = store.TryGet<int>(Kv.Settings.Revision, out var revision) ? revision : 0,
            Pause = new PauseBlockView { Revision = Revision("pause"), Value = new PauseValue { Paused = settings.Paused } },
            Eval = new EvalBlockView { Revision = Revision("eval"), Value = settings.Eval },
            Executor = new ExecutorBlockView { Revision = Revision("executor"), Value = settings.Executor },
            Policy = new PolicyBlockView
            {
                Revision = Revision("policy"),
                Rules = settings.Policy.Rules
                    .Select(rule => new PolicyRuleSummary { Id = rule.Id, Name = rule.Name, Enabled = rule.Enabled })
                    .ToList(),
                Allowed = settings.Policy.Sources.ToDictionary(pair => pair.Key, pair => pair.Value.Allowed.Count),
                Read = "settings/policy",
            },
            Sources = _host.Sources.Instances(settings).Select(instance => new SourceBlockView
            {
                Id = instance.Id,
                Kind = instance.Kind,
                Enabled = instance.Enabled,
                Installed = instance.Installed,
                Revision = Revision($"source:{instance.Id}"),
                Read = $"settings/source:{instance.Id}",
            }).ToList(),
        };
    }

    /// <summary>Returns one settings block as accepted by Save along with its current block revision.</summary>
    public SettingsBlockResult Block(string block)
    {
        var store = _host.Store;
        var settings = store.Settings();
        var id = block.StartsWith("source:", StringComparison.Ordinal) ? block["source:".Length..] : null;
        var instance = id is null ? null : _host.Sources.Instances(settings).FirstOrDefault(item => item.Id == id);
        JsonNode? value;
        if (block == "pause")
        {
            value = new JsonObject { ["paused"] = settings.Paused };
        }
        else if (block is "policy" or "eval" or "executor")
        {
            var json = block == "policy" ? StoreJson.Serialize(settings.Policy)
                : block == "eval" ? StoreJson.Serialize(settings.Eval)
                : StoreJson.Serialize(settings.Executor);
            value = JsonNode.Parse(json);
        }
        else if (instance is not null)
        {
            value = new JsonObject
            {
                ["enabled"] = instance.Enabled,
                ["config"] = instance.Config.DeepClone(),
            };
        }
        else
        {
            throw new UserError("unknownBlock", new Dictionary<string, string> { ["block"] = block });
        }
        return new SettingsBlockResult { Block = block, Revision = store.BlockRevision(block), Value = value };
    }

    private static Settings CloneSettings(Settings settings) => SettingsJson.Parse(StoreJson.Serialize(settings));

    private static Settings Normalize(Settings settings) => SettingsJson.Parse(StoreJson.Serialize(settings));

    private static string EnvironmentFingerprint(Settings settings)
        => StoreJson.Serialize(new object?[]
        {
            settings.Executor.Directory,
            settings.Executor.Prepare,
            settings.Executor.BlockedCommands,
        });

    /// <summary>True when a setup-read field (such as an account CLI) changed.</summary>
    public static bool SetupChanged(Settings before, Settings after)
    {
        static string FieldsOf(Settings settings)
        {
            var outer = new JsonArray();
            foreach (var (id, keys) in DeploymentConfigs.SetupFields)
            {
                var inner = new JsonArray();
                foreach (var key in keys)
                {
                    JsonNode? value = null;
                    if (settings.Sources.TryGetValue(id, out var stored)
                        && stored.Config is not null
                        && stored.Config.TryGetPropertyValue(key, out var node))
                        value = node;
                    inner.Add(value is null ? "" : value.DeepClone());
                }
                outer.Add(inner);
            }
            return JsJson.Serialize(outer);
        }
        return FieldsOf(before) != FieldsOf(after);
    }

    private static PolicyConfig ParsePolicyBlock(JsonNode value, SourceRegistry sources)
    {
        var policy = SettingsJson.ParsePolicyConfig(value);
        var parts = new Dictionary<string, JsonObject>();
        foreach (var (id, part) in policy.Sources)
            parts[id] = JsonNode.Parse(StoreJson.Serialize(part))!.AsObject();
        var validated = sources.ValidatePolicy(parts);
        var parsed = new PolicyConfig { Rules = policy.Rules };
        foreach (var (id, part) in validated)
            parsed.Sources[id] = SettingsJson.ParseSourcePolicy(part, $"policy.sources.{id}");
        return parsed;
    }

    private static SourceInstanceInfo ParseSourceBlock(string id, JsonNode value, SourceRegistry sources)
    {
        if (value is not JsonObject obj) throw new FormatException("source block: expected object");
        if (!obj.TryGetPropertyValue("enabled", out var enabledNode) || enabledNode is null
            || enabledNode.GetValueKind() is not (JsonValueKind.True or JsonValueKind.False))
            throw new FormatException("source block.enabled: expected boolean");
        obj.TryGetPropertyValue("config", out var configNode);
        return sources.Validate(id, enabledNode.GetValue<bool>(), configNode);
    }

    /// <summary>Parses a block value (without checking the source is installed).</summary>
    private static object ParseBlock(string kind, string id, JsonNode value, SourceRegistry sources) => kind switch
    {
        "policy" => ParsePolicyBlock(value, sources),
        "eval" => SettingsJson.ParseEvalConfig(value),
        "executor" => SettingsJson.ParseExecutorConfig(value),
        _ => ParseSourceBlock(id, value, sources),
    };

    private static Settings Merge(Settings settings, object parsed, string id, string kind)
    {
        var result = CloneSettings(settings);
        switch (kind)
        {
            case "policy":
                result.Policy = (PolicyConfig)parsed;
                break;
            case "eval":
                result.Eval = (EvalConfig)parsed;
                break;
            case "executor":
                result.Executor = (ExecutorConfig)parsed;
                break;
            default:
                var validated = (SourceInstanceInfo)parsed;
                result.Sources[id] = new SourceInstance { Enabled = validated.Enabled, Config = validated.Config };
                break;
        }
        return result;
    }

    private static void Guard(string kind, Settings current, Settings candidate, string origin)
    {
        if (origin == "panel") return;
        // Only the management panel may modify shell execution paths or commands.
        if (kind == "executor" && EnvironmentFingerprint(current) != EnvironmentFingerprint(candidate))
            throw new UserError("panelOnlyEnvironment");
        // Only the management panel may switch source accounts.
        if (kind == "source" && SetupChanged(current, candidate))
            throw new UserError("panelOnlyAccounts");
    }

    public async Task<SettingsSaveResult> SaveAsync(string block, JsonNode value, int revision, string origin)
    {
        var store = _host.Store;
        var sources = _host.Sources;
        var engine = _host.Engine;
        var sessions = _host.Sessions;
        bool Stale() => revision != store.BlockRevision(block);
        if (Stale()) throw new SettingsConflict("Settings changed. Reload before saving.");
        var isSource = block.StartsWith("source:", StringComparison.Ordinal);
        var id = isSource ? block[7..] : block;
        var kind = isSource ? "source" : block;
        if (kind is not ("policy" or "eval" or "executor" or "source"))
            throw new UserError("unknownBlock", new Dictionary<string, string> { ["block"] = block });
        if (kind == "source" && sources.Kind(id) is null)
            throw new UserError("sourceNotInstalled", new Dictionary<string, string> { ["source"] = id });
        var parsed = ParseBlock(kind, id, value, sources);
        var current = store.Settings();
        var candidate = Merge(current, parsed, id, kind);
        var model = block == "eval" ? candidate.Eval.Model : block == "executor" ? candidate.Executor.Model : null;
        var previousModel = block == "eval" ? current.Eval.Model : block == "executor" ? current.Executor.Model : null;
        if (model is not null && StoreJson.Serialize(model) != StoreJson.Serialize(previousModel))
        {
            try
            {
                await _host.ResolveRoleModel(model).ConfigureAwait(false);
            }
            catch (Exception error)
            {
                throw new UserError("modelUnavailable", new Dictionary<string, string>
                {
                    ["block"] = block,
                    ["error"] = error.Message,
                });
            }
        }
        Guard(kind, current, candidate, origin);
        if (SetupChanged(current, candidate))
            await _host.Setup.CheckAccounts(block, candidate).ConfigureAwait(false);
        if (Stale()) throw new SettingsConflict("Settings changed during the checks. Reload before saving.");
        // Re-read current settings after async checks in case unrelated blocks were saved concurrently.
        var old = store.Settings();
        var settings = Merge(old, parsed, id, kind);
        var normalized = Normalize(settings);
        if (StoreJson.Serialize(normalized) == StoreJson.Serialize(old))
        {
            var delivery = await sessions.Delivery($"settings:{block}").ConfigureAwait(false);
            return new SettingsSaveResult
            {
                Saved = true,
                Revision = store.BlockRevision(block),
                PolicyChanged = false,
                Restarting = false,
                ContextDelivery = delivery,
            };
        }
        var restarting = SetupChanged(old, normalized) || !_host.Setup.Configured();
        var before = PolicyRules.PolicyVersion(old);
        var after = PolicyRules.PolicyVersion(normalized);
        var effects = before == after
            ? new Dictionary<string, PolicyEffect>()
            : PolicyRules.PolicyEffects(store.Tickets.Open(), old, normalized, settingsVersion => new VersionedScope(sources, settingsVersion));
        var notified = effects.Keys.ToList();
        var oldJson = JsonNode.Parse(StoreJson.Serialize(old));
        var newJson = JsonNode.Parse(StoreJson.Serialize(normalized));
        var normalizedNode = JsonNode.Parse(StoreJson.Serialize(normalized))!;
        store.Atomic(() =>
        {
            store.SaveSettings(normalizedNode, new SettingsRecordMeta
            {
                Source = origin,
                Block = block,
                PolicyVersion = after,
                PolicyChanged = before != after,
                Notified = notified,
            });
            if (origin != "tool")
            {
                var notice = Notices.SettingsNotice(block, Notices.ChangedPaths(oldJson, newJson));
                sessions.Notify(notice.Name, notice.Value, notice.Summary);
            }
            if (before != after) engine.PolicyChanged(before, after, effects);
        });
        // Rewrite worker command shims immediately when blockedCommands changes.
        var blocked = normalized.Executor.BlockedCommands;
        if (string.Join(" ", blocked) != string.Join(" ", old.Executor.BlockedCommands))
            await _host.Setup.BlockCommands(blocked).ConfigureAwait(false);
        // When restarting, the notice stays pending until after the restart.
        var contextDelivery = restarting ? "pending" : await sessions.Delivery($"settings:{block}").ConfigureAwait(false);
        if (restarting) _host.Setup.Restart();
        else _host.RequestPass();
        return new SettingsSaveResult
        {
            Saved = true,
            Revision = store.BlockRevision(block),
            PolicyChanged = before != after,
            Restarting = restarting,
            ContextDelivery = contextDelivery,
        };
    }

    /// <summary>Pauses or resumes processing (evaluations, worker dispatch and channel delivery while Sources keep recording).</summary>
    public async Task<PauseResult> PauseAsync(bool paused, string origin)
    {
        var store = _host.Store;
        var sessions = _host.Sessions;
        var old = store.Settings();
        if (old.Paused == paused) return new PauseResult { Paused = paused };
        store.Atomic(() =>
        {
            var next = CloneSettings(old);
            next.Paused = paused;
            store.SaveSettings(JsonNode.Parse(StoreJson.Serialize(next))!, new SettingsRecordMeta
            {
                Source = origin,
                Block = "pause",
                PolicyVersion = PolicyRules.PolicyVersion(old),
                PolicyChanged = false,
                Notified = new List<string>(),
            });
            if (origin != "tool")
            {
                var notice = Notices.SettingsNotice("pause", new[] { "paused" });
                sessions.Notify(notice.Name, notice.Value, notice.Summary);
            }
        });
        await sessions.Delivery("settings:pause").ConfigureAwait(false);
        _host.RequestPass();
        return new PauseResult { Paused = paused };
    }

    /// <summary>IDs of installed, enabled Sources whose policy section can synchronize now (empty while setup is not configured).</summary>
    public List<string> Syncable()
    {
        var result = new List<string>();
        if (!_host.Setup.Configured()) return result;
        foreach (var instance in _host.Sources.Instances())
        {
            if (!instance.Installed || !instance.Enabled) continue;
            var sync = _host.Sources.Kind(instance.Id)?.Policy?.Sync;
            var part = _host.Sources.PolicyPart(instance.Id);
            if (sync is not null && part is not null && sync.Ready(part)) result.Add(instance.Id);
        }
        return result;
    }

    /// <summary>
    /// Synchronizes source id's policy section from its external source of truth, saves it as a policy revision when
    /// changed, and records the outcome in the sync:&lt;id&gt; health entry.
    /// </summary>
    public async Task<JsonObject> SyncAsync(string id)
    {
        var store = _host.Store;
        var sources = _host.Sources;
        if (!Syncable().Contains(id))
            throw new UserError("nothingToSync", new Dictionary<string, string> { ["source"] = id });
        var health = SyncHealth(id);
        try
        {
            var revision = store.BlockRevision("policy");
            var kind = sources.Kind(id) ?? throw new InvalidOperationException($"Source kind not installed: {id}");
            var policySync = kind.Policy?.Sync ?? throw new InvalidOperationException("The Source has nothing to sync");
            var currentPart = sources.PolicyPart(id) ?? new JsonObject();
            var part = await policySync.Run(_host.SourceHost, currentPart, _host.Lifetime).ConfigureAwait(false);
            if (revision != store.BlockRevision("policy"))
                throw new SettingsConflict("Policy changed during synchronization. Retry with the current settings.");
            var policy = store.Settings().Policy;
            SourcePolicy? existingSource = policy.Sources.TryGetValue(id, out var stored) ? stored : null;
            // Skip saving a new revision when the synced list is unchanged.
            if (StoreJson.Serialize(part) != StoreJson.Serialize(existingSource))
            {
                var policyJson = JsonNode.Parse(StoreJson.Serialize(policy))!.AsObject();
                if (policyJson["sources"] is not JsonObject sourcesJson)
                {
                    sourcesJson = new JsonObject();
                    policyJson["sources"] = sourcesJson;
                }
                sourcesJson[id] = part.DeepClone();
                await SaveAsync("policy", policyJson, revision, "sync").ConfigureAwait(false);
            }
            var allowedCount = part["allowed"] is JsonArray allowed ? allowed.Count : 0;
            health.Set(new Health { State = "ready", Detail = $"{allowedCount} allowed", At = JsDate.NowIso() });
            RetrySync(id, false);
            return part;
        }
        catch (Exception error)
        {
            health.Set(new Health { State = "error", Detail = error.Message, At = JsDate.NowIso() });
            RetrySync(id, true);
            throw;
        }
    }

    /// <summary>Rereads a Source's display names immediately and returns names not present in the stored label map before this read.</summary>
    public async Task<RefreshLabelsResult> RefreshLabelsAsync(string id)
    {
        var store = _host.Store;
        var sources = _host.Sources;
        var instance = sources.Instance(id);
        var kind = instance is not null ? sources.Kind(instance.Kind) : null;
        if (kind?.RefreshLabels is null) throw new UserError("noLabels");
        var before = store.TryGet<Dictionary<string, string>>(Kv.Sources.Labels(id), out var stored)
            ? stored
            : new Dictionary<string, string>();
        var after = await kind.RefreshLabels(_host.SourceHost, _host.Lifetime).ConfigureAwait(false);
        return new RefreshLabelsResult
        {
            Added = after.Where(pair => !before.ContainsKey(pair.Key))
                .Select(pair => pair.Value)
                .OrderBy(name => name, StringComparer.CurrentCulture)
                .ToList(),
        };
    }
}
