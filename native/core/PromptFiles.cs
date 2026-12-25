using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace RHarness.Core;

public sealed class BundledSkill
{
    public string Name { get; init; } = "";
    public string Description { get; init; } = "";
    public string Content { get; init; } = "";
    public string Path { get; init; } = "";
}

/// <summary>Loads packaged built-in skill definitions and prompt templates from disk.</summary>
public static class SkillFiles
{
    private static readonly Regex Header = new(@"^---\nname: ([^\n]+)\ndescription: ([^\n]+)\n---\n\n([\s\S]*)$",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    /// <summary>Reads a packaged text file with normalized Unix line endings, naming the file when missing or empty.</summary>
    public static (string Path, string Text) Packaged(params string[] parts)
    {
        var path = PackagePaths.PackagePath(parts);
        string text;
        try
        {
            text = File.ReadAllText(path, Encoding.UTF8).Replace("\r\n", "\n");
        }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
        {
            throw new InvalidOperationException($"Missing packaged file: {path}", error);
        }
        if (string.IsNullOrWhiteSpace(text)) throw new InvalidOperationException($"Empty packaged file: {path}");
        return (path, text);
    }

    public static BundledSkill LoadSkill(string name)
    {
        var (path, text) = Packaged("skills", $"dsh-superagent-{name}", "SKILL.md");
        var match = Header.Match(text);
        if (!match.Success) throw new InvalidOperationException($"Invalid packaged skill: {path}");
        return new BundledSkill
        {
            Name = match.Groups[1].Value,
            Description = match.Groups[2].Value,
            Content = match.Groups[3].Value,
            Path = path,
        };
    }

    /// <summary>
    /// Loads a built-in prompt file (prompts/&lt;name&gt;.md). Source .md files are written one sentence per line for
    /// readable diffs; promptFile joins lines within each paragraph with spaces while keeping blank-line paragraph breaks.
    /// </summary>
    public static string PromptFile(string name)
    {
        var (_, text) = Packaged("prompts", $"{name}.md");
        var paragraphs = Regex.Split(text.Trim(), @"\n(?:[ \t]*\n)+");
        return string.Join("\n", paragraphs.Select(paragraph =>
            string.Join(" ", paragraph.Split('\n').Select(line => line.Trim()))));
    }
}

public sealed class TeamDefaultsConfig
{
    public string Communication { get; init; } = "";
    public string Scope { get; init; } = "";
    public string Delivery { get; init; } = "";
}

/// <summary>Built-in prompt sections, role policies and transcript projections for orchestrator and worker Sessions.</summary>
public static class PromptContext
{
    public static readonly string SharedPrompt = SkillFiles.PromptFile("shared");
    public static readonly string MasterPrompt = SkillFiles.PromptFile("orchestrator");
    public static readonly string WorkerPrompt = SkillFiles.PromptFile("worker");

    public static readonly IReadOnlyDictionary<string, string> Guides = new Dictionary<string, string>
    {
        ["subscriptions"] = SkillFiles.PromptFile("subscriptions"),
        ["replies"] = SkillFiles.PromptFile("replies"),
        ["dispatch"] = SkillFiles.PromptFile("dispatch"),
        ["work"] = SkillFiles.PromptFile("work"),
    };

    public static readonly IReadOnlyDictionary<string, string> SourceSkills = new Dictionary<string, string>
    {
        ["feishu"] = SkillFiles.LoadSkill("feishu").Content,
        ["github"] = SkillFiles.LoadSkill("github").Content,
    };

    public static readonly string CliNotes = SkillFiles.PromptFile("cli");

    public static readonly TeamDefaultsConfig TeamDefaults = new()
    {
        Communication = SkillFiles.PromptFile("team/communication"),
        Scope = SkillFiles.PromptFile("team/scope"),
        Delivery = SkillFiles.PromptFile("team/delivery"),
    };

    public static readonly string MainAdmissionPolicy = SkillFiles.PromptFile("admission");

