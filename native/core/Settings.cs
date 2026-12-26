using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace RHarness.Core;

/// <summary>An assessment rule; its instruction may also specify PR reviewers and whether to wait for their approval.</summary>
public sealed class RuleEntry
{
    [JsonPropertyName("id")] public string Id { get; set; } = "";
    [JsonPropertyName("name")] public string Name { get; set; } = "";
    [JsonPropertyName("enabled")] public bool Enabled { get; set; }
    [JsonPropertyName("instruction")] public string Instruction { get; set; } = "";
}

public sealed class RuleMatch
{
    [JsonPropertyName("rule_id")] public string RuleId { get; set; } = "";
    [JsonPropertyName("reason")] public string Reason { get; set; } = "";
}

public sealed class RuleAssessment
{
    [JsonPropertyName("rule_id")] public string RuleId { get; set; } = "";
    [JsonPropertyName("reason")] public string Reason { get; set; } = "";
    [JsonPropertyName("matched")] public bool Matched { get; set; }
}

public sealed class AdmissionDirection
{
    [JsonPropertyName("implementation_requested")] public bool ImplementationRequested { get; set; }
    /// <summary>specified | existing-standard | undetermined</summary>
    [JsonPropertyName("target_basis")] public string TargetBasis { get; set; } = "";
    [JsonPropertyName("requires_design_decision")] public bool RequiresDesignDecision { get; set; }
    [JsonPropertyName("evidence")] public string Evidence { get; set; } = "";
}

/// <summary>The model's assessment of one candidate, validated against enabled rules by PolicyRules.AssessmentOutcomeOf.</summary>
public sealed class Assessment
{
    /// <summary>accept | ignore | unavailable</summary>
    [JsonPropertyName("decision")] public string Decision { get; set; } = "";
    [JsonPropertyName("rule_assessments")] public List<RuleAssessment> RuleAssessments { get; set; } = new();
    [JsonPropertyName("direction")] public AdmissionDirection? Direction { get; set; }
    [JsonPropertyName("title")] public string Title { get; set; } = "";
    [JsonPropertyName("scope")] public string Scope { get; set; } = "";
    [JsonPropertyName("reason")] public string Reason { get; set; } = "";
    [JsonPropertyName("intent_evidence")] public string? IntentEvidence { get; set; }
    [JsonPropertyName("acknowledgement")] public string? Acknowledgement { get; set; }
    [JsonPropertyName("worktree_name")] public string? WorktreeName { get; set; }
}

