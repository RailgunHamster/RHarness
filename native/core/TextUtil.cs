using System.Text.RegularExpressions;

namespace RHarness.Core;

/// <summary>String formatting utilities shared by templates and identity comparisons.</summary>
public static class TextUtil
{
    private static readonly Regex Placeholder = new(@"\{(\w+)\}", RegexOptions.Compiled);

    /// <summary>Replace {name} placeholders with values; missing names become empty (fill semantics).</summary>
    public static string Fill(string template, IReadOnlyDictionary<string, string>? values)
        => Placeholder.Replace(template, match =>
            values is not null && values.TryGetValue(match.Groups[1].Value, out var value) ? value : "");

    /// <summary>Case-insensitive comparison for GitHub logins and repository names.</summary>
    public static bool SameName(string a, string b) => a.ToLowerInvariant() == b.ToLowerInvariant();

    public static string EscapeRegExp(string text) => Regex.Escape(text);
}
