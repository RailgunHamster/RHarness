namespace RHarness.Core;

/// <summary>Validation bounds shared between host schemas and management panel forms.</summary>
public static class Limits
{
    public const int RuleName = 100;
    public const int RuleInstruction = 2000;
    public const int EvalTimeoutSecondsMin = 30;
    public const int EvalTimeoutSecondsMax = 600;
    public const int MaxWorkersMin = 1;
    public const int MaxWorkersMax = 16;
    public const int PrepareCommand = 4000;
    public const int PromptMaxCharsMin = 1000;
    public const int PromptMaxCharsMax = 1_000_000;
    public const int AdmissionContextMaxPagesMin = 1;
    public const int AdmissionContextMaxPagesMax = 100;
    public const int AdmissionContextTimeoutMsMin = 1;
    public const int AdmissionContextTimeoutMsMax = 90_000;
    public const int ImWords = 100;
    public const int NoteWords = 30;
}

/// <summary>Commands workers need, which blockedCommands cannot block: the shims and git.</summary>
public static class WorkerCommands
{
    public static readonly IReadOnlyList<string> All = new[] { "gh", "git", "lark-cli" };
}
