using System.Text.Json.Nodes;

namespace RHarness.Core;

public sealed class SourceDeclaration
{
    public string Kind { get; set; } = "";
    public IReadOnlyList<VariableSpec> Variables { get; set; } = Array.Empty<VariableSpec>();
}

public sealed class SourceEnvironmentEntry
{
    public SourceKind Kind { get; set; } = null!;
    public SourceEnvironment Environment { get; set; } = null!;
    public JsonObject Config { get; set; } = new();
}

/// <summary>
/// Manages registered SourceKind plugins, validates their instance and policy configurations, and implements SourceScope
/// for the Engine. Claims each registered kind's health entries on HealthBoard and mediates access to source channels,
/// links, environment variables and thread context readers for Runtime, Settings, Outbox and MasterAssessor.
/// </summary>
public sealed class SourceRegistry : ISourceScope
{
    private readonly Func<Settings> _settings;
    private readonly HealthBoard _board;
    private readonly Func<SourceKind, Action> _registered;
    private readonly Dictionary<string, SourceKind> _kinds = new();
    private readonly Dictionary<string, IHealthEntry> _health = new();

    public SourceRegistry(Func<Settings> settings, HealthBoard? board = null, Func<SourceKind, Action>? registered = null)
    {
        _settings = settings;
        _board = board ?? new HealthBoard();
        _registered = registered ?? (_ => () => { });
    }

    /// <summary>
    /// Registers a SourceKind, claims its health entries on HealthBoard (rejecting sync: prefixes owned by Settings),
    /// and returns an unregister disposer.
    /// </summary>
    public Action Register(SourceKind kind)
    {
        if (_kinds.ContainsKey(kind.Kind)) throw new InvalidOperationException($"Source kind already registered: {kind.Kind}");
        Exception Refused(string name) => new InvalidOperationException($"Source kind {kind.Kind} declares the health entry {name}, which another part reports");
        var synced = kind.Health.FirstOrDefault(name => name.StartsWith("sync:", StringComparison.Ordinal));
        if (synced is not null) throw Refused(synced);
        var entries = new Dictionary<string, IHealthEntry>();
        void Release()
        {
            foreach (var (name, entry) in entries)
            {
                entry.Release();
                _health.Remove(name);
            }
        }
        foreach (var name in kind.Health)
        {
            try
            {
                entries[name] = _board.Claim(name, new Health { State = "starting", Detail = "" });
            }
            catch (Exception)
            {
                Release();
                throw Refused(name);
            }
        }
        foreach (var (name, entry) in entries) _health[name] = entry;
        _kinds[kind.Kind] = kind;
        var unregistered = _registered(kind);
        return () =>
        {
            _kinds.Remove(kind.Kind);
            Release();
            unregistered();
        };
    }

    /// <summary>
    /// Returns the active health entries for names. A Source context writes through the entries it received when built,
    /// so reports sent after that registration ended do nothing even if the kind registers again.
    /// </summary>
    public Dictionary<string, IHealthEntry> HealthEntries(IReadOnlyList<string> names)
    {
        var result = new Dictionary<string, IHealthEntry>();
        foreach (var name in names)
            if (_health.TryGetValue(name, out var entry)) result[name] = entry;
        return result;
    }

    public SourceKind? Kind(string id) => _kinds.TryGetValue(id, out var kind) ? kind : null;

    private IEnumerable<SourceKind> OrderedKinds() => _kinds.Values.OrderBy(kind => kind.Kind, StringComparer.Ordinal);

    /// <summary>
    /// Every registered kind's instance ordered by ID, followed by stored instances whose kind is not installed
    /// (with their config kept as stored).
    /// </summary>
    public List<SourceInstanceView> Instances(Settings? settings = null)
    {
        settings ??= _settings();
        var result = new List<SourceInstanceView>();
        foreach (var kind in OrderedKinds())
        {
            settings.Sources.TryGetValue(kind.Kind, out var stored);
            var instance = Resolve(kind, stored);
            result.Add(new SourceInstanceView
            {
                Id = instance.Id,
                Kind = instance.Kind,
                Enabled = instance.Enabled,
                Config = instance.Config,
                Installed = true,
            });
        }
        foreach (var (id, stored) in settings.Sources)
        {
            if (_kinds.ContainsKey(id)) continue;
            result.Add(new SourceInstanceView
            {
                Id = id,
                Kind = id,
                Enabled = stored.Enabled,
                Config = stored.Config ?? new JsonObject(),
                Installed = false,
            });
        }
        return result;
    }

