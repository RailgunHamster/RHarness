using System.Text;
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

    public const int ImWords = 100;
    public const int NoteWords = 30;

    /// <summary>
    /// Counts word-like segments across Chinese, English and mixed text, ignoring punctuation.
    /// Approximation of Intl.Segmenter('zh', { granularity: 'word' }): each CJK ideograph or kana counts as one word,
    /// other letters and digits are grouped into words, and apostrophes inside a word do not split it.
    /// </summary>
    public static int WordCount(string text)
    {
        var count = 0;
        var inWord = false;
        foreach (var rune in text.EnumerateRunes())
        {
            var value = rune.Value;
            if (IsCjkWord(rune))
            {
                if (inWord) count++;
                count++;
                inWord = false;
                continue;
            }
            if (Rune.IsLetterOrDigit(rune))
            {
                inWord = true;
                continue;
            }
            if ((value == '\'' || value == '’') && inWord) continue;
            if (inWord) count++;
            inWord = false;
        }
        if (inWord) count++;
        return count;
    }

    private static bool IsCjkWord(Rune rune)
    {
        var value = rune.Value;
        return value is >= 0x3040 and <= 0x30FF      // Hiragana, Katakana
            or >= 0x3400 and <= 0x4DBF             // CJK Extension A
            or >= 0x4E00 and <= 0x9FFF             // CJK Unified Ideographs
            or >= 0xF900 and <= 0xFAFF             // Compatibility Ideographs
            or >= 0x20000 and <= 0x2FA1F;          // CJK Extensions B-F and Compatibility Supplement
    }

    /// <summary>Validates that an outgoing IM Markdown message does not exceed IM_WORDS; returns the text.</summary>
    public static string CheckedImText(string text)
    {
        var count = WordCount(text);
        if (count > ImWords)
            throw new InvalidOperationException($"IM message has {count} words; maximum is {ImWords}. Rewrite as a short high-level update. Do not split it into multiple messages.");
        return text;
    }
}