    private static readonly Lazy<string> HandoffShared = new(() => SkillFiles.PromptFile("handoff"));
    private static readonly Lazy<string> HandoffOrchestrator = new(() => SkillFiles.PromptFile("handoff-orchestrator"));
    private static readonly Lazy<string> HandoffWorker = new(() => SkillFiles.PromptFile("handoff-worker"));

    public static string HandoffPolicy(string role)
        => $"{HandoffShared.Value}\n{(role == "orchestrator" ? HandoffOrchestrator.Value : HandoffWorker.Value)}";

    public static string AutoMergeThreshold(int lines)
        => $"it changes fewer than {lines} lines (additions plus deletions);";

    /// <summary>Retains message content while omitting streamed chunks, usage accounting and reasoning blocks.</summary>
    public static JsonObject? TranscriptEntry(JsonNode? sessionEvent)
    {
        if (sessionEvent is not JsonObject obj) return null;
        var type = obj["type"]?.GetValue<string>();
        if (type is not ("user/message" or "tool/result" or "assistant/message")) return null;
        if (obj["data"] is not JsonObject data) return null;
        var message = type == "user/message" ? data : data["message"] as JsonObject;
        if (message is null) return null;
        var content = new JsonArray();
        if (message["content"] is JsonArray blocks)
            foreach (var block in blocks)
                if (block is JsonObject blockObject && blockObject["type"]?.GetValue<string>() != "reasoning")
                    content.Add(blockObject.DeepClone());
        return new JsonObject
        {
            ["type"] = type,
            ["message"] = new JsonObject
            {
                ["role"] = message["role"]?.DeepClone(),
                ["content"] = content,
            },
        };
    }
}

public sealed class LocalizedText
{
    public string Zh { get; set; } = "";
    public string En { get; set; } = "";
}

/// <summary>A variable declared by an Executor or Source for prepare commands and worker instructions.</summary>
public sealed class VariableSpec
{
    public string Key { get; init; } = "";
    public LocalizedText Description { get; init; } = new();
    /// <summary>True for executor variables populated only when a ticket is present.</summary>
    public bool Ticket { get; init; }
}

public sealed class Variable
{
    public string Key { get; set; } = "";
    public string Value { get; set; } = "";
    public LocalizedText Description { get; set; } = new();
    public string Owner { get; set; } = "";
}

/// <summary>
/// Execution environment variables exposed to prepare commands and documented in worker Session instructions; never contains credentials.
/// Source registry contributions are added once Sources are ported.
/// </summary>
public static class ExecutionEnvironment
{
    public static readonly IReadOnlyList<VariableSpec> ExecutorVariables = new[]
    {
        new VariableSpec
        {
            Key = "DSH_SUPERAGENT_DIR", Ticket = true,
            Description = new LocalizedText { Zh = "这个工单的执行目录；执行器 Session 在其中工作", En = "This ticket's directory; the executor Session works in it" },
        },
        new VariableSpec
        {
            Key = "DSH_SUPERAGENT_NAME", Ticket = true,
            Description = new LocalizedText { Zh = "工单的短名，也是执行目录的名字", En = "The ticket's short name, also its directory's name" },
        },
        new VariableSpec
        {
            Key = "DSH_SUPERAGENT_TICKET", Ticket = true,
            Description = new LocalizedText { Zh = "工单 id", En = "The ticket id" },
        },
        new VariableSpec
        {
            Key = "DSH_SUPERAGENT_BLOCKED_COMMANDS",
            Description = new LocalizedText
            {
                Zh = "这个执行环境禁止调用的命令，以空格分隔；不要运行它们",
                En = "Commands blocked in this execution environment, separated by spaces; never run them",
            },
        },
    };

    public static string ExecutionRoot(Settings settings, string stateDir)
        => settings.Executor.Directory.Length > 0 ? settings.Executor.Directory : Path.Combine(stateDir, "work");

    public static string EnvironmentLines(IReadOnlyList<Variable> variables)
        => string.Join("\n", variables.Select(variable =>
            $"- {variable.Key} = {JsJson.Serialize(variable.Value)}: {variable.Description.En}."));
}