    public SourceInstanceInfo? Instance(string id, Settings? settings = null)
    {
        var kind = Kind(id);
        if (kind is null) return null;
        settings ??= _settings();
        settings.Sources.TryGetValue(id, out var stored);
        return Resolve(kind, stored);
    }

    public SourceInstanceInfo Validate(string id, bool enabled, JsonNode? config)
    {
        var kind = Kind(id) ?? throw new InvalidOperationException($"Source kind not installed: {id}");
        return new SourceInstanceInfo { Id = id, Kind = id, Enabled = enabled, Config = kind.ParseConfig(config) };
    }

    /// <summary>
    /// Validates each Source's part of a submitted Policy against its kind; policy parts for uninstalled Source kinds
    /// are kept as stored. The admission table is validated by the Policy's own schema, shared across all kinds.
    /// </summary>
    public Dictionary<string, JsonObject> ValidatePolicy(Dictionary<string, JsonObject> parts)
    {
        var result = new Dictionary<string, JsonObject>();
        foreach (var (id, part) in parts)
        {
            var policy = Kind(id)?.Policy;
            if (policy is null)
            {
                result[id] = (JsonObject)part.DeepClone();
                continue;
            }
            var rest = (JsonObject)part.DeepClone();
            JsonNode? admission = null;
            if (rest.TryGetPropertyValue("admission", out var admissionNode))
            {
                admission = admissionNode;
                rest.Remove("admission");
            }
            var parsed = policy.Parse(rest);
            var table = SettingsJson.ParseAdmissionTable(admission, $"{id}.admission");
            parsed["admission"] = JsonNode.Parse(StoreJson.Serialize(table));
            result[id] = parsed;
        }
        return result;
    }

    private static JsonObject PolicySourceToJson(SourcePolicy part)
        => JsonNode.Parse(StoreJson.Serialize(part))!.AsObject();

    public JsonObject? PolicyPart(string id, Settings? settings = null)
    {
        var policy = Kind(id)?.Policy;
        if (policy is null) return null;
        settings ??= _settings();
        SourcePolicy? stored = settings.Policy.Sources.TryGetValue(id, out var found) ? found : null;
        var storedJson = stored is not null ? PolicySourceToJson(stored) : new JsonObject();
        var rest = (JsonObject)storedJson.DeepClone();
        rest.Remove("admission");
        JsonObject parsed;
        try
        {
            parsed = policy.Parse(rest);
        }
        catch (Exception)
        {
            parsed = policy.Parse(new JsonObject());
        }
        Dictionary<string, AdmissionRow> admission;
        try
        {
            admission = storedJson.TryGetPropertyValue("admission", out var admissionNode)
                ? SettingsJson.ParseAdmissionTable(admissionNode, $"{id}.admission")
                : new Dictionary<string, AdmissionRow>();
        }
        catch (Exception)
        {
            admission = new Dictionary<string, AdmissionRow>();
        }
        parsed["admission"] = JsonNode.Parse(StoreJson.Serialize(admission));
        return parsed;
    }

    private static JsonObject AddressJson(Dictionary<string, string> address)
    {
        var result = new JsonObject();
        foreach (var (key, value) in address) result[key] = value;
        return result;
    }

    public bool ChannelAllowed(ChannelRef channel, Settings? settings = null)
    {
        var kind = Kind(channel.Source);
        if (kind is null) return false;
        settings ??= _settings();
        settings.Sources.TryGetValue(channel.Source, out var stored);
        var instance = Resolve(kind, stored);
        return instance.Enabled && (kind.Channel?.Allowed?.Invoke(AddressJson(channel.Address), instance.Config) ?? true);
    }

    /// <summary>Environment variable declarations for every installed kind, whether enabled or disabled.</summary>
    public List<SourceDeclaration> Declarations()
        => OrderedKinds()
            .Where(kind => kind.Environment is not null)
            .Select(kind => new SourceDeclaration { Kind = kind.Kind, Variables = kind.Environment!.Variables })
            .ToList();

