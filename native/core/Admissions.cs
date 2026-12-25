namespace RHarness.Core;

/// <summary>
/// Per-scope admission matrix classifying incoming messages as explicit requests, inferred candidates, or ignored.
/// A listed sender who addresses the agent always makes an explicit request (no table cell); an unaddressed message cannot be explicit.
/// </summary>
public static class Admissions
{
    public const string Explicit = "explicit";
    public const string Inferred = "inferred";
    public const string Ignore = "ignore";

    public static readonly IReadOnlyList<string> ListedUnaddressedOptions = new[] { Inferred, Ignore };
    public static readonly IReadOnlyList<string> UnlistedAddressedOptions = new[] { Explicit, Inferred, Ignore };
    public static readonly IReadOnlyList<string> UnlistedUnaddressedOptions = new[] { Inferred, Ignore };

    /// <summary>Default admission rules (matching pre-table behavior).</summary>
    public static string Default(string cell) => cell switch
    {
        "listedUnaddressed" => Inferred,
        _ => Ignore,
    };

    public static IReadOnlyList<string> Options(string cell) => cell switch
    {
        "listedUnaddressed" => ListedUnaddressedOptions,
        "unlistedAddressed" => UnlistedAddressedOptions,
        _ => UnlistedUnaddressedOptions,
    };
}