public sealed class RoleModel
{
    [JsonPropertyName("provider")] public string Provider { get; set; } = "";
    [JsonPropertyName("model")] public string Model { get; set; } = "";
    [JsonPropertyName("reasoningEffort")] [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? ReasoningEffort { get; set; }
}

public sealed class AllowedEntry
{
    [JsonPropertyName("id")] public string Id { get; set; } = "";
    [JsonPropertyName("name")] [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Name { get; set; }
}

public sealed class AdmissionRow
{
    [JsonPropertyName("listedUnaddressed")] [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? ListedUnaddressed { get; set; }
    [JsonPropertyName("unlistedAddressed")] [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? UnlistedAddressed { get; set; }
    [JsonPropertyName("unlistedUnaddressed")] [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? UnlistedUnaddressed { get; set; }
}

/// <summary>A Source's part of the Policy: allowed senders, admission table, and Source-owned extra fields (such as bots).</summary>
public sealed class SourcePolicy
{
    [JsonPropertyName("allowed")] public List<AllowedEntry> Allowed { get; set; } = new();
    [JsonPropertyName("admission")] public Dictionary<string, AdmissionRow> Admission { get; set; } = new();
    [JsonExtensionData] public Dictionary<string, JsonElement>? Extra { get; set; }
}

public sealed class PolicyConfig
{
    [JsonPropertyName("rules")] public List<RuleEntry> Rules { get; set; } = new();
    [JsonPropertyName("sources")] public Dictionary<string, SourcePolicy> Sources { get; set; } = new();
}

public sealed class EvalConfig
{
    /// <summary>off | observe | auto</summary>
    [JsonPropertyName("mode")] public string Mode { get; set; } = "observe";
    [JsonPropertyName("timeoutSeconds")] public int TimeoutSeconds { get; set; } = 120;
    [JsonPropertyName("model")] public RoleModel? Model { get; set; }
}

public sealed class ExecutorConfig
{
    [JsonPropertyName("model")] public RoleModel? Model { get; set; }
    [JsonPropertyName("maxWorkers")] public int MaxWorkers { get; set; } = 3;
    [JsonPropertyName("directory")] public string Directory { get; set; } = "";
    [JsonPropertyName("prepare")] public string Prepare { get; set; } = "";
    [JsonPropertyName("blockedCommands")] public List<string> BlockedCommands { get; set; } = new();
}

public sealed class SourceInstance
{
    [JsonPropertyName("enabled")] public bool Enabled { get; set; } = true;
    [JsonPropertyName("config")] public JsonObject Config { get; set; } = new();
}

/// <summary>Settings as stored in the Settings block: pause, Sources, Policy, Eval and Executor.</summary>
public sealed class Settings
{
    [JsonPropertyName("paused")] public bool Paused { get; set; }
    [JsonPropertyName("sources")] public Dictionary<string, SourceInstance> Sources { get; set; } = new();
    [JsonPropertyName("policy")] public PolicyConfig Policy { get; set; } = new();
    [JsonPropertyName("eval")] public EvalConfig Eval { get; set; } = new();
    [JsonPropertyName("executor")] public ExecutorConfig Executor { get; set; } = new();
}

/// <summary>Parses settings with the same defaults, trimming and strict unknown-key rules as the TypeScript SettingsSchema.</summary>
public static class SettingsJson
{
    private static readonly Regex RuleIdPattern = new(@"^[a-zA-Z0-9_-]{1,80}$", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex SourceNamePattern = new(@"^[a-z][a-z0-9-]*$", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex CommandNamePattern = new(@"^[A-Za-z0-9._-]+$", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex AbsolutePathPattern = new(@"^(?:[A-Za-z]:[\\/]|[\\/])", RegexOptions.Compiled);

    public static readonly string[] RuleIds = { "copy", "visual" };

    public static List<RuleEntry> DefaultRules() => new()
    {
        new RuleEntry
        {
            Id = "copy",
            Name = "Copy fixes",
            Enabled = true,
            Instruction = "Explicit requests to correct a typo, wording, punctuation or existing translation. Preserve product promises and business meaning.",
        },
        new RuleEntry
        {
            Id = "visual",
            Name = "Visual fixes",
            Enabled = true,
            Instruction = "Explicit implementation requests for local spacing, alignment, overflow or styling, with a specified target or an objectively established existing standard/correct state to restore. Locating an element or calling it inconsistent, unattractive or hard to understand does not establish a target. Do not invent visual style, information hierarchy, rendering or interaction decisions. No redesign, new interaction or behavior. A known spacing defect does not authorize adjacent undefined restyling; assess only a clearly separable authorized scope. If direction or scope is unsettled, observe only: no acknowledgement, worker or unsolicited question.",
        },
    };

    public static Settings Defaults() => new()
    {
        Paused = false,
        Sources = new Dictionary<string, SourceInstance>(),
        Policy = new PolicyConfig { Rules = DefaultRules(), Sources = new Dictionary<string, SourcePolicy>() },
        Eval = new EvalConfig { Mode = "observe", TimeoutSeconds = 120, Model = null },
        Executor = new ExecutorConfig { Model = null, MaxWorkers = 3, Directory = "", Prepare = "", BlockedCommands = new List<string>() },
    };

    public static Settings Parse(string json)
    {
        JsonNode? node;
        try { node = JsonNode.Parse(json); }
        catch (JsonException error) { throw new FormatException("Settings must be valid JSON", error); }
        return Parse(node);
    }

    public static Settings Parse(JsonNode? root)
    {
        var obj = Object(root, "settings");
        RejectUnknown(obj, new[] { "paused", "sources", "policy", "eval", "executor" }, "settings");
        var settings = Defaults();
        if (obj.TryGetPropertyValue("paused", out var paused)) settings.Paused = Bool(paused, "paused");
        if (obj.TryGetPropertyValue("sources", out var sources)) settings.Sources = ReadSources(sources, "sources");
        if (obj.TryGetPropertyValue("policy", out var policy)) settings.Policy = ReadPolicy(policy, "policy");
        if (obj.TryGetPropertyValue("eval", out var evaluation)) settings.Eval = ReadEval(evaluation, "eval");
        if (obj.TryGetPropertyValue("executor", out var executor)) settings.Executor = ReadExecutor(executor, "executor");
        return settings;
    }

    /// <summary>Parses one Policy block (rules and source parts), enforcing the Policy schema.</summary>
    public static PolicyConfig ParsePolicyConfig(JsonNode? node) => ReadPolicy(node, "policy");

    /// <summary>Parses one Eval block, enforcing the Eval schema.</summary>
    public static EvalConfig ParseEvalConfig(JsonNode? node) => ReadEval(node, "eval");

    /// <summary>Parses one Executor block, enforcing the Executor schema.</summary>
    public static ExecutorConfig ParseExecutorConfig(JsonNode? node) => ReadExecutor(node, "executor");

    /// <summary>Parses one Source Policy part (allowed, admission and source-owned extra fields).</summary>
    public static SourcePolicy ParseSourcePolicy(JsonNode? node, string path = "source") => ReadSourcePolicy(node, path);

    private static JsonObject Object(JsonNode? node, string path)
        => node as JsonObject ?? throw new FormatException($"{path}: expected object");

    private static void RejectUnknown(JsonObject obj, IReadOnlyCollection<string> allowed, string path)
    {
        foreach (var pair in obj)
            if (!allowed.Contains(pair.Key)) throw new FormatException($"{path}: unknown key '{pair.Key}'");
    }

    private static string String(JsonNode? node, string path)
    {
        if (node is JsonValue value && value.TryGetValue<string>(out var text)) return text;
        throw new FormatException($"{path}: expected string");
    }

    private static bool Bool(JsonNode? node, string path)
    {
        if (node is JsonValue value && value.TryGetValue<bool>(out var flag)) return flag;
        throw new FormatException($"{path}: expected boolean");
    }

    private static int Int(JsonNode? node, string path)
    {
        if (node is JsonValue value && value.GetValueKind() == JsonValueKind.Number && value.TryGetValue<int>(out var number))
            return number;
        throw new FormatException($"{path}: expected integer");
    }

    private static string Trimmed(JsonNode? node, string path, int min, int max = int.MaxValue)
    {
        var text = String(node, path).Trim();
        if (text.Length < min || text.Length > max) throw new FormatException($"{path}: length out of range");
        return text;
    }

    private static RuleEntry ReadRule(JsonNode? node, string path)
    {
        var obj = Object(node, path);
        RejectUnknown(obj, new[] { "id", "name", "enabled", "instruction" }, path);
        var id = String(Get(obj, "id", path), path + ".id");
        if (!RuleIdPattern.IsMatch(id)) throw new FormatException($"{path}.id: invalid rule id");
        return new RuleEntry
        {
            Id = id,
            Name = Trimmed(Get(obj, "name", path), path + ".name", 1, Limits.RuleName),
            Enabled = Bool(Get(obj, "enabled", path), path + ".enabled"),
            Instruction = Trimmed(Get(obj, "instruction", path), path + ".instruction", 1, Limits.RuleInstruction),
        };
    }

    private static JsonNode? Get(JsonObject obj, string name, string path)
    {
        if (!obj.TryGetPropertyValue(name, out var value)) throw new FormatException($"{path}.{name}: required");
        return value;
    }

    private static RoleModel ReadRoleModel(JsonNode? node, string path)
    {
        var obj = Object(node, path);
        RejectUnknown(obj, new[] { "provider", "model", "reasoningEffort" }, path);
        var role = new RoleModel
        {
            Provider = Trimmed(Get(obj, "provider", path), path + ".provider", 1),
            Model = Trimmed(Get(obj, "model", path), path + ".model", 1),
        };
        if (obj.TryGetPropertyValue("reasoningEffort", out var effort))
            role.ReasoningEffort = Trimmed(effort, path + ".reasoningEffort", 1);
        return role;
    }

    private static AllowedEntry ReadAllowed(JsonNode? node, string path)
    {
        var obj = Object(node, path);
        RejectUnknown(obj, new[] { "id", "name" }, path);
        var entry = new AllowedEntry
        {
            Id = Trimmed(Get(obj, "id", path), path + ".id", 1, 200),
        };
        if (obj.TryGetPropertyValue("name", out var name))
            entry.Name = Trimmed(name, path + ".name", 0, 100);
        return entry;
    }

    /// <summary>Parses a Source admission table (rows of listedUnaddressed/unlistedAddressed/unlistedUnaddressed settings).</summary>
    public static Dictionary<string, AdmissionRow> ParseAdmissionTable(JsonNode? node, string path = "admission")
    {
        var table = new Dictionary<string, AdmissionRow>();
        if (node is null) return table;
        if (node is not JsonObject obj) throw new FormatException($"{path}: expected object");
        foreach (var pair in obj) table[pair.Key] = ReadAdmissionRow(pair.Value, $"{path}.{pair.Key}");
        return table;
    }

    private static AdmissionRow ReadAdmissionRow(JsonNode? node, string path)
    {
        var obj = Object(node, path);
        RejectUnknown(obj, new[] { "listedUnaddressed", "unlistedAddressed", "unlistedUnaddressed" }, path);
        var row = new AdmissionRow();
        if (obj.TryGetPropertyValue("listedUnaddressed", out var listedUnaddressed))
        {
            var value = String(listedUnaddressed, path + ".listedUnaddressed");
            if (!Admissions.ListedUnaddressedOptions.Contains(value)) throw new FormatException($"{path}.listedUnaddressed: invalid value");
            row.ListedUnaddressed = value;
        }
        if (obj.TryGetPropertyValue("unlistedAddressed", out var unlistedAddressed))
        {
            var value = String(unlistedAddressed, path + ".unlistedAddressed");
            if (!Admissions.UnlistedAddressedOptions.Contains(value)) throw new FormatException($"{path}.unlistedAddressed: invalid value");
            row.UnlistedAddressed = value;
        }
        if (obj.TryGetPropertyValue("unlistedUnaddressed", out var unlistedUnaddressed))
        {
            var value = String(unlistedUnaddressed, path + ".unlistedUnaddressed");
            if (!Admissions.UnlistedUnaddressedOptions.Contains(value)) throw new FormatException($"{path}.unlistedUnaddressed: invalid value");
            row.UnlistedUnaddressed = value;
        }
        return row;
    }

    private static SourcePolicy ReadSourcePolicy(JsonNode? node, string path)
    {
        var obj = Object(node, path);
        var part = new SourcePolicy();
        if (obj.TryGetPropertyValue("allowed", out var allowed))
        {
            if (allowed is not JsonArray array) throw new FormatException($"{path}.allowed: expected array");
            var index = 0;
            foreach (var item in array) part.Allowed.Add(ReadAllowed(item, $"{path}.allowed[{index++}]"));
        }
        if (obj.TryGetPropertyValue("admission", out var admission))
        {
            var table = Object(admission, path + ".admission");
            foreach (var pair in table)
                part.Admission[pair.Key] = ReadAdmissionRow(pair.Value, $"{path}.admission.{pair.Key}");
        }
        // Source-owned extra fields (such as bots) keep their original order so policyVersion hashes match.
        var extra = new Dictionary<string, JsonElement>();
        foreach (var pair in obj)
            if (pair.Key is not ("allowed" or "admission"))
                extra[pair.Key] = JsonSerializer.SerializeToElement(pair.Value);
        if (extra.Count > 0) part.Extra = extra;
        return part;
    }

    private static PolicyConfig ReadPolicy(JsonNode? node, string path)
    {
        var obj = Object(node, path);
        RejectUnknown(obj, new[] { "rules", "sources" }, path);
        var policy = new PolicyConfig();
        if (obj.TryGetPropertyValue("rules", out var rules))
        {
            if (rules is not JsonArray array) throw new FormatException($"{path}.rules: expected array");
            var list = new List<RuleEntry>();
            var index = 0;
            foreach (var item in array) list.Add(ReadRule(item, $"{path}.rules[{index++}]"));
            if (list.Select(rule => rule.Id).Distinct().Count() != list.Count) throw new FormatException("Duplicate rule IDs");
            policy.Rules = list;
        }
        else
        {
            policy.Rules = DefaultRules();
        }
        if (obj.TryGetPropertyValue("sources", out var sources))
        {
            var record = Object(sources, path + ".sources");
            foreach (var pair in record)
            {
                if (!SourceNamePattern.IsMatch(pair.Key)) throw new FormatException($"{path}.sources: invalid source id '{pair.Key}'");
                policy.Sources[pair.Key] = ReadSourcePolicy(pair.Value, $"{path}.sources.{pair.Key}");
            }
        }
        return policy;
    }

    private static EvalConfig ReadEval(JsonNode? node, string path)
    {
        var obj = Object(node, path);
        RejectUnknown(obj, new[] { "mode", "timeoutSeconds", "model" }, path);
        var evaluation = new EvalConfig();
        if (obj.TryGetPropertyValue("mode", out var mode))
        {
            var value = String(mode, path + ".mode");
            if (value is not ("off" or "observe" or "auto")) throw new FormatException($"{path}.mode: invalid value");
            evaluation.Mode = value;
        }
        if (obj.TryGetPropertyValue("timeoutSeconds", out var timeout))
        {
            var value = Int(timeout, path + ".timeoutSeconds");
            if (value < Limits.EvalTimeoutSecondsMin || value > Limits.EvalTimeoutSecondsMax)
                throw new FormatException($"{path}.timeoutSeconds: out of range");
            evaluation.TimeoutSeconds = value;
        }
        if (obj.TryGetPropertyValue("model", out var model))
            evaluation.Model = model is null ? null : ReadRoleModel(model, path + ".model");
        return evaluation;
    }

    private static ExecutorConfig ReadExecutor(JsonNode? node, string path)
    {
        var obj = Object(node, path);
        RejectUnknown(obj, new[] { "model", "maxWorkers", "directory", "prepare", "blockedCommands" }, path);
        var executor = new ExecutorConfig();
        if (obj.TryGetPropertyValue("model", out var model))
            executor.Model = model is null ? null : ReadRoleModel(model, path + ".model");
        if (obj.TryGetPropertyValue("maxWorkers", out var workers))
        {
            var value = Int(workers, path + ".maxWorkers");
            if (value < Limits.MaxWorkersMin || value > Limits.MaxWorkersMax) throw new FormatException($"{path}.maxWorkers: out of range");
            executor.MaxWorkers = value;
        }
        if (obj.TryGetPropertyValue("directory", out var directory))
        {
            var value = String(directory, path + ".directory").Trim();
            if (value != "" && !AbsolutePathPattern.IsMatch(value))
                throw new FormatException("An absolute path, or empty for <stateDir>/work");
            executor.Directory = value;
        }
        if (obj.TryGetPropertyValue("prepare", out var prepare))
        {
            var value = String(prepare, path + ".prepare");
            if (value.Length > Limits.PrepareCommand) throw new FormatException($"{path}.prepare: too long");
            executor.Prepare = value;
        }
        if (obj.TryGetPropertyValue("blockedCommands", out var blocked))
        {
            if (blocked is not JsonArray array) throw new FormatException($"{path}.blockedCommands: expected array");
            var index = 0;
            foreach (var item in array)
            {
                var name = String(item, $"{path}.blockedCommands[{index++}]");
                if (!CommandNamePattern.IsMatch(name) || name is "." or "..")
                    throw new FormatException("Not a command name");
                if (WorkerCommands.All.Contains(name))
                    throw new FormatException($"{string.Join(", ", WorkerCommands.All)} cannot be blocked");
                executor.BlockedCommands.Add(name);
            }
        }
        return executor;
    }

    private static Dictionary<string, SourceInstance> ReadSources(JsonNode? node, string path)
    {
        var record = Object(node, path);
        var result = new Dictionary<string, SourceInstance>();
        foreach (var pair in record)
        {
            if (!SourceNamePattern.IsMatch(pair.Key)) throw new FormatException($"{path}: invalid source id '{pair.Key}'");
            var itemPath = $"{path}.{pair.Key}";
            var obj = Object(pair.Value, itemPath);
            RejectUnknown(obj, new[] { "enabled", "config" }, itemPath);
            var instance = new SourceInstance();
            if (obj.TryGetPropertyValue("enabled", out var enabled)) instance.Enabled = Bool(enabled, itemPath + ".enabled");
            if (obj.TryGetPropertyValue("config", out var config)) instance.Config = (JsonObject)Object(config, itemPath + ".config").DeepClone();
            result[pair.Key] = instance;
        }
        return result;
    }
}