    public List<SourceEnvironmentEntry> Environments(Settings? settings = null)
    {
        settings ??= _settings();
        var entries = new List<SourceEnvironmentEntry>();
        foreach (var kind in OrderedKinds())
        {
            if (kind.Environment is null) continue;
            settings.Sources.TryGetValue(kind.Kind, out var stored);
            var instance = Resolve(kind, stored);
            if (instance.Enabled)
                entries.Add(new SourceEnvironmentEntry { Kind = kind, Environment = kind.Environment, Config = instance.Config });
        }
        return entries;
    }

    /// <summary>
    /// Sends a message idempotently through its Channel's kind; returns "waiting" while the kind is not installed, or
    /// "gone" when the target (or a kind without channels) can never receive it.
    /// </summary>
    public async Task<string> SendAsync(OutboundMessage message, Commands commands, object? state = null)
    {
        var kind = Kind(message.Channel.Source);
        if (kind is null) return "waiting";
        if (kind.Channel is null) return "gone";
        return await kind.Channel.Send(new SourceSendHost { Commands = commands, State = state }, message).ConfigureAwait(false);
    }

    public ChannelLink Link(ChannelRef channel, ChannelLinks links)
    {
        var link = Kind(channel.Source)?.Channel?.Link?.Invoke(AddressJson(channel.Address), links);
        return link ?? new ChannelLink
        {
            Url = "",
            Label = new LocalizedText { Zh = channel.Source, En = channel.Source },
        };
    }

    public FindResult Find(string query)
    {
        var result = new FindResult();
        var threads = new HashSet<string>(StringComparer.Ordinal);
        var terms = new HashSet<string>(StringComparer.Ordinal);
        foreach (var kind in OrderedKinds())
        {
            var found = kind.Find?.Invoke(query);
            if (found is null) continue;
            foreach (var thread in found.Threads)
                if (threads.Add(thread)) result.Threads.Add(thread);
            foreach (var term in found.Terms)
                if (terms.Add(term)) result.Terms.Add(term);
        }
        return result;
    }

    public string? RepliesTo(Trigger trigger) => Kind(trigger.Source)?.RepliesTo?.Invoke(trigger);

    public TriggerContext? ThreadContextFor(Trigger trigger, Settings? settings = null)
    {
        var kind = Kind(trigger.Source);
        var context = kind?.ThreadContext;
        if (kind is null || context is null) return null;
        settings ??= _settings();
        settings.Sources.TryGetValue(kind.Kind, out var stored);
        var config = Resolve(kind, stored).Config;
        return new TriggerContext
        {
            MessageId = context.MessageId(trigger),
            Read = (commands, part, cursor) => context.Read(commands, trigger, part, cursor, config, CancellationToken.None),
            Images = text => context.Images?.Invoke(text) ?? new List<string>(),
            Image = (agent, commands, message, key, stateDir, signal) =>
            {
                if (context.Image is null) throw new InvalidOperationException($"The {kind.Kind} Source has no images");
                return context.Image(agent, commands, trigger, message, key, stateDir, signal);
            },
        };
    }

    public ScopeResult Scope(string source, JsonObject meta) => Scope(source, meta, null);

    public ScopeResult Scope(string source, JsonObject meta, Settings? settings)
    {
        settings ??= _settings();
        var kind = Kind(source);
        var hasStored = settings.Sources.TryGetValue(source, out var stored);
        // Without its kind plugin the stored scope cannot be evaluated, so a configured Source whose plugin is missing listens to nothing.
        if (kind is null)
            return hasStored ? ScopeResult.Filter("source_not_installed") : ScopeResult.Listen(false);
        var instance = Resolve(kind, stored);
        if (!instance.Enabled) return ScopeResult.Filter("source_disabled");
        return kind.Scope is not null ? kind.Scope(meta, instance.Config) : ScopeResult.Listen(false);
    }

    /// <summary>Falls back to schema defaults and disables the instance when stored configuration fails validation.</summary>
    private static SourceInstanceInfo Resolve(SourceKind kind, SourceInstance? stored)
    {
        JsonObject config;
        bool parsed;
        try
        {
            config = kind.ParseConfig(stored?.Config ?? new JsonObject());
            parsed = true;
        }
        catch (Exception)
        {
            parsed = false;
            config = kind.ParseConfig(new JsonObject());
        }
        return new SourceInstanceInfo
        {
            Id = kind.Kind,
            Kind = kind.Kind,
            Enabled = parsed && (stored?.Enabled ?? true),
            Config = config,
        };
    }
}
