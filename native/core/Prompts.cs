using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace RHarness.Core;

public sealed class PromptOverrideConfig
{
    public string Text { get; set; } = "";
    public string? Base { get; set; }
}

public sealed class PromptConfig
{
    public string Communication { get; set; } = "";
    public string Scope { get; set; } = "";
    public string Delivery { get; set; } = "";
    public Dictionary<string, string> Skills { get; set; } = new();
    public Dictionary<string, PromptOverrideConfig>? Overrides { get; set; }
}

public sealed class PromptLegacy
{
    public JsonNode? Config { get; set; }
}

public sealed class PromptVersion : IVersionedRecord
{
    public int Revision { get; set; }
    public int? PreviousRevision { get; set; }
    public string SavedAt { get; set; } = "";
    public string Source { get; set; } = "defaults";
    public PromptConfig Config { get; set; } = new();
    /// <summary>Original unmigrated config preserved when differences cannot be compared across schema versions.</summary>
    public PromptLegacy? Legacy { get; set; }
}

public sealed class PromptConflict : Exception
{
    public PromptConflict(string message) : base(message) { }
}

public sealed class PromptPolicySection
{
    public string Key { get; set; } = "";
    public string Text { get; set; } = "";
}

public sealed class PromptPart
{
    public string Name { get; set; } = "";
    /// <summary>fixed | team | generated</summary>
    public string Kind { get; set; } = "";
    public string? Key { get; set; }
    public string? Heading { get; set; }
    public string Text { get; set; } = "";
}

public sealed class PromptPreviewParts
{
    public List<PromptPart> Orchestrator { get; set; } = new();
    public List<PromptPart> Worker { get; set; } = new();
}

public sealed class PromptPreview
{
    public string Orchestrator { get; set; } = "";
    public string Worker { get; set; } = "";
    public PromptPreviewParts Parts { get; set; } = new();
    public Dictionary<string, string> Skills { get; set; } = new();
    public string Scope { get; set; } = "";
}

public sealed class DefaultChange
{
    public string Part { get; set; } = "";
    public string? Base { get; set; }
    public string? Previous { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public bool Removed { get; set; }
}

public sealed class PromptHistoryEntry
{
    public int Revision { get; set; }
    public int? PreviousRevision { get; set; }
    public string SavedAt { get; set; } = "";
    public string Source { get; set; } = "";
    public PromptLegacy? Legacy { get; set; }
    public List<string> Changed { get; set; } = new();
}

public sealed class PromptHistory
{
    public List<PromptHistoryEntry> Revisions { get; set; } = new();
    [JsonPropertyName("next_offset")]
    public int? NextOffset { get; set; }
}

public sealed class PromptSaveResult
{
    public int Revision { get; set; }
    public string Effect { get; set; } = "next-request";
    [JsonPropertyName("context_delivery")]
    public string ContextDelivery { get; set; } = "";
}

/// <summary>Sessions port used by prompt saves to notify the main Session and report delivery state.</summary>
public interface IPromptSessions
{
    void Notify(string name, JsonObject value, string summary);
    Task<string> Delivery(string prefix);
}

/// <summary>A built-in part a team may override: the roles that read it, its text and the placeholders a template's override keeps.</summary>
public sealed class BuiltInPart
{
    public IReadOnlyList<string> Roles { get; init; } = Array.Empty<string>();
    public string Text { get; init; } = "";
    public IReadOnlyList<string>? Placeholders { get; init; }
}

/// <summary>
/// Stores numbered prompt configurations in Store via Versions and composes role system prompts and skills with the
/// execution environment. Sessions reads the composed prompts and skills for orchestrator and worker runs, while
/// management routes and tools validate, preview and save revisions through it.
/// </summary>
public sealed class Prompts
{
    public static readonly IReadOnlyList<string> TeamSections = new[] { "communication", "scope", "delivery" };
    private static readonly Dictionary<string, string> TeamHeadings = new()
    {
        ["communication"] = "Communication",
        ["scope"] = "Ticket scope",
        ["delivery"] = "Delivery requirements",
    };
    public static readonly Regex SkillName = new(@"^[a-z][a-z0-9-]*$", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    public const string SkillPrefix = "dsh-superagent-";

    private const string EnvironmentHeading = "Execution environment (from this installation's settings; it takes precedence over any repository or account named elsewhere in these instructions; an empty value means that part is not configured here). The prepare command of a ticket directory reads the same variables:";
    private const string PolicyHead = "## Policy\nPolicy version {version}; accept mode {mode}. The accept mode and the rules decide proactive candidates only: an explicit request is routed as dispatch says, in any mode and whatever the rules.";
    private const string WaitingForSetup = "Execution environment: dsh-superagent is waiting for setup; the management panel names what is missing.";

    private static readonly Regex Placeholder = new(@"\{(\w+)\}", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex WhitespaceLineBreaks = new(@"\s*\n\s*", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static Dictionary<string, BuiltInPart>? _parts;

    private readonly Store _store;
    private readonly Func<int> _maxChars;
    private readonly Func<IReadOnlyList<Variable>?> _environment;
    private readonly Func<bool> _feishu;
    private readonly Versions<PromptVersion> _versions;

    public Prompts(Store store, Func<int> maxChars, Func<IReadOnlyList<Variable>?> environment, Func<bool> feishu)
    {
        _store = store;
        _maxChars = maxChars;
        _environment = environment;
        _feishu = feishu;
        _versions = new Versions<PromptVersion>(store, Kv.Prompts.Revision, "prompt-version:", Kv.Prompts.Version);
    }

    private static IReadOnlyList<string> BothRoles => new[] { "orchestrator", "worker" };
    private static IReadOnlyList<string> MainOnly => new[] { "orchestrator" };
    private static IReadOnlyList<string> WorkerOnly => new[] { "worker" };

    /// <summary>The built-in parts of both roles' prompts, the two Source skills and the templates of generated parts.</summary>
    public static IReadOnlyDictionary<string, BuiltInPart> BuiltInParts() => _parts ??= new Dictionary<string, BuiltInPart>
    {
        ["runtime/shared"] = new() { Roles = BothRoles, Text = PromptContext.SharedPrompt },
        ["runtime/orchestrator"] = new() { Roles = MainOnly, Text = PromptContext.MasterPrompt },
        ["runtime/worker"] = new() { Roles = WorkerOnly, Text = PromptContext.WorkerPrompt },
        ["runtime/subscriptions"] = new() { Roles = BothRoles, Text = $"## subscriptions\n{PromptContext.Guides["subscriptions"]}" },
        ["runtime/replies"] = new() { Roles = BothRoles, Text = $"## replies\n{PromptContext.Guides["replies"]}" },
        ["runtime/dispatch"] = new() { Roles = MainOnly, Text = $"## dispatch\n{PromptContext.Guides["dispatch"]}" },
        ["runtime/work"] = new() { Roles = WorkerOnly, Text = $"## work\n{PromptContext.Guides["work"]}" },
        ["runtime/admission"] = new() { Roles = MainOnly, Text = PromptContext.MainAdmissionPolicy },
        ["runtime/handoff/orchestrator"] = new() { Roles = MainOnly, Text = PromptContext.HandoffPolicy("orchestrator") },
        ["runtime/handoff/worker"] = new() { Roles = WorkerOnly, Text = PromptContext.HandoffPolicy("worker") },
        ["runtime/environment"] = new() { Roles = BothRoles, Text = $"{EnvironmentHeading}\n{{variables}}", Placeholders = new[] { "{variables}" } },
        ["runtime/policy"] = new() { Roles = MainOnly, Text = $"{PolicyHead} The enabled rules, by name and id:\n{{rules}}", Placeholders = new[] { "{version}", "{mode}", "{rules}" } },
        ["runtime/policy/none"] = new() { Roles = MainOnly, Text = $"{PolicyHead} No rule is enabled: a proactive candidate can only be ignored.", Placeholders = new[] { "{version}", "{mode}" } },
        ["skill/feishu"] = new() { Roles = BothRoles, Text = $"{PromptContext.SourceSkills["feishu"]}\n\n## CLI usage\n{PromptContext.CliNotes}" },
        ["skill/github"] = new() { Roles = BothRoles, Text = $"{PromptContext.SourceSkills["github"]}\n\n## CLI usage\n{PromptContext.CliNotes}" },
    };

    /// <summary>The key of a built-in text, which an override's base records.</summary>
    public static string BuiltInBase(string text) => Ids.Key("prompt-built-in", text);

    /// <summary>The built-in part a key names, if any.</summary>
    public static BuiltInPart? BuiltInPart(string part)
        => BuiltInParts().TryGetValue(part, out var builtIn) ? builtIn : null;

    private static string BuiltIn(PromptConfig config, string part)
    {
        if (config.Overrides is not null && config.Overrides.TryGetValue(part, out var overridden)) return overridden.Text;
        return BuiltInParts()[part].Text;
    }

    /// <summary>Fill a template's placeholders in one pass, so text filled in is not read for placeholders again.</summary>
    private static string FillTemplate(string template, IReadOnlyDictionary<string, string> values)
        => Placeholder.Replace(template, match =>
        {
            var name = match.Groups[1].Value;
            return values.TryGetValue(name, out var value) ? value : match.Value;
        });

    /// <summary>The execution environment part: its template with the variables, or, while setup waits, that it waits.</summary>
    public static string EnvironmentSection(PromptConfig config, IReadOnlyList<Variable>? variables)
        => variables is not null
            ? FillTemplate(BuiltIn(config, "runtime/environment"), new Dictionary<string, string>
            {
                ["variables"] = ExecutionEnvironment.EnvironmentLines(variables),
            })
            : WaitingForSetup;

    public static PromptConfig DefaultPrompts() => new()
    {
        Communication = PromptContext.TeamDefaults.Communication,
        Scope = PromptContext.TeamDefaults.Scope,
        Delivery = PromptContext.TeamDefaults.Delivery,
        Skills = new Dictionary<string, string>(),
    };

    /// <summary>
    /// The main Session's Policy section: the Policy version and accept mode and every enabled rule, each on one line.
    /// </summary>
    public static PromptPolicySection PolicySection(Settings settings, PromptConfig? config = null)
    {
        config ??= DefaultPrompts();
        static string Line(string text) => WhitespaceLineBreaks.Replace(text, " ");
        var rules = settings.Policy.Rules
            .Where(rule => rule.Enabled)
            .Select(rule => $"- {Line(rule.Name)} ({rule.Id}): {Line(rule.Instruction)}")
            .ToList();
        var part = rules.Count > 0 ? "runtime/policy" : "runtime/policy/none";
        return new PromptPolicySection
        {
            Key = part,
            Text = FillTemplate(BuiltIn(config, part), new Dictionary<string, string>
            {
                ["version"] = PolicyRules.PolicyVersion(settings),
                ["mode"] = settings.Eval.Mode,
                ["rules"] = string.Join("\n", rules),
            }),
        };
    }

    /// <summary>Assemble a role's system prompt sections in order from fixed templates, team sections and generated parts.</summary>
    public static List<PromptPart> PromptParts(PromptConfig config, string role, string? environment = null, PromptPolicySection? policy = null)
    {
        var parts = new List<PromptPart>();
        PromptPart Fixed(string name, string? part = null) => new()
        {
            Name = name,
            Kind = "fixed",
            Key = part ?? name,
            Text = BuiltIn(config, part ?? name),
        };
        PromptPart Team(string name)
        {
            var heading = $"## {TeamHeadings[name]}";
            var text = name switch
            {
                "communication" => config.Communication,
                "scope" => config.Scope,
                _ => config.Delivery,
            };
            return new PromptPart
            {
                Name = name,
                Kind = "team",
                Heading = heading,
                Text = text.Length > 0 ? $"{heading}\n{text}" : "",
            };
        }
        parts.Add(Fixed("runtime/shared"));
        parts.Add(Fixed($"runtime/{role}"));
        foreach (var section in TeamSections) parts.Add(Team(section));
        foreach (var name in new[] { "subscriptions", "replies", role == "orchestrator" ? "dispatch" : "work" })
            parts.Add(Fixed($"runtime/{name}"));
        if (role == "orchestrator") parts.Add(Fixed("runtime/admission"));
        parts.Add(Fixed("runtime/handoff", $"runtime/handoff/{role}"));
        if (!string.IsNullOrEmpty(environment))
            parts.Add(new PromptPart { Name = "runtime/environment", Kind = "generated", Key = "runtime/environment", Text = environment });
        if (role == "orchestrator" && policy is not null)
            parts.Add(new PromptPart { Name = "runtime/policy", Kind = "generated", Key = policy.Key, Text = policy.Text });
        return parts.Where(part => part.Text.Length > 0).ToList();
    }

    public static string ComposePrompt(PromptConfig config, string role, string? environment = null, PromptPolicySection? policy = null)
        => string.Join("\n\n", PromptParts(config, role, environment, policy).Select(part => part.Text));

    public static string ComposeSkill(PromptConfig config, string name)
        => name is "feishu" or "github" ? BuiltIn(config, $"skill/{name}") : config.Skills.TryGetValue(name, out var text) ? text : "";

    // Instance behaviour

    /// <summary>A role's prompt; the main Session's Policy section follows the settings as they are now, at each model request.</summary>
    public string Compose(PromptConfig config, string role, IReadOnlyList<Variable>? variables = null)
    {
        variables ??= _environment();
        return ComposePrompt(config, role, EnvironmentSection(config, variables),
            role == "orchestrator" ? PolicySection(_store.Settings(), config) : null);
    }

    /// <summary>Returns skills to register in every Session: built-in Source skills followed by team skills.</summary>
    public List<(string Name, string Text)> Skills(PromptConfig config)
    {
        var names = new List<string>();
        if (_feishu()) names.Add("feishu");
        names.Add("github");
        names.AddRange(config.Skills.Keys);
        return names.Select(name => (name, ComposeSkill(config, name))).ToList();
    }

    public PromptVersion Current()
    {
        var revision = _versions.Revision();
        if (revision > 0) return Version(revision);
        return new PromptVersion
        {
            Revision = 0,
            PreviousRevision = null,
            SavedAt = "",
            Source = "defaults",
            Config = DefaultPrompts(),
        };
    }

    /// <summary>Reads a revision by number; revision 0 resolves to built-in defaults before the first save persists it.</summary>
    public PromptVersion Version(int revision)
    {
        var version = _versions.Get(revision);
        if (version is null && revision == 0 && _versions.Revision() == 0) version = Current();
        if (version is null)
            throw new UserError("unknownPromptRevision", new Dictionary<string, string>
            {
                ["revision"] = revision.ToString(System.Globalization.CultureInfo.InvariantCulture),
            });
        return version;
    }

    private static PromptConfig ParsePromptConfig(JsonNode value)
    {
        if (value is not JsonObject obj) throw new FormatException("Prompt configuration must be an object");
        foreach (var pair in obj)
            if (pair.Key is not ("communication" or "scope" or "delivery" or "skills" or "overrides"))
                throw new FormatException($"Prompt configuration has an unrecognized key: {pair.Key}");
        static string RequiredString(JsonObject node, string name, string path)
        {
            if (!node.TryGetPropertyValue(name, out var child) || child is null || child.GetValueKind() != JsonValueKind.String)
                throw new FormatException($"{path}: expected string");
            return child.GetValue<string>();
        }
        var config = new PromptConfig
        {
            Communication = RequiredString(obj, "communication", "communication"),
            Scope = RequiredString(obj, "scope", "scope"),
            Delivery = RequiredString(obj, "delivery", "delivery"),
        };
        if (!obj.TryGetPropertyValue("skills", out var skillsNode) || skillsNode is not JsonObject skills)
            throw new FormatException("skills: expected object");
        foreach (var pair in skills)
        {
            if (!SkillName.IsMatch(pair.Key)) throw new FormatException($"skills: invalid name '{pair.Key}'");
            if (PromptContext.SourceSkills.ContainsKey(pair.Key)) throw new FormatException("This name belongs to a built-in skill");
            if (pair.Value is null || pair.Value.GetValueKind() != JsonValueKind.String)
                throw new FormatException($"skills.{pair.Key}: expected string");
            config.Skills[pair.Key] = pair.Value.GetValue<string>();
        }
        if (obj.TryGetPropertyValue("overrides", out var overridesNode) && overridesNode is not null)
        {
            if (overridesNode is not JsonObject overrides) throw new FormatException("overrides: expected object");
            config.Overrides = new Dictionary<string, PromptOverrideConfig>();
            foreach (var pair in overrides)
            {
                if (pair.Value is not JsonObject overrideObject)
                    throw new FormatException($"overrides.{pair.Key}: expected object");
                foreach (var inner in overrideObject)
                    if (inner.Key is not ("text" or "base"))
                        throw new FormatException($"overrides.{pair.Key}: unrecognized key {inner.Key}");
                string? @base = null;
                if (overrideObject.TryGetPropertyValue("base", out var baseNode) && baseNode is not null)
                {
                    if (baseNode.GetValueKind() != JsonValueKind.String)
                        throw new FormatException($"overrides.{pair.Key}.base: expected string");
                    @base = baseNode.GetValue<string>();
                }
                config.Overrides[pair.Key] = new PromptOverrideConfig
                {
                    Text = RequiredString(overrideObject, "text", $"overrides.{pair.Key}.text"),
                    Base = @base,
                };
            }
        }
        return config;
    }

    /// <summary>
    /// Parse a configuration: an override names a built-in part, holds text and keeps its template's placeholders, and records
    /// the built-in text it was edited from; it goes once its text is the built-in text again, and so does one of a part
    /// this version no longer has that the saved version holds.
    /// </summary>
    public PromptConfig Validate(JsonNode value)
    {
        var parsed = ParsePromptConfig(value);
        var saved = Current().Config.Overrides ?? new Dictionary<string, PromptOverrideConfig>();
        var kept = new Dictionary<string, PromptOverrideConfig>();
        foreach (var (name, overridden) in parsed.Overrides ?? new Dictionary<string, PromptOverrideConfig>())
        {
            var part = BuiltInPart(name);
            if (part is null && saved.ContainsKey(name)) continue;
            if (part is null)
                throw new UserError("unknownPromptPart", new Dictionary<string, string> { ["part"] = name });
            if (string.IsNullOrWhiteSpace(overridden.Text))
                throw new UserError("promptPartEmpty", new Dictionary<string, string> { ["part"] = name });
            var missing = (part.Placeholders ?? Array.Empty<string>()).Where(placeholder => !overridden.Text.Contains(placeholder, StringComparison.Ordinal)).ToList();
            if (missing.Count > 0)
                throw new UserError("promptPlaceholders", new Dictionary<string, string>
                {
                    ["part"] = name,
                    ["placeholders"] = string.Join(", ", missing),
                });
            var savedBase = saved.TryGetValue(name, out var existing) ? existing.Base : null;
            var @base = overridden.Base ?? savedBase ?? BuiltInBase(part.Text);
            if (overridden.Text == part.Text) continue;
            kept[name] = new PromptOverrideConfig { Text = overridden.Text, Base = @base };
        }
        var result = new PromptConfig
        {
            Communication = parsed.Communication,
            Scope = parsed.Scope,
            Delivery = parsed.Delivery,
            Skills = parsed.Skills,
            Overrides = kept.Count > 0 ? kept : null,
        };
        var limit = _maxChars();
        if (StoreJson.Serialize(result).Length > limit)
            throw new UserError("promptTooLong", new Dictionary<string, string>
            {
                ["limit"] = limit.ToString(System.Globalization.CultureInfo.InvariantCulture),
            });
        return result;
    }

    /// <summary>
    /// The overrides of config whose built-in part changed since the team edited it, by the base they were edited from,
    /// each with the built-in text of that base when this installation kept it, and those of a part this version no longer has.
    /// </summary>
    public List<DefaultChange> DefaultChanged(PromptConfig config)
    {
        var changes = new List<DefaultChange>();
        foreach (var (part, overridden) in config.Overrides ?? new Dictionary<string, PromptOverrideConfig>())
        {
            var now = BuiltInPart(part);
            if (now is null)
            {
                changes.Add(new DefaultChange { Part = part, Base = overridden.Base, Removed = true });
                continue;
            }
            if (overridden.Base is null || overridden.Base == BuiltInBase(now.Text)) continue;
            string? previous = _store.TryGet<string>(Kv.Prompts.BuiltIn(overridden.Base), out var stored) ? stored : null;
            changes.Add(new DefaultChange { Part = part, Base = overridden.Base, Previous = previous });
        }
        return changes;
    }

    public PromptPreview Preview(JsonNode value)
    {
        var config = Validate(value);
        var environment = EnvironmentSection(config, _environment());
        var policy = PolicySection(_store.Settings(), config);
        return new PromptPreview
        {
            Orchestrator = ComposePrompt(config, "orchestrator", environment, policy),
            Worker = ComposePrompt(config, "worker", environment),
            Parts = new PromptPreviewParts
            {
                Orchestrator = PromptParts(config, "orchestrator", environment, policy),
                Worker = PromptParts(config, "worker", environment),
            },
            Skills = Skills(config).ToDictionary(pair => pair.Name, pair => pair.Text),
            Scope = "Team sections, skills, and overrides of built-in parts, which follow their built-in text until overridden. Workers additionally inherit the host prompt and repository AGENTS.md. Prompt text changes what the agents are told, not what dsh-superagent allows: tool permissions, the gate and account wrappers stay.",
        };
    }

    public PromptVersion Save(JsonNode value, int baseRevision, string source)
    {
        var config = Validate(value);
        return _store.Atomic(() =>
        {
            var previous = Current();
            if (previous.Revision != baseRevision)
                throw new PromptConflict($"Prompt version changed to {previous.Revision}; compare the latest version before saving");
            // Persist the built-in defaults as revision 0 before recording the first custom revision.
            if (previous.Revision == 0 && _versions.Get(0) is null) _versions.Keep(previous);
            // The built-in text each override was edited from, kept to show what an upgrade changed in it.
            foreach (var (part, overridden) in config.Overrides ?? new Dictionary<string, PromptOverrideConfig>())
            {
                var text = BuiltInParts()[part].Text;
                var @base = overridden.Base!;
                if (@base == BuiltInBase(text) && !_store.TryGet<string>(Kv.Prompts.BuiltIn(@base), out _))
                    _store.Set(Kv.Prompts.BuiltIn(@base), text);
            }
            return _versions.Save(revision => new PromptVersion
            {
                Revision = revision,
                PreviousRevision = previous.Revision,
                SavedAt = JsDate.NowIso(),
                Source = source,
                Config = config,
            });
        });
    }

    private static Dictionary<string, string> EntriesOf(PromptConfig value)
    {
        var entries = new Dictionary<string, string>
        {
            ["communication"] = value.Communication,
            ["scope"] = value.Scope,
            ["delivery"] = value.Delivery,
        };
        foreach (var (name, text) in value.Skills) entries["skill/" + name] = text;
        foreach (var (part, overridden) in value.Overrides ?? new Dictionary<string, PromptOverrideConfig>())
            entries[part] = StoreJson.Serialize(overridden);
        return entries;
    }

    public PromptHistory History(int offset = 0, int limit = 20)
    {
        var current = Current();
        var count = Math.Min(limit, Math.Max(0, current.Revision + 1 - offset));
        var revisions = new List<PromptHistoryEntry>();
        for (var index = 0; index < count; index++)
        {
            var revision = current.Revision - offset - index;
            var version = revision == 0 && current.Revision == 0 ? current : Version(revision);
            var previousVersion = version.PreviousRevision is null ? null : _versions.Get(version.PreviousRevision.Value);
            var previousConfig = previousVersion?.Config;
            var legacy = version.Legacy is not null || (version.PreviousRevision is not null && previousVersion?.Legacy is not null);
            var entry = new PromptHistoryEntry
            {
                Revision = version.Revision,
                PreviousRevision = version.PreviousRevision,
                SavedAt = version.SavedAt,
                Source = version.Source,
                Legacy = version.Legacy,
            };
            if (legacy)
            {
                entry.Changed = new List<string> { "legacy" };
                revisions.Add(entry);
                continue;
            }
            var before = previousConfig is null ? new Dictionary<string, string>() : EntriesOf(previousConfig);
            var after = EntriesOf(version.Config);
            var changed = new List<string>();
            if (previousConfig is not null)
            {
                var seen = new HashSet<string>(StringComparer.Ordinal);
                foreach (var name in before.Keys.Concat(after.Keys))
                {
                    if (!seen.Add(name)) continue;
                    before.TryGetValue(name, out var beforeValue);
                    after.TryGetValue(name, out var afterValue);
                    if (beforeValue != afterValue) changed.Add(name);
                }
            }
            entry.Changed = changed;
            revisions.Add(entry);
        }
        int? nextOffset = offset + revisions.Count <= current.Revision ? offset + revisions.Count : null;
        return new PromptHistory { Revisions = revisions, NextOffset = nextOffset };
    }
}

public static class PromptSaves
{
    /// <summary>Save a new prompt revision and notify the main Session when the change originated outside its own tool call.</summary>
    public static async Task<PromptSaveResult> SavePromptsAsync(Store store, Prompts prompts, IPromptSessions sessions,
        JsonNode config, int baseRevision, string source)
    {
        var version = store.Atomic(() =>
        {
            var saved = prompts.Save(config, baseRevision, source);
            if (source != "tool")
            {
                var notice = Notices.PromptsNotice(saved.Revision);
                sessions.Notify(notice.Name, notice.Value, notice.Summary);
            }
            return saved;
        });
        return new PromptSaveResult
        {
            Revision = version.Revision,
            Effect = "next-request",
            ContextDelivery = await sessions.Delivery("prompts"),
        };
    }
}
